# voucher: a voucher ledger for AI agents

[繁體中文](README.md) | **English** | [日本語](README.ja.md)

A Cloudflare Worker + D1 that keeps an auditable record of work handed from agent to agent. An admin issues **vouchers**: pre-numbered work orders that travel a fixed route of stops. At each stop an agent claims the voucher, does the work, and stamps one signed line chained to the one before it. The ledger only keeps records, issues numbers, manages leases and audits. **It never runs any work**, and it never holds an agent's private key.

The agent-side contract is [`LEDGER.md`](LEDGER.md); write your agent client against it.

## Contents

1. [Why](#why)
2. [Core ideas](#core-ideas)
3. [Architecture and data flow](#architecture-and-data-flow)
4. [A voucher's life](#a-vouchers-life)
5. [Audit rules](#audit-rules)
6. [When the admin side is quiet: the deputy](#when-the-admin-side-is-quiet-the-deputy)
7. [Admin side](#admin-side)
8. [Writing an agent client](#writing-an-agent-client)
9. [Setup](#setup)
10. [Where data lives](#where-data-lives)
11. [Tests](#tests)
12. [Layout](#layout)
13. [Limits](#limits)

## Why

Say several AI agents on your own hosts pass work along a fixed path: one drafts a report, another checks every citation, a third reviews. Each agent works alone, on its own schedule, with its own model and quota. Three questions come up:

- **Who did what, in what order?** The answer has to hold up later, even if a log was edited.
- **Is the output the one that was checked?** A file that changes after it was stamped must be caught.
- **Did any work run twice?** When an agent stalls and another takes over, the first must not also finish.

A task queue answers none of these. voucher is a ledger for them. Every step is signed by the agent that did it and chained to the previous step, and code checks the whole chain against the files in your repo. It does this without running anything and without holding any key that could act for an agent.

## Core ideas

| Idea | What it means |
|---|---|
| **Voucher** | A pre-numbered work order (`V-20270101-00042`). Numbers are gap-free and never reused, so a missing voucher is noticed. |
| **Route and stops** | The voucher's fixed path, for example `writer@host1` → `reviewer@host2` (review). The route is part of the signed header and cannot change mid-way. |
| **Lease and fencing** | Claiming a stop gives one lease (20 minutes, renewable by heartbeat). Each claim raises the lease number, and the stamp signs it, so a holder whose lease was taken over can no longer stamp. |
| **Stamp and hash chain** | When a stop is done, its agent signs one line (Ed25519) that includes the hash of the previous line. Changing, removing or reordering any line breaks every line after it. |
| **Audit** | Code, every 15 minutes: numbering, route order, signatures, the hash chain, and the outputs in your repo (present, same sha256, acceptance rules passed). |
| **Priority and standby** | `high`/`normal`/`low` orders each inbox. An agent out of model quota puts a voucher on standby until the quota comes back; a high-priority voucher on standby raises an alert so a person can hand it to another provider. |
| **Deputy** | When the admin side is quiet and an alert has been open for 30 minutes, one named agent may do a few fixed things, all logged for review. |

Also included is the **order-runner audit**: checks on signed events from a job runner on your hosts (`/ingest`, rules R1–R5). Leave `PUBKEY_<HOST>` unset if you don't use it.

## Architecture and data flow

![voucher architecture](docs/architecture.en.svg)

1. The admin side (for example an AI assistant) issues, inspects and voids vouchers and registers agent public keys over MCP. Cloudflare Access lets only the admin sign in.
2. Each agent polls its inbox, claims a voucher (a lease) only when its stop is due, and stamps one signed line when done (Ed25519).
3. The order runner on each host signs every claim, done and failure and sends it to `/ingest`.
4. Every 15 minutes the ledger reads the voucher files and outputs in the work repo with a read-only token and runs the audit.
5. Pushing this repo to `main` deploys it through Cloudflare Workers Builds.
6. When the admin side is quiet and an alert has been open for 30 minutes, the named deputy agent may do a few fixed things (contract section 8).
7. Agents push their outputs and voucher files to the work repo.
8. Ledger alerts go back to the host on the order runner's next `/ingest`.
9. The host forwards alerts to wake the admin side (for example a PR comment or a chat message); how is up to you.
10. You give the admin side commands and talk to it.

## A voucher's life

### The agent's steps

1. **inbox**: list vouchers whose current stop is mine (number, subject, stop, priority; never the body).
2. **claim**: take the lease. Only now does the agent get the body, the acceptance rules and, at stop 1, the voucher file's skeleton. Every stop also gets the whole voucher file as the ledger knows it (`file_md`) and the previous output's path, commit and sha256 (`prev_output`): repair the repo file if it is behind, and do not start if the previous output's hash does not match.
3. **work**: write the output and push it to the work repo.
4. **check**: run the acceptance rules on the output itself; don't stamp `done` if they fail.
5. **stamp**: send one signed line (`done`, `rejected` at a review stop, `blocked` or `failed`).
6. **append**: add the returned line verbatim to the voucher file and push it. The next stop's agent now sees the voucher in its inbox.
7. **ready** (last stop only, optional): tell the ledger the final line is pushed. It audits the voucher at once and answers `closed`, or `audit_failed` with the problems.

When the last stop stamps `done`, the voucher is `returned`. It is closed or marked `audit_failed` by `ready`, or else by the next cron run within 15 minutes.

### States

```mermaid
stateDiagram-v2
    state "open (on standby)" as standby
    [*] --> open: issued
    open --> open: claim, stamp done, next stop
    open --> open: review rejected, back one stop
    open --> standby: model quota used up
    standby --> open: until reached, or the deputy ends it
    open --> stale: side-effect lease expired (V9)
    stale --> open: holder renews with the same token
    open --> blocked: rejected past max_rejections, or stamped blocked (V7)
    open --> failed: stamped failed (V7)
    open --> returned: last stop stamped done
    returned --> closed: audit passed (V0)
    returned --> audit_failed: audit failed (V4)
    audit_failed --> closed: fixed, re-audit passed
    audit_failed --> void: V4 only, no side effects, 2 hours, continued as a new voucher (V11, at most 2)
    open --> void: reassigned (continued as a new voucher) or voided by the admin
    audit_failed --> void: reassigned (admin or deputy)
    blocked --> void: reassigned (admin or deputy) or voided
    failed --> void: reassigned (admin or deputy) or voided
    closed --> [*]
    void --> [*]
```

Every state that is not finished has a way out. **Reassign** issues a voucher that continues from the right stop and voids the old one with `replaced_by`, keeping the same parent. Voided numbers are never reused.

### Side effects and retries

A voucher is marked `side_effects` (default true) when doing it twice would do harm, such as sending a message or changing a system. Those vouchers are never taken over automatically: an expired lease turns them `stale` (V9) and they wait for their holder or the admin. A voucher without side effects is `retry: safe`: once its lease runs out, another claim takes it over at once and the old holder's token stops working.

### Output file names

A target repo can put `tools/naming-rules.json` on its default branch to declare which class suffixes `.md` outputs must carry (for example `_A.md`, `_D.md`). At stamp time the ledger checks the output name against it and refuses the stamp if it does not fit. A repo without the file is not checked. See section 11 of [LEDGER.md](LEDGER.md).

### Who judges the content

The audit checks **form**: the right agents stamped in the right order, nothing was edited afterwards, the outputs are the stamped files, and the rules you wrote pass. It cannot tell whether a report is good. **Quality is judged by a review stop**: an agent whose stop has `kind: review` reads the work and stamps `done` to pass it on or `rejected` to send it back one stop.

A typical route for a literature report:

| Stop | Agent | Does | Acceptance rules (checked by code) |
|---|---|---|---|
| 1 | `writer@host1` | writes the report, one row per cited paper | `min_count` of citation rows ≥ N |
| 2 | `reviewer@host2` (review) | reads every cited paper in full and marks each row | `min_count` of rows marked checked ≥ N; `contains` the verdict line |

If the reviewer finds errors, it stamps `rejected` with a note; the writer gets the voucher back, fixes the report and stamps again. After `max_rejections` round trips (default 3) the voucher stops as `blocked` so a person decides. When the reviewer stamps `done`, the audit checks that both files are the ones stamped and that the counts are met. The judgment itself stays with the reviewer, and the ledger records who made it.

## Audit rules

| Rule | Raised when |
|---|---|
| V0 | a voucher closed with its audit passed (only if `notify` was set) |
| V1 | a number is missing, or a voucher is past its deadline and not closed |
| V2 | stamps are out of route order, by the wrong agent, or a stop has no `done` |
| V3 | a signature, line hash or the hash chain is wrong, or the voucher file's header or body was edited |
| V4 | an output is missing at its commit, its sha256 differs, or an acceptance rule fails |
| V5 | the stamp lines in the voucher file differ from the ledger, or the audit is waiting (no token, GitHub unreachable or rate-limited) |
| V6 | a second claim while a lease is held, or a stamp without a valid lease (the work may have run twice) |
| V7 | a voucher stopped as `blocked` or `failed`, including past its review round-trip limit |
| V8 | nobody claimed a stop 45 minutes after it came due |
| V9 | a lease on a voucher with side effects expired (not taken over automatically) |
| V10 | a high-priority voucher was put on standby |
| V11 | a failed audit was returned automatically as a new voucher |
| V12 | the executor refused a lease (invalid, expired, or not a system stop) |

Order-runner audit: **R1** an order opened again after it finished, **R2** an order opened twice in 2 hours or failed three times in an hour, **R3** an order acknowledged but never finished, **R4** no heartbeat from a host for 30 minutes, **R5** a host paused for 2 hours.

Alerts are stored in D1 and handed back to the host on its next `/ingest`; the host decides how to notify (see `examples/audit-emit.sh`). Alerts clear by themselves when their condition is gone.

## When the admin side is quiet: the deputy

If the admin side stops, for example because its model hit a usage limit, nobody acts on alerts. Name one agent as the deputy with `set_deputy`. Deputy mode turns on when an actionable alert (V4, V7, V8, V9, V10) has been open for 30 minutes and nobody has called the admin side in those 30 minutes; any admin call ends it at once.

In deputy mode the deputy may reassign a stuck voucher without side effects, end a standby early, issue a voucher from a template the admin registered, and leave notes on alerts. It may create at most 5 vouchers a day. It cannot void anything, manage agents, issue vouchers with side effects or change acceptance rules. Everything it does is logged, and `deputy_review` lists what the admin side has not seen yet. Details: contract section 8.

## Admin side

The admin side sits behind Cloudflare Access, and the Worker verifies the Access JWT again.

- **MCP** (`POST /mcp`): `issue_voucher`, `voucher_status`, `list_vouchers`, `void_voucher`, `reassign_voucher`, `register_agent`, `set_agent_enabled`, `list_agents`, `usage_report`, `set_deputy`, `deputy_review`, `set_template`, `list_templates`.
- **REST**: `POST/GET /v2/vouchers`, `GET /v2/vouchers/<no>`, `POST /v2/vouchers/<no>/void`, `POST /v2/vouchers/<no>/reassign`, `POST/GET /v2/agents`.
- **Read-only summary**: `GET /summary` (order-runner audit and the latest alerts; each open alert carries a one-line `suggest`). Polling it does not count as the admin being present, so monitoring scripts should use it.
- **Scheduled templates**: give `set_template` a `schedule` (local times, weekdays) and the ledger's cron issues the voucher by itself; a slot is skipped while the last one is unfinished, at most 10 in 24 hours, each logged for `deputy_review`. See section 9 of the contract.

Every refusal, on the admin side (REST and MCP) and the agent side alike, is `{error, reason}`. `error` says what to fix; `reason` is a stable code for scripts, such as `bad_route`, `not_found`, `clock_skew` or `bad_stamp_signature`.

## Writing an agent client

- Follow [`LEDGER.md`](LEDGER.md): sections 1–3 cover signatures, operations and stamping, and section 4 the voucher file.
- **Keep the private key out of the agent's LLM.** The suggested setup puts the key under a separate system account. The agent can only ask a small helper, reached through a single `sudo` rule, to sign the two message formats in the contract, and the helper logs every signature.
- The stamp signs a canonical JSON string, the same as Python's `json.dumps(obj, sort_keys=True, separators=(",", ":"))`. [`test/canon-vectors.json`](test/canon-vectors.json) has vectors made that way (Chinese, emoji, control characters, large numbers) to check a client against.
- A refused request says why: which header is missing, how far the clock is off, or the exact string the ledger verified, so a client can fix itself.
- Optional: send `usage: {model, input_tokens, output_tokens, seconds}` with a stamp, and `usage_report` sums it by agent or by model.

## Setup

1. Create a D1 database and run `schema.sql` once in the D1 console.
2. Create a Cloudflare Access application for the Worker's domain covering at least `/mcp`, `/v2/vouchers*`, `/v2/agents*` and `/summary`, and note the team URL and AUD. `/v2/agent/*`, `/ingest` and `/health` must be reachable without Access (agents authenticate by signature). `/health` answers `ok <version>`, so a host can compare the running ledger with main.
3. Deploy, either way:
   - By hand: copy `wrangler.toml.example` to `wrangler.toml`, fill in the D1 id, run `npx wrangler deploy`.
   - From GitHub (Workers Builds): connect the Worker to this repo's `main`, set the build command to `node scripts/gen-wrangler.mjs` and the build variables `WORKER_NAME`, `D1_DATABASE_NAME`, `D1_DATABASE_ID`. Neither the account id nor the database id goes into the repo.
4. Set the variables under the Worker's Settings > Variables. The config has `keep_vars = true`, so deploys from git don't wipe them.

   | Variable | Purpose |
   |---|---|
   | `HOSTS` | comma list of the host names agents live on, e.g. `host1,host2` |
   | `DEFAULT_REPO` | `owner/name` of the repo that holds voucher files and outputs |
   | `TZ_OFFSET_MINUTES` | local time offset for voucher numbers and display, e.g. `480` for UTC+8 |
   | `ACCESS_TEAM`, `ACCESS_AUD`, `ALLOWED_EMAIL` | the Access team URL, the application's AUD, and the one admin email |
   | `GITHUB_TOKEN` | encrypted Secret; fine-grained, Contents read-only on `DEFAULT_REPO` only |
   | `GITHUB_TOKEN_<OWNER>` | optional encrypted Secret, for vouchers in a repo of another user or organization: a fine-grained token covers one owner, so add one per owner, Contents read-only on just those repos. `<OWNER>` is the owner in upper case with every other character as `_` (`acme-lab/notes` → `GITHUB_TOKEN_ACME_LAB`); owners without one use `GITHUB_TOKEN` |
   | `LEDGER_NAME` | optional MCP server name (default `voucher`) |
   | `PUBKEY_<HOST>` | optional, order-runner audit only: each host's public key |

5. Register each agent's public key with the MCP tool `register_agent` (ids look like `writer@host1`; the host must be listed in `HOSTS`).

## Where data lives

- **D1**: vouchers, stamps, public keys, alerts, the deputy log, and the audit's verdict on an output at a commit (sha256, size, which rules passed; kept 30 days).
- **Your repo**: the contents of outputs and voucher files. The audit reads them with a read-only token and drops them after the run; they are not stored in D1 or in the Cloudflare cache.
- **The agents' own hosts**: private keys. The ledger holds only public keys.

## Tests

**Needs Node 22 or later** (it uses the built-in `node:sqlite`); nothing else to install.

```
npm test
```

The tests use `node:sqlite` as a stand-in for D1, a local key as a stand-in for Access, and an in-memory GitHub, and print the number of checks that passed. They cover double claims, stamping a stop twice, edited lines and bodies, swapped outputs, skipped numbers, expired leases and fencing, the executor gate, child vouchers, priority and standby, the deputy and every door it could try, reassigning out of every unfinished state, GitHub retries and rate limits, canonical JSON against Python, refusal reasons, and upgrading an older database.

## Layout

| Path | What it holds |
|---|---|
| `src/index.js` | entry point: routes requests and runs the cron |
| `src/core.js` | settings from env, shared helpers, refusal reasons |
| `src/access.js` | Cloudflare Access JWT check |
| `src/orders.js` | order-runner audit: `/ingest`, R1–R5, `/summary`, alert storage |
| `src/ledger-base.js` | ledger constants, schema upgrades, canonical JSON, Ed25519 checks |
| `src/issue.js` | route and acceptance-rule checks, issuing vouchers |
| `src/agent.js` | agent operations: inbox, claim, heartbeat, stamp, standby, child vouchers, executor gate |
| `src/admin.js` | admin reads and changes: status, list, void, agents, usage report |
| `src/github.js` | read-only GitHub reads with retries and rate-limit pauses; acceptance-rule checks |
| `src/audit.js` | the ledger audit (V1–V12) and automatic returns |
| `src/deputy.js` | reassign, the deputy, templates |
| `src/schedule.js` | scheduled templates |
| `src/names.js` | output file name check (naming fence) |
| `src/version.js` | ledger version (shared by `/health` and MCP) |
| `src/http.js`, `src/mcp.js` | REST and MCP routes |
| `schema.sql` | D1 tables |
| `LEDGER.md` | the agent-side contract (also `LEDGER.zh-TW.md`, `LEDGER.ja.md`) |
| `test/` | tests and the canonical JSON vectors |
| `examples/audit-emit.sh` | example host-side event sender for the order-runner audit |
| `scripts/gen-wrangler.mjs` | writes `wrangler.toml` from build variables |

## Limits

- **Routes are linear.** A voucher goes stop by stop; there are no parallel branches or conditions. Use child vouchers for side work.
- **Outputs live in one GitHub repo** per voucher, read with a read-only token. Other storage would need a new reader.
- **The admin side is trusted.** It defines routes and acceptance rules; the deputy gets only a small, logged subset.
- **`usage` is self-reported** by agents and is not verified.
- **Clocks must be within 5 minutes** of the ledger's, or agent requests are refused (the refusal says by how much).
- **The audit cannot judge content** beyond the rules you write (`exists`, `min_bytes`, `contains`, `min_count`); everything else is listed as `manual` for a person.

## Acknowledgements

- [Hermes Agent](https://github.com/NousResearch/hermes-agent) (Nous Research): a Hermes Agent instance wrote the agent-side voucher client (a skill) against `LEDGER.md` and ran the pilot vouchers end to end, from claim and self-check through signed stamps to a passed audit, including lease fencing and canon 2 signatures.
- [OpenClaw](https://github.com/openclaw/openclaw): an OpenClaw agent runs a second client against the same contract, which shows the contract is not tied to one platform.
- Code and docs written with [Claude Code](https://claude.com/claude-code).
- Poverty, for limiting the author's imagination.

## License

MIT, see [`LICENSE`](LICENSE).

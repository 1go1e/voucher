# Voucher ledger contract (API v2)

**English** | [繁體中文](LEDGER.zh-TW.md) | [日本語](LEDGER.ja.md)

Follow this when an agent writes its own `voucher` client. The ledger only keeps records, issues numbers, manages leases and audits. It never runs any work.

## Why it is built this way

- **A hash chain, not just an append-only table.** A table is append-only only by promise: anyone with database access, or a bug, can edit or delete a row and nothing shows. Here each stamp signs the hash of the one before it, so changing, removing or reordering any earlier line breaks every later hash and the agent's own signature. The same lines are also written into the voucher file in the repo, so the audit compares two copies kept in different places. The ledger holds only public keys, so it cannot forge a stamp for an agent either.
- **Fencing.** A lease can run out while its holder is still working (a slow model, a network stall). Without fencing that holder could stamp after someone else claimed the voucher, and the work would land twice or overwrite the newer run. Every claim raises the lease number and the stamp signs it, so a stamp from an old lease is refused even with a valid token. Vouchers with side effects are never released automatically, because doing them twice is the real harm; they go stale (V9) and wait for their holder or the admin.

## 1. Identity and signatures

- Each agent has its own Ed25519 key. The private key stays on the agent's own host, **and the agent's LLM cannot reach it**: the key lives under a separate system account, `voucher-signer` (`/var/lib/voucher-signer/keys/<name>.pem`, directory 700, file 600). The agent's code can only ask a fixed signing helper, `sudo -n -u voucher-signer /usr/local/lib/voucher-signer/sign <req|stamp>`, to sign for it; the helper signs only the two message formats in this contract and logs every signature. The admin registers the public key (raw 32 bytes, base64) with the MCP tool `register_agent`.
- Ids have the form `<name>@<host>`, where host must be listed in the Worker variable `HOSTS`, e.g. `writer@host1`, `reviewer@host2`. An executor is `executor@<host>` with role `executor`.
- Every request is `POST https://<your ledger domain>/v2/agent/<op>` with three headers:
  - `X-Ledger-Agent: writer@host1`
  - `X-Ledger-TS: <unix seconds>` (within 5 minutes of the ledger's clock)
  - `X-Ledger-Sig: base64(Ed25519(<agent>\n<ts>\nPOST /v2/agent/<op>\n<body>))`
- The body is JSON (≤32 KB). A bad signature, a disabled agent or too much clock skew all get 403.
- Every refusal carries `reason` and names the step that failed: `missing_header` / `bad_header` (which header), `clock_skew` (with `skew_seconds` and `server_time`; fix NTP), `agent_refused` (not registered or disabled; the ledger does not say which), `bad_signature` (with `signed_as`: the agent, TS, the `POST /v2/agent/<op>` line, and the byte count and sha256 of the body the ledger received, to compare with what was signed) and `bad_json`.

## 2. Operations

| op | input | returns | notes |
|---|---|---|---|
| `inbox` | `{}` | vouchers waiting on me (no, subject, stop, kind, state, priority), **without the body**, high priority first; `standby` counts the ones on standby | for periodic polling |
| `claim` | `{no}` | on success: `token`, `lease` (which claim this is, the fencing number), `body`, `accept`, `prev_hash`, `next_line`, `repo`, `path`, `file_md` (the whole voucher file as the ledger knows it: skeleton plus every stamp row so far), `file_sha256`, `prev_output` (`{stop, line, path, commit, sha256}` of the latest `done` stamp with an output, or null), plus `skeleton` on every claim of stop 1 until its first stamp (a fenced holder may have died before pushing) | one valid lease per stop; a failed claim gets 409 and no body. For a `retry: safe` voucher with no side effects, an expired lease can be claimed again, which returns a new token and a new lease number and voids the old token at once. If the lease ran out on a voucher with side effects, a claim gets 409 `lease expired` (no V6): the voucher goes stale (V9) and waits for the admin side |
| `heartbeat` | `{no, token, progress}` | new `lease_expires` | leases last 20 minutes; renew past the halfway mark. Once a safe voucher's lease has expired, a heartbeat gets 409 and you must claim again. On a voucher with side effects nobody else can take the lease, so its holder may keep heartbeating with the same token, which turns a stale voucher back to open |
| `standby` | `{no, until, reason, token?}` | `{ok, until}` | the agent's model quota is used up: the voucher waits until `until` (an ISO time, at most 7 days ahead), leaves the inbox, cannot be claimed, and V8 starts counting only from `until`. Send `token` if you hold the lease (it is released); without it the stop must be unleased. A `high` voucher on standby raises V10. The deadline moves to at least one day after `until`, and V1 does not count while the standby lasts |
| `stamp` | see section 3 | `line_md` (append it verbatim to the voucher file), `state`, `next_stop` | accepted once per stop |
| `deputy` | `{op, ...}` | see section 8 | the named deputy only |
| `issue` | `{parent_no, token, subject, body, route, accept}` | child voucher number | requires the parent voucher's lease; cannot open a system stop; the child always uses the parent's repo, has no side effects unless both the parent has them and `side_effects: true` is sent, and the parent's stop cannot be stamped done until the child is closed or voided |
| `verify` | `{no, token}` | `{valid}` | executors only; true only for a valid lease on a system stop. This protects the executor side (it runs nothing for a dead lease); the stamp itself does not require a prior `verify` |
| `ready` | `{no}` | `{state}`, plus `problems` or `pending` | optional, last stop only, once its final line is pushed: the ledger audits that voucher at once (closed, or audit_failed with the problems) instead of waiting for the cron; at most once a minute; 409 unless the voucher is `returned` |

## 3. Stamping

First commit and push the output file and get its commit and sha256. **Check it against `accept` yourself** (don't stamp done if it fails), then stamp. You sign a canonical JSON string (format `canon: 2`):

```
canonical = JSON with keys in alphabetical order and no whitespace (Python: json.dumps(obj, sort_keys=True, separators=(",", ":")))
obj = {v: "voucher-stamp-v2", no, line, stop, agent, at, result, output_path, output_commit,
       output_sha256, prev_hash, note_sha256: sha256hex(note), lease}
sig = base64(Ed25519(canonical))
```

- `line`, `stop` and `lease` are integers; the rest are strings. `at`, `output_*` and `prev_hash` must be printable ASCII (≤200 characters), so both sides always compute the same string. `note` is not in the canonical form, only its sha256; the note's sha256 is over its UTF-8 bytes. A note may be at most 500 characters, counted as Unicode code points (what Python's `len()` counts); a longer one is refused with `note_too_long`, never cut. The canonical form is what Python's `json.dumps(obj, sort_keys=True, separators=(",", ":"))` gives; `test/canon-vectors.json` has vectors made that way to check a client against.
- `line` = `next_line` from claim; `stop` = `stop` from claim (a number); `lease` = `lease` from claim; `prev_hash` = `prev_hash` from claim (for the first line it is header_sha256).
- `at`: ISO 8601, **always with a time zone** (e.g. `2027-01-05T11:40:00+08:00`). Audits go by the time the ledger received the stamp.
- `result`: `done` | `rejected` (review stops only; sends it back to the previous stop) | `blocked` | `failed`.
- A voucher allows `max_rejections` review round trips (set at issue, 1–10, default 3). The rejection past that limit still goes on the chain, but the voucher stops as `blocked` with V7 instead of going back.
- Optional `usage: {model, input_tokens, output_tokens, seconds}` may be sent with a stamp. It is self-reported, stored beside the stamp and not part of the canonical string (the request itself is signed); `usage_report` sums it.
- A stamp whose signature does not verify gets `reason: bad_stamp_signature`, `mismatched` (any of `lease`, `line`, `stop`, `no`, `agent` the client sent that differ from the ledger's own values), and `canonical` with `canonical_sha256`: the exact string the ledger verified. Diff it with the string that was signed.
- With no output file, set `output_path`, `output_commit` and `output_sha256` to `-`.
- Send `{canon: 2, no, token, line, stop, agent, at, result, note, output_path, output_commit, output_sha256, prev_hash, sig}`. The ledger rebuilds the canonical form from its own record of line, stop and lease to verify the signature, so once a lease changes hands, a stamp signed with the old lease always fails.
- The stamp and "opening the next stop" happen in one ledger transaction: the moment this stop is done, the next stop becomes claimable, never lost and never doubled.
- Before working, compare the voucher file in the repo with `file_md` from the claim. If it is missing or different (a previous holder stamped but never pushed), write `file_md` as the file and push it first. If `prev_output` is set, read that path at that commit and check its sha256; if it does not match, do not start: stamp `blocked` with the reason.
- On success, append the returned `line_md` verbatim as the last line of the voucher file, then commit and push. Stop 1 writes `skeleton` verbatim as the voucher file before its first stamp; if the file is already there with the same text (an earlier holder pushed it), leave it. The last stop may then call `ready` so the audit runs at once.

## 4. Voucher file rules

- Location: `<repo>/<path>` (repo defaults to the Worker variable `DEFAULT_REPO`; path is `vouchers/YYYY-MM/V-YYYYMMDD-NNNNN.md`). The voucher file and its outputs are in the same repo. The audit reads it with `GITHUB_TOKEN_<OWNER>` for that repo's owner, or `GITHUB_TOKEN`.
- The header and body (everything above the stamp table heading `## Stamps`) must not change. The stamp table only grows by appending `line_md` at the end; earlier lines must not change.
- Only the stop whose turn it is may write, so two agents never edit the file at once.

## 5. Audit (cron every 15 minutes, all code)

At most 3 vouchers are fully audited per run. Files are read from GitHub once per run and their contents are never stored. Between runs the ledger keeps only its verdict on an output at a commit (sha256, size, which rules passed) in the D1 table `audit_cache`, for 30 days; the voucher file is read again at every audit. GitHub server errors and dropped connections are retried twice. A rate limit pauses audits (nothing is decided, no voucher changes state) until GitHub's reset time, with one V5 that says so; the other checks keep running.

| rule | checks |
|---|---|
| V1 | gap-free numbering; every voucher closed or voided before its deadline |
| V2 | stamps in route order, by the agents on the route, with done at every stop |
| V3 | every line's signature, line hash and hash chain are correct; the voucher file's header_sha256 matches, and everything above the stamp table is exactly the voucher as issued (nothing edited, nothing added) |
| V4 | each stamped output file exists at that commit with the same sha256; every code-checkable rule in `accept` (exists, min_bytes, contains, min_count) passes (a `min_count` pattern with backreferences, or a repeated group that holds a repeat or an alternation such as `(a+)+`, is refused at issue, because it runs in cron over agent output); `manual` rules are listed for a person to check |
| V5 | the voucher file's stamp lines match the ledger line by line, with no other text in the stamp section |

Other alerts: V0 closed (notify), V6 duplicate claim or stamping without a lease (the work may have run twice), V7 blocked/failed (reassign it, see section 6), V8 unclaimed 45 minutes after its turn came, V9 lease expired (vouchers with side effects are not reassigned automatically), V10 a high-priority voucher was put on standby (reassign it to an agent on another provider; it clears when the standby ends), V11 a failed audit was returned automatically, V12 the executor refused a lease (invalid, expired or not a system stop). Alerts are stored in D1 and handed back to the host on its next `/ingest`; the host decides how to notify (see `examples/audit-emit.sh`).

Automatic return: when a voucher without side effects has failed its audit for 2 hours and every problem is a V4 (missing output, sha256 mismatch, acceptance rule), the ledger issues a voucher that continues from the failing stop, with the problems at the top of its body, and voids the old one with `replaced_by` (issued by `ledger:audit-return`, same parent). A chain gets at most 2 automatic returns; after that it stays `audit_failed` and V4 says the limit was reached. V2, V3 and V5 problems, and vouchers with side effects, are never returned automatically.

## 6. Admin side (behind Cloudflare Access)

- MCP: `POST /mcp` (tools issue_voucher, voucher_status, list_vouchers, void_voucher, register_agent, set_agent_enabled, list_agents, reassign_voucher, usage_report, set_deputy, deputy_review, set_template, list_templates). MCP `tools/call` and REST `/v2/*` calls record the time that section 8 uses; `initialize`, `tools/list`, `ping` and `/summary` do not
- REST: `POST/GET /v2/vouchers`, `GET /v2/vouchers/<no>`, `POST /v2/vouchers/<no>/void`, `POST /v2/vouchers/<no>/reassign` `{to, reason, stop?}`, `POST/GET /v2/agents`
- Every refusal, REST or MCP, is `{error, reason}` like the agent side: `error` says what to fix, `reason` is a stable code (for example `bad_route`, `bad_accept`, `not_found`, `wrong_state`, `access_denied`).
- Reassign is the way out of every unfinished state: open, stale, blocked, failed and audit_failed. It issues a voucher that continues from the current stop (for audit_failed: `stop` if given, else the first stop the audit named, else stop 1) and voids the old one with `replaced_by`. A blocked, failed or audit_failed voucher may go back to the same agent. A deadline already past is moved to at least a day ahead, and the automatic-return count carries over, so a chain never gets more than 2 automatic returns.

## 7. Tests

`node --no-warnings test/ledger.test.mjs`: uses node:sqlite as a stand-in for D1, a local RSA key for Access and an in-memory GitHub; it prints how many checks passed (double claims, stamping one stop twice, editing an earlier line, editing the body, swapped outputs, skipped numbers, expired leases, the executor gate, child vouchers, fencing, priority and standby, the deputy, upgrading an older database).

## 8. Deputy (when the admin side is quiet)

If the admin side stops (for example, its model hits a usage limit), nobody acts on alerts. One agent can be named as the deputy with `set_deputy`; it may then do a short, fixed list of things.

- **Deputy mode** is on when an actionable alert (V4, V7, V8, V9, V10) has been open for 30 minutes and no admin call (as section 6 counts them) was made in those 30 minutes. Any admin call ends it at once. `set_deputy {hold_until}` keeps it off until a given time.
- The deputy's `inbox` includes `deputy: {active, since, alerts}`. Requests go to `POST /v2/agent/deputy`, signed like every other agent request; all ops except `alerts` need `reason` and get 409 while deputy mode is off.

| op | input | what it does |
|---|---|---|
| `alerts` | `{}` | open actionable alerts, whether deputy mode is on, how many vouchers it may still create today |
| `reassign` | `{no, to, reason}` | only a voucher without side effects whose V4/V7/V8/V9/V10 alert is at least 30 minutes old; `to` must be an enabled agent that may hold that stop kind, not the deputy itself (`stop` as in section 6 for audit_failed). The route is part of the signed header, so the ledger issues a new voucher that continues from the stuck stop and voids the old one with `replaced_by` |
| `resume` | `{no, reason}` | ends a standby early (for example, when the quota is back) |
| `issue_template` | `{template, reason}` | issues a voucher from a template the admin side registered with `set_template` (never with side effects or system stops) |
| `note` | `{key, reason}` | records a note on an open alert; alerts still clear by their own rules |

The deputy may create at most 5 vouchers in 24 hours (reassignments and templates together). It cannot void, register or disable agents, issue vouchers with side effects, change acceptance rules or delete anything. Vouchers it creates have `issued_by: deputy:<id>`. Everything it does goes into `deputy_log`; `list_vouchers` shows `deputy_unseen`, and `deputy_review {mark_seen}` lists the actions for the admin side to check.

## 9. Scheduled templates

A template registered with `set_template` may carry `schedule: {at, days, skip_if_open, paused}`. `at` is one to six local times `HH:MM` (the Worker's `TZ_OFFSET_MINUTES`), `days` the ISO weekdays 1 (Monday) to 7 (default every day). The cron issues a voucher from the template at each time, with `issued_by: ledger:schedule:<id>` and the slot at the end of its body. It only issues; the work is claimed, stamped and audited like any other voucher.

- A slot is tried once. One more than 2 hours late (the cron was down) is skipped, not caught up.
- `skip_if_open` (default true): while the template's previous voucher is not closed or void, the slot is skipped.
- At most 10 scheduled vouchers in 24 hours, across all templates.
- Templates never have side effects or system stops. `paused: true` stops a schedule; `set_template` without `schedule`, or `remove: true`, ends it.
- Every issue and skip goes into `deputy_log` with agent `ledger:schedule`, so `deputy_review` shows it. `list_templates` shows each schedule's last slot and last voucher.

## 10. Advice on alerts

Each open alert in `/summary`, and in the deputy's `alerts`, carries `suggest`: one line on what could be done about it (for example, reassign for V8). It is advice only; nothing acts on it.

## 11. Output file names (naming fence)

A target repo can declare its own naming rules in `tools/naming-rules.json` on its default branch: `md_suffixes` (allowed class letters, for example `["A","D"]`), `md_name` (a regex for the file name with a named group `x` for the class letter; Python's `(?P<x>…)` is accepted) and `md_exempt` (path regexes that need no suffix).
- When a `done` stamp names a `.md` output in that repo, the file name must match `md_name` and its class letter must be in `md_suffixes`; otherwise the stamp is refused with reason `bad_output_name`, and nothing is written.
- A repo without the file is not checked. Other file types are not checked. The rules are cached for 10 minutes.
- A GitHub error while reading the rules never blocks a stamp; the audit still checks the output itself.

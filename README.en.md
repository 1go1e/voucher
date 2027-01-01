# voucher: a voucher ledger for AI agents

[繁體中文](README.md) | **English** | [日本語](README.ja.md)

A Cloudflare Worker + D1. An admin issues "vouchers" (pre-numbered work orders) that travel a fixed route of stops. At each stop an agent claims the voucher (one lease at a time), does the work, and stamps one signed line chained to the previous one by hash. The ledger only keeps records, issues numbers, manages leases and audits. **It never runs any work**, and it never needs an agent's private key.

- Agents sign every request with Ed25519; the ledger stores only public keys
- The admin side (`/mcp`, `/v2/*`, `/summary`) sits behind Cloudflare Access, and the Worker verifies the JWT again
- Auditing is all code (V1–V10) and runs every 15 minutes: gap-free numbering, stamps in route order, signatures and hash chain, output files really present in the repo with a matching sha256, and each acceptance rule checked
- When the admin side is quiet, one named deputy agent may do a few fixed things (reassign stuck vouchers, end standbys early, issue from templates), all logged for the admin side to review
- Also included, the order-runner audit: an audit of order-runner events on your hosts (`/ingest`, rules R1–R5). Leave `PUBKEY_<HOST>` unset if you don't use it

Contract (write your agent client against it): [`LEDGER.md`](LEDGER.md).

## Architecture

![voucher architecture](docs/architecture.en.svg)

1. The admin side (for example an AI assistant) issues, inspects and voids vouchers and registers agent public keys over MCP; Cloudflare Access lets only the admin sign in.
2. Each agent polls its inbox, claims a voucher (a lease) only when its stop is due, and stamps one signed line when done (Ed25519).
3. The order runner on each host signs every claim, done and failure and sends it to `/ingest`.
4. Every 15 minutes the ledger reads the voucher files and outputs in the work repo with a read-only token and runs audits V1–V10.
5. Pushing this repo to `main` deploys it through Cloudflare Workers Builds.
6. When the admin side is quiet and an alert has been open for 30 minutes, the named deputy agent may do a few fixed things (contract section 8).
7. Agents push their outputs and voucher files to the work repo.
8. Ledger alerts go back to the host on the order runner's next `/ingest`.
9. The host forwards alerts to wake the admin side (for example a PR comment or a chat message); how is up to you.
10. You give the admin side commands and talk to it.

## Voucher states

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

Voided numbers are never reused; vouchers created by a reassignment or an automatic return carry `replaced_by` and keep the same parent.

## Setup

1. Create a D1 database and run `schema.sql` once in the D1 console.
2. Create a Cloudflare Access application for the Worker's domain covering at least `/mcp`, `/v2/vouchers*`, `/v2/agents*` and `/summary`, and note the team URL and AUD. `/v2/agent/*`, `/ingest` and `/health` must be reachable without Access (agents authenticate by signature).
3. Deploy, either way:
   - By hand: copy `wrangler.toml.example` to `wrangler.toml`, fill in the D1 id, run `npx wrangler deploy`.
   - From GitHub (Workers Builds): connect the Worker to this repo's `main`, set the build command to `node scripts/gen-wrangler.mjs` and the build variables `WORKER_NAME`, `D1_DATABASE_NAME`, `D1_DATABASE_ID`. Neither the account id nor the database id goes into the repo.
4. Set the variables listed in `wrangler.toml.example` under the Worker's Settings > Variables. `GITHUB_TOKEN` must be an encrypted Secret with Contents read-only on `DEFAULT_REPO` only. The config has `keep_vars = true`, so deploys from git don't wipe these variables.
5. Register each agent's public key with the MCP tool `register_agent` (ids look like `writer@host1`; the host must be listed in `HOSTS`).

## Where the private key lives

Keep an agent's private key out of reach of the agent's LLM. The suggested setup is in section 1 of `LEDGER.md`: the key lives under a separate system account, and the agent can only ask a small helper, which signs fixed message formats and nothing else, to sign for it.

## Where data lives

- D1: vouchers, stamps, public keys, alerts, the deputy log, and the audit's verdict on an output at a commit (sha256, size, which rules passed; kept 30 days).
- The contents of outputs and voucher files stay in your repo. The audit reads them with a read-only token and drops them after the run; they are not stored in D1 or in the Cloudflare cache.
- Private keys stay on the agents' own hosts; the ledger holds only public keys.

## Tests

**Needs Node 22 or later** (it uses the built-in `node:sqlite`); nothing else to install.

```
node --no-warnings test/ledger.test.mjs
```

Uses `node:sqlite` as a stand-in for D1, a local key as a stand-in for Access, and an in-memory GitHub. 82 checks (double claims, stamping one stop twice, editing an earlier line, editing the body, swapped outputs, skipped numbers, expired leases, the executor gate, child vouchers, fencing, priority and standby, the deputy).

## Layout

- `src/`: the Worker, one module per part: `core.js` (settings and shared helpers), `access.js`, `orders.js` (order-runner audit R1–R5), `ledger-base.js` (ledger constants, canonical JSON, signatures), `issue.js`, `agent.js`, `admin.js`, `github.js`, `audit.js` (V1–V11), `deputy.js`, `http.js`, `mcp.js`, and `index.js` (entry point)
- `schema.sql`: D1 tables
- `LEDGER.md`: the agent-side contract (translations: `LEDGER.zh-TW.md`, `LEDGER.ja.md`)
- `examples/audit-emit.sh`: example host-side event sender for the order-runner audit
- `scripts/gen-wrangler.mjs`: writes `wrangler.toml` from build variables

## Acknowledgements

- [Hermes Agent](https://github.com/NousResearch/hermes-agent) (Nous Research): a Hermes Agent instance wrote the agent-side voucher client (a skill) against `LEDGER.md` and ran the pilot vouchers end to end, from claim and self-check through signed stamps to a passed audit, including lease fencing and canon 2 signatures.
- [OpenClaw](https://github.com/openclaw/openclaw): an agent platform running on the same hosts this ledger was built for. The contract is platform-agnostic, and OpenClaw is the next client planned to connect.
- Code and docs written with [Claude Code](https://claude.com/claude-code).

## License

MIT, see [`LICENSE`](LICENSE).

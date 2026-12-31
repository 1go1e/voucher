# Voucher ledger contract (API v2)

**English** | [繁體中文](LEDGER.zh-TW.md) | [日本語](LEDGER.ja.md)

Follow this when an agent writes its own `voucher` client. The ledger only keeps records, issues numbers, manages leases and audits. It never runs any work.

## 1. Identity and signatures

- Each agent has its own Ed25519 key. The private key stays on the agent's own host, **and the agent's LLM cannot reach it**: the key lives under a separate system account, `voucher-signer` (`/var/lib/voucher-signer/keys/<name>.pem`, directory 700, file 600). The agent's code can only ask a fixed signing helper, `sudo -n -u voucher-signer /usr/local/lib/voucher-signer/sign <req|stamp>`, to sign for it; the helper signs only the two message formats in this contract and logs every signature. The admin registers the public key (raw 32 bytes, base64) with the MCP tool `register_agent`.
- Ids have the form `<name>@<host>`, where host must be listed in the Worker variable `HOSTS`, e.g. `writer@host1`, `reviewer@host2`. An executor is `executor@<host>` with role `executor`.
- Every request is `POST https://<your ledger domain>/v2/agent/<op>` with three headers:
  - `X-Ledger-Agent: writer@host1`
  - `X-Ledger-TS: <unix seconds>` (within 5 minutes of the ledger's clock)
  - `X-Ledger-Sig: base64(Ed25519(<agent>\n<ts>\nPOST /v2/agent/<op>\n<body>))`
- The body is JSON (≤32 KB). A bad signature, a disabled agent or too much clock skew all get 403.

## 2. Operations

| op | input | returns | notes |
|---|---|---|---|
| `inbox` | `{}` | vouchers waiting on me (no, subject, stop, kind, state, priority), **without the body**, high priority first; `standby` counts the ones on standby | for periodic polling |
| `claim` | `{no}` | on success: `token`, `lease` (which claim this is, the fencing number), `body`, `accept`, `prev_hash`, `next_line`, `repo`, `path`, plus `skeleton` at the first stop | one valid lease per stop; a failed claim gets 409 and no body. For a `retry: safe` voucher with no side effects, an expired lease can be claimed again, which returns a new token and a new lease number and voids the old token at once |
| `heartbeat` | `{no, token, progress}` | new `lease_expires` | leases last 20 minutes; renew past the halfway mark. Once a safe voucher's lease has expired, a heartbeat gets 409 and you must claim again |
| `standby` | `{no, until, reason, token?}` | `{ok, until}` | the agent's model quota is used up: the voucher waits until `until` (an ISO time, at most 7 days ahead), leaves the inbox, cannot be claimed, and V8 starts counting only from `until`. Send `token` if you hold the lease (it is released); without it the stop must be unleased. A `high` voucher on standby raises V10 |
| `stamp` | see section 3 | `line_md` (append it verbatim to the voucher file), `state`, `next_stop` | accepted once per stop |
| `issue` | `{parent_no, token, subject, body, route, accept}` | child voucher number | requires the parent voucher's lease; cannot open a system stop; the parent's stop cannot be stamped done until the child is closed or voided |
| `verify` | `{no, token}` | `{valid}` | executors only; true only for a valid lease on a system stop |

## 3. Stamping

First commit and push the output file and get its commit and sha256. **Check it against `accept` yourself** (don't stamp done if it fails), then stamp. You sign a canonical JSON string (format `canon: 2`):

```
canonical = JSON with keys in alphabetical order and no whitespace (Python: json.dumps(obj, sort_keys=True, separators=(",", ":")))
obj = {v: "voucher-stamp-v2", no, line, stop, agent, at, result, output_path, output_commit,
       output_sha256, prev_hash, note_sha256: sha256hex(note), lease}
sig = base64(Ed25519(canonical))
```

- `line`, `stop` and `lease` are integers; the rest are strings. `at`, `output_*` and `prev_hash` must be printable ASCII (≤200 characters), so both sides always compute the same string. `note` is not in the canonical form, only its sha256; the ledger keeps only the first 500 characters of the note, so a longer note fails the signature check.
- `line` = `next_line` from claim; `stop` = `stop` from claim (a number); `lease` = `lease` from claim; `prev_hash` = `prev_hash` from claim (for the first line it is header_sha256).
- `at`: ISO 8601, **always with a time zone** (e.g. `2027-01-05T11:40:00+08:00`). Audits go by the time the ledger received the stamp.
- `result`: `done` | `rejected` (review stops only; sends it back to the previous stop) | `blocked` | `failed`.
- With no output file, set `output_path`, `output_commit` and `output_sha256` to `-`.
- Send `{canon: 2, no, token, line, stop, agent, at, result, note, output_path, output_commit, output_sha256, prev_hash, sig}`. The ledger rebuilds the canonical form from its own record of line, stop and lease to verify the signature, so once a lease changes hands, a stamp signed with the old lease always fails.
- The stamp and "opening the next stop" happen in one ledger transaction: the moment this stop is done, the next stop becomes claimable, never lost and never doubled.
- On success, append the returned `line_md` verbatim as the last line of the voucher file, then commit and push. On its first claim, the first stop writes `skeleton` verbatim as the voucher file.

## 4. Voucher file rules

- Location: `<repo>/<path>` (repo defaults to the Worker variable `DEFAULT_REPO`; path is `vouchers/YYYY-MM/V-YYYYMMDD-NNNNN.md`).
- The header and body (everything above the stamp table heading `## Stamps`) must not change. The stamp table only grows by appending `line_md` at the end; earlier lines must not change.
- Only the stop whose turn it is may write, so two agents never edit the file at once.

## 5. Audit (cron every 15 minutes, all code)

| rule | checks |
|---|---|
| V1 | gap-free numbering; every voucher closed or voided before its deadline |
| V2 | stamps in route order, by the agents on the route, with done at every stop |
| V3 | every line's signature, line hash and hash chain are correct; the voucher file's header_sha256, header and body match the ledger |
| V4 | each stamped output file exists at that commit with the same sha256; every code-checkable rule in `accept` (exists, min_bytes, contains, min_count) passes; `manual` rules are listed for a person to check |
| V5 | the voucher file's stamp lines match the ledger line by line |

Other alerts: V0 closed (notify), V6 duplicate claim or stamping without a lease, V7 blocked/failed, V8 unclaimed 45 minutes after its turn came, V9 lease expired (vouchers with side effects are not reassigned automatically), V10 a high-priority voucher was put on standby (reassign it to an agent on another provider; it clears when the standby ends). Alerts are stored in D1 and handed back to the host on its next `/ingest`; the host decides how to notify (see `examples/audit-emit.sh`).

## 6. Admin side (behind Cloudflare Access)

- MCP: `POST /mcp` (tools issue_voucher, voucher_status, list_vouchers, void_voucher, register_agent, set_agent_enabled, list_agents)
- REST: `POST/GET /v2/vouchers`, `GET /v2/vouchers/<no>`, `POST /v2/vouchers/<no>/void`, `POST/GET /v2/agents`

## 7. Tests

`node --no-warnings test/ledger.test.mjs`: uses node:sqlite as a stand-in for D1, a local RSA key for Access and an in-memory GitHub; 44 checks (double claims, stamping one stop twice, editing an earlier line, editing the body, swapped outputs, skipped numbers, expired leases, the executor gate, child vouchers, fencing, priority and standby, upgrading an older database).

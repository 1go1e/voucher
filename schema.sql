-- voucher D1 schema: run once in the D1 console on an empty database.

-- Order-runner audit: host events and alerts
CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,            -- sha256(vm|kind|order_id|at|source)
  vm TEXT NOT NULL,
  kind TEXT NOT NULL,             -- tick opened ack done failed skip deferred paused
  order_id TEXT,
  at TEXT NOT NULL,               -- ISO 8601 with offset, as sent by the VM
  at_ms INTEGER NOT NULL,         -- parsed epoch ms (for range queries)
  received_ms INTEGER NOT NULL,
  source TEXT,                    -- repo | mcp | local | timer
  open_no INTEGER,
  paused INTEGER,                 -- tick only: 1 if pause file present
  detail TEXT                     -- small JSON
);
CREATE INDEX IF NOT EXISTS ev_order ON events(order_id, vm, kind, at_ms);
CREATE INDEX IF NOT EXISTS ev_vm_kind_at ON events(vm, kind, at_ms);
CREATE INDEX IF NOT EXISTS ev_at ON events(at_ms);

CREATE TABLE IF NOT EXISTS alerts (
  key TEXT PRIMARY KEY,           -- rule:vm:order_id
  rule TEXT NOT NULL,
  vm TEXT,
  order_id TEXT,
  message TEXT NOT NULL,
  first_ms INTEGER NOT NULL,
  last_ms INTEGER NOT NULL,       -- last time the condition was seen
  count INTEGER NOT NULL DEFAULT 1,
  resolved_ms INTEGER,
  delivered_to TEXT,              -- vm that took it for forwarding
  delivered_ms INTEGER
);
CREATE INDEX IF NOT EXISTS al_open ON alerts(resolved_ms, delivered_ms);

-- Voucher ledger: vouchers, stamps, agents
CREATE TABLE IF NOT EXISTS ledger_seq (
  k TEXT PRIMARY KEY,             -- 'voucher'
  n INTEGER NOT NULL
);
INSERT OR IGNORE INTO ledger_seq (k, n) VALUES ('voucher', 0);

CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,            -- name@host, e.g. writer@host1; executor@host1 for the executor gate
  vm TEXT NOT NULL,
  role TEXT NOT NULL,             -- agent | executor
  pubkey TEXT NOT NULL,           -- raw Ed25519 public key, base64
  kinds TEXT NOT NULL DEFAULT 'agent,note',   -- stop kinds this agent may hold: agent,note,review,system
  enabled INTEGER NOT NULL DEFAULT 1,
  created_ms INTEGER NOT NULL,
  last_seen_ms INTEGER
);

CREATE TABLE IF NOT EXISTS vouchers (
  no TEXT PRIMARY KEY,            -- V-YYYYMMDD-NNNNN (issue date in TZ_OFFSET_MINUTES + global sequence)
  seq INTEGER NOT NULL UNIQUE,    -- global, gap-free
  issued_ms INTEGER NOT NULL,
  issued_by TEXT NOT NULL,        -- claude (Access email) or agent id for child vouchers
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  route TEXT NOT NULL,            -- JSON [{stop, agent, kind}]
  accept TEXT NOT NULL,           -- JSON {"<stop>": [rule...]}
  side_effects INTEGER NOT NULL DEFAULT 1,
  retry TEXT NOT NULL DEFAULT 'never',        -- never | safe
  notify INTEGER NOT NULL DEFAULT 0,
  priority TEXT NOT NULL DEFAULT 'normal',  -- high | normal | low (inbox order)
  deadline_ms INTEGER,
  repo TEXT NOT NULL,             -- owner/name where the voucher file lives
  path TEXT NOT NULL,             -- vouchers/YYYY-MM/<no>.md
  header_sha256 TEXT NOT NULL,
  skeleton TEXT NOT NULL,         -- the exact initial file content
  parent_no TEXT,
  parent_stop INTEGER,
  state TEXT NOT NULL,            -- open | stale | blocked | failed | returned | closed | audit_failed | void
  cur_stop INTEGER NOT NULL DEFAULT 1,
  due_ms INTEGER NOT NULL,        -- when the current stop became due
  lease_token TEXT,
  lease_agent TEXT,
  lease_expires_ms INTEGER,
  standby_until_ms INTEGER,       -- quota used up: not due until this time
  standby_reason TEXT,
  max_rejections INTEGER NOT NULL DEFAULT 3, -- review round trips before the voucher stops as blocked (V7)
  audit_returns INTEGER NOT NULL DEFAULT 0,  -- automatic returns after a failed audit, carried along the chain
  failed_ms INTEGER,              -- when the voucher first failed its audit
  claims INTEGER NOT NULL DEFAULT 0,
  rejections INTEGER NOT NULL DEFAULT 0,
  last_line INTEGER NOT NULL DEFAULT 0,
  last_hash TEXT NOT NULL,        -- line_hash of the last stamp (header_sha256 before any stamp)
  closed_ms INTEGER,
  audit TEXT                      -- JSON result of the last audit
);
CREATE INDEX IF NOT EXISTS vo_state ON vouchers(state, cur_stop);
CREATE INDEX IF NOT EXISTS vo_parent ON vouchers(parent_no, parent_stop);

CREATE TABLE IF NOT EXISTS stamps (
  no TEXT NOT NULL,
  line INTEGER NOT NULL,          -- 1..n within the voucher
  stop INTEGER NOT NULL,
  agent TEXT NOT NULL,
  at TEXT NOT NULL,               -- ISO 8601 with offset, as the agent wrote it
  received_ms INTEGER NOT NULL,   -- ledger time; audits use this one
  result TEXT NOT NULL,           -- done | rejected | blocked | failed (voiding is an admin action, not a stamp)
  note TEXT NOT NULL,
  output_path TEXT NOT NULL,
  output_commit TEXT NOT NULL,
  output_sha256 TEXT NOT NULL,
  prev_hash TEXT NOT NULL,
  line_hash TEXT NOT NULL,
  sig TEXT NOT NULL,
  line_md TEXT NOT NULL,          -- the exact table row the agent appends to the file
  canon INTEGER NOT NULL DEFAULT 2, -- stamp format: 2 = canonical JSON bound to the lease (LEDGER.md section 3)
  lease INTEGER,                  -- claim number the stamp was made under
  usage TEXT,                     -- optional self-reported {model, input_tokens, output_tokens, seconds}; not signed in the stamp string
  PRIMARY KEY (no, line)
);

-- Deputy (v2.3): one agent may act while the admin side is quiet (LEDGER.md section 8)
CREATE TABLE IF NOT EXISTS ledger_conf (k TEXT PRIMARY KEY, v TEXT);   -- last_admin_ms, deputy_agent, deputy_hold_until_ms
CREATE TABLE IF NOT EXISTS deputy_templates (id TEXT PRIMARY KEY, spec TEXT NOT NULL, created_ms INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS deputy_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at_ms INTEGER NOT NULL,
  agent TEXT NOT NULL,
  op TEXT NOT NULL,               -- note | resume | reassign | issue_template; agent ledger:schedule: issue | skip
  no TEXT,
  detail TEXT,                    -- small JSON
  seen_ms INTEGER                 -- set when the admin side reviewed it
);

-- Audit verdict cache (v2.6): for an output at a commit, the sha256, size and rule results; never the file itself.
-- Rows older than 30 days are deleted by the cron.
CREATE TABLE IF NOT EXISTS audit_cache (
  key TEXT PRIMARY KEY,           -- repo|path|commit|sha256(rules)
  sha256 TEXT NOT NULL,
  size INTEGER NOT NULL,
  fails TEXT NOT NULL,            -- JSON list of failed rules
  manual TEXT NOT NULL,           -- JSON list of rules a person checks
  at_ms INTEGER NOT NULL
);

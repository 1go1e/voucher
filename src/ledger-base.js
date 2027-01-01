import { DAY, HOUR, MIN, TZ_MS, TZ_SUFFIX, b64ToBytes } from './core.js';

// ================================================================ voucher ledger
// A voucher is a pre-numbered order that travels a fixed route of stops (agents). Each stop
// claims it (one lease at a time), does the work and stamps one signed, hash-chained line.
// Notifications never carry the body: only a successful claim returns it.
// Audit (V1–V5) runs in cron, in code, against D1 and the voucher file in the repo.

export const VOUCHER_RE = /^V-[0-9]{8}-[0-9]{5}$/;
export const STOP_KINDS = new Set(['agent', 'note', 'review', 'system']);
export const RESULTS = new Set(['done', 'rejected', 'blocked', 'failed']);
export const PRIORITIES = ['high', 'normal', 'low']; // inbox order
export const MAX_STANDBY_MS = 7 * DAY;
export const MAX_AUDIT_RETURNS = 2;            // automatic returns after a failed audit, per chain
export const AUDIT_RETURN_AFTER_MS = 2 * HOUR; // give a late push this long before returning

// Deputy (v2.3): tables added after the first release; CREATE IF NOT EXISTS is safe on any ledger.
export const DEPUTY_TABLES = [
  'CREATE TABLE IF NOT EXISTS ledger_conf (k TEXT PRIMARY KEY, v TEXT)',
  'CREATE TABLE IF NOT EXISTS deputy_templates (id TEXT PRIMARY KEY, spec TEXT NOT NULL, created_ms INTEGER NOT NULL)',
  `CREATE TABLE IF NOT EXISTS deputy_log (id INTEGER PRIMARY KEY AUTOINCREMENT, at_ms INTEGER NOT NULL, agent TEXT NOT NULL,
     op TEXT NOT NULL, no TEXT, detail TEXT, seen_ms INTEGER)`,
];
export const DEPUTY_AFTER_MS = 30 * MIN;         // an actionable alert open this long with no admin call -> deputy mode
export const DEPUTY_DAILY = 5;                   // vouchers a deputy may create per 24 hours (reissues + templates)
export const DEPUTY_RULES = ['V4', 'V7', 'V8', 'V9', 'V10'];
export const REASSIGN_RULES = ['V8', 'V9', 'V10'];
// States a reassignment may start from. A voucher stopped for the admin side (blocked, failed,
// audit_failed) is not a dead end: the route is signed, so continuing it means a new voucher anyway.
export const REASSIGNABLE_STATES = ['open', 'stale', 'blocked', 'failed', 'audit_failed'];
export const TEMPLATE_RE = /^[a-z][a-z0-9-]{1,40}$/;

// Columns added after the first release. D1 has no "ADD COLUMN IF NOT EXISTS", so try once per isolate
// and ignore "duplicate column" (a fresh schema.sql already has them).
export const schemaChecked = new WeakSet();
export async function upgradeSchema(env) {
  if (!env.DB || schemaChecked.has(env.DB)) return;
  const add = [['vouchers', "priority TEXT NOT NULL DEFAULT 'normal'"], ['vouchers', 'standby_until_ms INTEGER'], ['vouchers', 'standby_reason TEXT'],
    ['vouchers', 'max_rejections INTEGER NOT NULL DEFAULT 3'], ['vouchers', 'audit_returns INTEGER NOT NULL DEFAULT 0'], ['vouchers', 'failed_ms INTEGER'],
    ['stamps', 'usage TEXT']];
  for (const [table, col] of add) {
    try { await env.DB.prepare(`ALTER TABLE ${table} ADD COLUMN ${col}`).run(); }
    catch (e) { if (!/duplicate column|no such table/i.test(String(e && e.message))) throw e; }
  }
  for (const sql of DEPUTY_TABLES) await env.DB.prepare(sql).run();
  schemaChecked.add(env.DB);
}
export const RULE_TYPES = new Set(['exists', 'min_bytes', 'contains', 'min_count', 'manual']);
export const LEASE_MS = 20 * MIN;
export const MAX_LEASE_MS = 3 * HOUR;
export const UNCLAIMED_ALERT_MS = 45 * MIN;
export const MAX_VOUCHER_BODY = 20 * 1024;
export const LEDGER_SKEW_MS = 5 * MIN;

export const nowIso = (ms) => new Date(ms).toISOString();
export const localDate = (ms) => new Date(ms + TZ_MS).toISOString().slice(0, 10).replace(/-/g, '');
export const localIso = (ms) => new Date(ms + TZ_MS).toISOString().slice(0, 19) + TZ_SUFFIX;
export const STAMP_HEADING = '## Stamps';
export const beforeStamps = (t) => t.split(STAMP_HEADING)[0];
export const mdCell = (s) => String(s ?? '').replace(/[\r\n]+/g, ' ').replace(/\|/g, '\\|').slice(0, 300);

export function randomToken() {
  const b = new Uint8Array(24);
  crypto.getRandomValues(b);
  return btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// Stable JSON: keys sorted, so header hashes are reproducible anywhere.
export function stable(v) {
  if (Array.isArray(v)) return '[' + v.map(stable).join(',') + ']';
  if (v && typeof v === 'object') return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + stable(v[k])).join(',') + '}';
  return JSON.stringify(v);
}

// The exact string each stamp signs and hashes; agents must build the same string (LEDGER.md section 3).
// Canonical JSON: keys sorted, no whitespace, ASCII-only values (so it equals JCS), bound to the lease number.
export function stampCanonical(s) {
  return JSON.stringify({
    agent: s.agent, at: s.at, lease: Number(s.lease), line: Number(s.line), no: s.no, note_sha256: s.note_sha256,
    output_commit: s.output_commit, output_path: s.output_path, output_sha256: s.output_sha256, prev_hash: s.prev_hash,
    result: s.result, stop: Number(s.stop), v: 'voucher-stamp-v2',
  });
}
export const ASCII_RE = /^[\x20-\x7e]*$/;
// fencing: a lease that ran out on a retry-safe, side-effect-free voucher is dead at once (no waiting for the cron)
export const leaseDead = (v, now) => !!v.lease_expires_ms && v.lease_expires_ms < now && v.retry === 'safe' && !v.side_effects;

export async function verifyEd25519(pubB64, msg, sigB64) {
  try {
    const key = await crypto.subtle.importKey('raw', b64ToBytes(pubB64), { name: 'Ed25519' }, false, ['verify']);
    return await crypto.subtle.verify({ name: 'Ed25519' }, key, b64ToBytes(sigB64), new TextEncoder().encode(msg));
  } catch { return false; }
}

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
  // the audit's verdict on an output at a commit (never the file itself), so re-audits need not re-read it
  `CREATE TABLE IF NOT EXISTS audit_cache (key TEXT PRIMARY KEY, sha256 TEXT NOT NULL, size INTEGER NOT NULL,
     fails TEXT NOT NULL, manual TEXT NOT NULL, at_ms INTEGER NOT NULL)`,
];
export const AUDIT_CACHE_DAYS = 30;
export const DEPUTY_AFTER_MS = 30 * MIN;         // an actionable alert open this long with no admin call -> deputy mode
export const SCHEDULE_DAILY = 10;                // vouchers the ledger may issue from scheduled templates per 24 hours
export const SCHEDULE_LATE_MS = 2 * HOUR;        // a slot later than this (cron down) is skipped, not caught up
export const DEPUTY_DAILY = 5;                   // vouchers a deputy may create per 24 hours (reissues + templates)
export const DEPUTY_RULES = ['V4', 'V7', 'V8', 'V9', 'V10'];
export const REASSIGN_RULES = ['V4', 'V7', 'V8', 'V9', 'V10'];
// states a voucher can be reassigned from: every state that is not finished has a way out
export const REASSIGNABLE = ['open', 'stale', 'blocked', 'failed', 'audit_failed'];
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

// min_count patterns run in cron over agent output, and agents may write accept rules on child vouchers, so a
// pattern that can backtrack exponentially is refused: no backreferences, and no quantified group that holds
// a quantifier or an alternation, e.g. (a+)+, (\w*)*, (a|ab)*. Returns the reason, or '' when it is safe.
export function unsafePattern(p) {
  p = String(p);
  if (/\\[1-9]|\\k</.test(p)) return 'backreferences are not allowed';
  const stack = [];
  const isQuant = (i) => p[i] === '*' || p[i] === '+' || p[i] === '?' || (p[i] === '{' && /^\{[0-9]+(,[0-9]*)?\}/.test(p.slice(i)));
  for (let i = 0; i < p.length; i++) {
    const c = p[i];
    if (c === '\\') { i++; continue; }
    if (c === '[') { i++; if (p[i] === '^') i++; if (p[i] === ']') i++; while (i < p.length && p[i] !== ']') { if (p[i] === '\\') i++; i++; } continue; }
    if (c === '(') { stack.push({ quant: false, alt: false }); if (p[i + 1] === '?') i++; continue; }
    if (c === '|') { if (stack.length) stack[stack.length - 1].alt = true; continue; }
    if (c === ')') {
      const g = stack.pop() || { quant: false, alt: false };
      if (isQuant(i + 1) && (g.quant || g.alt)) return 'a repeated group holds a repeat or an alternation (catastrophic backtracking)';
      if (stack.length && (g.quant || isQuant(i + 1))) stack[stack.length - 1].quant = true;
      continue;
    }
    if (isQuant(i) && stack.length) stack[stack.length - 1].quant = true;
  }
  return '';
}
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

// One line per open alert on what the admin side (or the deputy) could do about it. Advice only: nothing acts on it.
export const SUGGEST = {
  V0: 'nothing to do: closed and audited (notify)',
  V1: 'check the deadline or the numbering; extend, void or finish the voucher',
  V4: 'read the audit problems; reassign from the named stop, or void',
  V5: 'wait: the audit is pending (file not pushed yet, no token or GitHub paused)',
  V6: 'check whether the work ran twice; the later stamp was refused',
  V7: 'read the note; reassign (same or another agent) or void',
  V8: 'nobody claimed it; check the agent is running, or reassign',
  V9: 'lease expired: with side effects check what was done before reassigning (admin only); otherwise reassign',
  V10: 'high priority on standby: reassign to an agent on another provider',
  V11: 'returned automatically after a failed audit; watch the new voucher',
  V12: 'the executor refused: check the lease and the stop kind',
  R1: 'an order ran again after it was done: check whether that was meant',
  R2: 'an order is looping or failing repeatedly: stop it and read its reports',
  R3: 'an order was acknowledged but never finished: check the host',
  R4: 'the order-runner stopped reporting: check the host',
  R5: 'the order-runner has been paused for 2 hours: check memory on the host',
};
export const suggestFor = (rule) => SUGGEST[rule] || null;

// voucher — a Cloudflare Worker + D1 ledger for agents on your own hosts.
// Voucher ledger: /v2/agent/* (agents, Ed25519), /v2/* and /mcp (admin, Cloudflare Access), audit V1–V12,
//     and a deputy agent that may do a few fixed things while the admin side is quiet.
// Order-runner audit: hosts POST signed events to /ingest (Ed25519; only public keys live here, no shared
//     secret); cron applies rules R1–R5 and stores alerts, which are handed back to the host on its next ingest.
// Read:  GET /summary behind Cloudflare Access (JWT verified again here).
// All deployment-specific values come from env (see wrangler.toml.example); nothing is hard-coded.

// Set from env at the start of every request / cron run (see configure()).
export let VMS = [];
export let AGENT_RE = /^$/;
export let DEFAULT_REPO = '';
export let TZ_MS = 0, TZ_SUFFIX = 'Z';
export let LEDGER_NAME = 'voucher';
export function configure(env) {
  VMS = String(env.HOSTS || '').split(',').map((h) => h.trim().toLowerCase()).filter((h) => /^[a-z][a-z0-9-]{0,30}$/.test(h));
  AGENT_RE = VMS.length ? new RegExp(`^[a-z][a-z0-9-]{1,30}@(${VMS.join('|')})$`) : /^$/;
  DEFAULT_REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(env.DEFAULT_REPO || '') ? env.DEFAULT_REPO : '';
  const m = Number(env.TZ_OFFSET_MINUTES || 0);
  const mins = Number.isFinite(m) && Math.abs(m) <= 14 * 60 ? Math.trunc(m) : 0;
  TZ_MS = mins * 60 * 1000;
  const a = Math.abs(mins);
  TZ_SUFFIX = mins === 0 ? 'Z' : `${mins < 0 ? '-' : '+'}${String(Math.floor(a / 60)).padStart(2, '0')}:${String(a % 60).padStart(2, '0')}`;
  LEDGER_NAME = String(env.LEDGER_NAME || 'voucher').slice(0, 60);
}
export const KINDS = new Set(['tick', 'opened', 'ack', 'done', 'failed', 'skip', 'deferred', 'paused']);
export const ORDER_RE = /^ORD-[0-9]{8}-[0-9]{4}-[a-z0-9-]+$/;
export const SOURCES = new Set(['repo', 'mcp', 'local', 'timer', 'interactive']);
export const MAX_BODY = 32 * 1024;
export const MAX_EVENTS = 50;
export const SKEW_MS = 5 * 60 * 1000;
export const MIN = 60 * 1000, HOUR = 60 * MIN, DAY = 24 * HOUR;

export const json = (o, status = 200) =>
  new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });

export function b64ToBytes(b64) {
  const s = atob(b64.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(b64.length / 4) * 4, '='));
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

export async function sha256hex(text) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function verifyVm(env, vm, ts, sigB64, body) {
  const pub = env[`PUBKEY_${vm.toUpperCase().replace(/-/g, '_')}`];
  if (!pub) return false;
  let key;
  try {
    key = await crypto.subtle.importKey('raw', b64ToBytes(pub), { name: 'Ed25519' }, false, ['verify']);
  } catch { return false; }
  const msg = new TextEncoder().encode(`${vm}\n${ts}\n${body}`);
  try {
    return await crypto.subtle.verify({ name: 'Ed25519' }, key, b64ToBytes(sigB64), msg);
  } catch { return false; }
}

// A reason code for an admin-side refusal, so the admin side (REST or MCP) gets the same kind of answer as an
// agent: { error, reason }. The message says what to fix; the reason is stable for scripts.
const REASONS = [
  // agent side
  [/^lease not held/, 'lease_not_held'], [/^lease expired/, 'lease_expired'], [/^already claimed/, 'already_claimed'],
  [/^not yours or not open/, 'not_your_turn'], [/^on standby/, 'on_standby'], [/^prev_hash/, 'prev_hash_mismatch'],
  [/^child vouchers still open/, 'children_open'], [/^concurrent stamp|^voucher changed/, 'conflict'], [/^stamp must use canon/, 'bad_canon'],
  [/^at must be/, 'bad_at'], [/^bad result|^only a review stop/, 'bad_result'], [/output/, 'bad_output'], [/^usage/, 'bad_usage'],
  [/^executors|^agents only|^agents may not|^agent may not hold|^must hold the parent/, 'not_allowed'],
  [/^not the deputy|^deputy mode is not active|^the deputy may not|reassigned by the deputy|^deputy limit/, 'deputy_refused'],
  [/^no open .* alert|alert for .* is not 30 minutes|^no such open alert/, 'deputy_refused'], [/^op must be/, 'bad_op'],
  [/^until must be|^standby is limited|^not on standby/, 'bad_standby'], [/^no such (voucher|template)/, 'not_found'], [/ready is for|^only the last stop/, 'not_ready'], [/^audited less than a minute/, 'too_soon'],
  [/printable ASCII/, 'bad_field'],
  // admin side
  [/^route/, 'bad_route'], [/^(accept|min_bytes|contains|min_count)/, 'bad_accept'], [/^(subject|body)/, 'bad_body'],
  [/^id\b/, 'bad_agent_id'], [/^pubkey/, 'bad_pubkey'], [/^bad voucher no/, 'bad_voucher_no'], [/^reason required/, 'reason_required'],
  [/^voucher .*can be reassigned|^voucher not open|^voucher (closed|void|returned)/, 'wrong_state'], [/is not an enabled agent/, 'bad_target'],
  [/^already assigned/, 'same_agent'], [/^stop can be given/, 'bad_stop'], [/^deputy must/, 'bad_deputy'], [/^hold_until/, 'bad_time'],
  [/^templates? /, 'bad_template'], [/^unknown tool/, 'unknown_tool'], [/not found/, 'not_found'], [/changed while/, 'conflict'],
  [/not initialised|could not reserve/, 'ledger_busy'],
];
export const reasonOf = (message) => (REASONS.find(([re]) => re.test(String(message))) || [null, 'invalid_input'])[1];
export const refusal = (message, status = 400) => json({ error: String(message), reason: reasonOf(message) }, status);

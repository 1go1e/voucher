import { AGENT_RE, VMS, b64ToBytes } from './core.js';
import { logEvent } from './issue.js';
import { STOP_KINDS, localIso } from './ledger-base.js';

// ---------------------------------------------------------------- Claude-side reads and admin
export async function voucherStatus(env, no) {
  const v = await env.DB.prepare(
    'SELECT no, seq, subject, state, priority, cur_stop, route, repo, path, issued_ms, issued_by, due_ms, lease_agent, lease_expires_ms, standby_until_ms, standby_reason, claims, rejections, max_rejections, audit_returns, deadline_ms, closed_ms, audit, parent_no FROM vouchers WHERE no=?'
  ).bind(no).first();
  if (!v) return null;
  const { results: stamps } = await env.DB.prepare(
    'SELECT line, stop, agent, at, received_ms, result, note, output_path, output_commit, usage FROM stamps WHERE no=? ORDER BY line'
  ).bind(no).all();
  return {
    ...v, route: JSON.parse(v.route), audit: v.audit ? JSON.parse(v.audit) : null,
    issued: localIso(v.issued_ms), due: localIso(v.due_ms), deadline: v.deadline_ms ? localIso(v.deadline_ms) : null,
    standby_until: v.standby_until_ms && v.standby_until_ms > Date.now() ? localIso(v.standby_until_ms) : null,
    stamps: stamps.map((s) => ({ ...s, usage: s.usage ? JSON.parse(s.usage) : null, received: localIso(s.received_ms) })),
  };
}

export async function listVouchers(env, state) {
  const q = state
    ? env.DB.prepare('SELECT no, seq, subject, state, priority, cur_stop, issued_ms FROM vouchers WHERE state=? ORDER BY seq DESC LIMIT 50').bind(state)
    : env.DB.prepare('SELECT no, seq, subject, state, priority, cur_stop, issued_ms FROM vouchers ORDER BY seq DESC LIMIT 50');
  const { results } = await q.all();
  const seq = await env.DB.prepare("SELECT n FROM ledger_seq WHERE k='voucher'").first();
  const cnt = await env.DB.prepare('SELECT COUNT(*) AS n FROM vouchers').first();
  const dl = await env.DB.prepare('SELECT COUNT(*) AS n FROM deputy_log WHERE seen_ms IS NULL').first();
  return { issued_total: seq ? seq.n : 0, stored: cnt.n, gap_free: !!seq && seq.n === cnt.n, deputy_unseen: dl ? dl.n : 0,
    vouchers: results.map((r) => ({ ...r, issued: localIso(r.issued_ms) })) };
}

export async function voidVoucher(env, by, no, reason, now) {
  const r = await env.DB.prepare(
    "UPDATE vouchers SET state='void', lease_token=NULL, lease_agent=NULL, closed_ms=?, audit=? WHERE no=? AND state NOT IN ('closed','void')"
  ).bind(now, JSON.stringify({ void_by: by, reason: String(reason || '').slice(0, 200) }), no).run();
  if (r.meta.changes === 1) await logEvent(env, null, 'void', no, now, { by });
  return r.meta.changes === 1;
}

export async function registerAgent(env, input, now) {
  const id = String(input.id || '').toLowerCase();
  if (!AGENT_RE.test(id)) throw new Error(`id must be name@host, host one of: ${VMS.join(', ')}`);
  const role = input.role === 'executor' ? 'executor' : 'agent';
  const pubkey = String(input.pubkey || '');
  if (b64ToBytes(pubkey).length !== 32) throw new Error('pubkey: raw Ed25519, base64, 32 bytes');
  const kinds = String(input.kinds || (role === 'executor' ? '' : 'agent,note'))
    .split(',').map((k) => k.trim()).filter((k) => STOP_KINDS.has(k)).join(',');
  await env.DB.prepare(
    `INSERT INTO agents (id, vm, role, pubkey, kinds, enabled, created_ms) VALUES (?,?,?,?,?,1,?)
     ON CONFLICT(id) DO UPDATE SET pubkey=excluded.pubkey, kinds=excluded.kinds, role=excluded.role, enabled=1`
  ).bind(id, id.split('@')[1], role, pubkey, kinds, now).run();
  return { id, role, kinds };
}

export async function setAgentEnabled(env, id, enabled) {
  const r = await env.DB.prepare('UPDATE agents SET enabled=? WHERE id=?').bind(enabled ? 1 : 0, String(id)).run();
  return r.meta.changes === 1;
}

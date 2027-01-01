import { voidVoucher } from './admin.js';
import { parseSchedule } from './schedule.js';
import { DAY } from './core.js';
import { issueVoucher, logEvent, parseAccept, parseRoute } from './issue.js';
import { DEPUTY_AFTER_MS, DEPUTY_DAILY, DEPUTY_RULES, suggestFor, MAX_VOUCHER_BODY, PRIORITIES, REASSIGNABLE, REASSIGN_RULES, TEMPLATE_RE, VOUCHER_RE, localIso, nowIso } from './ledger-base.js';

// ---------------------------------------------------------------- deputy (admin unavailable)
// When an actionable alert has been open for DEPUTY_AFTER_MS and nobody has called the admin side in that time,
// the one agent named as deputy may do a short, fixed list of things. Everything it does is logged for review.
export async function confGet(env, k) {
  const r = await env.DB.prepare('SELECT v FROM ledger_conf WHERE k=?').bind(k).first();
  return r ? r.v : null;
}
export async function confSet(env, k, v) {
  if (v === null) return env.DB.prepare('DELETE FROM ledger_conf WHERE k=?').bind(k).run();
  return env.DB.prepare('INSERT INTO ledger_conf (k, v) VALUES (?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').bind(k, String(v)).run();
}
export const touchAdmin = (env, now) => confSet(env, 'last_admin_ms', now);

export async function deputyState(env, now) {
  const agent = await confGet(env, 'deputy_agent');
  const hold = Number(await confGet(env, 'deputy_hold_until_ms')) || 0;
  const lastAdmin = Number(await confGet(env, 'last_admin_ms')) || 0;
  const { results } = await env.DB.prepare(
    `SELECT key, rule, vm, order_id, message, first_ms FROM alerts
     WHERE resolved_ms IS NULL AND rule IN (${DEPUTY_RULES.map(() => '?').join(',')}) ORDER BY first_ms`
  ).bind(...DEPUTY_RULES).all();
  const ripe = results.filter((a) => now - a.first_ms >= DEPUTY_AFTER_MS);
  const quietAdmin = now - lastAdmin >= DEPUTY_AFTER_MS;
  const enabled = agent ? !!(await env.DB.prepare('SELECT enabled FROM agents WHERE id=?').bind(agent).first())?.enabled : false;
  const active = !!agent && enabled && hold <= now && quietAdmin && ripe.length > 0;
  return { agent, agent_enabled: enabled, active, hold_until: hold > now ? nowIso(hold) : null, last_admin: lastAdmin ? nowIso(lastAdmin) : null,
    since: active ? nowIso(Math.max(ripe[0].first_ms, lastAdmin) + DEPUTY_AFTER_MS) : null,
    alerts: results.map((a) => ({ key: a.key, rule: a.rule, no: a.order_id, message: a.message, since: nowIso(a.first_ms), suggest: suggestFor(a.rule) })) };
}

export async function deputyLog(env, agent, op, no, detail, now) {
  await env.DB.prepare('INSERT INTO deputy_log (at_ms, agent, op, no, detail) VALUES (?,?,?,?,?)')
    .bind(now, agent, op, no, JSON.stringify(detail || {}).slice(0, 2048)).run();
  await logEvent(env, agent.split('@')[1], `deputy-${op}`, no, now, detail);
}

export async function deputyQuota(env, now) {
  const r = await env.DB.prepare("SELECT COUNT(*) AS n FROM vouchers WHERE issued_by LIKE 'deputy:%' AND issued_ms > ?").bind(now - DAY).first();
  return DEPUTY_DAILY - r.n;
}

export async function agentDeputy(env, agent, input, now) {
  if (agent.role !== 'agent') return [403, { error: 'agents only' }];
  const st = await deputyState(env, now);
  if (st.agent !== agent.id) return [403, { error: 'not the deputy' }];
  const op = String(input.op || '');
  if (op === 'alerts') return [200, { active: st.active, since: st.since, alerts: st.alerts, left_today: await deputyQuota(env, now) }];
  if (!st.active) return [409, { error: 'deputy mode is not active', hold_until: st.hold_until }];
  const reason = String(input.reason || '').trim().slice(0, 300);
  if (!reason) return [400, { error: 'reason required' }];
  const by = `deputy:${agent.id}`;

  if (op === 'note') {
    const key = String(input.key || '');
    if (!st.alerts.some((a) => a.key === key)) return [404, { error: 'no such open alert' }];
    await deputyLog(env, agent.id, 'note', key.split(':')[2] || null, { key, reason }, now);
    return [200, { ok: true }];
  }

  const no = String(input.no || '');
  if (op === 'resume') {
    if (!VOUCHER_RE.test(no)) return [400, { error: 'bad voucher no' }];
    const r = await env.DB.prepare(
      "UPDATE vouchers SET standby_until_ms=NULL, standby_reason=NULL, due_ms=? WHERE no=? AND state='open' AND standby_until_ms > ?"
    ).bind(now, no, now).run();
    if (r.meta.changes !== 1) return [409, { error: 'not on standby' }];
    await deputyLog(env, agent.id, 'resume', no, { reason }, now);
    return [200, { ok: true, no }];
  }

  if (op === 'reassign') {
    if (!VOUCHER_RE.test(no)) return [400, { error: 'bad voucher no' }];
    const stuck = st.alerts.find((a) => a.no === no && REASSIGN_RULES.includes(a.rule));
    if (!stuck) return [409, { error: `no open ${REASSIGN_RULES.join('/')} alert for ${no}` }];
    if (now - Date.parse(stuck.since) < DEPUTY_AFTER_MS) return [409, { error: `the ${stuck.rule} alert for ${no} is not 30 minutes old yet` }];
    const v = await env.DB.prepare('SELECT * FROM vouchers WHERE no=?').bind(no).first();
    if (!v || !REASSIGNABLE.includes(v.state)) return [409, { error: `voucher ${v ? v.state : 'not found'}; cannot be reassigned` }];
    if (v.side_effects) return [403, { error: 'vouchers with side effects are not reassigned by the deputy' }];
    const to = String(input.to || '').toLowerCase();
    if (to === agent.id) return [403, { error: 'the deputy may not reassign to itself' }];
    if (await deputyQuota(env, now) <= 0) return [429, { error: `deputy limit: ${DEPUTY_DAILY} vouchers per 24 hours` }];
    const r = await reassignVoucher(env, by, v, to, reason, now, { stop: input.stop });
    if (r[0] === 200) await deputyLog(env, agent.id, 'reassign', no, { from: r[1].from, to, stop: r[1].from_stop, was: v.state, replaced_by: r[1].new_no, reason }, now);
    return r;
  }

  if (op === 'issue_template') {
    const id = String(input.template || '');
    const t = await env.DB.prepare('SELECT spec FROM deputy_templates WHERE id=?').bind(id).first();
    if (!t) return [404, { error: 'no such template' }];
    if (await deputyQuota(env, now) <= 0) return [429, { error: `deputy limit: ${DEPUTY_DAILY} vouchers per 24 hours` }];
    const { schedule, ...spec } = JSON.parse(t.spec); // eslint-disable-line no-unused-vars
    try {
      const nv = await issueVoucher(env, by, { ...spec, body: `${spec.body}\n\n(Issued by the deputy from template ${id}. Reason: ${reason})`, side_effects: false }, now);
      await deputyLog(env, agent.id, 'issue_template', nv.no, { template: id, reason }, now);
      return [200, nv];
    } catch (e) { return [400, { error: e.message }]; }
  }
  return [400, { error: 'op must be alerts, note, resume, reassign or issue_template' }];
}

// Reassign the current stop of an open voucher to another agent. The route is part of the signed header,
// so this issues a new voucher that continues from the stuck stop (same parent, so the parent's gate still
// waits for it) and voids the old one with replaced_by. Used by the deputy and by the admin side.
// Continue a voucher as a new one from one stop, and void the old one with replaced_by. Works from every state
// that is not finished (REASSIGNABLE). From audit_failed it starts at opts.stop, or the first stop the audit
// named (V4 stop N), or stop 1 when the problem is the voucher file itself; the same agent may take it again.
export async function reassignVoucher(env, by, v, to, reason, now, opts = {}) {
  const no = v.no;
  if (!REASSIGNABLE.includes(v.state)) return [409, { error: `voucher ${v.state}; only ${REASSIGNABLE.join(', ')} can be reassigned` }];
  const route = JSON.parse(v.route);
  let from = v.cur_stop, problems = [];
  if (v.state === 'audit_failed') {
    try { problems = JSON.parse(v.audit || '{}').problems || []; } catch { problems = []; }
    const named = problems.map((p) => Number((String(p).match(/^V4 stop ([0-9]+)/) || [])[1])).filter((n) => n >= 1);
    from = named.length ? Math.min(...named) : 1;
  }
  if (opts.stop != null) {
    const s = Number(opts.stop);
    if (v.state !== 'audit_failed' || !Number.isInteger(s) || s < 1 || s > route.length) return [400, { error: `stop can be given only for an audit_failed voucher, 1-${route.length}` }];
    from = s;
  }
  const cur = route[from - 1];
  if (to === cur.agent && ['open', 'stale'].includes(v.state)) return [400, { error: 'already assigned to that agent' }];
  const target = await env.DB.prepare('SELECT id, role, kinds, enabled FROM agents WHERE id=?').bind(to).first();
  if (!target || !target.enabled || target.role !== 'agent' || !target.kinds.split(',').includes(cur.kind)) {
    return [400, { error: `${to} is not an enabled agent that may hold ${cur.kind} stops` }];
  }
  const rest = route.slice(from - 1).map((r, i) => ({ agent: i === 0 ? to : r.agent, kind: r.kind }));
  const oldAccept = JSON.parse(v.accept), accept = {};
  rest.forEach((_, i) => { if (oldAccept[from + i]) accept[i + 1] = oldAccept[from + i]; });
  const why = v.state === 'open' || v.state === 'stale' ? '' : ` It was ${v.state}${problems.length ? ': ' + problems.slice(0, 5).join('; ') : ''}.`;
  const note = `(Reassigned by ${by}: continues ${no} from stop ${from}; ${cur.agent} -> ${to}. Reason: ${reason}.${why})`;
  // a deadline already past (or about to pass) would raise V1 against the new holder at once
  const deadline = v.deadline_ms ? Math.max(v.deadline_ms, now + DAY) : null;
  let nv;
  try {
    nv = await issueVoucher(env, by, { subject: v.subject, body: `${note}\n\n${v.body}`, route: rest, accept, side_effects: !!v.side_effects,
      retry: v.retry, notify: !!v.notify, priority: v.priority, repo: v.repo, deadline: deadline ? nowIso(deadline) : undefined,
      max_rejections: v.max_rejections, parent_no: v.parent_no, parent_stop: v.parent_stop, _audit_returns: v.audit_returns || 0 }, now);
  } catch (e) { return [400, { error: e.message }]; }
  const r = await env.DB.prepare(
    "UPDATE vouchers SET state='void', lease_token=NULL, lease_agent=NULL, closed_ms=?, audit=? WHERE no=? AND state=? AND cur_stop=? AND claims=?"
  ).bind(now, JSON.stringify({ void_by: by, reason, replaced_by: nv.no, was: v.state }), no, v.state, v.cur_stop, v.claims).run();
  if (r.meta.changes !== 1) {
    await voidVoucher(env, by, nv.no, `${no} changed while it was being reassigned`, now);
    return [409, { error: 'voucher changed while reassigning; nothing reassigned' }];
  }
  await logEvent(env, to.split('@')[1], 'reassign', no, now, { by, from: cur.agent, to, stop: from, was: v.state, replaced_by: nv.no });
  return [200, { ok: true, replaced: no, new_no: nv.no, from: cur.agent, from_stop: from, was: v.state, first_stop: nv.first_stop }];
}

export async function adminReassign(env, email, input, now) {
  const no = String(input.no || ''), to = String(input.to || '').toLowerCase(), reason = String(input.reason || '').trim().slice(0, 300);
  if (!VOUCHER_RE.test(no)) throw new Error('bad voucher no');
  if (!reason) throw new Error('reason required');
  const v = await env.DB.prepare('SELECT * FROM vouchers WHERE no=?').bind(no).first();
  if (!v || !REASSIGNABLE.includes(v.state)) throw new Error(`voucher ${v ? v.state : 'not found'}; only ${REASSIGNABLE.join(', ')} can be reassigned`);
  const r = await reassignVoucher(env, `claude:${email}`, v, to, reason, now, { stop: input.stop });
  if (r[0] !== 200) throw new Error(r[1].error);
  return r[1];
}

// admin side of the deputy
export async function setDeputy(env, input, now) {
  if (input.agent !== undefined) {
    const id = input.agent ? String(input.agent).toLowerCase() : null;
    if (id) {
      const a = await env.DB.prepare('SELECT role, enabled FROM agents WHERE id=?').bind(id).first();
      if (!a || a.role !== 'agent') throw new Error('deputy must be a registered agent (not an executor)');
      if (!a.enabled) throw new Error('deputy must be an enabled agent');
    }
    await confSet(env, 'deputy_agent', id);
  }
  if (input.hold_until !== undefined) {
    const h = input.hold_until ? Date.parse(String(input.hold_until)) : NaN;
    if (input.hold_until && !Number.isFinite(h)) throw new Error('hold_until must be an ISO time');
    await confSet(env, 'deputy_hold_until_ms', Number.isFinite(h) ? h : null);
  }
  const s = await deputyState(env, now);
  return { agent: s.agent, agent_enabled: s.agent_enabled, active: s.active, hold_until: s.hold_until };
}

export async function deputyReview(env, markSeen, now) {
  const { results } = await env.DB.prepare('SELECT id, at_ms, agent, op, no, detail FROM deputy_log WHERE seen_ms IS NULL ORDER BY id').all();
  if (markSeen && results.length) await env.DB.prepare('UPDATE deputy_log SET seen_ms=? WHERE seen_ms IS NULL AND id<=?').bind(now, results[results.length - 1].id).run();
  const s = await deputyState(env, now);
  return { deputy: s.agent, hold_until: s.hold_until, unseen: results.map((r) => ({ at: localIso(r.at_ms), agent: r.agent, op: r.op, no: r.no, detail: JSON.parse(r.detail || '{}') })) };
}

export async function setTemplate(env, input, now) {
  const id = String(input.id || '');
  if (!TEMPLATE_RE.test(id)) throw new Error('id: lowercase letters, digits and dashes');
  if (input.remove) { const r = await env.DB.prepare('DELETE FROM deputy_templates WHERE id=?').bind(id).run(); return { removed: r.meta.changes === 1 }; }
  const subject = String(input.subject || '').trim().slice(0, 120), body = String(input.body || '');
  if (!subject || !body.trim() || body.length > MAX_VOUCHER_BODY) throw new Error('subject and body required');
  const route = parseRoute(input.route);
  if (route.some((r) => r.kind === 'system')) throw new Error('templates may not contain system stops');
  const accept = parseAccept(input.accept, route.length);
  const spec = { subject, body, route: route.map(({ agent, kind }) => ({ agent, kind })), accept,
    retry: input.retry === 'safe' ? 'safe' : 'never', notify: !!input.notify,
    priority: PRIORITIES.includes(input.priority) ? input.priority : 'normal' };
  if (input.repo) spec.repo = String(input.repo);
  const schedule = parseSchedule(input.schedule);
  if (schedule) spec.schedule = schedule;
  await env.DB.prepare('INSERT INTO deputy_templates (id, spec, created_ms) VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET spec=excluded.spec')
    .bind(id, JSON.stringify(spec), now).run();
  return { id, ...spec, side_effects: false };
}

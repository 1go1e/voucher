import { voidVoucher } from './admin.js';
import { currentStop } from './agent.js';
import { DAY, MIN, sha256hex } from './core.js';
import { GH_PAUSE_KEY, checkRules, ghFile, newGhRun, ownerTokenName, sha256bytes, tokenFor } from './github.js';
import { issueVoucher, logEvent } from './issue.js';
import { AUDIT_CACHE_DAYS, AUDIT_RETURN_AFTER_MS, MAX_AUDIT_RETURNS, MAX_LEASE_MS, UNCLAIMED_ALERT_MS, beforeStamps, localIso, nowIso, stampCanonical, verifyEd25519 } from './ledger-base.js';
import { raise } from './orders.js';

// ---------------------------------------------------------------- audit V1–V5
export async function auditVoucher(env, v, now, gh = newGhRun()) {
  const problems = [], notes = [];
  const route = JSON.parse(v.route);
  const accept = JSON.parse(v.accept);
  const { results: stamps } = await env.DB.prepare('SELECT * FROM stamps WHERE no=? ORDER BY line').bind(v.no).all();

  // V2 + V3 (ledger side): route order, right agents, chain and signatures
  let prev = v.header_sha256, expectStop = 1;
  const doneAt = {};
  const pub = new Map(); // one key lookup per agent, not per line
  for (const s of stamps) {
    const r = route[s.stop - 1];
    if (!r || r.agent !== s.agent) problems.push(`V2 line ${s.line}: stop ${s.stop} does not belong to ${s.agent}`);
    if (s.stop !== expectStop) problems.push(`V2 line ${s.line}: should be stop ${expectStop}`);
    if (s.prev_hash !== prev) problems.push(`V3 line ${s.line}: hash chain broken`);
    const canonical = stampCanonical({ ...s, note_sha256: await sha256hex(s.note) });
    if ((await sha256hex(canonical)) !== s.line_hash) problems.push(`V3 line ${s.line}: line hash mismatch`);
    if (!pub.has(s.agent)) pub.set(s.agent, await env.DB.prepare('SELECT pubkey FROM agents WHERE id=?').bind(s.agent).first());
    const ag = pub.get(s.agent);
    if (!ag || !(await verifyEd25519(ag.pubkey, canonical, s.sig))) problems.push(`V3 line ${s.line}: signature does not verify`);
    prev = s.line_hash;
    if (s.result === 'done') { doneAt[s.stop] = s; expectStop = s.stop + 1; }
    else if (s.result === 'rejected') expectStop = s.stop - 1;
  }
  if (Object.keys(doneAt).length !== route.length) problems.push('V2 a stop has no done stamp');

  // V4 + V5 need the repo
  if (!tokenFor(env, v.repo)) {
    return { ok: false, pending: 'no-token', problems, notes: [`V4 and V5 need ${ownerTokenName(v.repo)} or GITHUB_TOKEN to read the repo`] };
  }
  const file = await ghFile(env, v.repo, v.path, null, gh);
  if (file.error) return { ok: false, pending: file.error, rateLimited: file.rateLimited, problems, notes };
  if (file.missing) problems.push(`V5 voucher file ${v.path} is missing from the repo`);
  else {
    const text = new TextDecoder().decode(file.bytes);
    const m = text.match(/^header_sha256: ([0-9a-f]{64})$/m);
    if (!m || m[1] !== v.header_sha256) problems.push('V3 header_sha256 in the voucher file differs from the ledger');
    const norm = (x) => x.replace(/\r\n/g, '\n');
    const ftxt = norm(text);
    // V3: everything above the stamp table must be exactly the skeleton (nothing edited, nothing added)
    if (norm(beforeStamps(ftxt)).trim() !== norm(beforeStamps(v.skeleton)).trim()) problems.push('V3 the voucher file header or body was edited or added to');
    const rows = ftxt.split('\n').filter((l) => /^\| [0-9]+ \| [0-9]+ \|/.test(l));
    const want = stamps.map((s) => s.line_md);
    if (rows.length !== want.length || rows.some((r, i) => r !== want[i])) {
      problems.push(`V5 the voucher file has ${rows.length} stamp rows, the ledger has ${want.length}, or they differ`);
    } else if (ftxt.trimEnd() !== (norm(v.skeleton) + want.map((r) => r + '\n').join('')).trimEnd()) {
      problems.push('V5 the stamp section has text other than the stamp rows');
    }
  }
  for (const [stop, s] of Object.entries(doneAt)) {
    const rules = accept[stop] || [];
    if (s.output_path === '-') {
      if (rules.some((r) => r.type !== 'manual')) problems.push(`V4 stop ${stop} needs an output file, but the stamp says "-"`);
      continue;
    }
    // a file at a commit never changes, so its verdict (sha256, size, rule results) is kept; the file is not
    const ckey = `${v.repo}|${s.output_path}|${s.output_commit}|${await sha256hex(JSON.stringify(rules))}`;
    let c = await env.DB.prepare('SELECT sha256, fails, manual FROM audit_cache WHERE key=?').bind(ckey).first();
    if (c) c = { sha256: c.sha256, fails: JSON.parse(c.fails), manual: JSON.parse(c.manual) };
    else {
      const f = await ghFile(env, v.repo, s.output_path, s.output_commit, gh);
      if (f.error) return { ok: false, pending: f.error, rateLimited: f.rateLimited, problems, notes };
      if (f.missing) { problems.push(`V4 stop ${stop} output ${s.output_path}@${s.output_commit.slice(0, 7)} does not exist`); continue; }
      c = { sha256: await sha256bytes(f.bytes), ...checkRules(rules, new TextDecoder().decode(f.bytes), f.bytes.length) };
      await env.DB.prepare('INSERT OR REPLACE INTO audit_cache (key, sha256, size, fails, manual, at_ms) VALUES (?,?,?,?,?,?)')
        .bind(ckey, c.sha256, f.bytes.length, JSON.stringify(c.fails), JSON.stringify(c.manual), now).run();
    }
    if (c.sha256 !== s.output_sha256) { problems.push(`V4 stop ${stop} output sha256 mismatch`); continue; }
    c.fails.forEach((x) => problems.push(`V4 stop ${stop} acceptance: ${x}`));
    c.manual.forEach((x) => notes.push(`stop ${stop} needs a person to check: ${x}`));
  }
  return { ok: problems.length === 0, problems, notes };
}

// Audit one returned (or failed) voucher and settle it: closed, audit_failed (maybe returned automatically), or
// left as it is when GitHub could not be read. Used by the cron and by the last stop's `ready` call.
export async function settleAudit(env, v, vm, now, gh = newGhRun()) {
  const keys = [];
  const ghPauseAlert = async (until) => raise(env, 'V5', null, null, `audits paused: GitHub rate limit until ${nowIso(until)}; they resume by themselves`, now);
  const a = await auditVoucher(env, v, now, gh);
  if (a.rateLimited) {
    // nothing was decided: leave the voucher as it is and pause the rest
    await env.DB.prepare('INSERT INTO ledger_seq (k, n) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET n=excluded.n').bind(GH_PAUSE_KEY, a.rateLimited).run();
    await logEvent(env, vm, 'github-rate-limited', v.no, now, { until: nowIso(a.rateLimited) });
    keys.push(await ghPauseAlert(a.rateLimited));
    return { keys, state: v.state, pending: a.pending };
  }
  if (a.ok) {
    await env.DB.prepare("UPDATE vouchers SET state='closed', closed_ms=?, audit=? WHERE no=?").bind(now, JSON.stringify({ ...a, at: nowIso(now) }), v.no).run();
    await logEvent(env, vm, 'closed', v.no, now, { notes: a.notes });
    if (v.notify) keys.push(await raise(env, 'V0', vm, v.no, `${v.no} "${v.subject}" closed, audit passed${a.notes.length ? '; ' + a.notes.join('; ') : ''}`, now));
    return { keys, state: 'closed', notes: a.notes };
  }
  if (a.pending) {
    await env.DB.prepare('UPDATE vouchers SET audit=? WHERE no=?').bind(JSON.stringify({ ...a, at: nowIso(now) }), v.no).run();
    keys.push(await raise(env, 'V5', vm, v.no, `${v.no} waiting for audit: ${a.pending}`, now));
    return { keys, state: v.state, pending: a.pending };
  }
  await env.DB.prepare("UPDATE vouchers SET state='audit_failed', audit=?, failed_ms=COALESCE(failed_ms, ?) WHERE no=?").bind(JSON.stringify({ ...a, at: nowIso(now) }), now, v.no).run();
  const ret = await maybeAuditReturn(env, { ...v, failed_ms: v.failed_ms || now }, a, now);
  if (ret.returned) keys.push(await raise(env, 'V11', vm, ret.new_no, `${v.no} "${v.subject}" failed audit again after ${Math.round((now - (v.failed_ms || now)) / MIN)} minutes; returned to stop ${ret.stop} as ${ret.new_no} (return ${ret.n} of ${MAX_AUDIT_RETURNS})`, now));
  else keys.push(await raise(env, 'V4', vm, v.no, `${v.no} "${v.subject}" failed audit${ret.limit ? ' (automatic return limit reached)' : ''}: ${a.problems.slice(0, 3).join('; ')}`, now));
  return { keys, state: ret.returned ? 'void' : 'audit_failed', problems: a.problems, replaced_by: ret.returned ? ret.new_no : undefined };
}

export async function ledgerCron(env, now = Date.now()) {
  const active = new Set();
  // V1: numbering is gap-free and every issued voucher comes back before its deadline
  const seq = await env.DB.prepare("SELECT n FROM ledger_seq WHERE k='voucher'").first();
  if (!seq) return { skipped: 'no ledger tables' };
  const agg = await env.DB.prepare('SELECT COUNT(*) AS n, COALESCE(MAX(seq),0) AS mx FROM vouchers').first();
  if (agg.n !== seq.n || agg.mx !== seq.n) active.add(await raise(env, 'V1', null, null, `voucher numbers have a gap: ${seq.n} issued, ${agg.n} on the books`, now));

  const { results: live } = await env.DB.prepare(
    "SELECT * FROM vouchers WHERE state IN ('open','stale','blocked','failed','returned','audit_failed') ORDER BY (state='returned') DESC, seq LIMIT 200"
  ).all();
  // at most 3 full audits per run: returned vouchers first, then failed ones whose last audit is oldest,
  // so a pile of failed vouchers cannot starve the newer ones
  const lastAuditOf = (v) => { try { return v.audit ? Date.parse(JSON.parse(v.audit).at) || 0 : 0; } catch { return 0; } };
  const auditNow = new Set(live
    .filter((v) => v.state === 'returned' || (v.state === 'audit_failed' && now - lastAuditOf(v) > 14 * MIN))
    .sort((x, y) => (y.state === 'returned') - (x.state === 'returned') || lastAuditOf(x) - lastAuditOf(y) || x.seq - y.seq)
    .slice(0, 3).map((v) => v.no));
  // a GitHub rate limit pauses audits (not the rest of the checks) until its reset time
  const gh = newGhRun();
  const pause = await env.DB.prepare('SELECT n FROM ledger_seq WHERE k=?').bind(GH_PAUSE_KEY).first();
  if (pause && pause.n > now) gh.rateLimited = pause.n;
  const ghPauseAlert = async (until) => raise(env, 'V5', null, null, `audits paused: GitHub rate limit until ${nowIso(until)}; they resume by themselves`, now);
  if (gh.rateLimited && auditNow.size) active.add(await ghPauseAlert(gh.rateLimited));
  for (const v of live) {
    const s = currentStop(v);
    const vm = s ? s.agent.split('@')[1] : null;
    const onStandby = v.standby_until_ms && v.standby_until_ms > now;
    if (v.deadline_ms && now > v.deadline_ms && !onStandby) active.add(await raise(env, 'V1', vm, v.no, `${v.no} "${v.subject}" is past its deadline and not closed (${v.state})`, now));
    if (v.standby_until_ms && v.standby_until_ms > now && v.priority === 'high') active.add(`V10:${vm || '-'}:${v.no}`);
    if (v.state === 'open' && !v.lease_token && now - v.due_ms > UNCLAIMED_ALERT_MS) {
      active.add(await raise(env, 'V8', vm, v.no, `${v.no} stop ${v.cur_stop}: ${s.agent} has not claimed it for over 45 minutes`, now));
    }
    if (v.state === 'open' && v.lease_token && v.lease_expires_ms < now) {
      if (v.retry === 'safe' && !v.side_effects) {
        await env.DB.prepare("UPDATE vouchers SET lease_token=NULL, lease_agent=NULL, lease_expires_ms=NULL, due_ms=? WHERE no=? AND lease_token=?")
          .bind(now, v.no, v.lease_token).run();
        await logEvent(env, vm, 'lease-reopened', v.no, now, { agent: v.lease_agent });
      } else {
        await env.DB.prepare("UPDATE vouchers SET state='stale' WHERE no=? AND lease_token=?").bind(v.no, v.lease_token).run();
        active.add(await raise(env, 'V9', vm, v.no, `${v.no} stop ${v.cur_stop}: ${v.lease_agent}'s lease expired without renewal (has side effects, not reassigned automatically)`, now));
      }
    }
    if (v.state === 'stale') {
      if (now - (v.lease_expires_ms || now) > MAX_LEASE_MS) active.add(await raise(env, 'V9', vm, v.no, `${v.no} has been stuck at stop ${v.cur_stop} for over 3 hours`, now));
      else active.add(`V9:${vm || '-'}:${v.no}`);
    }
    if (v.state === 'blocked' || v.state === 'failed') active.add(`V7:${vm || '-'}:${v.no}`);
    if (auditNow.has(v.no) && !gh.rateLimited) {
      const out = await settleAudit(env, v, vm, now, gh);
      out.keys.forEach((k) => active.add(k));
    } else if (v.state === 'audit_failed') {
      active.add(`V4:${vm || '-'}:${v.no}`);
    } else if (v.state === 'returned') {
      active.add(`V5:${vm || '-'}:${v.no}`); // waiting for its turn to be audited
    }
  }
  await env.DB.prepare('DELETE FROM audit_cache WHERE at_ms < ?').bind(now - AUDIT_CACHE_DAYS * DAY).run();
  // resolve ledger alerts whose condition is gone. V0 (closed, notify) clears once handed out;
  // V6 (duplicate claim/stamp) and V12 (executor refused) are events, kept 24h after the last sighting.
  const { results: openAl } = await env.DB.prepare("SELECT key, rule, last_ms, delivered_ms FROM alerts WHERE resolved_ms IS NULL AND rule LIKE 'V%'").all();
  const res = openAl.filter((a) => {
    if (a.rule === 'V0' || a.rule === 'V11') return !!a.delivered_ms;
    if (a.rule === 'V6' || a.rule === 'V12') return now - a.last_ms > DAY;
    return !active.has(a.key);
  });
  if (res.length) await env.DB.batch(res.map((a) => env.DB.prepare('UPDATE alerts SET resolved_ms=? WHERE key=?').bind(now, a.key)));
  return { active: [...active], resolved: res.map((a) => a.key) };
}

// After a failed audit: if only output/acceptance problems remain (V4), the voucher has no side effects and the
// failure has lasted AUDIT_RETURN_AFTER_MS, issue a voucher that continues from the failing stop with the
// problems in its body, and void the old one (replaced_by). At most MAX_AUDIT_RETURNS per chain.
export async function maybeAuditReturn(env, v, a, now) {
  if (!a.problems.length || a.problems.some((p) => !p.startsWith('V4'))) return {};
  if (v.side_effects) return {};
  if (now - (v.failed_ms || now) < AUDIT_RETURN_AFTER_MS) return {};
  if ((v.audit_returns || 0) >= MAX_AUDIT_RETURNS) return { limit: true };
  const stops = a.problems.map((p) => Number((p.match(/^V4 stop ([0-9]+)/) || [])[1])).filter((n) => n >= 1);
  const route = JSON.parse(v.route);
  const stop = stops.length ? Math.min(...stops) : route.length;
  const rest = route.slice(stop - 1).map((r) => ({ agent: r.agent, kind: r.kind }));
  const oldAccept = JSON.parse(v.accept), accept = {};
  rest.forEach((_, i) => { if (oldAccept[stop + i]) accept[i + 1] = oldAccept[stop + i]; });
  const n = (v.audit_returns || 0) + 1;
  const note = `(Returned after a failed audit, ${n} of ${MAX_AUDIT_RETURNS}: continues ${v.no} from stop ${stop}. Fix these and stamp again:\n- ${a.problems.slice(0, 8).join('\n- ')})`;
  let nv;
  try {
    nv = await issueVoucher(env, 'ledger:audit-return', { subject: v.subject, body: `${note}\n\n${v.body}`, route: rest, accept, side_effects: false,
      retry: v.retry, notify: !!v.notify, priority: v.priority, repo: v.repo, parent_no: v.parent_no, parent_stop: v.parent_stop,
      max_rejections: v.max_rejections, _audit_returns: n }, now);
  } catch (e) { return {}; }
  const r = await env.DB.prepare("UPDATE vouchers SET state='void', closed_ms=?, audit=? WHERE no=? AND state='audit_failed'")
    .bind(now, JSON.stringify({ ...a, at: nowIso(now), void_by: 'ledger:audit-return', replaced_by: nv.no }), v.no).run();
  if (r.meta.changes !== 1) { await voidVoucher(env, 'ledger:audit-return', nv.no, `${v.no} changed during the return`, now); return {}; }
  await logEvent(env, rest[0].agent.split('@')[1], 'audit-return', v.no, now, { new_no: nv.no, stop, n });
  return { returned: true, new_no: nv.no, stop, n };
}

export async function usageReport(env, input, now) {
  const since = Number.isFinite(Date.parse(input.since || '')) ? Date.parse(input.since) : now - 7 * DAY;
  const by = input.by === 'model' ? 'model' : 'agent';
  const { results } = await env.DB.prepare('SELECT agent, usage FROM stamps WHERE usage IS NOT NULL AND received_ms >= ?').bind(since).all();
  const rows = {};
  for (const s of results) {
    const u = JSON.parse(s.usage); const k = by === 'model' ? (u.model || '(unknown)') : s.agent;
    const r = rows[k] || (rows[k] = { [by]: k, stamps: 0, input_tokens: 0, output_tokens: 0, seconds: 0, with_tokens: 0 });
    r.stamps++; r.seconds += u.seconds || 0;
    if (u.input_tokens != null || u.output_tokens != null) { r.with_tokens++; r.input_tokens += u.input_tokens || 0; r.output_tokens += u.output_tokens || 0; }
  }
  const list = Object.values(rows).map((r) => ({ ...r, avg_seconds: r.stamps ? Math.round(r.seconds / r.stamps) : 0 }))
    .sort((x, y) => y.input_tokens + y.output_tokens - (x.input_tokens + x.output_tokens) || y.seconds - x.seconds);
  return { since: localIso(since), by, rows: list, note: 'self-reported by agents; stamps without usage are not counted' };
}

// `ready`: the last stop's agent has pushed the voucher file with its final line, so the voucher can be audited
// now instead of at the next cron run (which stays as the fallback). At most once a minute per voucher, and not
// while GitHub audits are paused.
export const READY_MIN_GAP_MS = 60 * 1000;
export async function agentReady(env, agent, input, now) {
  const no = String(input.no || '');
  const v = await env.DB.prepare('SELECT * FROM vouchers WHERE no=?').bind(no).first();
  if (!v) return [404, { error: 'no such voucher' }];
  const route = JSON.parse(v.route);
  if (route[route.length - 1].agent !== agent.id) return [403, { error: 'only the last stop\'s agent can mark a voucher ready' }];
  if (v.state !== 'returned') return [409, { error: `voucher ${v.state}; ready is for a returned voucher`, state: v.state }];
  let last = 0;
  try { last = v.audit ? Date.parse(JSON.parse(v.audit).at) || 0 : 0; } catch { last = 0; }
  if (now - last < READY_MIN_GAP_MS) return [429, { error: 'audited less than a minute ago; try again shortly', retry_after_s: Math.ceil((READY_MIN_GAP_MS - (now - last)) / 1000) }];
  const gh = newGhRun();
  const pause = await env.DB.prepare('SELECT n FROM ledger_seq WHERE k=?').bind(GH_PAUSE_KEY).first();
  if (pause && pause.n > now) return [202, { state: v.state, pending: `github rate limited until ${nowIso(pause.n)}; the cron will audit it` }];
  const out = await settleAudit(env, v, agent.vm, now, gh);
  await logEvent(env, agent.vm, 'ready', no, now, { agent: agent.id, state: out.state });
  const body = { state: out.state };
  if (out.pending) body.pending = out.pending;
  if (out.problems) body.problems = out.problems;
  if (out.replaced_by) body.replaced_by = out.replaced_by;
  if (out.notes && out.notes.length) body.notes = out.notes;
  return [out.pending ? 202 : 200, body];
}

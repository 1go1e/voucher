import { AGENT_RE, sha256hex } from './core.js';
import { confGet, deputyState } from './deputy.js';
import { issueVoucher, logEvent, parseRoute } from './issue.js';
import { ASCII_RE, LEASE_MS, LEDGER_SKEW_MS, MAX_STANDBY_MS, PRIORITIES, RESULTS, VOUCHER_RE, leaseDead, localIso, mdCell, nowIso, randomToken, stampCanonical, verifyEd25519 } from './ledger-base.js';
import { raise } from './orders.js';
import { outputNameProblem } from './names.js';

// ---------------------------------------------------------------- agent requests (Ed25519, no Access)
// Returns { row } or { fail: {...} }. A refusal names the step that failed, so an agent can fix its own
// client; it never says whether an agent id exists, and it carries nothing secret.
export async function agentAuth(req, env, body) {
  const agent = (req.headers.get('X-Ledger-Agent') || '').toLowerCase();
  const ts = req.headers.get('X-Ledger-TS') || '';
  const sig = req.headers.get('X-Ledger-Sig') || '';
  const fail = (reason, error, extra) => ({ fail: { error, reason, ...(extra || {}) } });
  const missing = [['X-Ledger-Agent', agent], ['X-Ledger-TS', ts], ['X-Ledger-Sig', sig]].filter(([, x]) => !x).map(([h]) => h);
  if (missing.length) return fail('missing_header', `missing header: ${missing.join(', ')}`);
  if (!AGENT_RE.test(agent)) return fail('bad_header', 'X-Ledger-Agent must be name@host in lower case, with a host this ledger serves');
  if (!/^[0-9]{10}$/.test(ts)) return fail('bad_header', 'X-Ledger-TS must be Unix time in whole seconds (10 digits)');
  const server_time = Math.floor(Date.now() / 1000);
  const skew = Number(ts) - server_time;
  if (Math.abs(skew) * 1000 > LEDGER_SKEW_MS) {
    return fail('clock_skew', `X-Ledger-TS is ${Math.abs(skew)} s ${skew > 0 ? 'ahead of' : 'behind'} the ledger clock (limit ${LEDGER_SKEW_MS / 1000} s); check NTP`, { server_time, skew_seconds: skew });
  }
  const row = await env.DB.prepare('SELECT id, vm, role, pubkey, kinds, enabled FROM agents WHERE id=?').bind(agent).first();
  if (!row || !row.enabled) return fail('agent_refused', 'agent is not registered or is disabled');
  const url = new URL(req.url);
  const msg = `${agent}\n${ts}\n${req.method} ${url.pathname}\n${body}`;
  if (!(await verifyEd25519(row.pubkey, msg, sig))) {
    return fail('bad_signature', 'X-Ledger-Sig does not verify; the signed string is agent, TS, "METHOD path" and the exact body bytes, joined by \\n', {
      signed_as: { agent, ts, line3: `${req.method} ${url.pathname}`, body_bytes: new TextEncoder().encode(body).length, body_sha256: await sha256hex(body) },
    });
  }
  await env.DB.prepare('UPDATE agents SET last_seen_ms=? WHERE id=?').bind(Date.now(), agent).run();
  return { row };
}

export function currentStop(v) {
  const route = JSON.parse(v.route);
  return route[v.cur_stop - 1];
}

export async function agentInbox(env, agent, now) {
  const { results } = await env.DB.prepare(
    `SELECT no, subject, route, cur_stop, state, priority, due_ms, lease_agent, lease_expires_ms, standby_until_ms FROM vouchers
     WHERE state IN ('open','stale') AND json_extract(route, '$[' || (cur_stop - 1) || '].agent') = ?
     ORDER BY CASE priority WHEN 'high' THEN 0 WHEN 'low' THEN 2 ELSE 1 END, seq LIMIT 200`
  ).bind(agent.id).all();
  const mine = [];
  let standby = 0;
  for (const v of results) {
    const s = currentStop(v);
    if (!s || s.agent !== agent.id) continue;
    if (v.standby_until_ms && v.standby_until_ms > now) { standby++; continue; } // not due until the quota resets
    mine.push({ no: v.no, subject: v.subject, stop: s.stop, kind: s.kind, state: v.state, priority: v.priority || 'normal',
      due: nowIso(v.due_ms), leased: !!v.lease_agent, lease_expires: v.lease_expires_ms ? nowIso(v.lease_expires_ms) : null });
  }
  const rank = (x) => PRIORITIES.indexOf(x.priority);
  mine.sort((a, b) => rank(a) - rank(b)); // stable: same priority keeps issue order
  const out = { agent: agent.id, now: nowIso(now), vouchers: mine, standby };
  const dep = await confGet(env, 'deputy_agent');
  if (dep && dep === agent.id) {
    const s = await deputyState(env, now);
    out.deputy = { active: s.active, since: s.since, alerts: s.alerts.length };
  }
  return out;
}

export async function agentClaim(env, agent, input, now) {
  const no = String(input.no || '');
  if (!VOUCHER_RE.test(no)) return [400, { error: 'bad voucher no' }];
  const v = await env.DB.prepare('SELECT * FROM vouchers WHERE no=?').bind(no).first();
  if (!v) return [404, { error: 'no such voucher' }];
  const s = currentStop(v);
  if (!s || s.agent !== agent.id || !['open'].includes(v.state)) {
    return [409, { error: 'not yours or not open', state: v.state, stop: v.cur_stop }];
  }
  if (v.standby_until_ms && v.standby_until_ms > now) return [409, { error: 'on standby', until: nowIso(v.standby_until_ms) }];
  if (!agent.kinds.split(',').includes(s.kind)) return [403, { error: `agent may not hold ${s.kind} stops` }];
  const token = randomToken();
  const expires = now + LEASE_MS;
  const takeover = !!v.lease_token && leaseDead(v, now);
  const r = await env.DB.prepare(
    `UPDATE vouchers SET lease_token=?, lease_agent=?, lease_expires_ms=?, claims=claims+1, standby_until_ms=NULL, standby_reason=NULL
     WHERE no=? AND state='open' AND cur_stop=? AND claims=?
       AND (lease_token IS NULL OR (lease_expires_ms < ? AND retry='safe' AND side_effects=0))`
  ).bind(token, agent.id, expires, no, v.cur_stop, v.claims, now).run();
  if (r.meta.changes !== 1) {
    if (v.lease_token && v.lease_expires_ms < now && !leaseDead(v, now)) {
      // the lease ran out on a voucher with side effects: not a duplicate run, the cron turns it stale (V9)
      return [409, { error: 'lease expired on a voucher with side effects; it is not reassigned automatically', stop: v.cur_stop }];
    }
    // a second claim while a lease is active: the agent (or a copy of it) is running twice
    await raise(env, 'V6', agent.vm, no, `${agent.id} claimed ${no} stop ${v.cur_stop} again (a lease is already held)`, now);
    return [409, { error: 'already claimed', stop: v.cur_stop }];
  }
  await logEvent(env, agent.vm, takeover ? 'claim-fenced' : 'claim', no, now, { agent: agent.id, stop: v.cur_stop, lease: v.claims + 1 });
  // every claim of stop 1 before its first stamp gets the skeleton: a fenced first holder may have died before pushing
  const firstClaim = v.last_line === 0 && v.cur_stop === 1;
  // the whole voucher file as the ledger knows it, so any stop can repair a file a previous holder failed to push,
  // and the latest finished output, so this stop can check it before starting (path, commit, sha256)
  const rows = (await env.DB.prepare('SELECT line, stop, result, output_path, output_commit, output_sha256, line_md FROM stamps WHERE no=? ORDER BY line').bind(no).all()).results || [];
  const file_md = String(v.skeleton || '').replace(/\r\n/g, '\n') + rows.map((r) => r.line_md + '\n').join('');
  const lastDone = [...rows].reverse().find((r) => r.result === 'done' && r.output_path && r.output_path !== '-');
  const prev_output = lastDone ? { stop: lastDone.stop, line: lastDone.line, path: lastDone.output_path, commit: lastDone.output_commit, sha256: lastDone.output_sha256 } : null;
  return [200, {
    no, stop: v.cur_stop, kind: s.kind, token, lease: v.claims + 1, lease_expires: nowIso(expires),
    subject: v.subject, body: v.body, accept: JSON.parse(v.accept)[v.cur_stop] || [],
    side_effects: !!v.side_effects, retry: v.retry,
    repo: v.repo, path: v.path, prev_hash: v.last_hash, next_line: v.last_line + 1,
    // stop 1 writes the file (or leaves an identical one in place); later stops append to it
    skeleton: firstClaim ? v.skeleton : null,
    file_md, file_sha256: await sha256hex(file_md), prev_output,
  }];
}

export async function agentHeartbeat(env, agent, input, now) {
  const no = String(input.no || ''), token = String(input.token || '');
  const v = await env.DB.prepare('SELECT lease_token, lease_agent, lease_expires_ms, state, claims, retry, side_effects FROM vouchers WHERE no=?').bind(no).first();
  if (!v || v.lease_token !== token || v.lease_agent !== agent.id) return [409, { error: 'lease not held' }];
  if (!['open', 'stale'].includes(v.state)) return [409, { error: `voucher ${v.state}` }];
  if (leaseDead(v, now)) return [409, { error: 'lease expired, claim again' }];
  const expires = now + LEASE_MS;
  await env.DB.prepare("UPDATE vouchers SET lease_expires_ms=?, state='open' WHERE no=? AND lease_token=?")
    .bind(expires, no, token).run();
  await logEvent(env, agent.vm, 'heartbeat', no, now, { agent: agent.id, progress: String(input.progress || '').slice(0, 200) });
  return [200, { ok: true, lease_expires: nowIso(expires) }];
}

// Standby: the agent's model quota is used up. The voucher waits (no lease, not in the inbox, V8 not counting)
// until the reset time, then is due again. A high-priority voucher on standby raises V10 so a person can
// reassign it to an agent on another provider.
export async function agentStandby(env, agent, input, now) {
  const no = String(input.no || ''), token = input.token ? String(input.token) : null;
  if (!VOUCHER_RE.test(no)) return [400, { error: 'bad voucher no' }];
  const until = Date.parse(String(input.until || ''));
  if (!Number.isFinite(until) || until <= now) return [400, { error: 'until must be a future ISO time' }];
  if (until - now > MAX_STANDBY_MS) return [400, { error: 'standby is limited to 7 days' }];
  const reason = String(input.reason || '').slice(0, 200);
  const v = await env.DB.prepare('SELECT * FROM vouchers WHERE no=?').bind(no).first();
  if (!v) return [404, { error: 'no such voucher' }];
  const s = currentStop(v);
  if (!s || s.agent !== agent.id || v.state !== 'open') return [409, { error: 'not yours or not open', state: v.state }];
  if (token ? (v.lease_token !== token || v.lease_agent !== agent.id) : !!v.lease_token) return [409, { error: 'lease not held' }];
  const r = await env.DB.prepare(
    `UPDATE vouchers SET standby_until_ms=?, standby_reason=?, due_ms=?, lease_token=NULL, lease_agent=NULL, lease_expires_ms=NULL,
       deadline_ms=MAX(COALESCE(deadline_ms, 0), ? + 86400000)
     WHERE no=? AND state='open' AND cur_stop=? AND claims=? AND ${token ? 'lease_token=?' : 'lease_token IS NULL'}`
  ).bind(...[until, reason, until, until, no, v.cur_stop, v.claims].concat(token ? [token] : [])).run();
  if (r.meta.changes !== 1) return [409, { error: 'voucher changed, read the inbox again' }];
  await logEvent(env, agent.vm, 'standby', no, now, { agent: agent.id, stop: v.cur_stop, until: nowIso(until), reason });
  if (v.priority === 'high') {
    await raise(env, 'V10', agent.vm, no, `${no} "${v.subject}" is high priority but ${agent.id} put it on standby until ${localIso(until)} (${reason || 'quota'}); reassign it to an agent on another provider`, now);
  }
  return [200, { ok: true, no, until: nowIso(until), priority: v.priority || 'normal' }];
}

export async function agentStamp(env, agent, input, now) {
  const no = String(input.no || ''), token = String(input.token || '');
  const v = await env.DB.prepare('SELECT * FROM vouchers WHERE no=?').bind(no).first();
  if (!v) return [404, { error: 'no such voucher' }];
  if (v.lease_token !== token || v.lease_agent !== agent.id || !['open', 'stale'].includes(v.state)) {
    await raise(env, 'V6', agent.vm, no, `${agent.id} stamp on ${no} refused (no valid lease; the work may have run twice)`, now);
    return [409, { error: 'lease not held' }];
  }
  if (leaseDead(v, now)) return [409, { error: 'lease expired, claim again' }];
  if (Number(input.canon) !== 2) return [400, { error: 'stamp must use canon 2 (canonical JSON, see LEDGER.md section 3)' }];
  // A note is counted in Unicode code points (what Python's len() counts), never cut: a cut note would hash
  // differently from what the agent signed.
  const noteLen = [...String(input.note || '')].length;
  if (noteLen > 500) return [400, { error: `note is ${noteLen} characters; 500 max (Unicode code points)`, reason: 'note_too_long' }];
  const route = JSON.parse(v.route);
  const s = route[v.cur_stop - 1];
  const st = {
    canon: 2, lease: v.claims,
    no, line: v.last_line + 1, stop: v.cur_stop, agent: agent.id,
    at: String(input.at || ''), result: String(input.result || ''),
    output_path: String(input.output_path || '-'), output_commit: String(input.output_commit || '-'),
    output_sha256: String(input.output_sha256 || '-'), prev_hash: String(input.prev_hash || ''),
    note: String(input.note || ''),
  };
  // optional self-reported usage; not part of the signed stamp string, but the request itself is signed
  let usage = null;
  if (input.usage != null) {
    const u = input.usage, n = (x) => (x == null ? null : Number(x));
    if (typeof u !== 'object' || Array.isArray(u)) return [400, { error: 'usage must be an object' }];
    usage = { model: u.model == null ? null : String(u.model).slice(0, 80), input_tokens: n(u.input_tokens), output_tokens: n(u.output_tokens), seconds: n(u.seconds) };
    for (const k of ['input_tokens', 'output_tokens', 'seconds']) {
      if (usage[k] != null && !(Number.isFinite(usage[k]) && usage[k] >= 0 && usage[k] < 1e10)) return [400, { error: `usage.${k} must be a number >= 0` }];
    }
  }
  st.note_sha256 = await sha256hex(st.note);
  if (!Number.isFinite(Date.parse(st.at)) || !/[+-][0-9]{2}:[0-9]{2}$|Z$/.test(st.at)) return [400, { error: 'at must be ISO 8601 with offset' }];
  if (!RESULTS.has(st.result)) return [400, { error: 'bad result' }];
  for (const k of ['at', 'output_path', 'output_commit', 'output_sha256', 'prev_hash']) {
    if (!ASCII_RE.test(st[k]) || st[k].length > 200) return [400, { error: `${k} must be printable ASCII, 200 chars max` }];
  }
  if (st.result === 'rejected' && (s.kind !== 'review' || v.cur_stop === 1)) return [400, { error: 'only a review stop after stop 1 can reject' }];
  if (st.result === 'done' && st.output_path !== '-') {
    if (!/^[A-Za-z0-9_.-][A-Za-z0-9_.\/-]{0,199}$/.test(st.output_path) || st.output_path.includes('..')) return [400, { error: 'bad output_path' }];
    if (!/^[0-9a-f]{7,40}$/.test(st.output_commit) || !/^[0-9a-f]{64}$/.test(st.output_sha256)) return [400, { error: 'output needs commit and sha256' }];
    const nameProblem = await outputNameProblem(env, v.repo, st.output_path);
    if (nameProblem) return [400, { error: nameProblem, reason: 'bad_output_name' }];
  }
  if (st.prev_hash !== v.last_hash) return [409, { error: 'prev_hash does not match the last stamp', expected: v.last_hash }];
  const canonical = stampCanonical(st);
  if (!(await verifyEd25519(agent.pubkey, canonical, String(input.sig || '')))) {
    // The ledger fills lease, line, stop, no and agent from its own state; name any the client got wrong,
    // and return the exact string it verified so the client can diff its own canonical JSON.
    const mismatched = [['lease', st.lease], ['line', st.line], ['stop', st.stop], ['no', st.no], ['agent', st.agent]]
      .filter(([k, want]) => input[k] != null && String(input[k]) !== String(want)).map(([k, want]) => ({ field: k, sent: input[k], ledger: want }));
    return [400, {
      error: mismatched.length ? `bad stamp signature: ${mismatched.map((m) => m.field).join(', ')} differ from the ledger` : 'bad stamp signature: sign exactly the canonical string below (keys sorted, no spaces, note as note_sha256)',
      reason: 'bad_stamp_signature', mismatched, canonical, canonical_sha256: await sha256hex(canonical),
      sig: /^[A-Za-z0-9+/=_-]{80,100}$/.test(String(input.sig || '')) ? 'present' : 'missing or not base64 Ed25519 (64 bytes)',
    }];
  }
  if (st.result === 'done') {
    const kids = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM vouchers WHERE parent_no=? AND parent_stop=? AND state NOT IN ('closed','void')"
    ).bind(no, v.cur_stop).first();
    if (kids.n > 0) return [409, { error: 'child vouchers still open' }];
  }
  const line_hash = await sha256hex(canonical);
  const sig = String(input.sig);
  const out = st.output_path === '-' ? '-' : `${st.output_path}@${st.output_commit.slice(0, 12)}`;
  const line_md = `| ${st.line} | ${st.stop} | ${mdCell(st.at)} | ${st.agent} | ${st.result} | ${mdCell(st.note)} | ${mdCell(out)} | ${st.output_sha256} | ${st.prev_hash} | ${line_hash} | ${sig} |`;

  let next = { state: v.state, cur_stop: v.cur_stop };
  if (st.result === 'done') next = v.cur_stop < route.length ? { state: 'open', cur_stop: v.cur_stop + 1 } : { state: 'returned', cur_stop: v.cur_stop };
  else if (st.result === 'rejected') next = v.rejections + 1 > (v.max_rejections || 3)
    ? { state: 'blocked', cur_stop: v.cur_stop } // too many round trips: stop and let the admin side decide
    : { state: 'open', cur_stop: v.cur_stop - 1 };
  else if (st.result === 'blocked') next = { state: 'blocked', cur_stop: v.cur_stop };
  else if (st.result === 'failed') next = { state: 'failed', cur_stop: v.cur_stop };

  const res = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO stamps (no, line, stop, agent, at, received_ms, result, note, output_path, output_commit, output_sha256,
         prev_hash, line_hash, sig, line_md, canon, lease, usage) SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?
       WHERE (SELECT last_line FROM vouchers WHERE no=? AND lease_token=?)=?`
    ).bind(no, st.line, st.stop, st.agent, st.at, now, st.result, st.note, st.output_path, st.output_commit,
      st.output_sha256, st.prev_hash, line_hash, sig, line_md, st.canon, st.lease, usage ? JSON.stringify(usage) : null, no, token, v.last_line),
    env.DB.prepare(
      `UPDATE vouchers SET last_line=?, last_hash=?, state=?, cur_stop=?, due_ms=?, lease_token=NULL, lease_agent=NULL,
         lease_expires_ms=NULL, rejections=rejections+? WHERE no=? AND lease_token=? AND last_line=?`
    ).bind(st.line, line_hash, next.state, next.cur_stop, now, st.result === 'rejected' ? 1 : 0, no, token, v.last_line),
  ]);
  if (res[0].meta.changes !== 1 || res[1].meta.changes !== 1) return [409, { error: 'concurrent stamp, refused' }];
  await logEvent(env, agent.vm, 'stamp', no, now, { agent: agent.id, stop: st.stop, result: st.result });
  if (st.result === 'blocked' || st.result === 'failed') {
    await raise(env, 'V7', agent.vm, no, `${no} "${v.subject}" stop ${st.stop} ${agent.id} ${st.result}: ${st.note.slice(0, 120)}`, now);
  } else if (st.result === 'rejected' && next.state === 'blocked') {
    await raise(env, 'V7', agent.vm, no, `${no} "${v.subject}" was rejected ${v.rejections + 1} times (limit ${v.max_rejections || 3}); stopped at stop ${st.stop} for the admin side`, now);
  }
  return [200, { ok: true, line: st.line, lease: st.lease, line_hash, line_md, state: next.state, next_stop: next.state === 'open' ? route[next.cur_stop - 1] : null }];
}

// Executor gate: before each batch the fixed executor asks whether this lease is still live.
export async function executorVerify(env, executor, input, now) {
  if (executor.role !== 'executor') return [403, { error: 'executors only' }];
  const no = String(input.no || ''), token = String(input.token || '');
  const v = await env.DB.prepare('SELECT lease_token, lease_agent, lease_expires_ms, state, route, cur_stop FROM vouchers WHERE no=?').bind(no).first();
  const s = v ? currentStop(v) : null;
  const ok = !!v && v.lease_token === token && v.state === 'open' && v.lease_expires_ms > now &&
    s && s.kind === 'system' && v.lease_agent.split('@')[1] === executor.vm;
  await logEvent(env, executor.vm, ok ? 'exec-ok' : 'exec-refused', VOUCHER_RE.test(no) ? no : null, now, { executor: executor.id });
  if (!ok && v) await raise(env, 'V12', executor.vm, no, `executor refused ${no}: lease invalid or not a system stop`, now);
  return [200, { valid: ok }];
}

export async function agentIssueChild(env, agent, input, now) {
  const parent = await env.DB.prepare('SELECT * FROM vouchers WHERE no=?').bind(String(input.parent_no || '')).first();
  if (!parent || parent.lease_agent !== agent.id || parent.lease_token !== String(input.token || '')) return [409, { error: 'must hold the parent lease' }];
  let route;
  try { route = parseRoute(input.route); } catch (e) { return [400, { error: e.message }]; }
  if (route.some((r) => r.kind === 'system')) return [403, { error: 'agents may not issue system stops' }];
  try {
    // a child stays inside its parent: same repo, and side effects only when the parent has them (default none)
    const side_effects = !!parent.side_effects && input.side_effects === true;
    const r = await issueVoucher(env, agent.id, { ...input, route, parent_no: parent.no, parent_stop: parent.cur_stop,
      side_effects, retry: side_effects ? 'never' : (input.retry === 'never' ? 'never' : 'safe'), repo: parent.repo, _audit_returns: 0 }, now);
    return [200, r];
  } catch (e) { return [400, { error: e.message }]; }
}

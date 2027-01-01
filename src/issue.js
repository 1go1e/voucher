import { AGENT_RE, DAY, DEFAULT_REPO, sha256hex } from './core.js';
import { MAX_VOUCHER_BODY, PRIORITIES, RULE_TYPES, STOP_KINDS, localDate, localIso, nowIso, randomToken, stable, unsafePattern } from './ledger-base.js';
import { raise } from './orders.js';

// ---------------------------------------------------------------- validation
export function parseRoute(route) {
  if (!Array.isArray(route) || route.length < 1 || route.length > 8) throw new Error('route: 1-8 stops');
  return route.map((r, i) => {
    const agent = String(r.agent || '');
    const kind = String(r.kind || 'agent');
    if (!AGENT_RE.test(agent)) throw new Error(`route[${i}].agent invalid`);
    if (!STOP_KINDS.has(kind)) throw new Error(`route[${i}].kind invalid`);
    return { stop: i + 1, agent, kind };
  });
}

export function parseAccept(accept, nStops) {
  const out = {};
  if (accept == null) return out;
  if (typeof accept !== 'object' || Array.isArray(accept)) throw new Error('accept: object keyed by stop');
  for (const [k, rules] of Object.entries(accept)) {
    const stop = Number(k);
    if (!Number.isInteger(stop) || stop < 1 || stop > nStops) throw new Error(`accept: bad stop ${k}`);
    if (!Array.isArray(rules) || rules.length > 10) throw new Error(`accept[${k}]: up to 10 rules`);
    out[stop] = rules.map((r, i) => {
      const type = String(r.type || '');
      if (!RULE_TYPES.has(type)) throw new Error(`accept[${k}][${i}].type invalid`);
      const rule = { type };
      if (type === 'min_bytes') { rule.n = Number(r.n); if (!(rule.n >= 1)) throw new Error('min_bytes.n'); }
      if (type === 'contains') { rule.text = String(r.text || '').slice(0, 200); if (!rule.text) throw new Error('contains.text'); }
      if (type === 'min_count') {
        rule.pattern = String(r.pattern || '').slice(0, 200); rule.n = Number(r.n);
        try { new RegExp(rule.pattern, 'gm'); } catch { throw new Error('min_count.pattern'); }
        const bad = unsafePattern(rule.pattern);
        if (bad) throw new Error(`min_count.pattern: ${bad}`);
        if (!rule.pattern || !(rule.n >= 1)) throw new Error('min_count');
      }
      if (type === 'manual') rule.text = String(r.text || '').slice(0, 300);
      return rule;
    });
  }
  return out;
}

// ---------------------------------------------------------------- issue (Claude via Access/MCP, or agent child)
export function renderSkeleton(h, body) {
  const routeYaml = h.route.map((r) => `  - {stop: ${r.stop}, agent: ${r.agent}, kind: ${r.kind}}`).join('\n');
  const acceptYaml = Object.keys(h.accept).length
    ? Object.entries(h.accept).map(([s, rules]) => `  "${s}": ${JSON.stringify(rules)}`).join('\n')
    : '  {}';
  return [
    '---',
    `voucher: ${h.no}`,
    `seq: ${h.seq}`,
    `issued: ${h.issued}`,
    `by: ${JSON.stringify(h.by)}`,
    `subject: ${JSON.stringify(h.subject)}`,
    `parent: ${h.parent || 'null'}`, // front matter must stay valid YAML (GitHub parses it); a bare - would start a list
    `side_effects: ${h.side_effects ? 'yes' : 'no'}`,
    `retry: ${h.retry}`,
    `priority: ${h.priority}`,
    'route:',
    routeYaml,
    'accept:',
    acceptYaml,
    `body_sha256: ${h.body_sha256}`,
    `header_sha256: ${h.header_sha256}`,
    '---',
    '',
    '## Body',
    '',
    body.trim(),
    '',
    '## Stamps (append one line at the end only; never edit earlier lines)',
    '',
    '| line | stop | time | agent | result | note | output | sha256 | prev hash | line hash | signature |',
    '|---|---|---|---|---|---|---|---|---|---|---|',
    '',
  ].join('\n');
}

export async function issueVoucher(env, by, input, now = Date.now()) {
  const subject = String(input.subject || '').trim().slice(0, 120);
  const body = String(input.body || '');
  if (!subject) throw new Error('subject required');
  if (!body.trim() || body.length > MAX_VOUCHER_BODY) throw new Error('body required, max 20KB');
  const route = parseRoute(input.route);
  const accept = parseAccept(input.accept, route.length);
  const side_effects = input.side_effects === false || input.side_effects === 'no' ? 0 : 1;
  const retry = input.retry === 'safe' && !side_effects ? 'safe' : 'never';
  const notify = input.notify ? 1 : 0;
  const priority = PRIORITIES.includes(input.priority) ? input.priority : 'normal';
  const maxRej = Number.isInteger(Number(input.max_rejections)) && Number(input.max_rejections) >= 1 && Number(input.max_rejections) <= 10 ? Number(input.max_rejections) : 3;
  const repo = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(input.repo || '') ? input.repo : DEFAULT_REPO;
  const deadline_ms = Number.isFinite(Date.parse(input.deadline || '')) ? Date.parse(input.deadline) : now + 2 * DAY;
  const parent = input.parent_no || null;
  const parent_stop = parent ? Number(input.parent_stop) || null : null;
  const body_sha256 = await sha256hex(body.trim());

  // Reserve the next number and insert in one transaction: gap-free.
  const seqRow = await env.DB.prepare("SELECT n FROM ledger_seq WHERE k='voucher'").first();
  if (!seqRow) throw new Error('ledger not initialised (run schema.sql)');
  for (let attempt = 0; attempt < 3; attempt++) {
    const cur = (await env.DB.prepare("SELECT n FROM ledger_seq WHERE k='voucher'").first()).n;
    const seq = cur + 1;
    const no = `V-${localDate(now)}-${String(seq).padStart(5, '0')}`;
    const issued = localIso(now);
    const hdr = { no, seq, issued, by, subject, parent, side_effects: !!side_effects, retry, priority, route, accept, body_sha256, repo };
    const header_sha256 = await sha256hex(stable(hdr));
    const skeleton = renderSkeleton({ ...hdr, header_sha256 }, body);
    const path = `vouchers/${no.slice(2, 6)}-${no.slice(6, 8)}/${no}.md`;
    let res;
    try {
    res = await env.DB.batch([
      env.DB.prepare("UPDATE ledger_seq SET n=n+1 WHERE k='voucher' AND n=?").bind(cur),
      env.DB.prepare(
        `INSERT INTO vouchers (no, seq, issued_ms, issued_by, subject, body, route, accept, side_effects, retry, notify, priority,
           deadline_ms, repo, path, header_sha256, skeleton, parent_no, parent_stop, state, cur_stop, due_ms, last_hash, max_rejections, audit_returns)
         SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'open',1,?,?,?,? WHERE changes()=1 AND (SELECT n FROM ledger_seq WHERE k='voucher')=?`
      ).bind(no, seq, now, by, subject, body.trim(), JSON.stringify(route), JSON.stringify(accept), side_effects, retry,
        notify, priority, deadline_ms, repo, path, header_sha256, skeleton, parent, parent_stop, now, header_sha256, maxRej,
        Number.isInteger(input._audit_returns) ? input._audit_returns : 0, seq),
    ]);
    } catch (e) { continue; } // lost a race on the number (UNIQUE); the batch rolled back, try the next one
    if (res[0].meta.changes === 1 && res[1].meta.changes === 1) {
      await logEvent(env, route[0].agent.split('@')[1], 'issued', no, now, { by, subject: subject.slice(0, 80) });
      return { no, seq, path, repo, header_sha256, priority, first_stop: route[0], state: 'open' };
    }
    if (res[0].meta.changes === 1 && res[1].meta.changes === 0) {
      // should not happen inside one batch transaction; record so V1 can see it
      await raise(env, 'V1', null, null, `voucher number ${no} was reserved but never written (the sequence may have a gap)`, now);
    }
  }
  throw new Error('could not reserve a voucher number, retry');
}

// Ledger activity also goes into events, so /summary and rules R1–R5 see one timeline.
export async function logEvent(env, vm, kind, no, now, detail) {
  const at = nowIso(now);
  const id = await sha256hex(`ledger|${vm}|${kind}|${no}|${at}|${randomToken()}`);
  await env.DB.prepare(
    'INSERT OR IGNORE INTO events (id, vm, kind, order_id, at, at_ms, received_ms, source, detail) VALUES (?,?,?,?,?,?,?,?,?)'
  ).bind(id, vm || 'ledger', `v:${kind}`, no, at, now, now, 'ledger', JSON.stringify(detail || {}).slice(0, 2048)).run();
}

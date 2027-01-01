import { DAY, HOUR, KINDS, MAX_BODY, MAX_EVENTS, MIN, ORDER_RE, SKEW_MS, SOURCES, TZ_MS, VMS, json, sha256hex, verifyVm } from './core.js';
import { suggestFor } from './ledger-base.js';

// ---------------------------------------------------------------- ingest
export async function ingest(req, env) {
  const vm = (req.headers.get('X-Audit-VM') || '').toLowerCase();
  const ts = req.headers.get('X-Audit-TS') || '';
  const sig = req.headers.get('X-Audit-Sig') || '';
  if (!VMS.includes(vm) || !/^[0-9]{10}$/.test(ts) || !sig) return json({ error: 'forbidden' }, 403);
  if (Math.abs(Date.now() - Number(ts) * 1000) > SKEW_MS) return json({ error: 'forbidden' }, 403);
  const len = Number(req.headers.get('content-length') || '0');
  if (len > MAX_BODY) return json({ error: 'too large' }, 413);
  const body = await req.text();
  if (body.length > MAX_BODY) return json({ error: 'too large' }, 413);
  if (!(await verifyVm(env, vm, ts, sig, body))) return json({ error: 'forbidden' }, 403);

  let data;
  try { data = JSON.parse(body); } catch { return json({ error: 'bad json' }, 400); }
  const evs = Array.isArray(data.events) ? data.events : [];
  if (evs.length > MAX_EVENTS) return json({ error: 'too many events' }, 400);

  const now = Date.now();
  const stmts = [];
  const rejected = [];
  const accepted = [];   // events that reached an INSERT, same order as stmts
  for (const e of evs) {
    const kind = String(e.kind || '');
    const order = e.order_id == null ? null : String(e.order_id);
    const at = String(e.at || '');
    const atMs = Date.parse(at);
    const source = e.source == null ? null : String(e.source);
    if (!KINDS.has(kind) || (order !== null && !ORDER_RE.test(order)) || !Number.isFinite(atMs) ||
        (source !== null && !SOURCES.has(source)) || (kind !== 'tick' && order === null && kind !== 'deferred' && kind !== 'paused')) {
      rejected.push(e.kind || '?');
      continue;
    }
    if (atMs > now + SKEW_MS || atMs < now - 14 * DAY) { rejected.push(kind); continue; }
    let detail = e.detail == null ? null : JSON.stringify(e.detail);
    if (detail && detail.length > 2048) detail = detail.slice(0, 2048);
    const openNo = Number.isInteger(e.open_no) ? e.open_no : null;
    const paused = kind === 'tick' ? (e.paused ? 1 : 0) : null;
    const id = await sha256hex(`${vm}|${kind}|${order ?? ''}|${at}|${source ?? ''}`);
    accepted.push(e);
    stmts.push(env.DB.prepare(
      'INSERT OR IGNORE INTO events (id, vm, kind, order_id, at, at_ms, received_ms, source, open_no, paused, detail) VALUES (?,?,?,?,?,?,?,?,?,?,?)'
    ).bind(id, vm, kind, order, at, atMs, now, source, openNo, paused, detail));
  }
  let inserted = 0;
  const fresh = [];      // only events stored for the first time: a resent batch must not count twice
  if (stmts.length) {
    const res = await env.DB.batch(stmts);
    res.forEach((r, i) => { if (r.meta?.changes) { inserted += r.meta.changes; fresh.push(accepted[i]); } });
  }

  // R1 at ingest time: an "opened"/"ack" for an order this VM already finished with done
  for (const e of fresh) {
    if ((e.kind === 'opened' || e.kind === 'ack') && e.order_id && ORDER_RE.test(e.order_id)) {
      const atMs = Date.parse(e.at);
      const prior = await env.DB.prepare(
        "SELECT MIN(at) AS first_done FROM events WHERE order_id=? AND vm=? AND kind='done' AND at_ms < ?"
      ).bind(e.order_id, vm, atMs).first();
      if (prior && prior.first_done) {
        await raise(env, 'R1', vm, e.order_id,
          `${vm} reran finished order ${e.order_id}: done at ${prior.first_done}, then ${e.kind} again at ${e.at}`, now);
      }
    }
  }

  const alerts = await takeAlerts(env, vm, now);
  return json({ ok: true, inserted, rejected, alerts });
}

// ---------------------------------------------------------------- alerts
export async function raise(env, rule, vm, order, message, now) {
  const key = `${rule}:${vm || '-'}:${order || '-'}`;
  await env.DB.prepare(
    `INSERT INTO alerts (key, rule, vm, order_id, message, first_ms, last_ms, count)
     VALUES (?,?,?,?,?,?,?,1)
     ON CONFLICT(key) DO UPDATE SET message=excluded.message, last_ms=excluded.last_ms,
       count=alerts.count+1,
       first_ms=CASE WHEN alerts.resolved_ms IS NOT NULL THEN excluded.first_ms ELSE alerts.first_ms END,
       delivered_to=CASE WHEN alerts.resolved_ms IS NOT NULL THEN NULL ELSE alerts.delivered_to END,
       delivered_ms=CASE WHEN alerts.resolved_ms IS NOT NULL THEN NULL ELSE alerts.delivered_ms END,
       resolved_ms=NULL`
  ).bind(key, rule, vm, order, message, now, now).run();
  return key;
}

// Hand undelivered (or 2h-stale) open alerts to the calling VM, once.
export async function takeAlerts(env, vm, now) {
  const { results } = await env.DB.prepare(
    `SELECT key, rule, vm, order_id, message, first_ms, count FROM alerts
     WHERE resolved_ms IS NULL AND (delivered_ms IS NULL OR delivered_ms < ?)
     ORDER BY first_ms LIMIT 10`
  ).bind(now - 2 * HOUR).all();
  if (!results.length) return [];
  await env.DB.batch(results.map((a) =>
    env.DB.prepare('UPDATE alerts SET delivered_to=?, delivered_ms=? WHERE key=?').bind(vm, now, a.key)));
  return results.map((a) => ({ key: a.key, rule: a.rule, vm: a.vm, order_id: a.order_id, message: a.message,
    since: new Date(a.first_ms).toISOString(), count: a.count }));
}

// ---------------------------------------------------------------- reconcile (cron)
export const localMinute = (ms) => new Date(ms + TZ_MS).toISOString().slice(0, 16).replace('T', ' ');

export async function reconcile(env, now = Date.now()) {
  const active = new Set();
  const since24 = now - DAY;

  // R1: opened/ack after a done of the same order on the same VM (last 24h)
  {
    const { results } = await env.DB.prepare(
      `SELECT e.vm, e.order_id, COUNT(*) AS n, MIN(e.at_ms) AS first_ms,
              (SELECT MIN(d.at_ms) FROM events d WHERE d.order_id=e.order_id AND d.vm=e.vm AND d.kind='done') AS done_ms
       FROM events e
       WHERE e.kind IN ('opened','ack') AND e.at_ms > ? AND e.order_id IS NOT NULL
       GROUP BY e.vm, e.order_id`
    ).bind(since24).all();
    for (const r of results) {
      if (r.done_ms && r.done_ms < now) {
        const after = await env.DB.prepare(
          "SELECT COUNT(*) AS n FROM events WHERE order_id=? AND vm=? AND kind IN ('opened','ack') AND at_ms > ? AND at_ms > ?"
        ).bind(r.order_id, r.vm, r.done_ms, since24).first();
        if (after.n > 0) {
          active.add(await raise(env, 'R1', r.vm, r.order_id,
            `${r.vm} reran finished order ${r.order_id}: done at ${localMinute(r.done_ms)}, then opened ${after.n} more times within 24 hours`, now));
        }
      }
    }
  }

  // R2: opened >=2 in 2h, or failed >=3 in 1h, same order
  {
    const { results } = await env.DB.prepare(
      `SELECT vm, order_id, kind, COUNT(*) AS n FROM events
       WHERE ((kind='opened' AND at_ms > ?) OR (kind='failed' AND at_ms > ?)) AND order_id IS NOT NULL
       GROUP BY vm, order_id, kind`
    ).bind(now - 2 * HOUR, now - HOUR).all();
    for (const r of results) {
      if ((r.kind === 'opened' && r.n >= 2) || (r.kind === 'failed' && r.n >= 3)) {
        active.add(await raise(env, 'R2', r.vm, r.order_id,
          r.kind === 'opened' ? `${r.vm} opened ${r.order_id} ${r.n} times within 2 hours`
                              : `${r.vm} failed ${r.order_id} ${r.n} times within 1 hour`, now));
      }
    }
  }

  // R3: ack without done/failed after max(2h, batches*40m+20m)
  {
    const { results } = await env.DB.prepare(
      `SELECT a.vm, a.order_id, MAX(a.at_ms) AS ack_ms, MAX(a.detail) AS detail FROM events a
       WHERE a.kind='ack' AND a.at_ms > ? AND a.order_id IS NOT NULL
       GROUP BY a.vm, a.order_id`
    ).bind(now - 3 * DAY).all();
    for (const r of results) {
      const fin = await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM events WHERE order_id=? AND vm=? AND kind IN ('done','failed') AND at_ms >= ?"
      ).bind(r.order_id, r.vm, r.ack_ms).first();
      if (fin.n > 0) continue;
      let batches = 1;
      try { batches = Math.max(1, Number(JSON.parse(r.detail || '{}').batches) || 1); } catch {}
      const limit = Math.max(2 * HOUR, batches * 40 * MIN + 20 * MIN);
      if (now - r.ack_ms > limit) {
        active.add(await raise(env, 'R3', r.vm, r.order_id,
          `${r.vm} acked ${r.order_id} at ${localMinute(r.ack_ms)} and has not reported done/failed since`, now));
      }
    }
  }

  // R4: no tick for 30 min;  R5: paused for 2h
  for (const vm of VMS) {
    const last = await env.DB.prepare(
      "SELECT MAX(at_ms) AS t FROM events WHERE vm=? AND kind='tick'"
    ).bind(vm).first();
    if (last && last.t) {
      // a long batch can hold the runner (a host may send its tick only after taking the run lock),
      // so while this VM has an order acked and not finished within 4h, allow up to 4h of silence
      const open = await env.DB.prepare(
        `SELECT COUNT(*) AS n FROM events a WHERE a.vm=? AND a.kind='ack' AND a.at_ms > ?
           AND NOT EXISTS (SELECT 1 FROM events f WHERE f.vm=a.vm AND f.order_id=a.order_id
                           AND f.kind IN ('done','failed') AND f.at_ms >= a.at_ms)`
      ).bind(vm, now - 4 * HOUR).first();
      const quiet = open && open.n > 0 ? 4 * HOUR : 30 * MIN;
      if (now - last.t > quiet) {
        active.add(await raise(env, 'R4', vm, null, `${vm} order-runner has not reported since ${localMinute(last.t)} (over ${quiet === 30 * MIN ? '30 minutes' : '4 hours, with orders running'})`, now));
      }
      const unpaused = await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM events WHERE vm=? AND kind='tick' AND at_ms > ? AND paused=0"
      ).bind(vm, now - 2 * HOUR).first();
      const pausedTicks = await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM events WHERE vm=? AND kind='tick' AND at_ms > ? AND paused=1"
      ).bind(vm, now - 2 * HOUR).first();
      const firstPaused = await env.DB.prepare(
        "SELECT MIN(at_ms) AS t FROM events WHERE vm=? AND kind='tick' AND paused=1 AND at_ms > ?"
      ).bind(vm, now - 3 * HOUR).first();
      if (unpaused.n === 0 && pausedTicks.n > 0 && firstPaused.t && now - firstPaused.t > 2 * HOUR) {
        active.add(await raise(env, 'R5', vm, null, `${vm} order-runner has been paused for over 2 hours`, now));
      }
    }
  }

  // resolve alerts whose condition no longer holds (R1 stays 24h after the last sighting)
  const { results: open } = await env.DB.prepare(
    "SELECT key, rule, last_ms FROM alerts WHERE resolved_ms IS NULL AND rule LIKE 'R%'"
  ).all();
  const res = open.filter((a) => !active.has(a.key) && (a.rule !== 'R1' || now - a.last_ms > DAY));
  if (res.length) await env.DB.batch(res.map((a) =>
    env.DB.prepare('UPDATE alerts SET resolved_ms=? WHERE key=?').bind(now, a.key)));

  // retention: 90 days
  await env.DB.prepare('DELETE FROM events WHERE at_ms < ?').bind(now - 90 * DAY).run();
  await env.DB.prepare('DELETE FROM alerts WHERE resolved_ms IS NOT NULL AND resolved_ms < ?').bind(now - 90 * DAY).run();
  return { active: [...active], resolved: res.map((a) => a.key) };
}

export async function summary(env) {
  const now = Date.now();
  const vms = {};
  for (const vm of VMS) {
    const t = await env.DB.prepare(
      "SELECT at, paused, detail FROM events WHERE vm=? AND kind='tick' ORDER BY at_ms DESC LIMIT 1"
    ).bind(vm).first();
    vms[vm] = t || null;
  }
  const { results: alerts } = await env.DB.prepare(
    'SELECT key, rule, vm, order_id, message, first_ms, last_ms, count, resolved_ms, delivered_to, delivered_ms FROM alerts ORDER BY last_ms DESC LIMIT 50'
  ).all();
  const { results: events } = await env.DB.prepare(
    "SELECT vm, kind, order_id, at, source, open_no, detail FROM events WHERE kind<>'tick' ORDER BY at_ms DESC LIMIT 50"
  ).all();
  // each open alert carries one line of advice (suggest); nothing acts on it
  const withAdvice = alerts.map((a) => (a.resolved_ms ? a : { ...a, suggest: suggestFor(a.rule) }));
  return json({ now: new Date(now).toISOString(), vms, alerts: withAdvice, events });
}

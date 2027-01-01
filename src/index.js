// voucher — a Cloudflare Worker + D1 ledger for agents on your own hosts.
// Voucher ledger: /v2/agent/* (agents, Ed25519), /v2/* and /mcp (admin, Cloudflare Access), audit V1–V10,
//     and a deputy agent that may do a few fixed things while the admin side is quiet.
// Order-runner audit: hosts POST signed events to /ingest (Ed25519; only public keys live here, no shared
//     secret); cron applies rules R1–R5 and stores alerts, which are handed back to the host on its next ingest.
// Read:  GET /summary behind Cloudflare Access (JWT verified again here).
// All deployment-specific values come from env (see wrangler.toml.example); nothing is hard-coded.

// Set from env at the start of every request / cron run (see configure()).
let VMS = [];
let AGENT_RE = /^$/;
let DEFAULT_REPO = '';
let TZ_MS = 0, TZ_SUFFIX = 'Z';
let LEDGER_NAME = 'voucher';
function configure(env) {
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
const KINDS = new Set(['tick', 'opened', 'ack', 'done', 'failed', 'skip', 'deferred', 'paused']);
const ORDER_RE = /^ORD-[0-9]{8}-[0-9]{4}-[a-z0-9-]+$/;
const SOURCES = new Set(['repo', 'mcp', 'local', 'timer', 'interactive']);
const MAX_BODY = 32 * 1024;
const MAX_EVENTS = 50;
const SKEW_MS = 5 * 60 * 1000;
const MIN = 60 * 1000, HOUR = 60 * MIN, DAY = 24 * HOUR;

const json = (o, status = 200) =>
  new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });

function b64ToBytes(b64) {
  const s = atob(b64.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(b64.length / 4) * 4, '='));
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

async function sha256hex(text) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function verifyVm(env, vm, ts, sigB64, body) {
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

// ---------------------------------------------------------------- Access JWT
let certCache = { at: 0, keys: null };
async function accessKeys(env) {
  if (certCache.keys && Date.now() - certCache.at < HOUR) return certCache.keys;
  const r = await fetch(`${env.ACCESS_TEAM}/cdn-cgi/access/certs`);
  const j = await r.json();
  certCache = { at: Date.now(), keys: j.keys || [] };
  return certCache.keys;
}

async function verifyAccess(req, env) {
  const tok = req.headers.get('Cf-Access-Jwt-Assertion');
  if (!tok || !env.ACCESS_TEAM || !env.ACCESS_AUD || !env.ALLOWED_EMAIL) return false;
  const parts = tok.split('.');
  if (parts.length !== 3) return false;
  let header, payload;
  try {
    header = JSON.parse(new TextDecoder().decode(b64ToBytes(parts[0])));
    payload = JSON.parse(new TextDecoder().decode(b64ToBytes(parts[1])));
  } catch { return false; }
  if (header.alg !== 'RS256') return false;
  const jwk = (await accessKeys(env)).find((k) => k.kid === header.kid);
  if (!jwk) return false;
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64ToBytes(parts[2]),
    new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
  if (!ok) return false;
  const now = Date.now() / 1000;
  const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!aud.includes(env.ACCESS_AUD)) return false;
  if (payload.iss !== env.ACCESS_TEAM) return false;
  if (typeof payload.exp !== 'number' || payload.exp < now - 30) return false;
  if (typeof payload.nbf === 'number' && payload.nbf > now + 30) return false;
  const email = (payload.email || '').toLowerCase();
  return email === env.ALLOWED_EMAIL.toLowerCase() ? email : false;
}

// ---------------------------------------------------------------- ingest
async function ingest(req, env) {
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
async function raise(env, rule, vm, order, message, now) {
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
async function takeAlerts(env, vm, now) {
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
const localMinute = (ms) => new Date(ms + TZ_MS).toISOString().slice(0, 16).replace('T', ' ');

async function reconcile(env, now = Date.now()) {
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

async function summary(env) {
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
  return json({ now: new Date(now).toISOString(), vms, alerts, events });
}

// ================================================================ voucher ledger
// A voucher is a pre-numbered order that travels a fixed route of stops (agents). Each stop
// claims it (one lease at a time), does the work and stamps one signed, hash-chained line.
// Notifications never carry the body: only a successful claim returns it.
// Audit (V1–V5) runs in cron, in code, against D1 and the voucher file in the repo.

const VOUCHER_RE = /^V-[0-9]{8}-[0-9]{5}$/;
const STOP_KINDS = new Set(['agent', 'note', 'review', 'system']);
const RESULTS = new Set(['done', 'rejected', 'blocked', 'failed']);
const PRIORITIES = ['high', 'normal', 'low']; // inbox order
const MAX_STANDBY_MS = 7 * DAY;
const MAX_AUDIT_RETURNS = 2;            // automatic returns after a failed audit, per chain
const AUDIT_RETURN_AFTER_MS = 2 * HOUR; // give a late push this long before returning

// Deputy (v2.3): tables added after the first release; CREATE IF NOT EXISTS is safe on any ledger.
const DEPUTY_TABLES = [
  'CREATE TABLE IF NOT EXISTS ledger_conf (k TEXT PRIMARY KEY, v TEXT)',
  'CREATE TABLE IF NOT EXISTS deputy_templates (id TEXT PRIMARY KEY, spec TEXT NOT NULL, created_ms INTEGER NOT NULL)',
  `CREATE TABLE IF NOT EXISTS deputy_log (id INTEGER PRIMARY KEY AUTOINCREMENT, at_ms INTEGER NOT NULL, agent TEXT NOT NULL,
     op TEXT NOT NULL, no TEXT, detail TEXT, seen_ms INTEGER)`,
];
const DEPUTY_AFTER_MS = 30 * MIN;         // an actionable alert open this long with no admin call -> deputy mode
const DEPUTY_DAILY = 5;                   // vouchers a deputy may create per 24 hours (reissues + templates)
const DEPUTY_RULES = ['V4', 'V7', 'V8', 'V9', 'V10'];
const REASSIGN_RULES = ['V8', 'V9', 'V10'];
const TEMPLATE_RE = /^[a-z][a-z0-9-]{1,40}$/;

// Columns added after the first release. D1 has no "ADD COLUMN IF NOT EXISTS", so try once per isolate
// and ignore "duplicate column" (a fresh schema.sql already has them).
const schemaChecked = new WeakSet();
async function upgradeSchema(env) {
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
const RULE_TYPES = new Set(['exists', 'min_bytes', 'contains', 'min_count', 'manual']);
const LEASE_MS = 20 * MIN;
const MAX_LEASE_MS = 3 * HOUR;
const UNCLAIMED_ALERT_MS = 45 * MIN;
const MAX_VOUCHER_BODY = 20 * 1024;
const LEDGER_SKEW_MS = 5 * MIN;

const nowIso = (ms) => new Date(ms).toISOString();
const localDate = (ms) => new Date(ms + TZ_MS).toISOString().slice(0, 10).replace(/-/g, '');
const localIso = (ms) => new Date(ms + TZ_MS).toISOString().slice(0, 19) + TZ_SUFFIX;
const STAMP_HEADING = '## Stamps';
const beforeStamps = (t) => t.split(STAMP_HEADING)[0];
const mdCell = (s) => String(s ?? '').replace(/[\r\n]+/g, ' ').replace(/\|/g, '\\|').slice(0, 300);

function randomToken() {
  const b = new Uint8Array(24);
  crypto.getRandomValues(b);
  return btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// Stable JSON: keys sorted, so header hashes are reproducible anywhere.
function stable(v) {
  if (Array.isArray(v)) return '[' + v.map(stable).join(',') + ']';
  if (v && typeof v === 'object') return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + stable(v[k])).join(',') + '}';
  return JSON.stringify(v);
}

// The exact string each stamp signs and hashes; agents must build the same string (LEDGER.md section 3).
// Canonical JSON: keys sorted, no whitespace, ASCII-only values (so it equals JCS), bound to the lease number.
function stampCanonical(s) {
  return JSON.stringify({
    agent: s.agent, at: s.at, lease: Number(s.lease), line: Number(s.line), no: s.no, note_sha256: s.note_sha256,
    output_commit: s.output_commit, output_path: s.output_path, output_sha256: s.output_sha256, prev_hash: s.prev_hash,
    result: s.result, stop: Number(s.stop), v: 'voucher-stamp-v2',
  });
}
const ASCII_RE = /^[\x20-\x7e]*$/;
// fencing: a lease that ran out on a retry-safe, side-effect-free voucher is dead at once (no waiting for the cron)
const leaseDead = (v, now) => !!v.lease_expires_ms && v.lease_expires_ms < now && v.retry === 'safe' && !v.side_effects;

async function verifyEd25519(pubB64, msg, sigB64) {
  try {
    const key = await crypto.subtle.importKey('raw', b64ToBytes(pubB64), { name: 'Ed25519' }, false, ['verify']);
    return await crypto.subtle.verify({ name: 'Ed25519' }, key, b64ToBytes(sigB64), new TextEncoder().encode(msg));
  } catch { return false; }
}

// ---------------------------------------------------------------- validation
function parseRoute(route) {
  if (!Array.isArray(route) || route.length < 1 || route.length > 8) throw new Error('route: 1-8 stops');
  return route.map((r, i) => {
    const agent = String(r.agent || '');
    const kind = String(r.kind || 'agent');
    if (!AGENT_RE.test(agent)) throw new Error(`route[${i}].agent invalid`);
    if (!STOP_KINDS.has(kind)) throw new Error(`route[${i}].kind invalid`);
    return { stop: i + 1, agent, kind };
  });
}

function parseAccept(accept, nStops) {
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
        if (!rule.pattern || !(rule.n >= 1)) throw new Error('min_count');
      }
      if (type === 'manual') rule.text = String(r.text || '').slice(0, 300);
      return rule;
    });
  }
  return out;
}

// ---------------------------------------------------------------- issue (Claude via Access/MCP, or agent child)
function renderSkeleton(h, body) {
  const routeYaml = h.route.map((r) => `  - {stop: ${r.stop}, agent: ${r.agent}, kind: ${r.kind}}`).join('\n');
  const acceptYaml = Object.keys(h.accept).length
    ? Object.entries(h.accept).map(([s, rules]) => `  "${s}": ${JSON.stringify(rules)}`).join('\n')
    : '  {}';
  return [
    '---',
    `voucher: ${h.no}`,
    `seq: ${h.seq}`,
    `issued: ${h.issued}`,
    `by: ${h.by}`,
    `subject: ${JSON.stringify(h.subject)}`,
    `parent: ${h.parent || '-'}`,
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

async function issueVoucher(env, by, input, now = Date.now()) {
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
async function logEvent(env, vm, kind, no, now, detail) {
  const at = nowIso(now);
  const id = await sha256hex(`ledger|${vm}|${kind}|${no}|${at}|${randomToken()}`);
  await env.DB.prepare(
    'INSERT OR IGNORE INTO events (id, vm, kind, order_id, at, at_ms, received_ms, source, detail) VALUES (?,?,?,?,?,?,?,?,?)'
  ).bind(id, vm || 'ledger', `v:${kind}`, no, at, now, now, 'ledger', JSON.stringify(detail || {}).slice(0, 2048)).run();
}

// ---------------------------------------------------------------- agent requests (Ed25519, no Access)
// Returns { row } or { fail: {...} }. A refusal names the step that failed, so an agent can fix its own
// client; it never says whether an agent id exists, and it carries nothing secret.
async function agentAuth(req, env, body) {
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

function currentStop(v) {
  const route = JSON.parse(v.route);
  return route[v.cur_stop - 1];
}

async function agentInbox(env, agent, now) {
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

async function agentClaim(env, agent, input, now) {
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
  const firstClaim = v.last_line === 0 && v.cur_stop === 1 && v.claims === 0;
  return [200, {
    no, stop: v.cur_stop, kind: s.kind, token, lease: v.claims + 1, lease_expires: nowIso(expires),
    subject: v.subject, body: v.body, accept: JSON.parse(v.accept)[v.cur_stop] || [],
    side_effects: !!v.side_effects, retry: v.retry,
    repo: v.repo, path: v.path, prev_hash: v.last_hash, next_line: v.last_line + 1,
    // the first stop writes the file; later stops append to it
    skeleton: firstClaim ? v.skeleton : null,
  }];
}

async function agentHeartbeat(env, agent, input, now) {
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
async function agentStandby(env, agent, input, now) {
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

async function agentStamp(env, agent, input, now) {
  const no = String(input.no || ''), token = String(input.token || '');
  const v = await env.DB.prepare('SELECT * FROM vouchers WHERE no=?').bind(no).first();
  if (!v) return [404, { error: 'no such voucher' }];
  if (v.lease_token !== token || v.lease_agent !== agent.id || !['open', 'stale'].includes(v.state)) {
    await raise(env, 'V6', agent.vm, no, `${agent.id} stamp on ${no} refused (no valid lease; the work may have run twice)`, now);
    return [409, { error: 'lease not held' }];
  }
  if (leaseDead(v, now)) return [409, { error: 'lease expired, claim again' }];
  if (Number(input.canon) !== 2) return [400, { error: 'stamp must use canon 2 (canonical JSON, see LEDGER.md section 3)' }];
  const route = JSON.parse(v.route);
  const s = route[v.cur_stop - 1];
  const st = {
    canon: 2, lease: v.claims,
    no, line: v.last_line + 1, stop: v.cur_stop, agent: agent.id,
    at: String(input.at || ''), result: String(input.result || ''),
    output_path: String(input.output_path || '-'), output_commit: String(input.output_commit || '-'),
    output_sha256: String(input.output_sha256 || '-'), prev_hash: String(input.prev_hash || ''),
    note: String(input.note || '').slice(0, 500),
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
async function executorVerify(env, executor, input, now) {
  if (executor.role !== 'executor') return [403, { error: 'executors only' }];
  const no = String(input.no || ''), token = String(input.token || '');
  const v = await env.DB.prepare('SELECT lease_token, lease_agent, lease_expires_ms, state, route, cur_stop FROM vouchers WHERE no=?').bind(no).first();
  const s = v ? currentStop(v) : null;
  const ok = !!v && v.lease_token === token && v.state === 'open' && v.lease_expires_ms > now &&
    s && s.kind === 'system' && v.lease_agent.split('@')[1] === executor.vm;
  await logEvent(env, executor.vm, ok ? 'exec-ok' : 'exec-refused', VOUCHER_RE.test(no) ? no : null, now, { executor: executor.id });
  if (!ok && v) await raise(env, 'V6', executor.vm, no, `executor refused ${no}: lease invalid or not a system stop`, now);
  return [200, { valid: ok }];
}

async function agentIssueChild(env, agent, input, now) {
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

// ---------------------------------------------------------------- Claude-side reads and admin
async function voucherStatus(env, no) {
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

async function listVouchers(env, state) {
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

async function voidVoucher(env, by, no, reason, now) {
  const r = await env.DB.prepare(
    "UPDATE vouchers SET state='void', lease_token=NULL, lease_agent=NULL, closed_ms=?, audit=? WHERE no=? AND state NOT IN ('closed','void')"
  ).bind(now, JSON.stringify({ void_by: by, reason: String(reason || '').slice(0, 200) }), no).run();
  if (r.meta.changes === 1) await logEvent(env, null, 'void', no, now, { by });
  return r.meta.changes === 1;
}

async function registerAgent(env, input, now) {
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

async function setAgentEnabled(env, id, enabled) {
  const r = await env.DB.prepare('UPDATE agents SET enabled=? WHERE id=?').bind(enabled ? 1 : 0, String(id)).run();
  return r.meta.changes === 1;
}

// ---------------------------------------------------------------- GitHub (read-only)
async function ghFile(env, repo, path, ref) {
  if (!env.GITHUB_TOKEN) return { error: 'no-token' };
  const url = `https://api.github.com/repos/${repo}/contents/${path.split('/').map(encodeURIComponent).join('/')}` +
    (ref ? `?ref=${encodeURIComponent(ref)}` : '');
  const r = await fetch(url, { headers: {
    authorization: `Bearer ${env.GITHUB_TOKEN}`, accept: 'application/vnd.github.raw+json',
    'user-agent': 'order-audit-ledger', 'x-github-api-version': '2022-11-28' } });
  if (r.status === 404) return { missing: true };
  if (!r.ok) return { error: `github ${r.status}` };
  const buf = new Uint8Array(await r.arrayBuffer());
  return { bytes: buf };
}

async function sha256bytes(bytes) {
  const d = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function checkRules(rules, text, size) {
  const fails = [], manual = [];
  for (const r of rules) {
    if (r.type === 'exists') continue;
    if (r.type === 'min_bytes' && size < r.n) fails.push(`smaller than ${r.n} bytes`);
    if (r.type === 'contains' && !text.includes(r.text)) fails.push(`does not contain "${r.text}"`);
    if (r.type === 'min_count') {
      const n = (text.match(new RegExp(r.pattern, 'gm')) || []).length;
      if (n < r.n) fails.push(`/${r.pattern}/ matches ${n}, needs ≥${r.n}`);
    }
    if (r.type === 'manual') manual.push(r.text);
  }
  return { fails, manual };
}

// ---------------------------------------------------------------- audit V1–V5
async function auditVoucher(env, v, now) {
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
  if (!env.GITHUB_TOKEN) {
    return { ok: false, pending: 'no-token', problems, notes: ['V4 and V5 need GITHUB_TOKEN to read the repo'] };
  }
  const file = await ghFile(env, v.repo, v.path, null);
  if (file.error) return { ok: false, pending: file.error, problems, notes };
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
    const f = await ghFile(env, v.repo, s.output_path, s.output_commit);
    if (f.error) return { ok: false, pending: f.error, problems, notes };
    if (f.missing) { problems.push(`V4 stop ${stop} output ${s.output_path}@${s.output_commit.slice(0, 7)} does not exist`); continue; }
    if ((await sha256bytes(f.bytes)) !== s.output_sha256) { problems.push(`V4 stop ${stop} output sha256 mismatch`); continue; }
    const c = checkRules(rules, new TextDecoder().decode(f.bytes), f.bytes.length);
    c.fails.forEach((x) => problems.push(`V4 stop ${stop} acceptance: ${x}`));
    c.manual.forEach((x) => notes.push(`stop ${stop} needs a person to check: ${x}`));
  }
  return { ok: problems.length === 0, problems, notes };
}

async function ledgerCron(env, now = Date.now()) {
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
    if (auditNow.has(v.no)) {
      const a = await auditVoucher(env, v, now);
      if (a.ok) {
        await env.DB.prepare("UPDATE vouchers SET state='closed', closed_ms=?, audit=? WHERE no=?").bind(now, JSON.stringify({ ...a, at: nowIso(now) }), v.no).run();
        await logEvent(env, vm, 'closed', v.no, now, { notes: a.notes });
        if (v.notify) active.add(await raise(env, 'V0', vm, v.no, `${v.no} "${v.subject}" closed, audit passed${a.notes.length ? '; ' + a.notes.join('; ') : ''}`, now));
      } else if (a.pending) {
        await env.DB.prepare('UPDATE vouchers SET audit=? WHERE no=?').bind(JSON.stringify({ ...a, at: nowIso(now) }), v.no).run();
        active.add(await raise(env, 'V5', vm, v.no, `${v.no} waiting for audit: ${a.pending}`, now));
      } else {
        await env.DB.prepare("UPDATE vouchers SET state='audit_failed', audit=?, failed_ms=COALESCE(failed_ms, ?) WHERE no=?").bind(JSON.stringify({ ...a, at: nowIso(now) }), now, v.no).run();
        const ret = await maybeAuditReturn(env, { ...v, failed_ms: v.failed_ms || now }, a, now);
        if (ret.returned) active.add(await raise(env, 'V11', vm, ret.new_no, `${v.no} "${v.subject}" failed audit again after ${Math.round((now - (v.failed_ms || now)) / MIN)} minutes; returned to stop ${ret.stop} as ${ret.new_no} (return ${ret.n} of ${MAX_AUDIT_RETURNS})`, now));
        else active.add(await raise(env, 'V4', vm, v.no, `${v.no} "${v.subject}" failed audit${ret.limit ? ' (automatic return limit reached)' : ''}: ${a.problems.slice(0, 3).join('; ')}`, now));
      }
    } else if (v.state === 'audit_failed') {
      active.add(`V4:${vm || '-'}:${v.no}`);
    } else if (v.state === 'returned') {
      active.add(`V5:${vm || '-'}:${v.no}`); // waiting for its turn to be audited
    }
  }
  // resolve ledger alerts whose condition is gone. V0 (closed, notify) clears once handed out;
  // V6 (duplicate claim/stamp) is an event, kept 24h after the last sighting.
  const { results: openAl } = await env.DB.prepare("SELECT key, rule, last_ms, delivered_ms FROM alerts WHERE resolved_ms IS NULL AND rule LIKE 'V%'").all();
  const res = openAl.filter((a) => {
    if (a.rule === 'V0' || a.rule === 'V11') return !!a.delivered_ms;
    if (a.rule === 'V6') return now - a.last_ms > DAY;
    return !active.has(a.key);
  });
  if (res.length) await env.DB.batch(res.map((a) => env.DB.prepare('UPDATE alerts SET resolved_ms=? WHERE key=?').bind(now, a.key)));
  return { active: [...active], resolved: res.map((a) => a.key) };
}

// After a failed audit: if only output/acceptance problems remain (V4), the voucher has no side effects and the
// failure has lasted AUDIT_RETURN_AFTER_MS, issue a voucher that continues from the failing stop with the
// problems in its body, and void the old one (replaced_by). At most MAX_AUDIT_RETURNS per chain.
async function maybeAuditReturn(env, v, a, now) {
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

async function usageReport(env, input, now) {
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

// ---------------------------------------------------------------- deputy (admin unavailable)
// When an actionable alert has been open for DEPUTY_AFTER_MS and nobody has called the admin side in that time,
// the one agent named as deputy may do a short, fixed list of things. Everything it does is logged for review.
async function confGet(env, k) {
  const r = await env.DB.prepare('SELECT v FROM ledger_conf WHERE k=?').bind(k).first();
  return r ? r.v : null;
}
async function confSet(env, k, v) {
  if (v === null) return env.DB.prepare('DELETE FROM ledger_conf WHERE k=?').bind(k).run();
  return env.DB.prepare('INSERT INTO ledger_conf (k, v) VALUES (?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').bind(k, String(v)).run();
}
const touchAdmin = (env, now) => confSet(env, 'last_admin_ms', now);

async function deputyState(env, now) {
  const agent = await confGet(env, 'deputy_agent');
  const hold = Number(await confGet(env, 'deputy_hold_until_ms')) || 0;
  const lastAdmin = Number(await confGet(env, 'last_admin_ms')) || 0;
  const { results } = await env.DB.prepare(
    `SELECT key, rule, vm, order_id, message, first_ms FROM alerts
     WHERE resolved_ms IS NULL AND rule IN (${DEPUTY_RULES.map(() => '?').join(',')}) ORDER BY first_ms`
  ).bind(...DEPUTY_RULES).all();
  const ripe = results.filter((a) => now - a.first_ms >= DEPUTY_AFTER_MS);
  const quietAdmin = now - lastAdmin >= DEPUTY_AFTER_MS;
  const active = !!agent && hold <= now && quietAdmin && ripe.length > 0;
  return { agent, active, hold_until: hold > now ? nowIso(hold) : null, last_admin: lastAdmin ? nowIso(lastAdmin) : null,
    since: active ? nowIso(Math.max(ripe[0].first_ms, lastAdmin) + DEPUTY_AFTER_MS) : null,
    alerts: results.map((a) => ({ key: a.key, rule: a.rule, no: a.order_id, message: a.message, since: nowIso(a.first_ms) })) };
}

async function deputyLog(env, agent, op, no, detail, now) {
  await env.DB.prepare('INSERT INTO deputy_log (at_ms, agent, op, no, detail) VALUES (?,?,?,?,?)')
    .bind(now, agent, op, no, JSON.stringify(detail || {}).slice(0, 2048)).run();
  await logEvent(env, agent.split('@')[1], `deputy-${op}`, no, now, detail);
}

async function deputyQuota(env, now) {
  const r = await env.DB.prepare("SELECT COUNT(*) AS n FROM vouchers WHERE issued_by LIKE 'deputy:%' AND issued_ms > ?").bind(now - DAY).first();
  return DEPUTY_DAILY - r.n;
}

async function agentDeputy(env, agent, input, now) {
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
    if (!v || !['open', 'stale'].includes(v.state)) return [409, { error: 'voucher not open' }];
    if (v.side_effects) return [403, { error: 'vouchers with side effects are not reassigned by the deputy' }];
    const to = String(input.to || '').toLowerCase();
    if (to === agent.id) return [403, { error: 'the deputy may not reassign to itself' }];
    if (await deputyQuota(env, now) <= 0) return [429, { error: `deputy limit: ${DEPUTY_DAILY} vouchers per 24 hours` }];
    const r = await reassignVoucher(env, by, v, to, reason, now);
    if (r[0] === 200) await deputyLog(env, agent.id, 'reassign', no, { from: r[1].from, to, stop: v.cur_stop, replaced_by: r[1].new_no, reason }, now);
    return r;
  }

  if (op === 'issue_template') {
    const id = String(input.template || '');
    const t = await env.DB.prepare('SELECT spec FROM deputy_templates WHERE id=?').bind(id).first();
    if (!t) return [404, { error: 'no such template' }];
    if (await deputyQuota(env, now) <= 0) return [429, { error: `deputy limit: ${DEPUTY_DAILY} vouchers per 24 hours` }];
    const spec = JSON.parse(t.spec);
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
async function reassignVoucher(env, by, v, to, reason, now) {
  const no = v.no;
  const route = JSON.parse(v.route), cur = route[v.cur_stop - 1];
  if (to === cur.agent) return [400, { error: 'already assigned to that agent' }];
  const target = await env.DB.prepare('SELECT id, role, kinds, enabled FROM agents WHERE id=?').bind(to).first();
  if (!target || !target.enabled || target.role !== 'agent' || !target.kinds.split(',').includes(cur.kind)) {
    return [400, { error: `${to} is not an enabled agent that may hold ${cur.kind} stops` }];
  }
  const rest = route.slice(v.cur_stop - 1).map((r, i) => ({ agent: i === 0 ? to : r.agent, kind: r.kind }));
  const oldAccept = JSON.parse(v.accept), accept = {};
  rest.forEach((_, i) => { if (oldAccept[v.cur_stop + i]) accept[i + 1] = oldAccept[v.cur_stop + i]; });
  const note = `(Reassigned by ${by}: continues ${no} from stop ${v.cur_stop}; ${cur.agent} -> ${to}. Reason: ${reason})`;
  let nv;
  try {
    nv = await issueVoucher(env, by, { subject: v.subject, body: `${note}\n\n${v.body}`, route: rest, accept, side_effects: !!v.side_effects,
      retry: v.retry, notify: !!v.notify, priority: v.priority, repo: v.repo, deadline: v.deadline_ms ? nowIso(v.deadline_ms) : undefined,
      parent_no: v.parent_no, parent_stop: v.parent_stop }, now);
  } catch (e) { return [400, { error: e.message }]; }
  const r = await env.DB.prepare(
    "UPDATE vouchers SET state='void', lease_token=NULL, lease_agent=NULL, closed_ms=?, audit=? WHERE no=? AND state IN ('open','stale') AND cur_stop=? AND claims=?"
  ).bind(now, JSON.stringify({ void_by: by, reason, replaced_by: nv.no }), no, v.cur_stop, v.claims).run();
  if (r.meta.changes !== 1) {
    await voidVoucher(env, by, nv.no, `${no} changed while it was being reassigned`, now);
    return [409, { error: 'voucher changed while reassigning; nothing reassigned' }];
  }
  await logEvent(env, to.split('@')[1], 'reassign', no, now, { by, from: cur.agent, to, replaced_by: nv.no });
  return [200, { ok: true, replaced: no, new_no: nv.no, from: cur.agent, first_stop: nv.first_stop }];
}

async function adminReassign(env, email, input, now) {
  const no = String(input.no || ''), to = String(input.to || '').toLowerCase(), reason = String(input.reason || '').trim().slice(0, 300);
  if (!VOUCHER_RE.test(no)) throw new Error('bad voucher no');
  if (!reason) throw new Error('reason required');
  const v = await env.DB.prepare('SELECT * FROM vouchers WHERE no=?').bind(no).first();
  if (!v || !['open', 'stale'].includes(v.state)) throw new Error('voucher not open');
  const r = await reassignVoucher(env, `claude:${email}`, v, to, reason, now);
  if (r[0] !== 200) throw new Error(r[1].error);
  return r[1];
}

// admin side of the deputy
async function setDeputy(env, input, now) {
  if (input.agent !== undefined) {
    const id = input.agent ? String(input.agent).toLowerCase() : null;
    if (id) {
      const a = await env.DB.prepare('SELECT role FROM agents WHERE id=?').bind(id).first();
      if (!a || a.role !== 'agent') throw new Error('deputy must be a registered agent (not an executor)');
    }
    await confSet(env, 'deputy_agent', id);
  }
  if (input.hold_until !== undefined) {
    const h = input.hold_until ? Date.parse(String(input.hold_until)) : NaN;
    if (input.hold_until && !Number.isFinite(h)) throw new Error('hold_until must be an ISO time');
    await confSet(env, 'deputy_hold_until_ms', Number.isFinite(h) ? h : null);
  }
  const s = await deputyState(env, now);
  return { agent: s.agent, hold_until: s.hold_until };
}

async function deputyReview(env, markSeen, now) {
  const { results } = await env.DB.prepare('SELECT id, at_ms, agent, op, no, detail FROM deputy_log WHERE seen_ms IS NULL ORDER BY id').all();
  if (markSeen && results.length) await env.DB.prepare('UPDATE deputy_log SET seen_ms=? WHERE seen_ms IS NULL AND id<=?').bind(now, results[results.length - 1].id).run();
  const s = await deputyState(env, now);
  return { deputy: s.agent, hold_until: s.hold_until, unseen: results.map((r) => ({ at: localIso(r.at_ms), agent: r.agent, op: r.op, no: r.no, detail: JSON.parse(r.detail || '{}') })) };
}

async function setTemplate(env, input, now) {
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
  await env.DB.prepare('INSERT INTO deputy_templates (id, spec, created_ms) VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET spec=excluded.spec')
    .bind(id, JSON.stringify(spec), now).run();
  return { id, ...spec, side_effects: false };
}

// ---------------------------------------------------------------- HTTP routes
async function ledgerRoute(req, env, url) {
  const now = Date.now();
  const p = url.pathname;
  // agent side: Ed25519 signed, not behind Access
  if (p.startsWith('/v2/agent/')) {
    if (req.method !== 'POST') return json({ error: 'POST only' }, 405);
    const len = Number(req.headers.get('content-length') || '0');
    if (len > MAX_BODY) return json({ error: 'too large' }, 413);
    const body = await req.text();
    if (body.length > MAX_BODY) return json({ error: 'too large' }, 413);
    const auth = await agentAuth(req, env, body);
    if (auth.fail) return json(auth.fail, 403);
    const agent = auth.row;
    let input = {};
    try { input = body ? JSON.parse(body) : {}; } catch (e) { return json({ error: `bad json: ${String(e.message || e).slice(0, 160)}`, reason: 'bad_json' }, 400); }
    const op = p.slice('/v2/agent/'.length);
    let r;
    if (op === 'inbox') r = [200, await agentInbox(env, agent, now)];
    else if (op === 'claim') r = await agentClaim(env, agent, input, now);
    else if (op === 'heartbeat') r = await agentHeartbeat(env, agent, input, now);
    else if (op === 'stamp') r = await agentStamp(env, agent, input, now);
    else if (op === 'standby') r = agent.role === 'executor' ? [403, { error: 'executors may only verify' }] : await agentStandby(env, agent, input, now);
    else if (op === 'issue') r = await agentIssueChild(env, agent, input, now);
    else if (op === 'verify') r = await executorVerify(env, agent, input, now);
    else if (op === 'deputy') r = await agentDeputy(env, agent, input, now);
    else r = [404, { error: 'not found' }];
    if (op !== 'inbox' && op !== 'verify' && r[0] === 403 && agent.role === 'executor') r = [403, { error: 'executors may only verify' }];
    return json(r[1], r[0]);
  }
  // Claude side: Cloudflare Access (same app as /summary)
  const email = await verifyAccess(req, env);
  if (!email) return json({ error: 'forbidden' }, 403);
  // Deputy timing counts admin calls that act or look at the ledger: MCP tools/call and REST /v2/*.
  // Protocol noise (initialize, tools/list, ping) and /summary polling do not count.
  if (p !== '/mcp') await touchAdmin(env, now);
  if (p === '/mcp') return mcpHandle(req, env, email, now);
  let input = {};
  if (req.method === 'POST') { try { input = await req.json(); } catch { return json({ error: 'bad json' }, 400); } }
  try {
    if (p === '/v2/vouchers' && req.method === 'POST') return json(await issueVoucher(env, `claude:${email}`, input, now));
    if (p === '/v2/vouchers' && req.method === 'GET') return json(await listVouchers(env, url.searchParams.get('state')));
    const m = p.match(/^\/v2\/vouchers\/(V-[0-9]{8}-[0-9]{5})(\/void)?$/);
    if (m && req.method === 'GET' && !m[2]) { const s = await voucherStatus(env, m[1]); return s ? json(s) : json({ error: 'not found' }, 404); }
    const rm = p.match(/^\/v2\/vouchers\/(V-[0-9]{8}-[0-9]{5})\/reassign$/);
    if (rm && req.method === 'POST') return json(await adminReassign(env, email, { ...input, no: rm[1] }, now));
    if (m && req.method === 'POST' && m[2]) return json({ voided: await voidVoucher(env, `claude:${email}`, m[1], input.reason, now) });
    if (p === '/v2/agents' && req.method === 'POST') return json(await registerAgent(env, input, now));
    if (p === '/v2/agents' && req.method === 'GET') {
      const { results } = await env.DB.prepare('SELECT id, vm, role, kinds, enabled, created_ms, last_seen_ms FROM agents ORDER BY id').all();
      return json({ agents: results });
    }
  } catch (e) { return json({ error: e.message }, 400); }
  return json({ error: 'not found' }, 404);
}

// ---------------------------------------------------------------- MCP (streamable HTTP, JSON responses only)
const MCP_TOOLS = [
  { name: 'issue_voucher', description: 'Issue a voucher (the ledger assigns the next number). route is the ordered list of stops [{agent:"writer@host1", kind:"agent|note|review|system"}]; body states the goal and limits; accept holds per-stop acceptance rules that code can check {"1":[{type:"exists"|"min_bytes"|"contains"|"min_count"|"manual",...}]}. side_effects defaults to true; retry "safe" only applies when there are no side effects. priority high|normal|low (default normal) orders the inbox; a high-priority voucher put on standby raises V10. max_rejections (1-10, default 3) caps review round trips; past it the voucher stops as blocked (V7).',
    inputSchema: { type: 'object', required: ['subject', 'body', 'route'], properties: {
      subject: { type: 'string' }, body: { type: 'string' },
      route: { type: 'array', items: { type: 'object', required: ['agent'], properties: { agent: { type: 'string' }, kind: { type: 'string' } } } },
      accept: { type: 'object' }, side_effects: { type: 'boolean' }, retry: { type: 'string', enum: ['never', 'safe'] },
      notify: { type: 'boolean' }, deadline: { type: 'string' }, repo: { type: 'string' },
      priority: { type: 'string', enum: ['high', 'normal', 'low'] }, max_rejections: { type: 'integer' } } } },
  { name: 'voucher_status', description: 'Current state of one voucher: which stop it is at, every stamp, and the audit result.',
    inputSchema: { type: 'object', required: ['no'], properties: { no: { type: 'string' } } } },
  { name: 'list_vouchers', description: 'The latest 50 vouchers, optionally filtered by state (open, stale, blocked, failed, returned, closed, audit_failed, void). Also reports whether the numbering is gap-free.',
    inputSchema: { type: 'object', properties: { state: { type: 'string' } } } },
  { name: 'void_voucher', description: 'Void a voucher that is not closed yet (its number is not reused).',
    inputSchema: { type: 'object', required: ['no', 'reason'], properties: { no: { type: 'string' }, reason: { type: 'string' } } } },
  { name: 'register_agent', description: 'Register or update the Ed25519 public key of an agent or executor (public key only). id looks like writer@host1; role agent|executor; kinds is a comma list of agent,note,review,system.',
    inputSchema: { type: 'object', required: ['id', 'pubkey'], properties: { id: { type: 'string' }, pubkey: { type: 'string' }, role: { type: 'string' }, kinds: { type: 'string' } } } },
  { name: 'set_agent_enabled', description: 'Disable or enable an agent (a disabled agent\'s signatures are always refused).',
    inputSchema: { type: 'object', required: ['id', 'enabled'], properties: { id: { type: 'string' }, enabled: { type: 'boolean' } } } },
  { name: 'list_agents', description: 'List registered agents and when each was last seen.', inputSchema: { type: 'object', properties: {} } },
  { name: 'set_deputy', description: 'Name the one agent that may act as deputy when the admin side is quiet (agent: null removes it), and/or hold deputy mode off until an ISO time (hold_until: null clears the hold). Deputy mode starts when an actionable alert (V4, V7, V8, V9, V10) has been open 30 minutes and no admin call was made in that time; any admin call ends it.',
    inputSchema: { type: 'object', properties: { agent: { type: ['string', 'null'] }, hold_until: { type: ['string', 'null'] } } } },
  { name: 'deputy_review', description: 'What the deputy did that has not been reviewed yet (reassignments, resumed standbys, template vouchers, notes). mark_seen: true marks them reviewed.',
    inputSchema: { type: 'object', properties: { mark_seen: { type: 'boolean' } } } },
  { name: 'set_template', description: 'Add or replace a voucher template the deputy may issue (always without side effects, no system stops); remove: true deletes it. id is lowercase with dashes.',
    inputSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' }, subject: { type: 'string' }, body: { type: 'string' },
      route: { type: 'array', items: { type: 'object', required: ['agent'], properties: { agent: { type: 'string' }, kind: { type: 'string' } } } },
      accept: { type: 'object' }, retry: { type: 'string', enum: ['never', 'safe'] }, notify: { type: 'boolean' },
      priority: { type: 'string', enum: ['high', 'normal', 'low'] }, repo: { type: 'string' }, remove: { type: 'boolean' } } } },
  { name: 'usage_report', description: 'Model, tokens and time the agents reported on their stamps, summed by agent or by model since an ISO time (default 7 days).',
    inputSchema: { type: 'object', properties: { since: { type: 'string' }, by: { type: 'string', enum: ['agent', 'model'] } } } },
  { name: 'reassign_voucher', description: 'Give the current stop of an open voucher to another agent (for example after V8 or V10). The route is signed, so the ledger issues a voucher that continues from that stop and voids the old one with replaced_by. reason is required.',
    inputSchema: { type: 'object', required: ['no', 'to', 'reason'], properties: { no: { type: 'string' }, to: { type: 'string' }, reason: { type: 'string' } } } },
  { name: 'list_templates', description: 'List the voucher templates the deputy may issue.', inputSchema: { type: 'object', properties: {} } },
];

async function mcpCall(env, email, name, args, now) {
  if (name === 'issue_voucher') return issueVoucher(env, `claude:${email}`, args, now);
  if (name === 'voucher_status') return (await voucherStatus(env, String(args.no || ''))) || { error: 'not found' };
  if (name === 'list_vouchers') return listVouchers(env, args.state || null);
  if (name === 'void_voucher') return { voided: await voidVoucher(env, `claude:${email}`, String(args.no || ''), args.reason, now) };
  if (name === 'register_agent') return registerAgent(env, args, now);
  if (name === 'set_agent_enabled') return { changed: await setAgentEnabled(env, args.id, !!args.enabled) };
  if (name === 'list_agents') {
    const { results } = await env.DB.prepare('SELECT id, vm, role, kinds, enabled, last_seen_ms FROM agents ORDER BY id').all();
    return { agents: results.map((a) => ({ ...a, last_seen: a.last_seen_ms ? localIso(a.last_seen_ms) : null })) };
  }
  if (name === 'usage_report') return usageReport(env, args, now);
  if (name === 'reassign_voucher') return adminReassign(env, email, args, now);
  if (name === 'set_deputy') return setDeputy(env, args, now);
  if (name === 'deputy_review') return deputyReview(env, !!args.mark_seen, now);
  if (name === 'set_template') return setTemplate(env, args, now);
  if (name === 'list_templates') {
    const { results } = await env.DB.prepare('SELECT id, spec FROM deputy_templates ORDER BY id').all();
    return { templates: results.map((t) => ({ id: t.id, ...JSON.parse(t.spec) })) };
  }
  throw new Error(`unknown tool ${name}`);
}

async function mcpHandle(req, env, email, now) {
  if (req.method !== 'POST') return new Response('method not allowed', { status: 405, headers: { allow: 'POST' } });
  let msg;
  try { msg = await req.json(); } catch { return json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }, 400); }
  const one = async (m) => {
    if (m.id === undefined || m.id === null) return null; // notification
    const reply = (result) => ({ jsonrpc: '2.0', id: m.id, result });
    const fail = (code, message) => ({ jsonrpc: '2.0', id: m.id, error: { code, message } });
    if (m.method === 'initialize') {
      return reply({ protocolVersion: m.params?.protocolVersion || '2025-06-18', capabilities: { tools: {} },
        serverInfo: { name: LEDGER_NAME, version: '2.4.1' },
        instructions: 'Voucher ledger: issue, inspect and void vouchers, register agent public keys. It only keeps records and never runs any work.' });
    }
    if (m.method === 'ping') return reply({});
    if (m.method === 'tools/list') return reply({ tools: MCP_TOOLS });
    if (m.method === 'tools/call') {
      await touchAdmin(env, now);
      try {
        const out = await mcpCall(env, email, m.params?.name, m.params?.arguments || {}, now);
        return reply({ content: [{ type: 'text', text: JSON.stringify(out, null, 1) }] });
      } catch (e) {
        return reply({ content: [{ type: 'text', text: `error: ${e.message}` }], isError: true });
      }
    }
    return fail(-32601, 'method not found');
  };
  if (Array.isArray(msg)) {
    const out = (await Promise.all(msg.map(one))).filter(Boolean);
    return out.length ? json(out) : new Response(null, { status: 202 });
  }
  const out = await one(msg);
  return out ? json(out) : new Response(null, { status: 202 });
}


export default {
  async fetch(req, env) {
    configure(env);
    await upgradeSchema(env);
    const url = new URL(req.url);
    if (url.pathname === '/health' && req.method === 'GET') return new Response('ok\n');
    if (url.pathname === '/ingest' && req.method === 'POST') return ingest(req, env);
    if (url.pathname === '/summary' && req.method === 'GET') {
      if (!(await verifyAccess(req, env))) return json({ error: 'forbidden' }, 403);
      return summary(env);
    }
    if (url.pathname.startsWith('/v2/') || url.pathname === '/mcp') return ledgerRoute(req, env, url);
    return json({ error: 'not found' }, 404);
  },
  async scheduled(event, env, ctx) {
    configure(env);
    ctx.waitUntil((async () => {
      await upgradeSchema(env);
      await reconcile(env);
      try { await ledgerCron(env); } catch (e) { console.log('ledgerCron', e && e.message); }
    })());
  },
};

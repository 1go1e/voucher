import { DAY, HOUR, MIN, TZ_MS } from './core.js';
import { confGet, confSet } from './deputy.js';
import { issueVoucher, logEvent } from './issue.js';
import { SCHEDULE_DAILY, SCHEDULE_LATE_MS } from './ledger-base.js';

// ---------------------------------------------------------------- scheduled templates
// A template may carry a schedule: the ledger's cron issues a voucher from it at the given local times, so
// routine work (a daily report, a weekly check) starts without anyone asking. It only issues vouchers, the
// ledger's own job; the work itself is still done, stamped and audited like any other voucher.
// Limits: templates never have side effects or system stops; at most SCHEDULE_DAILY scheduled vouchers in
// 24 hours; a slot more than SCHEDULE_LATE_MS late is skipped, not caught up; by default a template is not
// issued again while its previous voucher is unfinished. Every issue and skip goes into deputy_log for review.
export const TIME_RE = /^([01][0-9]|2[0-3]):[0-5][0-9]$/;
const FINISHED = ['closed', 'void'];

export function parseSchedule(s) {
  if (s == null) return null;
  // an MCP client that still holds the old tool list sends the object as a JSON string
  if (typeof s === 'string') { try { s = JSON.parse(s); } catch { throw new Error('schedule: {at, days?, skip_if_open?, paused?}'); } }
  if (typeof s !== 'object' || Array.isArray(s)) throw new Error('schedule: {at, days?, skip_if_open?, paused?}');
  const at = (Array.isArray(s.at) ? s.at : [s.at]).map((t) => String(t));
  if (!at.length || at.length > 6 || !at.every((t) => TIME_RE.test(t))) throw new Error('schedule.at: one to six local times, HH:MM');
  const out = { at: [...new Set(at)].sort() };
  if (s.days != null) {
    const days = Array.isArray(s.days) ? [...new Set(s.days.map(Number))].sort() : [];
    if (!days.length || !days.every((d) => Number.isInteger(d) && d >= 1 && d <= 7)) throw new Error('schedule.days: ISO weekdays, 1 (Monday) to 7 (Sunday)');
    out.days = days;
  }
  out.skip_if_open = s.skip_if_open !== false;
  out.paused = !!s.paused;
  return out;
}

// The latest slot that is due and not more than SCHEDULE_LATE_MS late, as { key: 'YYYY-MM-DD HH:MM' local, ms }.
export function dueSlot(sched, now) {
  const today = Math.floor((now + TZ_MS) / DAY) * DAY; // local midnight, on the shifted clock
  let best = null;
  for (const back of [0, 1]) {
    for (const t of sched.at) {
      const local = today - back * DAY + Number(t.slice(0, 2)) * HOUR + Number(t.slice(3)) * MIN;
      const ms = local - TZ_MS;
      if (ms > now || now - ms >= SCHEDULE_LATE_MS) continue;
      const wd = new Date(local).getUTCDay() || 7;
      if (sched.days && !sched.days.includes(wd)) continue;
      if (!best || ms > best.ms) best = { key: new Date(local).toISOString().slice(0, 16).replace('T', ' '), ms };
    }
  }
  return best;
}

async function scheduleLog(env, op, no, detail, now) {
  await env.DB.prepare('INSERT INTO deputy_log (at_ms, agent, op, no, detail) VALUES (?,?,?,?,?)')
    .bind(now, 'ledger:schedule', op, no, JSON.stringify(detail).slice(0, 2048)).run();
  await logEvent(env, null, `schedule-${op}`, no, now, detail);
}

export async function runSchedules(env, now = Date.now()) {
  const { results } = await env.DB.prepare('SELECT id, spec FROM deputy_templates ORDER BY id').all();
  const done = [];
  for (const t of results) {
    const { schedule, ...spec } = JSON.parse(t.spec);
    if (!schedule || schedule.paused) continue;
    const slot = dueSlot(schedule, now);
    if (!slot) continue;
    const last = await confGet(env, `sched:${t.id}`);
    if (last && last >= slot.key) continue;
    await confSet(env, `sched:${t.id}`, slot.key); // a slot is tried once, whatever happens below
    const detail = { template: t.id, slot: slot.key };
    const prevNo = await confGet(env, `sched_no:${t.id}`);
    if (schedule.skip_if_open && prevNo) {
      const prev = await env.DB.prepare('SELECT state FROM vouchers WHERE no=?').bind(prevNo).first();
      if (prev && !FINISHED.includes(prev.state)) {
        await scheduleLog(env, 'skip', prevNo, { ...detail, why: `previous voucher ${prevNo} is still ${prev.state}` }, now);
        done.push({ ...detail, skipped: 'previous open' });
        continue;
      }
    }
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM vouchers WHERE issued_by LIKE 'ledger:schedule:%' AND issued_ms > ?").bind(now - DAY).first();
    if (n.n >= SCHEDULE_DAILY) {
      await scheduleLog(env, 'skip', null, { ...detail, why: `limit: ${SCHEDULE_DAILY} scheduled vouchers per 24 hours` }, now);
      done.push({ ...detail, skipped: 'limit' });
      continue;
    }
    try {
      const nv = await issueVoucher(env, `ledger:schedule:${t.id}`,
        { ...spec, body: `${spec.body}\n\n(Issued on schedule from template ${t.id}, slot ${slot.key}.)`, side_effects: false }, now);
      await confSet(env, `sched_no:${t.id}`, nv.no);
      await scheduleLog(env, 'issue', nv.no, detail, now);
      done.push({ ...detail, no: nv.no });
    } catch (e) {
      await scheduleLog(env, 'skip', null, { ...detail, why: String(e.message || e).slice(0, 200) }, now);
      done.push({ ...detail, skipped: 'error' });
    }
  }
  return done;
}

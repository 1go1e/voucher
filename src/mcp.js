import { listVouchers, registerAgent, setAgentEnabled, voidVoucher, voucherStatus } from './admin.js';
import { usageReport } from './audit.js';
import { LEDGER_NAME, json, reasonOf } from './core.js';
import { LEDGER_VERSION } from './version.js';
import { adminReassign, confGet, deputyReview, setDeputy, setTemplate, touchAdmin } from './deputy.js';
import { issueVoucher } from './issue.js';
import { localIso } from './ledger-base.js';

// ---------------------------------------------------------------- MCP (streamable HTTP, JSON responses only)
export const MCP_TOOLS = [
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
  { name: 'set_template', description: 'Add or replace a voucher template the deputy may issue (always without side effects, no system stops); remove: true deletes it. id is lowercase with dashes. schedule {at: "HH:MM" or up to six of them, local time; days: ISO weekdays 1-7, default every day; skip_if_open: default true; paused} makes the ledger issue it by itself at those times (at most 10 scheduled vouchers per 24 hours, a slot over 2 hours late is skipped, each issue logged for deputy_review).',
    inputSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' }, subject: { type: 'string' }, body: { type: 'string' },
      route: { type: 'array', items: { type: 'object', required: ['agent'], properties: { agent: { type: 'string' }, kind: { type: 'string' } } } },
      accept: { type: 'object' }, retry: { type: 'string', enum: ['never', 'safe'] }, notify: { type: 'boolean' },
      priority: { type: 'string', enum: ['high', 'normal', 'low'] }, repo: { type: 'string' }, remove: { type: 'boolean' },
      schedule: { type: 'object', properties: { at: { type: ['string', 'array'], items: { type: 'string' } }, days: { type: 'array', items: { type: 'integer', minimum: 1, maximum: 7 } }, skip_if_open: { type: 'boolean' }, paused: { type: 'boolean' } } } } } },
  { name: 'usage_report', description: 'Model, tokens and time the agents reported on their stamps, summed by agent or by model since an ISO time (default 7 days).',
    inputSchema: { type: 'object', properties: { since: { type: 'string' }, by: { type: 'string', enum: ['agent', 'model'] } } } },
  { name: 'reassign_voucher', description: 'Continue a voucher as a new one with another agent (or, when it is blocked, failed or audit_failed, the same agent) and void the old one with replaced_by. Works from open, stale, blocked, failed and audit_failed: the way out of every unfinished state. It starts at the current stop; for audit_failed it starts at stop (optional), else the first stop the audit named, else stop 1. A past deadline is moved to at least a day ahead; the automatic-return count carries over. reason is required.',
    inputSchema: { type: 'object', required: ['no', 'to', 'reason'], properties: { no: { type: 'string' }, to: { type: 'string' }, reason: { type: 'string' }, stop: { type: 'integer', minimum: 1, description: 'audit_failed only: the stop to continue from' } } } },
  { name: 'list_templates', description: 'List the voucher templates the deputy may issue, with any schedule, its last slot and the last voucher it issued.', inputSchema: { type: 'object', properties: {} } },
];

export async function mcpCall(env, email, name, args, now) {
  if (name === 'issue_voucher') return issueVoucher(env, `claude:${email}`, args, now);
  if (name === 'voucher_status') return (await voucherStatus(env, String(args.no || ''))) || { error: `voucher ${String(args.no || '')} not found`, reason: 'not_found' };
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
    const out = [];
    for (const t of results) {
      const spec = JSON.parse(t.spec);
      if (spec.schedule) { spec.schedule.last_slot = await confGet(env, `sched:${t.id}`); spec.schedule.last_no = await confGet(env, `sched_no:${t.id}`); }
      out.push({ id: t.id, ...spec });
    }
    return { templates: out };
  }
  throw new Error(`unknown tool ${name}`);
}

export async function mcpHandle(req, env, email, now) {
  if (req.method !== 'POST') return new Response('method not allowed', { status: 405, headers: { allow: 'POST' } });
  let msg;
  try { msg = await req.json(); } catch { return json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }, 400); }
  const one = async (m) => {
    if (m.id === undefined || m.id === null) return null; // notification
    const reply = (result) => ({ jsonrpc: '2.0', id: m.id, result });
    const fail = (code, message) => ({ jsonrpc: '2.0', id: m.id, error: { code, message } });
    if (m.method === 'initialize') {
      return reply({ protocolVersion: m.params?.protocolVersion || '2025-06-18', capabilities: { tools: {} },
        serverInfo: { name: LEDGER_NAME, version: LEDGER_VERSION },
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
        return reply({ content: [{ type: 'text', text: JSON.stringify({ error: e.message, reason: reasonOf(e.message) }) }], isError: true });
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

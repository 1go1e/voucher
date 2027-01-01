import { agentReady } from './audit.js';
import { verifyAccess } from './access.js';
import { listVouchers, registerAgent, voidVoucher, voucherStatus } from './admin.js';
import { agentAuth, agentClaim, agentHeartbeat, agentInbox, agentIssueChild, agentStamp, agentStandby, executorVerify } from './agent.js';
import { MAX_BODY, json, reasonOf, refusal } from './core.js';
import { adminReassign, agentDeputy, touchAdmin } from './deputy.js';
import { issueVoucher } from './issue.js';
import { mcpHandle } from './mcp.js';

// ---------------------------------------------------------------- HTTP routes
export async function ledgerRoute(req, env, url) {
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
    else if (op === 'ready') r = agent.role === 'executor' ? [403, { error: 'executors may only verify' }] : await agentReady(env, agent, input, now);
    else r = [404, { error: `no agent op ${op}`, reason: 'not_found' }];
    if (op !== 'inbox' && op !== 'verify' && r[0] === 403 && agent.role === 'executor') r = [403, { error: 'executors may only verify' }];
    // every refusal carries a reason code (the ones that already name theirs keep it)
    if (r[0] >= 400 && r[1] && r[1].error && !r[1].reason) r[1] = { ...r[1], reason: reasonOf(r[1].error) };
    return json(r[1], r[0]);
  }
  // Claude side: Cloudflare Access (same app as /summary)
  const email = await verifyAccess(req, env);
  if (!email) return json({ error: 'Cloudflare Access sign-in required', reason: 'access_denied' }, 403);
  // Deputy timing counts admin calls that act or look at the ledger: MCP tools/call and REST /v2/*.
  // Protocol noise (initialize, tools/list, ping) and /summary polling do not count.
  if (p !== '/mcp') await touchAdmin(env, now);
  if (p === '/mcp') return mcpHandle(req, env, email, now);
  let input = {};
  if (req.method === 'POST') { try { input = await req.json(); } catch (e) { return json({ error: `bad json: ${String(e.message || e).slice(0, 160)}`, reason: 'bad_json' }, 400); } }
  try {
    if (p === '/v2/vouchers' && req.method === 'POST') return json(await issueVoucher(env, `claude:${email}`, input, now));
    if (p === '/v2/vouchers' && req.method === 'GET') return json(await listVouchers(env, url.searchParams.get('state')));
    const m = p.match(/^\/v2\/vouchers\/(V-[0-9]{8}-[0-9]{5})(\/void)?$/);
    if (m && req.method === 'GET' && !m[2]) { const s = await voucherStatus(env, m[1]); return s ? json(s) : refusal(`voucher ${m[1]} not found`, 404); }
    const rm = p.match(/^\/v2\/vouchers\/(V-[0-9]{8}-[0-9]{5})\/reassign$/);
    if (rm && req.method === 'POST') return json(await adminReassign(env, email, { ...input, no: rm[1] }, now));
    if (m && req.method === 'POST' && m[2]) return json({ voided: await voidVoucher(env, `claude:${email}`, m[1], input.reason, now) });
    if (p === '/v2/agents' && req.method === 'POST') return json(await registerAgent(env, input, now));
    if (p === '/v2/agents' && req.method === 'GET') {
      const { results } = await env.DB.prepare('SELECT id, vm, role, kinds, enabled, created_ms, last_seen_ms FROM agents ORDER BY id').all();
      return json({ agents: results });
    }
  } catch (e) { return refusal(e.message); }
  return json({ error: `no route ${req.method} ${p}`, reason: 'not_found' }, 404);
}

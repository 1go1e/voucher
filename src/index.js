import { verifyAccess } from './access.js';
import { ledgerCron } from './audit.js';
import { runSchedules } from './schedule.js';
import { configure, json } from './core.js';
import { ledgerRoute } from './http.js';
import { upgradeSchema } from './ledger-base.js';
import { ingest, reconcile, summary } from './orders.js';
import { LEDGER_VERSION } from './version.js';

export default {
  async fetch(req, env) {
    configure(env);
    await upgradeSchema(env);
    const url = new URL(req.url);
    if (url.pathname === '/health' && req.method === 'GET') return new Response(`ok ${LEDGER_VERSION}\n`);
    if (url.pathname === '/ingest' && req.method === 'POST') return ingest(req, env);
    if (url.pathname === '/summary' && req.method === 'GET') {
      if (!(await verifyAccess(req, env))) return json({ error: 'Cloudflare Access sign-in required', reason: 'access_denied' }, 403);
      return summary(env);
    }
    if (url.pathname.startsWith('/v2/') || url.pathname === '/mcp') return ledgerRoute(req, env, url);
    return json({ error: 'not found' }, 404);
  },
  async scheduled(event, env, ctx) {
    configure(env);
    ctx.waitUntil((async () => {
      await upgradeSchema(env);
      // each part runs on its own: one throwing must not skip the other
      try { await reconcile(env); } catch (e) { console.log('reconcile', e && e.message); }
      try { await ledgerCron(env); } catch (e) { console.log('ledgerCron', e && e.message); }
      try { await runSchedules(env); } catch (e) { console.log('runSchedules', e && e.message); }
    })());
  },
};

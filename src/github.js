import { json } from './core.js';
import { nowIso } from './ledger-base.js';

// ---------------------------------------------------------------- GitHub (read-only)
// One audit run shares a memo, so the same file is read once. A file at a commit never changes, so it is also
// kept in the Cloudflare cache (never with the token in the key). A file on the default branch is re-read with
// If-None-Match, which GitHub does not count against the rate limit when it answers 304. Server errors and
// network failures are retried twice; a rate limit pauses every audit until GitHub's reset time.
export const GH_RETRY_MS = [400, 1200];
export const GH_PAUSE_KEY = 'github_pause_until'; // kept in ledger_seq (k, n) as epoch ms
export const GH_PAUSE_DEFAULT_MS = 15 * 60 * 1000, GH_PAUSE_MAX_MS = 60 * 60 * 1000;
export const newGhRun = () => ({ memo: new Map(), rateLimited: null, calls: 0 });
export const ghCache = () => (typeof caches !== 'undefined' && caches.default ? caches.default : null);
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function rateLimitUntil(r, now) {
  const limited = r.status === 429 || (r.status === 403 && (r.headers.get('x-ratelimit-remaining') === '0' || r.headers.get('retry-after')));
  if (!limited) return null;
  const after = Number(r.headers.get('retry-after'));
  const reset = Number(r.headers.get('x-ratelimit-reset'));
  let until = Number.isFinite(after) && after > 0 ? now + after * 1000 : Number.isFinite(reset) && reset > 0 ? reset * 1000 : now + GH_PAUSE_DEFAULT_MS;
  return Math.min(Math.max(until, now + 60 * 1000), now + GH_PAUSE_MAX_MS);
}

export async function ghFile(env, repo, path, ref, run = newGhRun()) {
  if (!env.GITHUB_TOKEN) return { error: 'no-token' };
  if (run.rateLimited) return { error: `github rate limited until ${nowIso(run.rateLimited)}`, rateLimited: run.rateLimited };
  const key = `${repo}/${ref || ''}/${path}`;
  if (run.memo.has(key)) return run.memo.get(key);
  const immutable = !!ref && /^[0-9a-f]{7,40}$/.test(ref);
  const cache = ghCache();
  const cacheReq = cache ? new Request(`https://github-cache.invalid/${encodeURIComponent(key)}`) : null;
  let cached = null;
  if (cache) { try { cached = await cache.match(cacheReq); } catch { cached = null; } }
  if (cached && immutable) {
    const out = { bytes: new Uint8Array(await cached.arrayBuffer()) };
    run.memo.set(key, out); return out;
  }
  const etag = cached ? cached.headers.get('etag') : null;
  const url = `https://api.github.com/repos/${repo}/contents/${path.split('/').map(encodeURIComponent).join('/')}` +
    (ref ? `?ref=${encodeURIComponent(ref)}` : '');
  const headers = {
    authorization: `Bearer ${env.GITHUB_TOKEN}`, accept: 'application/vnd.github.raw+json',
    'user-agent': 'order-audit-ledger', 'x-github-api-version': '2022-11-28' };
  if (etag) headers['if-none-match'] = etag;
  let r = null, lastErr = '';
  for (let i = 0; i <= GH_RETRY_MS.length; i++) {
    if (i > 0) await sleep(GH_RETRY_MS[i - 1]);
    run.calls++;
    try { r = await fetch(url, { headers }); } catch (e) { r = null; lastErr = `network: ${String(e.message || e).slice(0, 80)}`; continue; }
    if (r.status >= 500) { lastErr = `github ${r.status}`; continue; }
    break;
  }
  if (!r || r.status >= 500) return { error: `${lastErr} after ${GH_RETRY_MS.length + 1} tries` };
  const until = rateLimitUntil(r, Date.now());
  if (until) {
    run.rateLimited = until;
    return { error: `github rate limited until ${nowIso(until)}`, rateLimited: until };
  }
  let out;
  if (r.status === 304 && cached) out = { bytes: new Uint8Array(await cached.arrayBuffer()) };
  else if (r.status === 404) out = { missing: true };
  else if (!r.ok) return { error: `github ${r.status}` };
  else {
    const bytes = new Uint8Array(await r.arrayBuffer());
    out = { bytes };
    const tag = r.headers.get('etag');
    if (cache && (immutable || tag)) {
      const h = { 'cache-control': `max-age=${immutable ? 30 * 86400 : 86400}` };
      if (tag) h.etag = tag;
      try { await cache.put(cacheReq, new Response(bytes, { headers: h })); } catch { /* cache is best effort */ }
    }
  }
  run.memo.set(key, out);
  return out;
}

export async function sha256bytes(bytes) {
  const d = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function checkRules(rules, text, size) {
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

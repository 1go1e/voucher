import { json } from './core.js';
import { nowIso, unsafePattern } from './ledger-base.js';

// ---------------------------------------------------------------- GitHub (read-only)
// One audit run shares a memo, so the same file is read once. File contents are never stored outside the run:
// what the audit keeps between runs is only its verdict on an output at a commit (sha256, size, rule results;
// see audit_cache). Server errors and network failures are retried twice; a rate limit pauses every audit
// until GitHub's reset time.
export const GH_RETRY_MS = [400, 1200];
export const GH_PAUSE_KEY = 'github_pause_until'; // kept in ledger_seq (k, n) as epoch ms
export const GH_PAUSE_DEFAULT_MS = 15 * 60 * 1000, GH_PAUSE_MAX_MS = 60 * 60 * 1000;
export const newGhRun = () => ({ memo: new Map(), rateLimited: null, calls: 0 });
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function rateLimitUntil(r, now) {
  const limited = r.status === 429 || (r.status === 403 && (r.headers.get('x-ratelimit-remaining') === '0' || r.headers.get('retry-after')));
  if (!limited) return null;
  const after = Number(r.headers.get('retry-after'));
  const reset = Number(r.headers.get('x-ratelimit-reset'));
  let until = Number.isFinite(after) && after > 0 ? now + after * 1000 : Number.isFinite(reset) && reset > 0 ? reset * 1000 : now + GH_PAUSE_DEFAULT_MS;
  return Math.min(Math.max(until, now + 60 * 1000), now + GH_PAUSE_MAX_MS);
}

// One read-only token per repo owner. A fine-grained token covers a single owner (one user or one
// organization), so a voucher in another owner's repo needs its own token: GITHUB_TOKEN_<OWNER>, the owner
// in upper case with every other character as "_" (repo acme-lab/notes -> GITHUB_TOKEN_ACME_LAB).
// GITHUB_TOKEN is used for any owner that has no token of its own.
export const ownerTokenName = (repo) => 'GITHUB_TOKEN_' + String(repo).split('/')[0].toUpperCase().replace(/[^A-Z0-9]/g, '_');
export const tokenFor = (env, repo) => env[ownerTokenName(repo)] || env.GITHUB_TOKEN || '';

export async function ghFile(env, repo, path, ref, run = newGhRun()) {
  const token = tokenFor(env, repo);
  if (!token) return { error: 'no-token' };
  if (run.rateLimited) return { error: `github rate limited until ${nowIso(run.rateLimited)}`, rateLimited: run.rateLimited };
  const key = `${repo}/${ref || ''}/${path}`;
  if (run.memo.has(key)) return run.memo.get(key);
  const url = `https://api.github.com/repos/${repo}/contents/${path.split('/').map(encodeURIComponent).join('/')}` +
    (ref ? `?ref=${encodeURIComponent(ref)}` : '');
  const headers = {
    authorization: `Bearer ${token}`, accept: 'application/vnd.github.raw+json',
    'user-agent': 'order-audit-ledger', 'x-github-api-version': '2022-11-28' };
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
  if (r.status === 404) out = { missing: true };
  else if (!r.ok) return { error: `github ${r.status}` };
  else out = { bytes: new Uint8Array(await r.arrayBuffer()) };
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
      const bad = unsafePattern(r.pattern);
      if (bad) { fails.push(`/${r.pattern}/ not run: ${bad}`); continue; }
      const n = (text.match(new RegExp(r.pattern, 'gm')) || []).length;
      if (n < r.n) fails.push(`/${r.pattern}/ matches ${n}, needs ≥${r.n}`);
    }
    if (r.type === 'manual') manual.push(r.text);
  }
  return { fails, manual };
}

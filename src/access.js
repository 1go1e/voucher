import { HOUR, b64ToBytes } from './core.js';

// ---------------------------------------------------------------- Access JWT
export let certCache = { at: 0, keys: null };
export async function accessKeys(env) {
  if (certCache.keys && Date.now() - certCache.at < HOUR) return certCache.keys;
  const r = await fetch(`${env.ACCESS_TEAM}/cdn-cgi/access/certs`);
  const j = await r.json();
  certCache = { at: Date.now(), keys: j.keys || [] };
  return certCache.keys;
}

export async function verifyAccess(req, env) {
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

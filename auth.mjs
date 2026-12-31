export const ISSUER = 'https://ampcode.com/api/workload-identity/model-routing';
const unb64 = text => Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));

// Amp's workload identity: an RS256 JWT for this Worker's origin and the owner's Amp subject only.
let jwks = { keys: [], at: 0 };
async function signingKey(kid) {
  let key = jwks.keys.find(k => k.kid === kid);
  if (!key && Date.now() - jwks.at > 60_000) {
    jwks = { keys: (await (await fetch(`${ISSUER}/jwks.json`)).json()).keys ?? [], at: Date.now() };
    key = jwks.keys.find(k => k.kid === kid);
  }
  return key && crypto.subtle.importKey('jwk', key, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
}
export async function verifyAmpToken(authorization, origin, subject, now = Date.now() / 1000) {
  const [h, p, s, extra] = (authorization?.match(/^Bearer (\S+)$/)?.[1] ?? '').split('.');
  if (!s || extra !== undefined || !subject) return null;
  try {
    const header = JSON.parse(new TextDecoder().decode(unb64(h)));
    if (header.alg !== 'RS256') return null;
    const key = await signingKey(header.kid);
    if (!key || !await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, unb64(s), new TextEncoder().encode(`${h}.${p}`))) return null;
    const c = JSON.parse(new TextDecoder().decode(unb64(p)));
    const ok = c.iss === ISSUER && c.aud === origin && c.sub === subject && c.token_use === 'model_routing' && typeof c.exp === 'number' && c.exp > now;
    return ok ? c : null;
  } catch {
    return null;
  }
}

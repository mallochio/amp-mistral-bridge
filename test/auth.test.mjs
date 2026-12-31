import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ISSUER, verifyAmpToken } from '../auth.mjs';

const ORIGIN = 'https://amp-vibe.example.workers.dev';
const SUBJECT = 'model-provider:user:user_fixture';
const now = Math.floor(Date.now() / 1000);
const enc = value => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url');

const keys = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
const other = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
const jwk = { ...await crypto.subtle.exportKey('jwk', keys.publicKey), kid: 'k1', alg: 'RS256', use: 'sig' };
let jwksFetches = 0;
globalThis.fetch = async url => {
  assert.equal(String(url), `${ISSUER}/jwks.json`);
  jwksFetches++;
  return Response.json({ keys: [jwk] });
};

async function token(claims = {}, { alg = 'RS256', kid = 'k1', key = keys.privateKey } = {}) {
  const body = `${enc({ alg, kid, typ: 'JWT' })}.${enc({ iss: ISSUER, aud: ORIGIN, sub: SUBJECT, token_use: 'model_routing', exp: now + 600, iat: now, thread_id: 'T-1', ...claims })}`;
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(body));
  return `Bearer ${body}.${Buffer.from(sig).toString('base64url')}`;
}
const check = async auth => verifyAmpToken(auth, ORIGIN, SUBJECT);

test('accepts a valid Amp token and returns its claims', async () => {
  assert.equal((await check(await token()))?.thread_id, 'T-1');
});

test('refuses wrong subject, audience, issuer, use and expired tokens', async () => {
  for (const claims of [
    { sub: 'model-provider:user:someone_else' },
    { aud: `${ORIGIN}/v1` },
    { aud: 'https://other.workers.dev' },
    { iss: 'https://ampcode.com/api/workload-identity/orb' },
    { token_use: 'orb' },
    { exp: now - 1 },
    { exp: undefined },
  ]) assert.equal(await check(await token(claims)), null, JSON.stringify(claims));
});

test('refuses other algorithms, foreign keys, tampering and malformed headers', async () => {
  const unsigned = `${enc({ alg: 'none', kid: 'k1' })}.${enc({ iss: ISSUER, aud: ORIGIN, sub: SUBJECT, token_use: 'model_routing', exp: now + 600 })}.`;
  const hs = await token({}, { alg: 'HS256' });
  const foreign = await token({}, { key: other.privateKey });
  const [h, , s] = (await token()).slice(7).split('.');
  const tampered = `Bearer ${h}.${enc({ iss: ISSUER, aud: ORIGIN, sub: SUBJECT, token_use: 'model_routing', exp: now + 6000 })}.${s}`;
  for (const auth of [undefined, '', 'Bearer', `Bearer ${unsigned}`, hs, foreign, tampered, (await token()).replace('Bearer ', 'Basic ')]) {
    assert.equal(await check(auth), null, String(auth).slice(0, 20));
  }
  assert.equal(await verifyAmpToken(await token(), ORIGIN, ''), null);
});

test('refetches keys for an unknown key ID at most once a minute', async () => {
  const before = jwksFetches;
  assert.equal(await check(await token({}, { kid: 'unknown-1' })), null);
  assert.equal(await check(await token({}, { kid: 'unknown-2' })), null);
  assert.ok(jwksFetches - before <= 1);
});

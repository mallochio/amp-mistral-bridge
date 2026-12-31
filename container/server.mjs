import http from 'node:http';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { watch } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Adapter, fail } from './bridge.mjs';

// The Worker keeps the sign-in encrypted outside the container. Mistral rotates the refresh token on
// every refresh, so each change Vibe writes is handed back at once, through the Worker's state intercept.
const SIGN_IN_FILES = ['oidc_tokens.json', 'auth_mechanism.json'];
export function signIn({ home = process.env.VIBE_HOME, url = process.env.STATE_URL } = {}) {
  let last = '', saving = Promise.resolve();
  const read = async () => JSON.stringify(Object.fromEntries(await Promise.all(
    SIGN_IN_FILES.map(async name => [name, await readFile(join(home, name), 'utf8').catch(() => null)]))));
  const flush = () => (saving = saving.then(async () => {
    const state = await read();
    if (state === last) return;
    const response = await fetch(url, { method: 'PUT', body: state });
    if (!response.ok) throw Error(`HTTP ${response.status}`);
    last = state;
  }).catch(e => console.error('Sign-in save failed:', e.message)));
  return {
    flush,
    async restore(encoded) {
      for (const [name, content] of Object.entries(JSON.parse(Buffer.from(encoded ?? '', 'base64').toString() || '{}'))) {
        if (SIGN_IN_FILES.includes(name) && typeof content === 'string') await writeFile(join(home, name), content, { mode: 0o600 });
      }
      last = await read();
      watch(home, flush);
    },
  };
}

function authorized(req, token) {
  if (!token) return false;
  const a = Buffer.from(req.headers.authorization ?? ''), b = Buffer.from('Bearer ' + token);
  return a.length === b.length && timingSafeEqual(a, b);
}
async function body(req) {
  let n = 0; const chunks = [];
  for await (const c of req) { n += c.length; if (n > 2 * 1024 * 1024) throw fail(413, 'Request too large.'); chunks.push(c); }
  try { return JSON.parse(Buffer.concat(chunks).toString()); } catch { throw fail(400, 'Invalid JSON.'); }
}
const reply = (res, status, value) => { res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(value)); };
const tokens = (u = {}) => ({ prompt_tokens: u.input ?? 0, completion_tokens: u.output ?? 0, total_tokens: (u.input ?? 0) + (u.output ?? 0) });

export function createServer({ adapter = new Adapter(), token = process.env.BRIDGE_TOKEN, state } = {}) {
  const server = http.createServer(async (req, res) => {
    const ac = new AbortController(), timeout = setTimeout(() => ac.abort(), 180000);
    res.on('close', () => { if (!res.writableEnded) ac.abort(); });
    const route = new URL(req.url, 'http://localhost').pathname;
    try {
      if (route === '/health' && req.method === 'GET') return reply(res, 200, { status: 'ok' });
      if (!authorized(req, token)) throw fail(401, 'Unauthorized.');
      // Readiness: the guard, Vibe's start and its model list, without any inference.
      if (route === '/ready' && req.method === 'GET') return reply(res, 200, { version: process.env.VIBE_APPROVED_VERSION, models: (await adapter.models()).length });
      if (route === '/v1/models' && req.method === 'GET') return reply(res, 200, { object: 'list', data: await adapter.models() });
      if (route !== '/v1/chat/completions' || req.method !== 'POST') throw fail(404, 'Not found.');
      const input = await body(req), id = 'chatcmpl-' + randomUUID(), created = Math.floor(Date.now() / 1000), model = input?.model;
      const base = { id, created, model }, includeUsage = input?.stream_options?.include_usage === true;
      const emit = (choices, usage) => res.write('data: ' + JSON.stringify({ ...base, object: 'chat.completion.chunk', choices, usage }) + '\n\n');
      const writeChunk = (delta, finish_reason = null) => emit([{ index: 0, delta, finish_reason }], includeUsage ? null : undefined);
      let started = false, final, sent = '';
      for await (const e of adapter.complete(input, ac.signal, req.headers['x-amp-thread-id'])) {
        if (input.stream && !started) {
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache, no-transform', 'x-accel-buffering': 'no' });
          writeChunk({ role: 'assistant' }); started = true;
        }
        if (e.type === 'text' && input.stream) { sent += e.text; writeChunk({ content: e.text }); }
        if (e.type === 'final') {
          final = e;
          if (input.stream) {
            const content = e.message.content ?? '';
            if (!content.startsWith(sent)) throw fail(502, 'Inconsistent ACP text stream.');
            if (content.length > sent.length) writeChunk({ content: content.slice(sent.length) });
            if (e.message.tool_calls) writeChunk({ tool_calls: e.message.tool_calls.map((c, index) => ({ ...c, index })) });
            writeChunk({}, e.finish);
            if (includeUsage) emit([], tokens(e.usage));
          }
        }
      }
      if (!final) throw fail(502, 'No ACP response.');
      if (input.stream) { res.end('data: [DONE]\n\n'); return; }
      reply(res, 200, { ...base, object: 'chat.completion', choices: [{ index: 0, message: final.message, finish_reason: final.finish }], usage: tokens(final.usage) });
    } catch (e) {
      const error = { message: e.status ? e.message : 'Internal adapter error.', type: 'adapter_error', code: e.status ?? 500 };
      if (res.headersSent) res.end('data: ' + JSON.stringify({ error }) + '\n\n');
      else reply(res, e.status ?? 500, { error });
      if (!e.status) console.error('Adapter error:', e.name);
    } finally { clearTimeout(timeout); void state?.flush(); }
  });
  return { server, adapter };
}

if (import.meta.main) {
  const state = signIn();
  await state.restore(process.env.VIBE_STATE);
  const { server, adapter } = createServer({ state });
  server.listen(8080, '0.0.0.0', () => console.log('Vibe bridge ready'));
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { server.close(); void Promise.all([state.flush(), adapter.close()]).finally(() => process.exit(0)); });
}

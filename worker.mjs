import { DurableObject, WorkerEntrypoint } from 'cloudflare:workers';
import { verifyAmpToken } from './auth.mjs';

const IDLE_MS = 10 * 60_000;
const READY_MS = 240_000;
// Vibe's sign-in, refresh, model catalog and inference hosts, and PyPI for Vibe updates. Everything else is refused.
const EGRESS = ['api.mistral.ai', 'auth.mistral.ai', 'chat.mistral.ai', 'console.mistral.ai', 'pypi.org', 'files.pythonhosted.org'];
const STATE_HOST = 'state.vibe.internal';
// A small instance is enough: Vibe measured 233-449 MB; CPU is billed only while busy.
const INSTANCE = { vcpu: 0.5, memoryMib: 640, diskMb: 2000 };

const json = (status, message) => Response.json({ error: { message, type: 'gateway_error', code: status } }, { status });
const b64 = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes)));
const unb64 = text => Uint8Array.from(atob(text), c => c.charCodeAt(0));

export default {
  async fetch(request, env) {
    const { pathname, origin } = new URL(request.url);
    const route = request.method === 'GET' && pathname === '/v1/models' || request.method === 'POST' && pathname === '/v1/chat/completions';
    const claims = await verifyAmpToken(request.headers.get('authorization'), origin, env.AMP_SUBJECT);
    if (!claims) return json(401, 'Unauthorized.');
    if (!route) return json(404, 'Not found.');
    const headers = { 'content-type': request.headers.get('content-type') ?? 'application/json' };
    return env.VIBE.getByName('main').fetch(new Request(`http://container${pathname}`, { method: request.method, headers, body: request.body }));
  },
};

export class Egress extends WorkerEntrypoint {
  fetch(request) {
    const host = new URL(request.url).hostname;
    if (EGRESS.includes(host)) return fetch(request, { redirect: 'manual' });
    console.log('Egress refused:', host);
    return new Response('Forbidden', { status: 403 });
  }
}

export class SignInSink extends WorkerEntrypoint {
  async fetch(request) {
    if (request.method !== 'PUT') return new Response(null, { status: 405 });
    await this.env.VIBE.getByName('main').saveSignIn(await request.text());
    return new Response(null, { status: 204 });
  }
}

export class VibeContainer extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    if (ctx.container?.running) ctx.blockConcurrencyWhile(() => ctx.container.setInactivityTimeout(IDLE_MS));
  }

  async key() {
    return crypto.subtle.importKey('raw', unb64(this.env.STATE_KEY), 'AES-GCM', false, ['encrypt', 'decrypt']);
  }
  async saveSignIn(text) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await this.key(), new TextEncoder().encode(text));
    await this.ctx.storage.put('signIn', { iv: b64(iv), data: b64(data) });
  }
  async signIn() {
    // A new SEED_SIGN_IN secret (a fresh sign-in moved in) replaces the stored one once; Vibe's refreshes rotate it after that.
    const seed = this.env.SEED_SIGN_IN;
    const seedHash = seed && b64(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(seed)));
    if (seed && seedHash !== await this.ctx.storage.get('seedHash')) {
      await this.saveSignIn(new TextDecoder().decode(unb64(seed)));
      await this.ctx.storage.put('seedHash', seedHash);
      return seed;
    }
    const saved = await this.ctx.storage.get('signIn');
    if (!saved) return '';
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(saved.iv) }, await this.key(), unb64(saved.data));
    return b64(plain);
  }

  // Running hours this month: finished runs plus the current one, which ends IDLE_MS after its last request.
  async hours(now = Date.now()) {
    const month = new Date(now).toISOString().slice(0, 7);
    const used = await this.ctx.storage.get(`ms:${month}`) ?? 0;
    const run = await this.ctx.storage.get('run');
    return { month, used, live: run && this.ctx.container.running ? now - run.start : 0 };
  }
  async closeRun() {
    const run = await this.ctx.storage.get('run');
    if (!run) return;
    const month = new Date(run.start).toISOString().slice(0, 7);
    const end = Math.min(Date.now(), run.last + IDLE_MS);
    await this.ctx.storage.put(`ms:${month}`, (await this.ctx.storage.get(`ms:${month}`) ?? 0) + Math.max(0, end - run.start));
    await this.ctx.storage.delete('run');
  }

  // Daily: a newer stable Vibe on PyPI becomes the candidate for the next cold start.
  async checkForUpdate() {
    const v = await this.ctx.storage.get(['approved', 'rejected', 'checked']);
    if (Date.now() - (v.get('checked') ?? 0) < 86_400_000) return;
    await this.ctx.storage.put('checked', Date.now());
    const latest = (await (await fetch('https://pypi.org/pypi/mistral-vibe/json')).json()).info?.version;
    if (latest && v.get('approved') && latest !== v.get('approved') && !(v.get('rejected') ?? []).includes(latest)) {
      await this.ctx.storage.put('candidate', latest);
    }
  }

  async start(version) {
    const c = this.ctx.container;
    await c.interceptOutboundHttp(STATE_HOST, this.ctx.exports.SignInSink);
    await c.interceptAllOutboundHttp(this.ctx.exports.Egress);
    await c.interceptOutboundHttps('*', this.ctx.exports.Egress);
    const token = b64(crypto.getRandomValues(new Uint8Array(32)));
    c.start({
      image: c.images.base, instance: INSTANCE, enableInternet: false,
      env: { BRIDGE_TOKEN: token, VIBE_STATE: await this.signIn(), STATE_URL: `http://${STATE_HOST}/`, ...(version ? { VIBE_VERSION: version } : {}) },
    });
    await c.setInactivityTimeout(IDLE_MS);
    await this.ctx.storage.put('run', { start: Date.now(), last: Date.now(), token });
    const deadline = Date.now() + READY_MS;
    while (Date.now() < deadline && c.running) {
      try {
        const r = await c.getTcpPort(8080).fetch('http://container/ready', { headers: { authorization: `Bearer ${token}` } });
        if (r.ok) return (await r.json()).version;
      } catch {}
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
    if (c.running) await c.destroy('not ready');
    return null;
  }

  // Cold start only, so a version change never interrupts a request. A candidate must pass the guard and list
  // models (no inference) before it is approved; if it fails, the last approved version starts instead.
  async ensureRunning() {
    const c = this.ctx.container;
    // After a deploy, swap in the new image at the first moment no request is running on the old one.
    const info = c.running && !this.inflight ? await c.inspect() : null;
    if (info?.image && info.image !== c.images.base) await c.destroy('new image');
    if (c.running) return;
    await this.closeRun();
    const v = await this.ctx.storage.get(['approved', 'candidate', 'rejected']);
    const pinned = this.env.VIBE_PIN || null;
    const tries = pinned ? [pinned] : [...new Set([v.get('candidate'), v.get('approved'), null].filter(x => x !== undefined))];
    for (const version of tries) {
      const started = await this.start(version);
      if (started) {
        if (!pinned && started !== v.get('approved')) await this.ctx.storage.put({ approved: started, previous: v.get('approved') ?? null });
        if (version === v.get('candidate')) await this.ctx.storage.delete('candidate');
        return;
      }
      await this.closeRun();
      if (version && version === v.get('candidate')) {
        await this.ctx.storage.put('rejected', [...(v.get('rejected') ?? []), version]);
        await this.ctx.storage.delete('candidate');
      }
    }
    throw new Error('Vibe did not start');
  }

  async fetch(request) {
    if (!this.ctx.container.running) await this.closeRun();
    const { used, live } = await this.hours();
    const limit = Number(this.env.MONTHLY_HOURS) * 3_600_000;
    if (used + live >= limit) return json(429, `Monthly limit of ${this.env.MONTHLY_HOURS} container hours reached; it resets on the 1st (UTC).`);
    this.ctx.waitUntil(this.checkForUpdate().catch(() => {}));
    try {
      await (this.starting ??= this.ensureRunning().finally(() => { this.starting = null; }));
    } catch {
      return json(503, 'Vibe is unavailable: its subscription sign-in or start failed.');
    }
    this.inflight = (this.inflight ?? 0) + 1;
    const run = await this.ctx.storage.get('run');
    let response;
    try {
      response = await this.ctx.container.getTcpPort(8080).fetch(new Request(request, {
        headers: { ...Object.fromEntries(request.headers), authorization: `Bearer ${run.token}` },
      }));
    } catch (e) {
      this.inflight--;
      throw e;
    }
    const touch = () => { this.inflight--; return this.ctx.storage.put('run', { ...run, last: Date.now() }); };
    const { readable, writable } = new TransformStream({ flush: touch });
    this.ctx.waitUntil(response.body?.pipeTo(writable).catch(touch) ?? touch());
    return new Response(response.body ? readable : null, response);
  }
}

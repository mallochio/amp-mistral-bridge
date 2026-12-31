import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import http from 'node:http';

export const fail = (status, message) => Object.assign(new Error(message), { status });
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const stable = x => JSON.stringify(x, (_, v) => v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v);
const truncate = (text, max) => text.length <= max ? text : text.slice(0, max) + '\n… [truncated]';
const PENDING_MS = 3600000;
const MAX_TURNS = 32;

function text(content) {
  if (typeof content === 'string') return content;
  if (content == null) return '';
  if (Array.isArray(content) && content.every(x => x?.type === 'text' && typeof x.text === 'string')) return content.map(x => x.text).join('');
  throw fail(400, 'Only text messages are supported by this prototype.');
}
function normalizeMessage(m) {
  if (!m || typeof m !== 'object') throw fail(400, 'Invalid message.');
  if (m.role === 'tool') {
    if (typeof m.tool_call_id !== 'string' || !m.tool_call_id) throw fail(400, 'Invalid tool result.');
    return { role: 'tool', tool_call_id: m.tool_call_id, content: text(m.content) };
  }
  if (!['user', 'system', 'developer', 'assistant'].includes(m.role)) throw fail(400, 'Unsupported message role.');
  return { ...m, content: text(m.content) };
}
function definitions(tools = []) {
  if (!Array.isArray(tools)) throw fail(400, 'Invalid tools.');
  const result = tools.map(t => {
    if (t?.type !== 'function' || !/^[a-zA-Z0-9_-]{1,64}$/.test(t.function?.name ?? '')) throw fail(400, 'Unsupported tool.');
    return { name: t.function.name, description: t.function.description ?? '', parameters: t.function.parameters ?? { type: 'object', properties: {} } };
  });
  if (new Set(result.map(t => t.name)).size !== result.length) throw fail(400, 'Duplicate tool names.');
  return result;
}
function renderPrompt(messages) {
  const parts = [];
  for (const m of messages) {
    if (m.role === 'system' || m.role === 'developer') parts.push(`[${m.role}]\n${m.content}`);
    else if (m.role === 'user') parts.push(`[user]\n${m.content}`);
    else if (m.role === 'assistant') {
      let block = `[assistant]\n${m.content}`;
      for (const c of m.tool_calls ?? []) block += `\n--- past tool call ${c.function.name} ---\n${typeof c.function.arguments === 'string' ? c.function.arguments : JSON.stringify(c.function.arguments)}\n--- end past tool call ---`;
      parts.push(block);
    } else if (m.role === 'tool') parts.push(`--- past tool result ${m.tool_call_id} ---\n${truncate(m.content, 2000)}\n--- end past tool result ---`);
  }
  const guidance = 'For external client tools, discover the exact scoped function using search_tool_functions (best_match, then details). Use the discovered fully qualified function in run_typescript, not guessed MCP namespaces. Return control for client tool execution; never use local filesystem, shell, credentials, or network tools. A past tool result below is the finished result of that call: use it to answer, and never call a tool again for a result you already have.';
  const body = `${guidance}\n\n${parts.join('\n\n')}`;
  const max = 200000;
  return body.length <= max ? body : `[... earlier transcript truncated ...]\n\n${body.slice(body.length - max + 36)}`;
}

class Usage {
  base = { input: 0, output: 0, total: 0 };
  step = null;
  observe(update) {
    const m = update?._meta ?? {};
    if (typeof m.promptTokens !== 'number') return;
    const c = { input: m.promptTokens, output: m.completionTokens ?? 0, total: m.totalTokens ?? 0 };
    const reset = c.input < this.base.input || c.output < this.base.output || c.total < this.base.total;
    const b = reset ? { input: 0, output: 0, total: 0 } : this.base;
    this.base = c;
    if (c.input !== b.input || c.output !== b.output) this.step = { input: c.input - b.input, output: c.output - b.output, cacheRead: 0, cacheWrite: 0, totalTokens: Math.max(0, c.total - b.total) };
  }
  finish(raw) {
    if (this.step) return this.step;
    const p = raw?.inputTokens ?? 0, o = raw?.outputTokens ?? 0;
    return { input: p, output: o, cacheRead: 0, cacheWrite: 0, totalTokens: raw?.totalTokens ?? p + o };
  }
}

async function mcpScope(tools, onCall) {
  const token = randomUUID();
  const server = http.createServer(async (req, res) => {
    try {
      if (req.headers.authorization !== `Bearer ${token}`) { res.writeHead(401); return res.end(); }
      if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }); return res.end(); }
      let raw = '', size = 0;
      for await (const chunk of req) { size += chunk.length; if (size > 2 * 1024 * 1024) { res.writeHead(413); return res.end(); } raw += chunk; }
      let msg; try { msg = JSON.parse(raw); } catch { res.writeHead(400); return res.end(); }
      if (msg.id == null) { res.writeHead(202); return res.end(); }
      const reply = result => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })); };
      if (msg.method === 'initialize') return reply({ protocolVersion: msg.params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'amp', version: '1' } });
      if (msg.method === 'ping') return reply({});
      if (msg.method === 'tools/list') return reply({ tools: tools.map(t => ({ name: `pi__${t.name}`, description: t.description, inputSchema: { ...t.parameters, type: 'object' } })) });
      if (msg.method === 'tools/call') return reply(await onCall(msg.params?.name, msg.params?.arguments ?? {}));
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } }));
    } catch {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return { url: `http://127.0.0.1:${server.address().port}/mcp`, token, close: async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); } };
}

function startAcp(dir) {
  const python = process.env.VIBE_PYTHON;
  if (!python?.startsWith('/')) throw fail(503, 'VIBE_PYTHON must be an absolute path.');
  const env = {};
  for (const key of ['PATH', 'HOME', 'VIBE_HOME', 'SSL_CERT_FILE', 'VIBE_APPROVED_VERSION', 'BRIDGE_MODELS_FILE']) if (process.env[key] !== undefined) env[key] = process.env[key];
  Object.assign(env, {
    VIBE_TOKEN_STORE: 'file',
    VIBE_ENABLE_AUTO_APPROVE: 'false',
    VIBE_DEFAULT_APPROVAL_POLICY: 'ask',
    VIBE_ENABLED_TOOLS: JSON.stringify(['pi_[0-9]*_pi__*']),
  });
  const child = spawn(python, [fileURLToPath(new URL('./guard.py', import.meta.url))], { env, cwd: dir, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stderr.resume();
  child.stdin.on('error', () => {});
  let buf = '', next = 1, alive = true;
  const pending = new Map();
  const acp = { onNotification: null, alive: () => alive, kill: () => { try { child.kill('SIGTERM'); } catch {} } };
  const send = msg => { if (alive) try { child.stdin.write(JSON.stringify(msg) + '\n'); } catch {} };
  const stop = () => {
    if (!alive) return;
    alive = false;
    for (const p of pending.values()) { clearTimeout(p.timer); p.reject(fail(503, 'Vibe ACP unavailable.')); }
    pending.clear();
  };
  child.once('exit', stop);
  child.once('error', stop);
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!line) continue;
      let msg; try { msg = JSON.parse(line); } catch { continue; }
      if (msg.method && msg.id != null) {
        let result, error;
        if (msg.method === 'session/request_permission') {
          const name = msg.params?.toolCall?._meta?.tool_name;
          const allowed = typeof name === 'string' && /^mcp_pi_\d+\.pi__/.test(name);
          const want = allowed ? 'allow_once' : 'reject_once';
          const option = msg.params?.options?.find(o => o.kind === want) ?? msg.params?.options?.find(o => o.optionId === want);
          result = option ? { outcome: { outcome: 'selected', optionId: option.optionId } } : { outcome: { outcome: 'cancelled' } };
        } else error = { code: -32601, message: 'Method not found' };
        send(error ? { jsonrpc: '2.0', id: msg.id, error } : { jsonrpc: '2.0', id: msg.id, result });
      } else if (msg.id != null) {
        const p = pending.get(msg.id); if (!p) continue;
        pending.delete(msg.id); clearTimeout(p.timer);
        if (msg.error) p.reject(fail(502, 'Vibe ACP request failed.')); else p.resolve(msg.result);
      } else if (msg.method) acp.onNotification?.(msg.method, msg.params);
    }
  });
  acp.request = (method, params, timeoutMs = 30000) => new Promise((resolve, reject) => {
    if (!alive) return reject(fail(503, 'Vibe ACP unavailable.'));
    const id = next++;
    const timer = setTimeout(() => { pending.delete(id); reject(fail(504, 'Vibe ACP timed out.')); }, timeoutMs);
    timer.unref?.();
    pending.set(id, { resolve, reject, timer });
    send({ jsonrpc: '2.0', id, method, params });
  });
  acp.notify = (method, params) => send({ jsonrpc: '2.0', method, params });
  return acp;
}

export class Adapter {
  pending = new Map();
  busy = false;
  seq = 0;
  turns = 0;
  // Vibe's guard writes the models this subscription offers, with Vibe's own limits, before ACP starts.
  limits = new Map();
  async acp() {
    if (this.process?.alive()) return this.process;
    if (!this.spawning) {
      this.spawning = (async () => {
        if (!this.dir) this.dir = await mkdtemp(join(tmpdir(), 'amp-vibe-'));
        const acp = startAcp(this.dir);
        try {
          await acp.request('initialize', {
            protocolVersion: 1,
            clientInfo: { name: 'amp-mistral-bridge', version: '0.1.0' },
            clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
          }, 30000);
        } catch (e) {
          acp.kill();
          throw e;
        }
        this.limits = new Map(Object.entries(JSON.parse(await readFile(process.env.BRIDGE_MODELS_FILE, 'utf8'))));
        this.process = acp;
        return acp;
      })().finally(() => { this.spawning = null; });
    }
    try { return await this.spawning; } catch (e) { this.process = null; throw e; }
  }
  async close() {
    this.process?.kill();
    this.process = null;
    for (const p of this.pending.values()) clearTimeout(p.timer);
    this.pending.clear();
    if (this.dir) await rm(this.dir, { recursive: true, force: true }).catch(() => {});
    this.dir = null;
  }
  async models() {
    const acp = await this.acp();
    const response = await acp.request('session/new', { cwd: this.dir, mcpServers: [] }, 60000);
    const option = (response.configOptions ?? []).find(o => o.id === 'model');
    const ids = (option?.options ?? []).map(o => o?.value).filter(v => typeof v === 'string' && v);
    try { await acp.request('session/close', { sessionId: response.sessionId }, 2000); } catch { acp.kill(); }
    const offered = ids.filter(id => this.limits.has(id));
    if (!offered.length) throw fail(503, 'Vibe ACP did not advertise any models.');
    const limits = id => Object.fromEntries(Object.entries(this.limits.get(id)).filter(([, v]) => v != null));
    return offered.map(id => ({ id, object: 'model', owned_by: 'mistral-vibe', supports_tools: true, ...limits(id) }));
  }
  async *complete(body, signal, threadId) {
    if (!body || !Array.isArray(body.messages) || !body.messages.length || typeof body.model !== 'string') throw fail(400, 'model and messages required.');
    if (body.max_tokens != null && body.max_completion_tokens != null) throw fail(400, 'Specify only one output limit.');
    const requested = body.max_completion_tokens ?? body.max_tokens;
    if (requested != null && (!Number.isSafeInteger(requested) || requested < 1)) throw fail(400, 'Invalid output limit.');
    const messages = body.messages.map(normalizeMessage);
    const tools = definitions(body.tools);
    const last = messages.at(-1);
    if ((tools.length || last.role === 'tool') && !threadId?.trim()) throw fail(400, 'Tool requests require x-amp-thread-id.');
    let limit;
    if (last.role === 'tool') {
      const parked = this.pending.get(last.tool_call_id);
      if (!parked || threadId !== parked.threadId) throw fail(409, 'Tool continuation unavailable for this thread. Do not automatically replay tools.');
      const suffix = messages.slice(parked.prefix.length);
      if (body.model !== parked.model || (requested != null && requested !== parked.limit) ||
          stable(tools) !== stable(parked.tools) || stable(messages.slice(0, parked.prefix.length)) !== stable(parked.prefix) ||
          suffix.length !== parked.calls.size || suffix.some(m => m.role !== 'tool' || !parked.calls.has(m.tool_call_id)) ||
          new Set(suffix.map(m => m.tool_call_id)).size !== suffix.length) {
        throw fail(409, 'Tool continuation did not match the parked ACP turn.');
      }
      if (this.busy) throw fail(429, 'Container busy; retry later.');
      clearTimeout(parked.timer);
      for (const id of parked.calls.keys()) this.pending.delete(id);
      limit = parked.limit;
    } else {
      if (last.role !== 'user') throw fail(400, 'Last message must be user or tool.');
      if (this.busy) throw fail(429, 'Container busy; retry later.');
      if (!this.limits.size) await this.acp();
      const limits = this.limits.get(body.model);
      if (!limits) throw fail(404, 'Model not offered by this Vibe subscription.');
      limit = requested ?? limits.max_output_tokens;
      if (limit != null && limit > (limits.max_output_tokens ?? limits.max_input_tokens)) throw fail(400, 'Output limit exceeds the model maximum.');
    }
    if (signal?.aborted) throw fail(499, 'Request aborted.');
    this.busy = true;
    let acp;
    try { acp = await this.acp(); } catch (e) { this.busy = false; throw e; }
    const label = ++this.seq;
    const calls = [], events = [];
    let promptResult = null, promptError = null, wakeResolve = null;
    const wake = () => { if (wakeResolve) { const resolve = wakeResolve; wakeResolve = null; resolve(); } };
    const wait = () => new Promise(resolve => { wakeResolve = resolve; });
    const usage = new Usage();
    let sessionId = null, scope = null, closed = false;
    const end = async (cancel, endedCalls = []) => {
      if (closed) return;
      closed = true;
      acp.onNotification = null;
      if (sessionId && acp.alive()) {
        if (cancel) acp.notify('session/cancel', { sessionId });
        try { await acp.request('session/close', { sessionId }, 2000); } catch { acp.kill(); }
      }
      for (const call of endedCalls) call.resolve({ content: [{ type: 'text', text: 'Tool call handed to the client.' }], isError: true });
      if (scope) await scope.close().catch(() => {});
    };
    const onAbort = () => { promptError = fail(499, 'Request aborted.'); wake(); };
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      if (tools.length) {
        scope = await mcpScope(tools, (name, args) => new Promise(resolve => {
          const toolName = typeof name === 'string' && name.startsWith('pi__') ? name.slice(4) : '';
          if (!toolName || !tools.some(t => t.name === toolName)) return resolve({ content: [{ type: 'text', text: 'Unknown tool.' }], isError: true });
          calls.push({ id: 'call_' + randomUUID().replaceAll('-', ''), name: toolName, args: args && typeof args === 'object' && !Array.isArray(args) ? args : {}, resolve });
          wake();
        }));
      }
      const mcpServers = scope ? [{ type: 'http', name: `pi_${label}`, url: scope.url, headers: [{ name: 'Authorization', value: `Bearer ${scope.token}` }] }] : [];
      const response = await acp.request('session/new', { cwd: this.dir, mcpServers }, 60000);
      sessionId = response.sessionId;
      const option = (response.configOptions ?? []).find(o => o.id === 'model');
      const current = option?.currentValue ?? option?.current_value;
      if (current !== body.model) await acp.request('session/set_config_option', { sessionId, configId: 'model', value: body.model }, 10000);
      if (limit != null) await acp.request('session/set_config_option', { sessionId, configId: 'max_tokens', value: String(limit) }, 10000);
      acp.onNotification = (method, params) => {
        if (method !== 'session/update' || params?.sessionId !== sessionId) return;
        const update = params.update;
        if (update?.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text' && typeof update.content.text === 'string') {
          events.push(update.content.text);
          wake();
        } else if (update?.sessionUpdate === 'usage_update') usage.observe(update);
      };
      acp.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: renderPrompt(messages) }] }, 180000).then(
        result => { promptResult = result; wake(); },
        error => { promptError = error; wake(); },
      );
      let content = '';
      while (true) {
        if (events.length) {
          const piece = events.shift();
          content += piece;
          yield { type: 'text', text: piece };
          continue;
        }
        if (calls.length) {
          await sleep(100);
          if (events.length) continue;
          const batch = calls.splice(0);
          const toolCalls = batch.map(call => ({ id: call.id, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } }));
          const prefix = [...messages, normalizeMessage({ role: 'assistant', content: content || null, tool_calls: toolCalls })];
          const parked = { threadId, model: body.model, limit, tools, prefix, calls: new Map(batch.map(call => [call.id, true])) };
          parked.timer = setTimeout(() => { for (const id of parked.calls.keys()) this.pending.delete(id); }, PENDING_MS);
          parked.timer.unref?.();
          for (const id of parked.calls.keys()) this.pending.set(id, parked);
          await end(true, batch);
          yield { type: 'final', message: { role: 'assistant', content: content || null, tool_calls: toolCalls }, finish: 'tool_calls', usage: usage.finish(null) };
          return;
        }
        if (promptError) throw promptError;
        if (promptResult) {
          await end(false);
          yield { type: 'final', message: { role: 'assistant', content: content || null }, finish: promptResult.stopReason === 'max_tokens' ? 'length' : 'stop', usage: usage.finish(promptResult.usage) };
          return;
        }
        await wait();
      }
    } finally {
      signal?.removeEventListener('abort', onAbort);
      this.busy = false;
      await end(false, calls);
      if (++this.turns >= MAX_TURNS) { this.process?.kill(); this.process = null; this.turns = 0; }
    }
  }
}

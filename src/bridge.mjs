import { registerMistralProvider, BRIDGE_API, BRIDGE_BASE_URL } from '@anierbeck/pi-mistral-bridge';
import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

export const fail = (status, message) => Object.assign(new Error(message), { status });
const usage = () => ({ input:0, output:0, cacheRead:0, cacheWrite:0, totalTokens:0, cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0} });
const timestamp = () => Date.now();
const blocks = content => [{type:'text',text:text(content)}];
function text(content) {
  if (typeof content === 'string') return content;
  if (content == null) return '';
  if (Array.isArray(content) && content.every(x => x?.type === 'text' && typeof x.text === 'string')) return content.map(x=>x.text).join('');
  throw fail(400,'Only text messages are supported by this prototype.');
}
function definitions(tools = []) {
  if (!Array.isArray(tools)) throw fail(400,'Invalid tools.');
  const result = tools.map(t => {
    if (t?.type !== 'function' || !/^[a-zA-Z0-9_-]{1,64}$/.test(t.function?.name ?? '')) throw fail(400,'Unsupported tool.');
    return {name:t.function.name,description:t.function.description ?? '',parameters:t.function.parameters ?? {type:'object',properties:{}}};
  });
  if (new Set(result.map(t=>t.name)).size !== result.length) throw fail(400,'Duplicate tool names.');
  return result;
}
const stable = x => JSON.stringify(x, (_,v) => v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])) : v);
function normalizeMessage(m) {
  if (!m || typeof m !== 'object') throw fail(400,'Invalid message.');
  if (m.role === 'assistant') {
    const calls=m.tool_calls??[];
    if(!Array.isArray(calls)||calls.some(c=>c?.type!=='function'||typeof c.id!=='string'||!c.id||typeof c.function?.name!=='string'))throw fail(400,'Invalid tool call.');
    return {role:m.role,content:text(m.content),tool_calls:calls.map(c=>({id:c.id,type:c.type,function:{name:c.function.name,arguments:parseArgs(c.function.arguments)}}))};
  }
  if (m.role === 'tool') return {role:m.role,tool_call_id:m.tool_call_id,content:text(m.content)};
  if (['user','system','developer'].includes(m.role)) return {role:m.role,content:text(m.content)};
  throw fail(400,'Unsupported message role.');
}
function parseArgs(s) {
  try { const x=typeof s==='string'?JSON.parse(s):s; if (!x || Array.isArray(x) || typeof x!=='object') throw Error(); return x; }
  catch { throw fail(400,'Invalid function arguments.'); }
}
function transcript(messages, tools, model) {
  const calls = new Map();
  return [{role:'system',content:'For external client tools, discover the exact scoped function using search_tool_functions (best_match, then details). Use the discovered fully qualified function in run_typescript, not guessed MCP namespaces. Return control for client tool execution; never use local filesystem, shell, credentials, or network tools.',toolsAdded:tools,timestamp:timestamp()}, ...messages.map(m=>{
    if(calls.size&&m.role!=='tool')throw fail(400,'Missing historical tool result.');
    if (m.role==='system'||m.role==='developer') return {role:'system',content:m.content,timestamp:timestamp()};
    if (m.role==='user') return {role:'user',content:m.content,timestamp:timestamp()};
    if (m.role==='assistant') {
      const content=m.content?blocks(m.content):[];
      for (const c of m.tool_calls) {
        if(calls.has(c.id))throw fail(400,'Duplicate tool call ID.');
        calls.set(c.id,c.function.name);
        content.push({type:'toolCall',id:c.id,name:c.function.name,arguments:c.function.arguments});
      }
      return {role:'assistant',content,model:model.id,api:model.api,provider:model.provider,usage:usage(),stopReason:m.tool_calls.length?'toolUse':'stop',timestamp:timestamp()};
    }
    const name=calls.get(m.tool_call_id);
    if (!name) throw fail(400,'Unknown historical tool call.');
    calls.delete(m.tool_call_id);
    return {role:'toolResult',toolCallId:m.tool_call_id,toolName:name,content:blocks(m.content),isError:false,timestamp:timestamp()};
  })];
}
export function publishToolsBeforeSession(provider) {
  const turnTools=new AsyncLocalStorage();
  const runTurn=provider.runTurn.bind(provider);
  provider.runTurn=args=>turnTools.run(args.tools??[],()=>runTurn(args));
  const openScope=provider.bridge.openScope.bind(provider.bridge);
  provider.bridge.openScope=async()=>{
    const scope=await openScope();
    const tools=turnTools.getStore()??[];
    scope.setTools(tools.map(({name,description,parameters})=>({name,description,parameters})));
    return scope;
  };
}

async function createProvider(limit) {
  const dir=await mkdtemp(join(tmpdir(),'puck-vibe-'));
  let config;
  const pi={registerProvider:(_,c)=>{config=c},registerCommand(){},on(){}};
  const provider=registerMistralProvider(pi,{
    vibeAcpPath:process.env.ACP_BINARY || 'vibe-acp',providerName:'mistral-bridge',
    askVibe:{enabled:false,defaultMode:'ask',autoApprove:false},debug:false,
    processIdleTimeoutMs:120000,toolPreTimeoutMs:55000,heartbeatIntervalMs:10000,
    modelCache:false,abortWatchdogMs:5000,discoveryTimeoutMs:30000,startupDiscoveryTimeoutMs:10000,
    modelRefreshIntervalMs:1800000,providerAllowedReadPaths:[],
    providerDeniedReadPaths:[resolve(process.env.HOME || '/'),resolve(process.env.VIBE_HOME||'/nonexistent'),'/proc','/sys','/etc','/app']
  },{cwd:dir,logDir:dir,onAnomaly:x=>console.warn('bridge anomaly',x.category),onWarn:x=>console.warn('bridge warning',x.category),
    spawnChild(command,args,parent,cwd){
      // Pi passes through the host environment and enables read_file alongside MCP.
      // Only the session-scoped client functions belong in a model adapter.
      const env={};
      for(const key of ['PATH','HOME','VIBE_HOME','SSL_CERT_FILE','MISTRAL_API_KEY','VIBE_ACTIVE_MODEL','VIBE_MODELS']){
        if(parent[key]!==undefined)env[key]=parent[key];
      }
      env.VIBE_ENABLE_AUTO_APPROVE='false';
      env.VIBE_DEFAULT_APPROVAL_POLICY='ask';
      env.VIBE_ENABLED_TOOLS='["pi_[0-9]*_pi__*"]';
      if(limit)env.VIBE_AGENT_MAX_OUTPUT_TOKENS=String(limit);
      return spawn(command,args,{env,cwd});
    }
  });
  const close=async()=>{try{await provider.dispose()}finally{await rm(dir,{recursive:true,force:true})}};
  try {
    const models=await config.refreshModels({allowNetwork:true,stored:{models:[]},publish:async()=>false});
    if (!models.length) throw fail(503,'Vibe ACP did not advertise any models. Check its configuration and sign-in.');
    await provider.ensureResources();
    // Upstream 0.5.0 opens an empty scope, then starts the ACP session before setTools.
    // Vibe 3.2.7 can list tools during session/new and cache that empty catalog.
    // Publish this turn's tools before openScope returns; async context keeps concurrent turns separate.
    publishToolsBeforeSession(provider);
    return {provider,models:models.map(m=>({...m,provider:'mistral-bridge',api:BRIDGE_API,baseUrl:BRIDGE_BASE_URL})),close};
  } catch(e) { await close(); throw e; }
}
export class Adapter {
  pending=new Map();
  active=new Set();
  constructor({maxSessions=2,pendingMs=45000,limits=JSON.parse(process.env.BRIDGE_MODEL_LIMITS??'{}')}={}){
    this.maxSessions=maxSessions;this.pendingMs=pendingMs;
    this.limits=new Map();
    for(const [id,{max_input_tokens:input,max_output_tokens:output}] of Object.entries(limits)){
      if(!Number.isSafeInteger(input)||input<1||!Number.isSafeInteger(output)||output<1)throw Error('Invalid BRIDGE_MODEL_LIMITS.');
      this.limits.set(id,{max_input_tokens:input,max_output_tokens:output});
    }
  }
  async models(){
    const p=await createProvider();
    try{
      // Pi substitutes generic limits when ACP only returns an ID.
      return p.models.map(({id})=>({id,object:'model',owned_by:'mistral-vibe',supports_tools:this.limits.has(id),...this.limits.get(id)}));
    }finally{await p.close()}
  }
  async release(s){clearTimeout(s.timer);for(const id of s.calls?.keys()??[])this.pending.delete(id);this.active.delete(s);await s.bridge?.close()}
  async close(){await Promise.allSettled([...this.active].map(s=>this.release(s)))}
  async *complete(body,signal,threadId) {
    if(!body || !Array.isArray(body.messages)||!body.messages.length||typeof body.model!=='string')throw fail(400,'model and messages required.');
    if(body.n != null && body.n!==1)throw fail(400,'Only n=1 is supported.');
    if(body.tool_choice != null && body.tool_choice !== 'auto' && body.tool_choice !== 'none')throw fail(400,'Only auto/none tool_choice is supported.');
    if(body.response_format && body.response_format.type!=='text')throw fail(400,'Structured output is not supported.');
    if(body.max_tokens!=null&&body.max_completion_tokens!=null)throw fail(400,'Specify only one output limit.');
    const requested=body.max_completion_tokens??body.max_tokens;
    if(requested!=null&&(!Number.isSafeInteger(requested)||requested<1))throw fail(400,'Invalid output limit.');
    const messages=body.messages.map(normalizeMessage);
    const tools=definitions(body.tool_choice==='none'?[]:body.tools);
    const last=messages.at(-1);
    if((tools.length||last.role==='tool')&&!threadId?.trim())throw fail(400,'Tool requests require x-amp-thread-id.');
    let s, keep=false;
    try {
      if(last.role==='tool'){
        const parked=this.pending.get(last.tool_call_id);
        if(!parked||threadId!==parked.threadId)throw fail(409,'Tool continuation unavailable for this thread. Do not automatically replay tools.');
        const suffix=messages.slice(parked.prefix.length);
        if(body.model!==parked.model.id||(requested!=null&&requested!==parked.limit)||
           stable(tools)!==stable(parked.tools)||stable(messages.slice(0,parked.prefix.length))!==stable(parked.prefix)||
           suffix.length!==parked.calls.size||suffix.some(m=>m.role!=='tool'||!parked.calls.has(m.tool_call_id))||
           new Set(suffix.map(m=>m.tool_call_id)).size!==suffix.length){
          throw fail(409,'Tool continuation did not match the parked ACP turn.');
        }
        s=parked;
        clearTimeout(s.timer);
        for(const id of s.calls.keys())this.pending.delete(id);
        s.context.push(...suffix.map(m=>{const c=s.calls.get(m.tool_call_id);return {role:'toolResult',toolCallId:c.id,toolName:c.name,content:blocks(m.content),isError:false,timestamp:timestamp()}}));
        s.calls=new Map();
      }else{
        if(last.role!=='user')throw fail(400,'Last message must be user or tool.');
        if(this.active.size>=this.maxSessions)throw fail(429,'Container busy; retry later.');
        const limits=this.limits.get(body.model);
        if(!limits)throw fail(404,'No verified limits configured for this model.');
        const limit=requested??limits.max_output_tokens;
        if(limit>limits.max_output_tokens)throw fail(400,'Output limit exceeds configured maximum.');
        s={id:randomUUID(),calls:new Map(),tools,threadId,limit};
        this.active.add(s);
        s.bridge=await createProvider(limit);
        s.model=s.bridge.models.find(m=>m.id===body.model);
        if(!s.model)throw fail(404,'Model not offered by this Vibe ACP installation.');
        s.context=transcript(messages,tools,s.model);
      }
      const stream=s.bridge.provider.streamSimple(s.model,{messages:s.context},{sessionId:s.id,signal});
      let final;
      for await(const e of stream){
        if(e.type==='text_delta')yield {type:'text',text:e.delta};
        if(e.type==='done')final=e.message;
        if(e.type==='error')throw fail(502,'Vibe ACP request failed: '+(process.env.ADAPTER_TEST_DIAGNOSTICS==='1'?e.error.errorMessage:'see isolated container diagnostics'));
      }
      if(!final)throw fail(502,'Vibe ACP stream ended without a final message.');
      const content=final.content.filter(c=>c.type==='text').map(c=>c.text).join('');
      const calls=final.content.filter(c=>c.type==='toolCall').map(c=>{
        if(!tools.some(t=>t.name===c.name))throw fail(502,'ACP requested an undeclared tool.');
        const id='call_'+randomUUID().replaceAll('-','');
        s.calls.set(id,c);
        return {id,type:'function',function:{name:c.name,arguments:JSON.stringify(c.arguments)}};
      });
      if(calls.length){
        s.context.push(final);
        s.prefix=[...messages,normalizeMessage({role:'assistant',content,tool_calls:calls})];
        for(const id of s.calls.keys())this.pending.set(id,s);
        s.timer=setTimeout(()=>void this.release(s),this.pendingMs);s.timer.unref();
        keep=true;
      }
      yield {type:'final',message:{role:'assistant',content:content||null,...(calls.length?{tool_calls:calls}:{})},finish:calls.length?'tool_calls':final.stopReason==='length'?'length':'stop',usage:final.usage};
    }finally{
      if(s&&!keep)await this.release(s);
    }
  }
}

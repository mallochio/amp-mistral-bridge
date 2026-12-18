import { registerMistralProvider, BRIDGE_API, BRIDGE_BASE_URL } from '@anierbeck/pi-mistral-bridge';
import { randomUUID } from 'node:crypto';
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
  if (Array.isArray(content) && content.every(x => x.type === 'text' && typeof x.text === 'string')) return content.map(x=>x.text).join('\n');
  throw fail(400,'Only text messages are supported by this prototype.');
}
function definitions(tools = []) {
  if (!Array.isArray(tools)) throw fail(400,'Invalid tools.');
  const result = tools.map(t => {
    if (t.type !== 'function' || !/^[a-zA-Z0-9_-]{1,64}$/.test(t.function?.name ?? '')) throw fail(400,'Unsupported tool.');
    return {name:t.function.name,description:t.function.description ?? '',parameters:t.function.parameters ?? {type:'object',properties:{}}};
  });
  if (new Set(result.map(t=>t.name)).size !== result.length) throw fail(400,'Duplicate tool names.');
  return result;
}
const stable = x => JSON.stringify(x, (_,v) => v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])) : v);
function normalizeMessage(m) {
  if (!m || typeof m !== 'object') throw fail(400,'Invalid message.');
  if (m.role === 'assistant') return {role:m.role,content:text(m.content),tool_calls:(m.tool_calls ?? []).map(c=>({id:c.id,type:c.type,function:{name:c.function.name,arguments:parseArgs(c.function.arguments)}}))};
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
    if (m.role==='system'||m.role==='developer') return {role:'system',content:m.content,timestamp:timestamp()};
    if (m.role==='user') return {role:'user',content:m.content,timestamp:timestamp()};
    if (m.role==='assistant') {
      const content=m.content?blocks(m.content):[];
      for (const c of m.tool_calls) { calls.set(c.id,c.function.name); content.push({type:'toolCall',id:c.id,name:c.function.name,arguments:c.function.arguments}); }
      return {role:'assistant',content,model:model.id,api:model.api,provider:model.provider,usage:usage(),stopReason:m.tool_calls.length?'toolUse':'stop',timestamp:timestamp()};
    }
    const name=calls.get(m.tool_call_id);
    if (!name) throw fail(400,'Unknown historical tool call.');
    return {role:'toolResult',toolCallId:m.tool_call_id,toolName:name,content:blocks(m.content),isError:false,timestamp:timestamp()};
  })];
}
async function createProvider() {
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
  },{cwd:dir,logDir:dir,onAnomaly:x=>console.warn('bridge anomaly',x.category),onWarn:x=>console.warn('bridge warning',x.category)});
  const close=async()=>{try{await provider.dispose()}finally{await rm(dir,{recursive:true,force:true})}};
  try {
    const models=await config.refreshModels({allowNetwork:true,stored:{models:[]},publish:async()=>false});
    if (!models.length) throw fail(503,'Vibe ACP did not advertise any models. Check its configuration and sign-in.');
    return {provider,models:models.map(m=>({...m,provider:'mistral-bridge',api:BRIDGE_API,baseUrl:BRIDGE_BASE_URL})),close};
  } catch(e) { await close(); throw e; }
}
export class Adapter {
  pending=new Map();
  active=new Set();
  constructor({maxSessions=2,pendingMs=45000}={}){this.maxSessions=maxSessions;this.pendingMs=pendingMs}
  async models(){const p=await createProvider();try{return p.models.map(({id,contextWindow,maxTokens})=>({id,object:'model',owned_by:'mistral-vibe',context_length:contextWindow,max_output_tokens:maxTokens,supports_tools:true}))}finally{await p.close()}}
  async release(s){clearTimeout(s.timer);for(const id of s.calls?.keys()??[])this.pending.delete(id);this.active.delete(s);await s.bridge?.close()}
  async close(){await Promise.allSettled([...this.active].map(s=>this.release(s)))}
  async *complete(body,signal) {
    if(!body || !Array.isArray(body.messages)||!body.messages.length||typeof body.model!=='string')throw fail(400,'model and messages required.');
    if(body.n != null && body.n!==1)throw fail(400,'Only n=1 is supported.');
    if(body.tool_choice != null && body.tool_choice !== 'auto' && body.tool_choice !== 'none')throw fail(400,'Only auto/none tool_choice is supported.');
    if(body.response_format && body.response_format.type!=='text')throw fail(400,'Structured output is not supported.');
    const messages=body.messages.map(normalizeMessage);
    const tools=definitions(body.tool_choice==='none'?[]:body.tools);
    const last=messages.at(-1);
    let s, keep=false;
    try {
      if(last.role==='tool'){
        s=this.pending.get(last.tool_call_id);
        if(!s)throw fail(409,'Tool continuation expired or container restarted. Start a new turn; do not automatically replay tools.');
        const suffix=messages.slice(s.prefix.length);
        if(stable(messages.slice(0,s.prefix.length))!==stable(s.prefix)||stable(tools)!==stable(s.tools)||body.model!==s.model.id||suffix.length!==s.calls.size||suffix.some(m=>m.role!=='tool'||!s.calls.has(m.tool_call_id))||new Set(suffix.map(m=>m.tool_call_id)).size!==suffix.length){s=undefined;throw fail(409,'Tool continuation did not match the parked ACP turn.');}
        clearTimeout(s.timer);
        for(const id of s.calls.keys())this.pending.delete(id);
        s.context.push(...suffix.map(m=>{const c=s.calls.get(m.tool_call_id);return {role:'toolResult',toolCallId:c.id,toolName:c.name,content:blocks(m.content),isError:false,timestamp:timestamp()}}));
        s.calls=new Map();
      }else{
        if(last.role!=='user')throw fail(400,'Last message must be user or tool.');
        if(this.active.size>=this.maxSessions)throw fail(429,'Container busy; retry later.');
        s={id:randomUUID(),calls:new Map(),tools};
        this.active.add(s);
        s.bridge=await createProvider();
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

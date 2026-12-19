#!/usr/bin/env node
// Local MCP server with one tool, `vibe`: run one task in Mistral Vibe's headless mode and return its answer.
import {Server} from '@modelcontextprotocol/sdk/server/index.js';
import {StdioServerTransport} from '@modelcontextprotocol/sdk/server/stdio.js';
import {CallToolRequestSchema,ListToolsRequestSchema} from '@modelcontextprotocol/sdk/types.js';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {realpathSync} from 'node:fs';
import {mkdir,mkdtemp,readFile,realpath,rm,stat,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve,sep} from 'node:path';
import {pathToFileURL} from 'node:url';
import pkg from '../package.json' with {type:'json'};

// Headless Vibe runs the tools named here without asking and denies every other tool call. There is no shell level:
// Vibe runs bash only under full auto-approval, and the shell's environment holds the provider key.
const ACCESS={read:['read_file'],edit:['read_file','write_file','edit']};
// The child sees only these variables, so tokens in the server's environment never reach Vibe's tools.
const PASSED=['PATH','HOME','VIBE_HOME','LANG','LC_ALL','TMPDIR','MISTRAL_API_KEY'];
// Vibe reads VIBE_* variables over config.toml, so these hold whatever the user's own configuration says.
const FORCED={VIBE_OUTSIDE_WORKDIR:'deny',VIBE_ENABLE_AUTO_APPROVE:'false',VIBE_ENABLE_TELEMETRY:'false',VIBE_ENABLE_OTEL:'false',
  VIBE_ENABLE_UPDATE_CHECKS:'false',VIBE_SESSION_LOGGING__GENERATE_TITLES:'false'};
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KILL_GRACE_MS=30000;

const refuse=message=>Object.assign(new Error(message),{refused:true});
function positive(env,name,fallback){
  const value=env[name]==null?fallback:Number(env[name]);
  if(!Number.isSafeInteger(value)||value<1)throw Error(name+' must be a positive whole number.');
  return value;
}
export function settings(env=process.env){
  const maxPrice=env.VIBE_TOOL_MAX_PRICE??'0';
  if(!/^\d+(\.\d+)?$/.test(maxPrice))throw Error('VIBE_TOOL_MAX_PRICE must be a dollar amount such as 0 or 0.25.');
  return {
    binary:env.VIBE_BINARY||'vibe',root:resolve(env.VIBE_TOOL_ROOT||process.cwd()),maxPrice,
    maxTokens:positive(env,'VIBE_TOOL_MAX_TOKENS',200000),timeLimit:positive(env,'VIBE_TOOL_TIME_LIMIT',300),
    maxTurns:positive(env,'VIBE_TOOL_MAX_TURNS',12),
    childEnv:{...Object.fromEntries([...PASSED,...(env.VIBE_TOOL_PASS_ENV??'').split(',').map(name=>name.trim()).filter(Boolean)]
      .filter(name=>env[name]!=null).map(name=>[name,env[name]])),...FORCED}
  };
}

export function describe(cfg){
  return {
    name:'vibe',
    description:'Ask Mistral Vibe, a separate coding agent that runs Mistral\'s models, to do one task in a directory of this workspace. '+
      'Call it when the user asks for Vibe or a Mistral model by name, including for a second opinion or a review from it. '+
      'Vibe knows nothing about this conversation: put the whole task, the paths of the files it needs and what it should return in `prompt`. '+
      'Returns Vibe\'s final answer as `text`, a `session_id` for follow-up calls, token usage, and an `outcome` that is `finished` unless a limit ended the run early, such as `turn_limit` or `price_limit`.',
    inputSchema:{type:'object',required:['prompt'],additionalProperties:false,properties:{
      prompt:{type:'string',minLength:1,description:'The task for Vibe, complete on its own.'},
      access:{type:'string',enum:Object.keys(ACCESS),default:'read',description:'What Vibe may do in the directory. It can list a directory by reading it, but cannot search file contents or run commands, so name the files it needs in `prompt`. "read": read files. "edit": also create and change files.'},
      workdir:{type:'string',description:'Directory Vibe works in, absolute or relative to the workspace root. Defaults to the workspace root. Vibe cannot read or write outside it.'},
      session_id:{type:'string',description:'The `session_id` an earlier call returned, to continue that Vibe session with its history. Omit it to start a new session.'},
      max_turns:{type:'integer',minimum:1,maximum:cfg.maxTurns,description:`The most model calls Vibe may make for this task. Defaults to ${cfg.maxTurns}.`}
    }}
  };
}

async function directory(cfg,workdir){
  if(workdir!=null&&typeof workdir!=='string')throw refuse('workdir must be a string.');
  let root,dir;
  try{root=await realpath(cfg.root);dir=await realpath(resolve(root,workdir??'.'))}catch{throw refuse('workdir does not exist.')}
  if(dir!==root&&!dir.startsWith(root+sep))throw refuse('workdir must be inside the workspace root.');
  if(!(await stat(dir)).isDirectory())throw refuse('workdir must be a directory.');
  return dir;
}
// Vibe prints the session as a JSON array of entries; the answer is its last assistant message with text.
function answer(stdout){
  let entries;
  try{entries=JSON.parse(stdout.slice(stdout.indexOf('['),stdout.lastIndexOf(']')+1))}catch{return stdout.trim()}
  const texts=entries.filter(e=>e?.type==='message'&&e.role==='assistant')
    .map(e=>(e.content??[]).filter(part=>part?.type==='text').map(part=>part.text).join('')).filter(text=>text.trim());
  return texts.at(-1)??'';
}

export async function runVibe(input,{env=process.env,signal}={}){
  const cfg=settings(env);
  const {prompt,access='read',session_id:session,max_turns:turns=cfg.maxTurns}=input??{};
  if(typeof prompt!=='string'||!prompt.trim())throw refuse('prompt is required.');
  if(!Object.hasOwn(ACCESS,access))throw refuse(`access must be one of: ${Object.keys(ACCESS).join(', ')}.`);
  if(session!=null&&!UUID.test(session))throw refuse('session_id must be a value an earlier call returned.');
  if(!Number.isSafeInteger(turns)||turns<1||turns>cfg.maxTurns)throw refuse(`max_turns must be a whole number from 1 to ${cfg.maxTurns}.`);
  const workdir=await directory(cfg,input.workdir);

  const scratch=await mkdtemp(join(tmpdir(),'vibe-tool-'));
  try{
    const promptFile=join(scratch,'prompt.txt'),exportDir=join(scratch,'export'),id=session??randomUUID();
    await writeFile(promptFile,prompt);await mkdir(exportDir);
    const child=spawn(cfg.binary,['--prompt-file',promptFile,'--output','json','--output-dir',exportDir,'--workdir',workdir,
      '--max-turns',String(turns),'--max-price',cfg.maxPrice,'--max-tokens',String(cfg.maxTokens),'--time-limit',String(cfg.timeLimit),
      ...ACCESS[access].flatMap(tool=>['--enabled-tools',tool]),...(session?['--resume',id]:['--session-id',id])],
      {env:cfg.childEnv,cwd:workdir,stdio:['ignore','pipe','pipe']});
    let stdout='',stderr='';
    child.stdout.on('data',chunk=>{stdout+=chunk});child.stderr.on('data',chunk=>{stderr=(stderr+chunk).slice(-2000)});
    // Vibe enforces its own time limit and writes its export on SIGTERM; the kill is for a child that ignores both.
    const stop=()=>child.kill('SIGTERM');
    const kill=setTimeout(()=>child.kill('SIGKILL'),cfg.timeLimit*1000+KILL_GRACE_MS);
    signal?.addEventListener('abort',stop,{once:true});
    let code;
    try{[code]=await Promise.race([once(child,'close'),once(child,'error').then(([error])=>{throw error})])}
    catch(error){throw Error(error.code==='ENOENT'?`Vibe is not installed: "${cfg.binary}" was not found. Install it with: uv tool install --python 3.12 mistral-vibe==3.2.7`:error.message)}
    finally{clearTimeout(kill);signal?.removeEventListener('abort',stop)}
    let report;
    try{report=JSON.parse(await readFile(join(exportDir,'export.json'),'utf8'))}
    catch{throw Error(`Vibe exited with code ${code} and wrote no report. ${stderr.trim().slice(-600)}`)}
    if(report.error)throw Error(`Vibe failed: ${report.error.message??JSON.stringify(report.error)}`.slice(0,800));
    // `outcome` names the limit that ended a run early; `warnings` are mostly tool calls Vibe denied.
    return {text:answer(stdout),session_id:report.session_id??id,outcome:report.outcome,usage:report.usage??null,cost_usd:report.cost_usd??null,
      model_calls:report.steps??null,...(report.warnings?.length?{warnings:report.warnings.map(w=>w.message)}:{})};
  }finally{await rm(scratch,{recursive:true,force:true})}
}

export function createVibeServer(env=process.env){
  const cfg=settings(env);
  const server=new Server({name:'vibe',version:pkg.version},{capabilities:{tools:{}}});
  server.setRequestHandler(ListToolsRequestSchema,async()=>({tools:[describe(cfg)]}));
  server.setRequestHandler(CallToolRequestSchema,async(request,extra)=>{
    if(request.params.name!=='vibe')return {content:[{type:'text',text:'Unknown tool.'}],isError:true};
    try{
      const result=await runVibe(request.params.arguments,{env,signal:extra.signal});
      const note=result.outcome==='finished'?'':`\n\n[Vibe stopped early: ${result.outcome}. Continue with session_id ${result.session_id} if the answer is incomplete.]`;
      return {content:[{type:'text',text:(result.text||'(Vibe returned no text.)')+note}],structuredContent:result};
    }catch(error){
      if(!error.refused)console.error('vibe tool error:',error.message);
      return {content:[{type:'text',text:error.message}],isError:true};
    }
  });
  return server;
}

// Node gives the entry module its real path, so compare against that: the server may be started through a symlink.
if(process.argv[1]&&import.meta.url===pathToFileURL(realpathSync(process.argv[1])).href){
  await createVibeServer().connect(new StdioServerTransport());
}

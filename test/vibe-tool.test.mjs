import {test} from 'node:test';
import assert from 'node:assert/strict';
import {chmod,mkdtemp,mkdir,readFile,rm,symlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';

// Stands in for `vibe`: logs each start, writes the report the server reads, and answers with what it was given.
const fake=`#!/usr/bin/env node
const fs=require('node:fs'),path=require('node:path');
const args=process.argv.slice(2),value=flag=>args[args.indexOf(flag)+1];
fs.appendFileSync(path.join(__dirname,'starts.log'),'start\\n');
fs.writeFileSync(path.join(value('--output-dir'),'export.json'),JSON.stringify({outcome:'finished',error:null,session_id:value('--session-id'),usage:null,cost_usd:0,steps:1}));
const seen={args,env:process.env,cwd:process.cwd(),prompt:fs.readFileSync(value('--prompt-file'),'utf8')};
console.log(JSON.stringify([{type:'message',role:'assistant',content:[{type:'text',text:JSON.stringify(seen)}]}]));
`;
const server=fileURLToPath(new URL('../src/vibe-tool.mjs',import.meta.url));
async function fixture(t,env={},{linked=false}={}){
  const root=await mkdtemp(join(tmpdir(),'vibe-tool-unit-'));
  const work=join(root,'work'),binary=join(root,'bin','vibe'),link=join(root,'linked-server.mjs');
  await mkdir(join(work,'sub'),{recursive:true});await mkdir(join(root,'bin'));
  await writeFile(binary,fake);await chmod(binary,0o755);
  await symlink(root,join(work,'escape'));await symlink(server,link);
  const client=new Client({name:'vibe-tool-unit',version:'0'});
  await client.connect(new StdioClientTransport({command:process.execPath,args:[linked?link:server],cwd:work,
    env:{PATH:process.env.PATH,HOME:root,VIBE_BINARY:binary,MISTRAL_API_KEY:'provider-key',SERVER_ONLY_TOKEN:'must-not-reach-vibe',GH_TOKEN:'must-not-reach-vibe',...env}}));
  t.after(async()=>{await client.close();await rm(root,{recursive:true,force:true})});
  const starts=async()=>(await readFile(join(root,'bin','starts.log'),'utf8').catch(()=>'')).split('\n').filter(Boolean).length;
  return {client,work,starts,vibe:args=>client.callTool({name:'vibe',arguments:args})};
}
const enabled=args=>args.flatMap((arg,i)=>arg==='--enabled-tools'?[args[i+1]]:[]);
const flag=(args,name)=>args[args.indexOf(name)+1];

test('offers one tool with read and edit access only',async t=>{
  const {client}=await fixture(t);
  const {tools}=await client.listTools();
  assert.deepEqual(tools.map(tool=>tool.name),['vibe']);
  assert.deepEqual(tools[0].inputSchema.required,['prompt']);
  assert.deepEqual(tools[0].inputSchema.properties.access.enum,['read','edit']);
});

test('serves the tool when started through a symlink',async t=>{
  const {client}=await fixture(t,{},{linked:true});
  assert.deepEqual((await client.listTools()).tools.map(tool=>tool.name),['vibe']);
});

test('starts Vibe with only its own variables, the allowed tools and the configured limits',async t=>{
  const {vibe,work}=await fixture(t,{VIBE_TOOL_MAX_TOKENS:'5000',VIBE_TOOL_TIME_LIMIT:'45',OTHER_PROVIDER_KEY:'other-key',VIBE_TOOL_PASS_ENV:'OTHER_PROVIDER_KEY'});
  const read=await vibe({prompt:'--not-a-flag\nsecond line',workdir:'sub'});
  assert.equal(read.isError,undefined,JSON.stringify(read.content));
  assert.match(read.structuredContent.session_id,/^[0-9a-f-]{36}$/);
  const seen=JSON.parse(read.structuredContent.text);
  assert.equal(seen.prompt,'--not-a-flag\nsecond line');
  assert.equal(seen.cwd,join(work,'sub'));assert.equal(flag(seen.args,'--workdir'),join(work,'sub'));
  assert.deepEqual(enabled(seen.args),['read_file']);
  assert.deepEqual(['--max-price','--max-tokens','--time-limit','--max-turns'].map(name=>flag(seen.args,name)),['0','5000','45','12']);
  assert.equal(seen.env.MISTRAL_API_KEY,'provider-key');assert.equal(seen.env.OTHER_PROVIDER_KEY,'other-key');
  for(const name of ['SERVER_ONLY_TOKEN','GH_TOKEN','VIBE_BINARY','VIBE_TOOL_PASS_ENV'])assert.equal(name in seen.env,false,name);
  assert.equal(JSON.stringify(seen.env).includes('must-not-reach-vibe'),false);
  assert.deepEqual([seen.env.VIBE_OUTSIDE_WORKDIR,seen.env.VIBE_ENABLE_AUTO_APPROVE,seen.env.VIBE_ENABLE_TELEMETRY],['deny','false','false']);

  const edit=JSON.parse((await vibe({prompt:'Change it.',access:'edit',max_turns:3,session_id:read.structuredContent.session_id})).structuredContent.text);
  assert.deepEqual(enabled(edit.args),['read_file','write_file','edit']);
  assert.equal(flag(edit.args,'--max-turns'),'3');
  assert.equal(flag(edit.args,'--resume'),read.structuredContent.session_id);assert.equal(edit.args.includes('--session-id'),false);
});

test('refuses bad input before starting Vibe',async t=>{
  const {vibe,starts}=await fixture(t);
  for(const [args,message] of [
    [{prompt:' '},/prompt is required/],
    [{prompt:'x',access:'shell'},/access must be one of: read, edit\./],
    [{prompt:'x',workdir:'..'},/inside the workspace root/],
    [{prompt:'x',workdir:'escape'},/inside the workspace root/],
    [{prompt:'x',workdir:'/'},/inside the workspace root/],
    [{prompt:'x',workdir:'missing'},/does not exist/],
    [{prompt:'x',session_id:'--yolo'},/session_id must be a value an earlier call returned/],
    [{prompt:'x',max_turns:13},/max_turns must be a whole number from 1 to 12/]
  ]){
    const result=await vibe(args);
    assert.equal(result.isError,true,JSON.stringify(args));assert.match(result.content[0].text,message);
  }
  assert.equal(await starts(),0);
});

test('says how to install Vibe when the binary is missing',async t=>{
  const {vibe}=await fixture(t,{VIBE_BINARY:'/nonexistent/vibe'});
  const result=await vibe({prompt:'x'});
  assert.equal(result.isError,true);assert.match(result.content[0].text,/Vibe is not installed.*uv tool install --python 3\.12 mistral-vibe==3\.2\.7/);
});

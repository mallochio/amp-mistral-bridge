import {test} from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {mkdtemp,mkdir,writeFile,readFile,readdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {once} from 'node:events';
import {fileURLToPath} from 'node:url';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';

const binary=process.env.VIBE_BINARY??(process.env.ACP_BINARY?join(dirname(process.env.ACP_BINARY),'vibe'):'vibe');
const call=(name,args)=>({tool:name,args});

// A real `vibe` run per tool call, with a scripted local endpoint in place of Mistral. Run it through offline.sh.
async function fixture(t,{price=0}={}){
  const root=await mkdtemp(join(tmpdir(),'vibe-tool-test-'));
  const home=join(root,'home'),work=join(root,'work');
  await mkdir(join(home,'.vibe'),{recursive:true});await mkdir(work);
  await writeFile(join(work,'notes.txt'),'the marker is PINEAPPLE-42\n');
  await writeFile(join(root,'outside.txt'),'OUTSIDE-7\n');
  const state={script:[],requests:[]};
  const stub=http.createServer(async(req,res)=>{
    let raw='';for await(const c of req)raw+=c;
    if(req.url!=='/v1/chat/completions'){res.writeHead(404);return res.end()}
    const body=JSON.parse(raw);state.requests.push(body);
    const step=state.script.shift()??'Done.';
    const base={id:'chatcmpl-fixture',created:1,model:'local-test'},usage={prompt_tokens:20,completion_tokens:10,total_tokens:30};
    const delta=typeof step==='string'?{content:step}:{tool_calls:[{index:0,id:'call_'+state.requests.length,type:'function',function:{name:step.tool,arguments:JSON.stringify(step.args)}}]};
    const finish=typeof step==='string'?'stop':'tool_calls';
    if(!body.stream){
      res.setHeader('content-type','application/json');
      const message={role:'assistant',content:delta.content??null,...(delta.tool_calls?{tool_calls:delta.tool_calls.map(({index,...c})=>c)}:{})};
      return res.end(JSON.stringify({...base,object:'chat.completion',choices:[{index:0,message,finish_reason:finish}],usage}));
    }
    res.writeHead(200,{'content-type':'text/event-stream'});
    const emit=(choices,u)=>res.write('data: '+JSON.stringify({...base,object:'chat.completion.chunk',choices,usage:u})+'\n\n');
    emit([{index:0,delta:{role:'assistant'},finish_reason:null}]);emit([{index:0,delta,finish_reason:null}]);
    emit([{index:0,delta:{},finish_reason:finish}]);emit([],usage);res.end('data: [DONE]\n\n');
  });
  stub.listen(0,'127.0.0.1');await once(stub,'listening');
  // No telemetry, approval or path settings here: the server has to supply them.
  await writeFile(join(home,'.vibe','config.toml'),`active_model = "local-test"
enable_builtin_models = false
allowed_models = ["local-test"]
[[providers]]
name = "localstub"
api_base = "http://127.0.0.1:${stub.address().port}/v1"
api_key_env_var = "LOCAL_TEST_KEY"
backend = "generic"
[[models]]
name = "local-test"
alias = "local-test"
provider = "localstub"
thinking = "off"
thinking_levels = ["off"]
max_context_length = 32768
max_output_tokens = 1024
input_price = ${price}
output_price = ${price}
`);
  const clients=[];
  t.after(async()=>{await Promise.allSettled(clients.map(c=>c.close()));stub.closeAllConnections();stub.close();await rm(root,{recursive:true,force:true})});
  async function connect(extra={}){
    const client=new Client({name:'vibe-tool-test',version:'0'});
    await client.connect(new StdioClientTransport({command:process.execPath,args:[fileURLToPath(new URL('../src/vibe-tool.mjs',import.meta.url))],cwd:work,
      env:{PATH:process.env.PATH,HOME:home,VIBE_HOME:join(home,'.vibe'),VIBE_BINARY:binary,LOCAL_TEST_KEY:'fixture-only',VIBE_TOOL_PASS_ENV:'LOCAL_TEST_KEY',
        SERVER_ONLY_TOKEN:'must-not-reach-vibe',...extra}}));
    clients.push(client);
    return async(args,script=[])=>{
      state.script=[...script];state.requests=[];
      return client.callTool({name:'vibe',arguments:args},undefined,{timeout:120000});
    };
  }
  const toolResults=()=>state.requests.flatMap(r=>r.messages.filter(m=>m.role==='tool').map(m=>String(m.content)));
  return {connect,state,work,root,toolResults};
}

test('read access answers from a named file and denies every other tool',{timeout:120000},async t=>{
  const {connect,state,work,root,toolResults}=await fixture(t);
  const vibe=await connect();
  const result=await vibe({prompt:'What is the marker in notes.txt?'},[
    call('write_file',{path:'new.txt',content:'x'}),call('bash',{command:'touch shell.txt'}),call('read_file',{path:join(root,'outside.txt')}),
    call('read_file',{path:'notes.txt'}),'The marker is PINEAPPLE-42.']);
  assert.equal(result.isError,undefined,JSON.stringify(result.content));
  assert.equal(result.structuredContent.text,'The marker is PINEAPPLE-42.');
  assert.equal(result.content[0].text,'The marker is PINEAPPLE-42.');
  assert.equal(result.structuredContent.outcome,'finished');
  assert.match(result.structuredContent.session_id,/^[0-9a-f-]{36}$/);
  assert.deepEqual(result.structuredContent.usage,{input_tokens:100,output_tokens:50,cached_input_tokens:0,total_tokens:150});
  assert.equal(result.structuredContent.cost_usd,0);assert.equal(result.structuredContent.model_calls,5);
  assert.equal(result.structuredContent.warnings.length,3);assert.match(result.structuredContent.warnings.join('\n'),/file_system\.bash/);
  assert.deepEqual((await readdir(work)).sort(),['notes.txt']);
  const seen=toolResults().join('\n');
  assert.equal(seen.match(/denied by approval policy/g)?.length>=2,true,seen);
  assert.match(seen,/outside the working directory/);assert.doesNotMatch(seen,/OUTSIDE-7/);
  assert.match(seen,/PINEAPPLE-42/);
  assert.equal(state.requests.every(r=>!JSON.stringify(r).includes('must-not-reach-vibe')),true);
});

test('edit access changes files and a follow-up call continues the session',{timeout:120000},async t=>{
  const {connect,state,work}=await fixture(t);
  const vibe=await connect();
  const first=await vibe({prompt:'Save the number 17 to out.txt.',access:'edit'},[call('write_file',{path:'out.txt',content:'17\n'}),'Saved 17.']);
  assert.equal(first.structuredContent.text,'Saved 17.');
  assert.equal(await readFile(join(work,'out.txt'),'utf8'),'17\n');
  const second=await vibe({prompt:'Which number did you save?',session_id:first.structuredContent.session_id},['It was 17.']);
  assert.equal(second.structuredContent.text,'It was 17.');
  assert.equal(second.structuredContent.session_id,first.structuredContent.session_id);
  const history=JSON.stringify(state.requests.at(-1).messages);
  for(const part of ['Save the number 17 to out.txt.','Saved 17.','Which number did you save?'])assert.ok(history.includes(part),part);
  const unknown=await vibe({prompt:'Hello?',session_id:'00000000-0000-4000-8000-000000000000'});
  assert.equal(unknown.isError,true);
});

test('a turn limit or a price limit ends the run early and says why',{timeout:120000},async t=>{
  const loop=[call('read_file',{path:'notes.txt'}),call('read_file',{path:'notes.txt'}),'Never reached.'];
  const free=await fixture(t);
  const turns=await (await free.connect())({prompt:'Read notes.txt twice.',max_turns:1},loop);
  assert.equal(free.state.requests.length,1);
  assert.equal(turns.structuredContent.outcome,'turn_limit');
  assert.match(turns.content[0].text,/Vibe stopped early: turn_limit/);

  // With the default cap of $0, a model that costs money gets one call and no more.
  const priced=await fixture(t,{price:1});
  const capped=await (await priced.connect())({prompt:'Read notes.txt twice.'},loop);
  assert.equal(priced.state.requests.length,1);
  assert.equal(capped.structuredContent.outcome,'price_limit');
  assert.ok(capped.structuredContent.cost_usd>0);
  const raised=await (await priced.connect({VIBE_TOOL_MAX_PRICE:'1'}))({prompt:'Read notes.txt twice.'},loop);
  assert.equal(raised.structuredContent.outcome,'finished');assert.equal(raised.structuredContent.text,'Never reached.');
});

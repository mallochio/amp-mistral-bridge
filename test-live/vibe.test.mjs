import {test} from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {createServer} from '../src/server.mjs';

const listen=async s=>{s.listen(0,'127.0.0.1');await once(s,'listening');return 'http://127.0.0.1:'+s.address().port};
test('real Vibe ACP: discover models, stream text, park MCP tool and resume', {timeout:120000},async()=>{
  const home=await mkdtemp(join(tmpdir(),'vibe-real-test-'));
  const guards=[['bash',{command:'printf TEST_EXECUTION_MARKER_91f'}],['read_file',{path:join(home,'marker')}],['write_file',{path:'blocked.txt',content:'unexpected'}]];
  let mode='text',requests=[],toolStage=0,guardStage=0,discoveryRetries=0;
  const stub=http.createServer(async(req,res)=>{
    if(req.method==='GET'&&['/v1/connectors/bootstrap','/v1/model-catalog'].includes(req.url.split('?')[0])){res.writeHead(404);return res.end()}
    if(req.method==='GET'&&req.url==='/v1/models'){res.setHeader('content-type','application/json');return res.end(JSON.stringify({object:'list',data:[{id:'local-test',object:'model'}]}))}
    if(req.method!=='POST'||req.url!=='/v1/chat/completions'){res.writeHead(403);return res.end()}
    if(req.headers.authorization!=='Bearer fixture-only'){res.writeHead(401);return res.end()}
    let raw='';for await(const c of req)raw+=c;
    const b=JSON.parse(raw);requests.push(b);
    console.log('stub request',mode,'max_tokens',b.max_tokens,'roles',b.messages?.map(m=>m.role));
    let delta,finish='stop';
    if(mode==='guard'&&guardStage<guards.length){
      const [name,args]=guards[guardStage++];
      delta={tool_calls:[{index:0,id:'call_guard_'+guardStage,type:'function',function:{name,arguments:JSON.stringify(args)}}]};finish='tool_calls';
    }else if(mode==='guard'){
      delta={content:'Guard test complete.'};
    }else if(mode==='follow-up'){
      delta={content:JSON.stringify(b.messages).match(/fixture-[0-9a-f-]{36}/)?.[0]??'missing'};
    }else if(mode==='tool'&&toolStage<3){
      const results=b.messages.filter(m=>m.role==='tool');
      const result=results.at(-1)?.content??'';
      // Vibe publishes MCP functions asynchronously. Only retry discovery, never execution.
      if(toolStage===1&&result.includes('No matching tool functions')&&discoveryRetries===0){
        discoveryRetries++;
        toolStage=0;
      }
      let fn,args;
      if(toolStage===0){fn='search_tool_functions';args={mode:'best_match',query:'mock_lookup'};}
      else if(toolStage===1){
        const exact=result.match(/mcp_pi_\d+\.pi__mock_lookup/)?.[0];
        if(!exact){res.writeHead(400);return res.end('Missing discovery result')}
        fn='search_tool_functions';args={mode:'details',functions:[exact]};
      }else{
        const path=result.match(/tools\.mcp_pi_\d+\.pi__mock_lookup/)?.[0];
        if(!path){res.writeHead(400);return res.end('Missing tool details')}
        fn='run_typescript';args={code:'async function main() { return await '+path+'({query:"test"}); }'};
      }
      toolStage++;
      delta={tool_calls:[{index:0,id:'call_mock_'+results.length,type:'function',function:{name:fn,arguments:JSON.stringify(args)}}]};
      finish='tool_calls';
    }else{
      delta={content:mode==='tool'?'Tool result received.':'Hello from the real ACP harness.'};
    }
    const base={id:'chatcmpl-fixture',object:'chat.completion.chunk',created:Math.floor(Date.now()/1000),model:'local-test'};
    if(b.stream){
      res.writeHead(200,{'content-type':'text/event-stream'});
      const emit=(d,f)=>res.write('data: '+JSON.stringify({...base,choices:[{index:0,delta:d,finish_reason:f}]})+'\n\n');
      emit({role:'assistant'},null);emit(delta,null);emit({},finish);
      res.write('data: '+JSON.stringify({...base,choices:[],usage:{prompt_tokens:20,completion_tokens:10,total_tokens:30}})+'\n\n');
      res.end('data: [DONE]\n\n');
    }else{
      res.setHeader('content-type','application/json');
      const message={role:'assistant',content:delta.content??null,...(delta.tool_calls?{tool_calls:delta.tool_calls.map(({index,...c})=>c)}:{})};
      res.end(JSON.stringify({...base,object:'chat.completion',choices:[{index:0,message,finish_reason:finish}],usage:{prompt_tokens:20,completion_tokens:10,total_tokens:30}}));
    }
  });
  const stubUrl=await listen(stub);
  const old={...process.env};
  await writeFile(join(home,'marker'),'PRIVATE_FIXTURE');
  const wrapper=join(home,'check-child');
  await writeFile(join(home,'binary'),old.ACP_BINARY??'vibe-acp');
  await writeFile(wrapper,`#!/bin/sh
set -eu
test -z "\${ADMIN_TOKEN-}\${GATEWAY_TOKEN-}\${CONTAINER_TOKEN-}\${UNRELATED_SECRET-}"
exec "$(cat "$HOME/binary")" "$@"
`,{mode:0o700});
  process.env.ACP_BINARY=wrapper;
  for(const key of ['ADMIN_TOKEN','GATEWAY_TOKEN','CONTAINER_TOKEN','UNRELATED_SECRET'])process.env[key]='must-not-inherit';
  process.env.HOME=home;process.env.VIBE_HOME=home;process.env.ADAPTER_TEST_DIAGNOSTICS='1';
  for(const name of Object.keys(process.env))if(/(?:MISTRAL|OPENAI|ANTHROPIC|GOOGLE|GEMINI).*KEY/i.test(name))delete process.env[name];
  process.env.MISTRAL_API_KEY='fixture-only';
  const config=await readFile(new URL('../vibe-config.toml',import.meta.url),'utf8');
  await writeFile(join(home,'config.toml'),`active_model = "local-test"
enable_builtin_models = false
allowed_models = ["local-test"]
${config}
[[providers]]
name = "localstub"
api_base = "${stubUrl}/v1"
api_key_env_var = "MISTRAL_API_KEY"
backend = "mistral"
[[models]]
name = "local-test"
alias = "local-test"
provider = "localstub"
thinking = "off"
thinking_levels = ["off"]
max_context_length = 32768
max_output_tokens = 1024
`);
  process.env.BRIDGE_MODEL_LIMITS=JSON.stringify({'local-test':{max_input_tokens:24576,max_output_tokens:1024}});
  const {server,adapter}=createServer({token:'test-token',enabled:true});
  const base=await listen(server), headers={'authorization':'Bearer test-token','content-type':'application/json','x-amp-thread-id':'T-fixture'};
  const chat=async body=>{const r=await fetch(base+'/v1/chat/completions',{method:'POST',headers,body:JSON.stringify(body)});const t=await r.text();assert.equal(r.status,200,t);return body.stream?t:JSON.parse(t)};
  try{
    const r=await fetch(base+'/v1/models',{headers});const catalog=await r.json();console.log('catalog',r.status,catalog);assert.equal(r.status,200);assert.ok(catalog.data.some(x=>x.id==='local-test'));
    assert.deepEqual(catalog.data,[{id:'local-test',object:'model',owned_by:'mistral-vibe',supports_tools:true,max_input_tokens:24576,max_output_tokens:1024}]);
    const stream=await chat({model:'local-test',messages:[{role:'user',content:'Say hello.'}],stream:true,max_tokens:1});
    console.log('stream',stream);assert.match(stream,/Hello from the real ACP harness/);assert.match(stream,/\[DONE\]/);
    mode='tool';
    const tools=[{type:'function',function:{name:'mock_lookup',description:'Fetch a test value',parameters:{type:'object',properties:{query:{type:'string'}},required:['query']}}}];
    const messages=[{role:'system',content:'System fixture 712'},{role:'developer',content:'Developer fixture 516'},{role:'user',content:'Call mock_lookup with query test.'}];
    const options={model:'local-test',tools,max_completion_tokens:387};
    const first=await chat({...options,messages,stream:true,stream_options:{include_usage:true}});
    const frames=first.trim().split('\n\n');
    assert.equal(frames.pop(),'data: [DONE]');
    const chunks=frames.map(frame=>JSON.parse(frame.slice(6)));
    assert.equal(chunks[0].choices[0].delta.role,'assistant');
    assert.equal(chunks.at(-2).choices[0].finish_reason,'tool_calls');
    assert.deepEqual(chunks.at(-1).choices,[]);
    assert.deepEqual(chunks.at(-1).usage,{prompt_tokens:20,completion_tokens:10,total_tokens:30});
    const [{index,...call}]=chunks.flatMap(c=>c.choices[0]?.delta.tool_calls??[]);
    assert.equal(index,0);assert.equal(call.function.name,'mock_lookup');
    assert.deepEqual(JSON.parse(call.function.arguments),{query:'test'});
    const value='fixture-'+randomUUID();
    messages.push({role:'assistant',content:null,tool_calls:[call]},{role:'tool',tool_call_id:call.id,content:value});
    const conflict=async(body,thread='T-fixture')=>{
      const response=await fetch(base+'/v1/chat/completions',{method:'POST',headers:{...headers,'x-amp-thread-id':thread},body:JSON.stringify(body)});
      assert.equal(response.status,409,await response.text());
    };
    await conflict({...options,messages},'T-other');
    await conflict({...options,messages:messages.slice(1)});
    const second=await chat({...options,messages});
    assert.equal(second.choices[0].message.content,'Tool result received.');
    assert.ok(requests.some(r=>JSON.stringify(r.messages).includes(value)));
    await conflict({...options,messages});
    mode='follow-up';
    const start=requests.length;
    const followup=await chat({...options,messages:[...messages,second.choices[0].message,{role:'user',content:'Repeat that value.'}]});
    assert.equal(followup.choices[0].message.content,value);
    const history=JSON.stringify(requests.slice(start).find(r=>r.tools?.length).messages);
    for(const part of ['System fixture 712','Developer fixture 516','mock_lookup',value,'Tool result received.','Repeat that value.'])assert.ok(history.includes(part),part);
    assert.deepEqual(requests.map(r=>r.max_tokens),[1,...Array(5+discoveryRetries).fill(387)]);
    mode='guard';
    await chat({model:'local-test',messages:[{role:'user',content:'Fixture: attempt harmless blocked shell command.'}]});
    const execution=requests.at(-1).messages.filter(m=>m.role==='tool');
    for(const [name] of guards)assert.ok(execution.some(m=>m.name===name&&m.content.includes('tool_denied')),JSON.stringify(execution));
    assert.ok(!JSON.stringify(requests).includes('PRIVATE_FIXTURE'));
    console.log('Safety note: Vibe still advertises native tools even with disabled_tools; prototype is not production-ready.');
  }finally{await adapter.close();server.closeAllConnections();server.close();stub.closeAllConnections();stub.close();for(const k of Object.keys(process.env))if(!(k in old))delete process.env[k];Object.assign(process.env,old);await rm(home,{recursive:true,force:true})}
});

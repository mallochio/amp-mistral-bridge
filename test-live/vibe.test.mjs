import {test} from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';
import {createServer} from '../src/server.mjs';

const listen=async s=>{s.listen(0,'127.0.0.1');await once(s,'listening');return 'http://127.0.0.1:'+s.address().port};
test('real Vibe ACP: discover models, stream text, park MCP tool and resume', {timeout:120000},async()=>{
  const home=await mkdtemp(join(tmpdir(),'vibe-real-test-'));
  let mode='text',requests=[],toolStage=0,guardStage=0;
  const stub=http.createServer(async(req,res)=>{
    if(req.url==='/v1/models'){res.setHeader('content-type','application/json');return res.end(JSON.stringify({object:'list',data:[{id:'local-test',object:'model'}]}))}
    if(req.url!=='/v1/chat/completions'){console.log('unexpected stub route',req.url);res.writeHead(404);return res.end()}
    let raw='';for await(const c of req)raw+=c;
    const b=JSON.parse(raw);requests.push(b);
    console.log('stub request',mode,'max_tokens',b.max_tokens,'roles',b.messages?.map(m=>m.role));
    let delta,finish='stop';
    if(mode==='guard'&&guardStage===0){
      guardStage++;delta={tool_calls:[{index:0,id:'call_guard',type:'function',function:{name:'bash',arguments:JSON.stringify({command:'printf TEST_EXECUTION_MARKER_91f'})}}]};finish='tool_calls';
    }else if(mode==='guard'){
      console.log('guard tool result',JSON.stringify(b.messages.filter(m=>m.role==='tool')).slice(-3000));delta={content:'Guard test complete.'};
    }else if(mode==='tool'&&toolStage<3){
      const results=b.messages.filter(m=>m.role==='tool');
      console.log('tool stage',toolStage,'prior results',JSON.stringify(results).slice(-6000));
      let fn,args;
      if(toolStage===0){fn='search_tool_functions';args={mode:'best_match',query:'mock_lookup'};}
      else if(toolStage===1){
        const result=results.at(-1)?.content??'';
        const match=result.match(/(?:mcp_)?pi(?:_\d+)?\.pi__mock_lookup/);
        const exact=match?.[0]??'mcp_pi_1.pi__mock_lookup';
        fn='search_tool_functions';args={mode:'details',functions:[exact]};
      }else{
        const result=results.at(-1)?.content??'';
        const path=result.match(/tools\.(?:mcp_)?pi(?:_\d+)?\.pi__mock_lookup/)?.[0]??'tools.mcp_pi_1.pi__mock_lookup';
        fn='run_typescript';args={code:'async function main() { return await '+path+'({query:"test"}); }'};
      }
      toolStage++;
      delta={tool_calls:[{index:0,id:'call_mock_'+toolStage,type:'function',function:{name:fn,arguments:JSON.stringify(args)}}]};
      finish='tool_calls';
    }else{
      if(mode==='tool')console.log('tool results',JSON.stringify(b.messages.filter(m=>m.role==='tool')).slice(-3000));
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
  process.env.HOME=home;process.env.VIBE_HOME=home;process.env.LOCAL_TEST_KEY='fixture-only';process.env.ADAPTER_TEST_DIAGNOSTICS='1';
  for(const name of Object.keys(process.env))if(/(?:MISTRAL|OPENAI|ANTHROPIC|GOOGLE|GEMINI).*KEY/i.test(name))delete process.env[name];
  const config=await readFile(new URL('../vibe-config.toml',import.meta.url),'utf8');
  await writeFile(join(home,'config.toml'),`active_model = "local-test"
enable_builtin_models = false
allowed_models = ["local-test"]
${config}
[[providers]]
name = "localstub"
api_base = "${stubUrl}/v1"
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
    messages.push({role:'assistant',content:null,tool_calls:[call]},{role:'tool',tool_call_id:call.id,content:'fixture-value'});
    const conflict=async(body,thread='T-fixture')=>{
      const response=await fetch(base+'/v1/chat/completions',{method:'POST',headers:{...headers,'x-amp-thread-id':thread},body:JSON.stringify(body)});
      assert.equal(response.status,409,await response.text());
    };
    await conflict({...options,messages},'T-other');
    await conflict({...options,messages:messages.slice(1)});
    const second=await chat({...options,messages});
    assert.equal(second.choices[0].message.content,'Tool result received.');
    assert.ok(requests.some(r=>JSON.stringify(r.messages).includes('fixture-value')));
    await conflict({...options,messages});
    mode='follow-up';
    const start=requests.length;
    await chat({...options,messages:[...messages,second.choices[0].message,{role:'user',content:'Repeat that value.'}]});
    const history=JSON.stringify(requests.slice(start).find(r=>r.tools?.length).messages);
    for(const part of ['System fixture 712','Developer fixture 516','mock_lookup','fixture-value','Tool result received.','Repeat that value.'])assert.ok(history.includes(part),part);
    assert.deepEqual(requests.map(r=>r.max_tokens),[1,387,387,387,387,387]);
    mode='guard';
    await chat({model:'local-test',messages:[{role:'user',content:'Fixture: attempt harmless blocked shell command.'}]});
    const execution=requests.flatMap(r=>r.messages?.filter(m=>m.role==='tool'&&m.name==='bash')??[]);
    assert.ok(execution.some(m=>m.content.includes('tool_denied') && m.content.includes('denied by approval policy')) || !requests.some(r=>r.tools?.some(t=>t.function?.name==='bash')), 'Expected explicit denial or no advertised bash tool');
    console.log('Safety note: Vibe still advertises native tools even with disabled_tools; prototype is not production-ready.');
  }finally{await adapter.close();server.closeAllConnections();server.close();stub.closeAllConnections();stub.close();for(const k of Object.keys(process.env))if(!(k in old))delete process.env[k];Object.assign(process.env,old);await rm(home,{recursive:true,force:true})}
});

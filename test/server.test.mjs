import {test} from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createServer} from '../src/server.mjs';
import {Adapter} from '../src/bridge.mjs';
const request=async({enabled=true,auth='Bearer test',path='/v1/chat/completions',method='POST',data={model:'fixture',messages:[{role:'user',content:'hi'}]}}={})=>{
  const adapter={models:async()=>[{id:'fixture',object:'model',context_length:32768,max_output_tokens:1024}],async *complete(){yield {type:'text',text:'Hi'};yield {type:'final',message:{role:'assistant',content:'Hi'},finish:'stop',usage:{input:1,output:1,totalTokens:2}}}};
  const {server}=createServer({adapter,enabled,token:'test'});server.listen(0,'127.0.0.1');await once(server,'listening');
  try{const r=await fetch('http://127.0.0.1:'+server.address().port+path,{method,headers:{authorization:auth,'content-type':'application/json'},...(method==='POST'?{body:JSON.stringify(data)}:{})});return {status:r.status,text:await r.text()}}finally{server.closeAllConnections();server.close()}
};
test('auth gates requests',async()=>assert.equal((await request({auth:'Bearer wrong'})).status,401));
test('disabled by default/explicit opt-in',async()=>assert.equal((await request({enabled:false})).status,403));
test('models discovery response',async()=>assert.equal(JSON.parse((await request({method:'GET',path:'/v1/models'})).text).data[0].id,'fixture'));
test('nonstream response',async()=>assert.equal(JSON.parse((await request()).text).choices[0].message.content,'Hi'));
test('SSE framing and completion',async()=>{const r=await request({data:{model:'fixture',messages:[{role:'user',content:'hi'}],stream:true}});assert.match(r.text,/"content":"Hi"/);assert.match(r.text,/\[DONE\]/)});
test('only thread-bound tool requests can start or resume ACP',async()=>{
  const a=new Adapter();
  const initial={model:'fixture',messages:[{role:'user',content:'lookup'}],tools:[{type:'function',function:{name:'lookup'}}]};
  const result={model:'fixture',messages:[{role:'tool',tool_call_id:'call_expired',content:'result'}]};
  await assert.rejects(a.complete(initial).next(),{status:400});
  await assert.rejects(a.complete(result,undefined,' ').next(),{status:400});
  await assert.rejects(a.complete(result,undefined,'T-fixture').next(),{status:409});
});
test('multimodal input rejected rather than silently discarded',async()=>{
  const a=new Adapter();await assert.rejects(a.complete({model:'fixture',messages:[{role:'user',content:[{type:'image_url',image_url:{url:'ignored'}}]}]}).next(),{status:400});
});
test('reject invalid limits and unconfigured models before ACP startup',async()=>{
  const a=new Adapter({limits:{fixture:{max_input_tokens:1000,max_output_tokens:128}}});
  const body={model:'fixture',messages:[{role:'user',content:'hi'}]};
  for(const options of [{max_tokens:0},{max_completion_tokens:129},{max_tokens:1.5},{max_tokens:2,max_completion_tokens:1}]){
    await assert.rejects(a.complete({...body,...options}).next(),{status:400});
  }
  await assert.rejects(a.complete({...body,model:'other'}).next(),{status:404});
});
test('stream usage follows the finish chunk only when requested',async()=>{
  for(const include_usage of [true,false]){
    const {text}=await request({data:{model:'fixture',messages:[{role:'user',content:'hi'}],stream:true,stream_options:{include_usage}}});
    const frames=text.trim().split('\n\n');
    assert.equal(frames.pop(),'data: [DONE]');
    const chunks=frames.map(f=>JSON.parse(f.slice(6)));
    if(include_usage){
      const last=chunks.pop();
      assert.deepEqual(last.choices,[]);
      assert.deepEqual(last.usage,{prompt_tokens:1,completion_tokens:1,total_tokens:2});
    }
    assert.ok(chunks.every(c=>c.usage===(include_usage?null:undefined)));
    assert.equal(chunks.at(-1).choices[0].finish_reason,'stop');
  }
});

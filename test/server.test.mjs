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
test('unknown tool result fails closed without starting ACP',async()=>{
  const a=new Adapter();const stream=a.complete({model:'fixture',messages:[{role:'tool',tool_call_id:'call_expired',content:'result'}]});
  await assert.rejects(stream.next(),{status:409});
});
test('multimodal input rejected rather than silently discarded',async()=>{
  const a=new Adapter();await assert.rejects(a.complete({model:'fixture',messages:[{role:'user',content:[{type:'image_url',image_url:{url:'ignored'}}]}]}).next(),{status:400});
});

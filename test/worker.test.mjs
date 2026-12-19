import {test} from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import {timingSafeEqual} from 'node:crypto';

// Run the actual handlers with in-memory Cloudflare bindings, without Docker or a network.
const hooks=registerHooks({resolve(name,context,next){
  if(name!=='cloudflare:workers')return next(name,context);
  return {shortCircuit:true,url:'data:text/javascript,export class DurableObject {constructor(ctx,env){this.ctx=ctx;this.env=env}} export class WorkerEntrypoint extends DurableObject {}'};
}});
const {default:worker,VibeContainer,MistralEgress}=await import('../worker.mjs');
hooks.deregister();
crypto.subtle.timingSafeEqual=timingSafeEqual;

const start=Date.UTC(2026,11,1), reset=Date.UTC(2027,0,1);
function fixture(t){
  t.mock.timers.enable({apis:['Date'],now:start});
  const storage={
    async get(){return structuredClone(this.state)},
    async put(key,value){this.state=structuredClone(value)},
    async setAlarm(time){this.alarm=time},
    async sync(){this.synced=this.state.until}
  };
  const container={running:false,starts:[],images:{base:'image'},
    async interceptOutboundHttps(host,handler){this.intercept=[host,handler]},
    start(options){this.starts.push({options,alarm:storage.alarm,synced:storage.synced});this.running=true},
    async destroy(){this.running=false},
    async setInactivityTimeout(ms){this.idle=ms},
    getTcpPort(){return {fetch:async req=>{this.last=req;return new Response('ok')}}}
  };
  let lock=Promise.resolve();
  const ctx={storage,container,exports:{MistralEgress},blockConcurrencyWhile(fn){
    const result=lock.then(fn);lock=result.catch(()=>{});return result;
  }};
  const env={ENABLE_VIBE_ADAPTER:'true',ADMIN_TOKEN:'admin',GATEWAY_TOKEN:'gateway',CONTAINER_TOKEN:'internal',MISTRAL_API_KEY:'fixture-provider'};
  env.VIBE={getByName:()=>new VibeContainer(ctx,env)};
  const call=(path='/v1/models',token='gateway',method='GET')=>worker.fetch(new Request('https://bridge.test'+path,{
    method,headers:{authorization:'Bearer '+token,cookie:'private','x-amp-thread-id':'pilot'}
  }),env);
  return {call,env,storage,container,alarm:()=>env.VIBE.getByName().alarm()};
}

test('only authenticated API traffic starts the restricted container',async t=>{
  const {call,env,container,storage}=fixture(t);
  assert.equal((await call('/health','')).status,200);
  assert.equal((await call('/v1/models','wrong')).status,401);
  assert.equal((await call('/admin/stop','gateway','POST')).status,401);
  assert.equal((await call('/admin/usage','admin')).status,200);
  env.ENABLE_VIBE_ADAPTER='false';assert.equal((await call()).status,403);
  assert.equal(storage.state,undefined);assert.equal(container.starts.length,0);
  env.ENABLE_VIBE_ADAPTER='true';
  assert.equal((await call('/v1/chat/completions','gateway','POST')).status,200);
  const {options,alarm,synced}=container.starts[0];
  assert.equal(alarm,start+330000);assert.equal(synced,alarm);
  assert.equal(container.idle,120000);assert.equal(options.enableInternet,false);
  assert.deepEqual(container.intercept,['api.mistral.ai',MistralEgress]);
  for(const secret of [env.GATEWAY_TOKEN,env.ADMIN_TOKEN,env.MISTRAL_API_KEY])assert.ok(!Object.values(options.env).includes(secret));
  assert.equal(container.last.headers.get('authorization'),'Bearer internal');
  assert.equal(container.last.headers.get('cookie'),null);
  assert.equal(container.last.headers.get('x-amp-thread-id'),'pilot');
});

test('overlap is reserved once, stale alarm preserves extension, expiry stops active work',async t=>{
  const {call,storage,alarm,container}=fixture(t);
  await Promise.all([call(),call()]);
  assert.equal(storage.state.requests,2);assert.equal(container.starts.length,1);
  t.mock.timers.tick(15000);await call();
  assert.equal(storage.state.reserved,345000);
  t.mock.timers.tick(315000);await alarm();assert.equal(container.running,true);
  t.mock.timers.tick(15000);await alarm();assert.equal(container.running,false);
});

test('exact 20-hour boundary, independent request ceiling and UTC rollover',async t=>{
  const {call,storage,container}=fixture(t);
  storage.state={reset,until:0,reserved:72000000-330000,requests:899,paused:false};
  assert.equal((await call()).status,200);
  assert.equal(storage.state.reserved,72000000);
  t.mock.timers.tick(1);assert.equal((await call()).status,429);
  storage.state.reserved=330000;storage.state.requests=9999;
  const results=await Promise.all([call(),call()]);
  assert.deepEqual(results.map(r=>r.status),[200,429]);
  storage.state.requests=0;
  t.mock.timers.setTime(reset-1000);assert.equal((await call()).status,429);
  t.mock.timers.setTime(reset);assert.equal((await call()).status,200);
  assert.equal(container.starts.length,2);assert.equal(storage.state.requests,1);
  assert.equal(storage.state.reserved,330000);
});

test('stop survives recreation and month rollover, resume never starts or refunds',async t=>{
  const {call,container,storage}=fixture(t);
  await call();await call('/admin/stop','admin','POST');
  assert.equal(container.running,false);assert.equal((await call()).status,403);
  await call('/admin/resume','admin','POST');assert.equal(storage.state.reserved,330000);
  await call('/admin/stop','admin','POST');t.mock.timers.setTime(reset);
  assert.equal((await call()).status,403);
  await call('/admin/resume','admin','POST');assert.equal(container.running,false);
  assert.equal((await call()).status,200);
});

test('failed alarm persistence or intercept never starts the container',async t=>{
  const {call,container,storage}=fixture(t);
  const fail=async()=>{throw Error('unavailable')};
  const alarm=t.mock.method(storage,'setAlarm',fail);
  assert.equal((await call()).status,503);alarm.mock.restore();
  container.interceptOutboundHttps=fail;
  assert.equal((await call()).status,503);assert.equal(container.starts.length,0);
  assert.equal(storage.state.requests,2);
});

test('egress rebuilds provider headers and rejects other destinations and redirects',async t=>{
  const {env,call}=fixture(t);
  await call();
  const proxy=new MistralEgress({},env);
  const send=(url,method='GET')=>proxy.fetch(new Request(url,{method,headers:{cookie:'private'}}));
  const upstream=t.mock.method(globalThis,'fetch',async()=>new Response(null,{status:307}));
  for(const path of ['connectors/bootstrap?supports_mcp=true','model-catalog?surface=vibe-code']){
    assert.equal((await send('https://api.mistral.ai/v1/'+path)).status,404);
    assert.equal((await send('https://api.mistral.ai/v1/'+path,'POST')).status,403);
  }
  for(const url of ['https://other.test/v1/models','https://api.mistral.ai/v1/files','https://api.mistral.ai/v1/models?a=b','http://api.mistral.ai/v1/models'])assert.equal((await send(url)).status,403);
  assert.equal(upstream.mock.callCount(),0);
  assert.equal((await send('https://api.mistral.ai/v1/chat/completions','POST')).status,502);
  const [url,init]=upstream.mock.calls[0].arguments;
  assert.equal(url,'https://api.mistral.ai/v1/chat/completions');assert.equal(init.redirect,'manual');
  assert.deepEqual(init.headers,{authorization:'Bearer '+env.MISTRAL_API_KEY,'content-type':'application/json'});
});

test('pilot counts concurrent upstream attempts, including failures, without monthly refill',async t=>{
  const {env,call,storage}=fixture(t);
  const proxy=new MistralEgress({},env);
  const send=()=>proxy.fetch(new Request('https://api.mistral.ai/v1/chat/completions',{method:'POST'}));
  const upstream=t.mock.method(globalThis,'fetch',async()=>new Response(null,{status:500}));
  assert.equal((await send()).status,429);
  await call();
  t.mock.timers.tick(330000);
  assert.equal((await send()).status,429);
  await call();await call('/admin/stop','admin','POST');
  assert.equal((await send()).status,429);
  await call('/admin/resume','admin','POST');await call();
  const sync=t.mock.method(storage,'sync',async()=>{throw Error('storage offline')});
  assert.equal((await send()).status,503);sync.mock.restore();
  assert.equal(upstream.mock.callCount(),0);
  // The uncertain reservation stays spent in this fixture.
  assert.equal(storage.state.attempts,1);
  const results=await Promise.all(Array.from({length:9},send));
  assert.equal(results.filter(r=>r.status===500).length,7);
  assert.equal(results.filter(r=>r.status===429).length,2);
  t.mock.timers.setTime(reset);await call();
  assert.equal((await send()).status,429);
  assert.equal((await (await call('/admin/usage','admin')).json()).attempts,8);
  assert.equal(upstream.mock.callCount(),7);
});

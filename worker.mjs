import { DurableObject, WorkerEntrypoint } from 'cloudflare:workers';
const idleMs=120000;
// Reserve startup, the adapter's full request deadline and the idle tail.
const leaseMs=30000+180000+idleMs;
const runtimeMs=20*3600000;
const requestLimit=10000;
const pilotLimit=8;
const error=(status,message)=>Response.json({error:{message,type:'adapter_error'}},{status});
const equal=(a,b)=>{
  const x=new TextEncoder().encode(a??''),y=new TextEncoder().encode(b??'');
  if(x.length!==y.length)return false;
  return crypto.subtle.timingSafeEqual(x,y);
};
export default {
  async fetch(request,env){
    const path=new URL(request.url).pathname;
    if(path==='/health'&&request.method==='GET')return Response.json({status:'ok',enabled:env.ENABLE_VIBE_ADAPTER==='true'});
    const admin=path.startsWith('/admin/');
    if(admin&&[env.GATEWAY_TOKEN,env.CONTAINER_TOKEN,env.MISTRAL_API_KEY].includes(env.ADMIN_TOKEN))return error(503,'Distinct admin secret required.');
    const token=admin?env.ADMIN_TOKEN:env.GATEWAY_TOKEN;
    if(!token||!equal(request.headers.get('authorization'),'Bearer '+token))return error(401,'Unauthorized.');
    try{
      const bridge=env.VIBE.getByName('private-single-user');
      if(admin){
        if(path==='/admin/usage'&&request.method==='GET')return bridge.fetch(new Request(request.url));
        if(['/admin/stop','/admin/resume'].includes(path)&&request.method==='POST')return bridge.fetch(new Request(request.url,{method:'POST'}));
        return error(404,'Not found.');
      }
      if(env.ENABLE_VIBE_ADAPTER!=='true')return error(403,'Adapter disabled.');
      if(!env.MISTRAL_API_KEY||!env.CONTAINER_TOKEN||!env.ADMIN_TOKEN||new Set([env.ADMIN_TOKEN,token,env.CONTAINER_TOKEN,env.MISTRAL_API_KEY]).size!==4)return error(503,'Distinct bridge secrets required.');
      if(!((path==='/v1/models'&&request.method==='GET')||(path==='/v1/chat/completions'&&request.method==='POST')))return error(404,'Not found.');
      const headers=new Headers({authorization:'Bearer '+env.CONTAINER_TOKEN});
      for(const key of ['content-type','x-amp-thread-id']){
        if(request.headers.has(key))headers.set(key,request.headers.get(key));
      }
      return await bridge.fetch(new Request(request,{headers}));
    }catch{return error(503,'Container unavailable. Check deployment logs.')}
  }
};

// Only the intercept holds the live credential. Never follow provider redirects.
export class MistralEgress extends WorkerEntrypoint {
  async fetch(request){
    const url=new URL(request.url);
    if(this.env.ENABLE_VIBE_ADAPTER!=='true'||!this.env.MISTRAL_API_KEY||url.origin!=='https://api.mistral.ai')return error(403,'Outbound request denied.');
    // Vibe treats absent catalogs as optional, but 403 as a provider access failure.
    if(request.method==='GET'&&['/v1/connectors/bootstrap','/v1/model-catalog'].includes(url.pathname))return error(404,'Catalog unavailable.');
    if(url.search||!((request.method==='GET'&&url.pathname==='/v1/models')||
        (request.method==='POST'&&url.pathname==='/v1/chat/completions')))return error(403,'Outbound request denied.');
    if(request.method==='POST'){
      try{
        if(!await this.env.VIBE.getByName('private-single-user').reserveInference())return error(429,'Pilot allowance unavailable.');
      }catch{return error(503,'Cannot reserve inference.');}
    }
    const response=await fetch(url.origin+url.pathname,{
      method:request.method,body:request.body,redirect:'manual',
      headers:{authorization:'Bearer '+this.env.MISTRAL_API_KEY,'content-type':'application/json'}
    });
    if(response.status>=300&&response.status<400)return error(502,'Provider redirect denied.');
    return response;
  }
}

export class VibeContainer extends DurableObject {
  // Count provider attempts, including retries, before sending any request body.
  async reserveInference(){
    return this.ctx.blockConcurrencyWhile(async()=>{
      const {storage}=this.ctx;
      const state=await storage.get('budget');
      if(!state||state.paused||!(state.until>Date.now())||!(state.attempts<pilotLimit))return false;
      await storage.put('budget',{...state,attempts:state.attempts+1});
      await storage.sync();
      return true;
    });
  }

  async alarm(){
    const state=await this.ctx.storage.get('budget');
    if(state&&!state.paused&&state.until>Date.now())return this.ctx.storage.setAlarm(state.until);
    if(this.ctx.container.running)await this.ctx.container.destroy();
  }

  async #admit(path){
    const {storage,container:c}=this.ctx;
    let state=await storage.get('budget');
    const now=Date.now(), date=new Date(now);
    const reset=Date.UTC(date.getUTCFullYear(),date.getUTCMonth()+1,1);
    if(!state||now>=state.reset){
      if(c.running)await c.destroy();
      state={reset,reserved:0,requests:0,until:0,paused:state?.paused??false,attempts:state?.attempts??0};
    }
    if(path.startsWith('/admin/')){
      if(path==='/admin/stop'){
        state.paused=true;
        state.until=0;
        await storage.put('budget',state);
        if(c.running)await c.destroy();
      }else if(path==='/admin/resume'){
        state.paused=false;
        await storage.put('budget',state);
      }
      return Response.json({...state,running:c.running,runtimeMs,requestLimit,pilotLimit},{headers:{'cache-control':'no-store'}});
    }
    if(state.paused)return error(403,'Bridge paused.');
    // Overlapping requests pay only for the extension. Never refund a failed start.
    const until=now+leaseMs;
    const extra=until-Math.max(now,state.until);
    if(reset!==state.reset||extra<0||until>reset||state.reserved+extra>runtimeMs||state.requests>=requestLimit)
      return error(429,'Monthly bridge allowance unavailable.');
    await storage.put('budget',{...state,until,reserved:state.reserved+extra,requests:state.requests+1});
    await storage.setAlarm(until);
    await storage.sync();
    if(!c.running){
      await c.interceptOutboundHttps('api.mistral.ai',this.ctx.exports.MistralEgress);
      c.start({image:c.images.base,instance:'basic',enableInternet:false,env:{
        ENABLE_VIBE_ADAPTER:'true',CONTAINER_TOKEN:this.env.CONTAINER_TOKEN,
        BRIDGE_MODEL_LIMITS:this.env.BRIDGE_MODEL_LIMITS??'{}',
        SSL_CERT_FILE:'/etc/cloudflare/certs/cloudflare-containers-ca.crt',
        MISTRAL_API_KEY:'intercept-only'
      }});
    }
    await c.setInactivityTimeout(idleMs);
  }
  async fetch(request){
    const url=new URL(request.url);
    // Serialize startup with stop, but keep network I/O and streams outside the lock.
    const reply=await this.ctx.blockConcurrencyWhile(()=>this.#admit(url.pathname));
    if(reply)return reply;
    const port=this.ctx.container.getTcpPort(8080);
    for(let i=0;i<100;i++){
      if(!this.ctx.container.running)throw Error('Container stopped');
      let response;
      try {
        response=await port.fetch(new Request('http://container/health'));
        await response.body?.cancel();
      }catch{/* The port may not be listening during cold start. */}
      if(response?.ok){
        url.protocol='http:';url.host='container';url.search='';
        const forwarded=new Request(url,request);
        forwarded.headers.delete('host');
        return port.fetch(forwarded);
      }
      await new Promise(resolve=>setTimeout(resolve,300));
    }
    throw Error('Container startup timeout');
  }
}

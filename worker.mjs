import { DurableObject } from 'cloudflare:workers';
const idleMs=120000;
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
    if(!env.GATEWAY_TOKEN||!equal(request.headers.get('authorization'),'Bearer '+env.GATEWAY_TOKEN))return error(401,'Unauthorized.');
    if(env.ENABLE_VIBE_ADAPTER!=='true')return error(403,'Adapter disabled.');
    if(!env.MISTRAL_API_KEY||!env.CONTAINER_TOKEN)return error(503,'Container secrets not configured.');
    if(!((path==='/v1/models'&&request.method==='GET')||(path==='/v1/chat/completions'&&request.method==='POST')))return error(404,'Not found.');
    try{
      const headers=new Headers({authorization:'Bearer '+env.CONTAINER_TOKEN});
      for(const key of ['content-type','x-amp-thread-id']){
        if(request.headers.has(key))headers.set(key,request.headers.get(key));
      }
      return await env.VIBE.getByName('private-single-user').fetch(new Request(request,{headers}));
    }catch{return error(503,'Container unavailable. Check deployment logs.')}
  }
};
export class VibeContainer extends DurableObject {
  starting;
  constructor(ctx,env){
    super(ctx,env);
    if(ctx.container.running)void ctx.blockConcurrencyWhile(()=>ctx.container.setInactivityTimeout(idleMs));
  }
  async start(){
    const c=this.ctx.container;
    if(!c.running){
      c.start({image:c.images.base,instance:'basic',enableInternet:true,env:{
        ENABLE_VIBE_ADAPTER:'true',CONTAINER_TOKEN:this.env.CONTAINER_TOKEN,
        BRIDGE_MODEL_LIMITS:this.env.BRIDGE_MODEL_LIMITS??'{}',
        MISTRAL_API_KEY:this.env.MISTRAL_API_KEY
      }});
    }
    await c.setInactivityTimeout(idleMs);
    const port=c.getTcpPort(8080);
    for(let i=0;i<100;i++){
      try {const response=await port.fetch(new Request('http://container/health'));if(response.ok)return; }
      catch{}
      await new Promise(resolve=>setTimeout(resolve,300));
    }
    throw Error('Container startup timeout');
  }
  async fetch(request){
    this.starting??=this.start().finally(()=>{this.starting=undefined});
    await this.starting;
    const url=new URL(request.url);url.protocol='http:';url.host='container';
    const forwarded=new Request(url,request);
    forwarded.headers.delete('host');
    return this.ctx.container.getTcpPort(8080).fetch(forwarded);
  }
}

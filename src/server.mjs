import http from 'node:http';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { Adapter, fail } from './bridge.mjs';
function authorized(req,token){
  if(!token)return false;
  const a=Buffer.from(req.headers.authorization??''), b=Buffer.from('Bearer '+token);
  return a.length===b.length&&timingSafeEqual(a,b);
}
async function body(req){
  let n=0;const chunks=[];
  for await(const c of req){n+=c.length;if(n>2*1024*1024)throw fail(413,'Request too large.');chunks.push(c)}
  try{return JSON.parse(Buffer.concat(chunks).toString())}catch{throw fail(400,'Invalid JSON.')}
}
const reply=(res,status,value)=>{res.writeHead(status,{'content-type':'application/json','cache-control':'no-store'});res.end(JSON.stringify(value))};
function tokens(u={}){
  const prompt_tokens=(u.input??0)+(u.cacheRead??0)+(u.cacheWrite??0);
  const completion_tokens=u.output??0;
  return {prompt_tokens,completion_tokens,total_tokens:prompt_tokens+completion_tokens};
}
export function createServer({adapter=new Adapter(),token=process.env.CONTAINER_TOKEN,enabled=process.env.ENABLE_VIBE_ADAPTER==='true'}={}){
  const server=http.createServer(async(req,res)=>{
    const ac=new AbortController();
    const timeout=setTimeout(()=>ac.abort(),180000);
    res.on('close',()=>{if(!res.writableEnded)ac.abort()});
    const route=new URL(req.url,'http://localhost').pathname;
    try{
      if(route==='/health'&&req.method==='GET')return reply(res,200,{status:'ok'});
      if(!authorized(req,token))throw fail(401,'Unauthorized.');
      if(!enabled)throw fail(403,'Adapter disabled; confirm permission and enable explicitly.');
      if(route==='/v1/models'&&req.method==='GET')return reply(res,200,{object:'list',data:await adapter.models()});
      if(route!=='/v1/chat/completions'||req.method!=='POST')throw fail(404,'Not found.');
      const input=await body(req);
      const id='chatcmpl-'+randomUUID(), created=Math.floor(Date.now()/1000), model=input?.model;
      const base={id,created,model};
      const events=adapter.complete(input,ac.signal,req.headers['x-amp-thread-id']);
      let started=false,final,sent='';
      const includeUsage=input?.stream_options?.include_usage===true;
      const emit=(choices,usage)=>res.write('data: '+JSON.stringify({...base,object:'chat.completion.chunk',choices,usage})+'\n\n');
      const writeChunk=(delta,finish_reason=null)=>emit([{index:0,delta,finish_reason}],includeUsage?null:undefined);
      for await(const e of events){
        if(input.stream&&!started){res.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-cache, no-transform','x-accel-buffering':'no'});writeChunk({role:'assistant'});started=true}
        if(e.type==='text'&&input.stream){sent+=e.text;writeChunk({content:e.text})}
        if(e.type==='final'){final=e;
          if(input.stream){
            const content=e.message.content??'';
            if(!content.startsWith(sent))throw fail(502,'Inconsistent ACP text stream.');
            if(content.length>sent.length)writeChunk({content:content.slice(sent.length)});
            if(e.message.tool_calls)writeChunk({tool_calls:e.message.tool_calls.map((c,index)=>({...c,index}))});
            writeChunk({},e.finish);
            if(includeUsage)emit([],tokens(e.usage));
          }
        }
      }
      if(!final)throw fail(502,'No ACP response.');
      if(input.stream){res.end('data: [DONE]\n\n');return}
      reply(res,200,{...base,object:'chat.completion',choices:[{index:0,message:final.message,finish_reason:final.finish}],usage:tokens(final.usage)});
    }catch(e){
      const error={message:e.status?e.message:'Internal adapter error.',type:'adapter_error',code:e.status??500};
      if(res.headersSent){res.end('data: '+JSON.stringify({error})+'\n\n');}
      else reply(res,e.status??500,{error});
      if(!e.status)console.error('Adapter error:',e.name,process.env.ADAPTER_TEST_DIAGNOSTICS==='1'?e.message:'');
    }finally{clearTimeout(timeout)}
  });
  return {server,adapter};
}
if(process.argv[1]&&import.meta.url===new URL('file:'+process.argv[1]).href){
  const {server,adapter}=createServer();
  server.listen(Number(process.env.PORT??8080),'0.0.0.0',()=>console.log('Puck Vibe adapter ready'));
  for(const signal of ['SIGINT','SIGTERM'])process.on(signal,()=>{server.close();void adapter.close().finally(()=>process.exit(0))});
}

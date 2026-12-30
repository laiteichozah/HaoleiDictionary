import { upstreamApi } from '../_lib/private-api.js';
import { attachWebQuotaTimezone } from '../_lib/service-status.js';
const read=new Set(['/api/search','/api/suggest','/api/headword-index','/api/nearest','/api/word','/api/browse','/api/stats','/api/health','/api/public-config','/api/word-of-the-day','/api/credits','/api/app/translate/tasks']);
const write=new Set(['/api/suggestions','/api/feedback','/api/app/translate/answers']);
const deny=(status,message)=>new Response(JSON.stringify({error:message,code:({400:'invalid_request',403:'forbidden',404:'not_found',429:'rate_limited',503:'unavailable'})[status]||'request_failed'}),{status,headers:{'Content-Type':'application/json','Cache-Control':'no-store','X-Robots-Tag':'noindex',...([429,503].includes(status)?{'Retry-After':'60'}:{})}});
export async function onRequest(context){
 const req=context.request,url=new URL(req.url),path=url.pathname.replace(/^\/web-api/,'');
 if(/\b(GPTBot|ClaudeBot|CCBot|Meta-ExternalAgent|Meta-WebIndexer|Bytespider|PerplexityBot)\b/i.test(req.headers.get('User-Agent')||''))return deny(403,'Automated collection is not authorized');
 if(!((['GET','HEAD'].includes(req.method)&&read.has(path))||(req.method==='POST'&&write.has(path))))return deny(404,'Not found');
 if(req.method==='POST'&&req.headers.get('Origin')!==url.origin)return deny(403,'Invalid origin');
 if(url.searchParams.has('deep'))url.searchParams.delete('deep');
 if(path==='/api/search'){url.searchParams.set('limit',String(Math.min(30,Math.max(1,Number(url.searchParams.get('limit'))||30)))); if(Number(url.searchParams.get('offset'))>300)return deny(400,'Offset too large');}
 if(path==='/api/browse'&&Number(url.searchParams.get('page'))>100)return deny(400,'Page too large');
 if((url.searchParams.get('q')||'').length>100)return deny(400,'Query too long');
 // Explicitly rate-limit the web gateway without querying D1. Configure before rollout.
 if(context.env.DICTIONARY_WEB_LIMIT){
  try{if(!(await context.env.DICTIONARY_WEB_LIMIT.limit({key:req.headers.get('CF-Connecting-IP')||'unknown'})).success)return deny(429,'Too many requests');}catch{return deny(503,'Rate limiter unavailable');}
 }
 let res;try{res=await attachWebQuotaTimezone(await upstreamApi(context,path+url.search,req),req);}catch{return deny(503,'Dictionary temporarily unavailable');}
 const h=new Headers(res.headers);for(const name of ['Access-Control-Allow-Origin','Access-Control-Allow-Credentials','Access-Control-Allow-Headers','Access-Control-Allow-Methods'])h.delete(name);
 h.set('X-Robots-Tag','noindex');return new Response(res.body,{status:res.status,headers:h});
}

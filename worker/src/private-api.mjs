import { jsonResponse, tooMany } from './http.mjs';
const encoder = new TextEncoder();
const hex = b => Array.from(new Uint8Array(b), x => x.toString(16).padStart(2,'0')).join('');
const external = new Set(['/api/search','/api/suggest','/api/nearest','/api/word','/api/browse','/api/stats','/api/categories','/api/word-of-the-day','/api/recent']);
const mobile = new Set(['/api/version','/api/updates','/api/snapshot','/api/changelog','/api/credits','/api/categories','/api/recent','/api/word-of-the-day']);
const safe = new Set(['/api/health','/api/public-config','/api/openapi.json']);
const reply = (body,status,headers={}) => jsonResponse(body,status,{'Cache-Control':'no-store',...headers});
const reject = () => reply({error:'API access requires an approved API key',code:'unauthorized'},401,{'WWW-Authenticate':'Bearer'});
const tokenRE = /^hdl_([a-f0-9]{32})\.([a-f0-9]{64})$/;
async function sign(secret,id) {
 const key=await crypto.subtle.importKey('raw',encoder.encode(secret),{name:'HMAC',hash:'SHA-256'},false,['sign']);
 return hex(await crypto.subtle.sign('HMAC',key,encoder.encode('haolei-partner-v1:'+id)));
}
async function same(a,b) {
 if (!a || !b || a.length!==b.length || a.length>256) return false;
 const [x,y]=await Promise.all([crypto.subtle.digest('SHA-256',encoder.encode(a)),crypto.subtle.digest('SHA-256',encoder.encode(b))]);
 const A=new Uint8Array(x),B=new Uint8Array(y); let diff=0; for(let i=0;i<A.length;i++)diff|=A[i]^B[i]; return diff===0;
}
async function limited(env,key) {
 if (!env.DICTIONARY_API_LIMIT) return true; // private mode fails closed if limiter isn't configured
 try { return !(await env.DICTIONARY_API_LIMIT.limit({key})).success; } catch { return true; }
}
const throttle = () => tooMany('Rate limit exceeded',null,{'Cache-Control':'no-store'},{code:'rate_limited',retryAfter:60});
export async function privateApiGate(request,env) {
 if(env.DICTIONARY_API_PRIVATE!=='1')return null;
 const url=new URL(request.url),p=url.pathname;
 if(!p.startsWith('/api/')||p.startsWith('/api/admin/')||p.startsWith('/api/auth/'))return null;
 if(request.method==='OPTIONS')return null;
 if(/^\/api\/credits\/images\/\d+$/.test(p)&&['GET','HEAD'].includes(request.method))return null;
 if(safe.has(p) && !(p==='/api/health'&&url.searchParams.get('deep')==='1'))return null;
 if(await same(request.headers.get('X-Dictionary-Internal'),env.DICTIONARY_INTERNAL_TOKEN)) {
  if(request.headers.get('X-Dictionary-Web')==='1' && await limited(env,'web:'+(request.headers.get('CF-Connecting-IP')||'unknown')))return throttle();
  return null;
 }
 // Write-only community flows retain their existing Turnstile and app-specific limits.
 if((p==='/api/suggestions'||p==='/api/feedback')&&request.method==='POST')return null;
 if(p.startsWith('/api/app/'))return await limited(env,'app:'+ (request.headers.get('CF-Connecting-IP')||'unknown'))?throttle():null;
 // Existing Android releases cannot keep a secret; preserve sync only when explicitly opted in.
 if(env.DICTIONARY_LEGACY_MOBILE_SYNC==='1' && ['GET','HEAD'].includes(request.method) &&
    (mobile.has(p)||p.startsWith('/api/snapshot/')||p.startsWith('/api/credits/images/')||/^\/api\/categories\/\d+\/words$/.test(p))) {
   const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
   if (await limited(env, 'mobile:'+ip)) return throttle();
   if (env.DICTIONARY_SYNC_LIMITS === '1') {
     // A client-supplied install ID is a convenience for shared-IP users,
     // not authentication; the existing IP cap still applies.
     const install = request.headers.get('X-Install-Id') || '';
     const client = /^[A-Za-z0-9_-]{8,128}$/.test(install) ? ip+':'+install : ip;
     const snapshot = p === '/api/snapshot' || /^\/api\/snapshot\/snapshot-v[1-9]\d{0,8}\.json\.gz$/.test(p);
     const binding = snapshot && request.method === 'GET' ? env.DICTIONARY_SNAPSHOT_LIMIT
       : (p === '/api/updates' || p === '/api/changelog') ? env.DICTIONARY_DELTA_LIMIT : null;
     if ((snapshot && request.method === 'GET') || p === '/api/updates' || p === '/api/changelog') {
       // Separate keys let an app fetch the manifest then the file and resume.
       // No D1 access is needed to reject excessive requests.
       const key = snapshot ? (p === '/api/snapshot' ? 'manifest:' : 'download:')+client : 'delta:'+ip;
       try { if (!binding || !(await binding.limit({key})).success) return throttle(); }
       catch { return throttle(); }
     }
   }
   return null;
 }
 if(!['GET','HEAD'].includes(request.method)||!external.has(p))return reject();
 const match=tokenRE.exec((request.headers.get('Authorization')||'').replace(/^Bearer /i,''));
 if(!match||!env.DICTIONARY_PARTNER_SIGNING_KEY||!(await same(match[2],await sign(env.DICTIONARY_PARTNER_SIGNING_KEY,match[1]))))return reject();
 if(await limited(env,'partner:'+match[1]))return throttle();
 const row=await env.DB.prepare("SELECT id FROM dictionary_api_keys WHERE id=?1 AND revoked_at IS NULL AND expires_at > datetime('now')").bind(match[1]).first();
 return row?null:reject();
}
export async function handlePartnerKeys(request,url,env,auth,headers) {
 const respond=(body,status=200)=>reply(body,status,headers);
 if(auth.role!=='admin')return respond({error:'Super Admin access required'},403);
 if(request.method==='GET'&&url.pathname==='/api/admin/api-keys'){
  const {results}=await env.DB.prepare('SELECT id,label,created_at,expires_at,revoked_at FROM dictionary_api_keys ORDER BY created_at DESC').all();
  return respond({results});
 }
 if(request.method==='POST'&&url.pathname==='/api/admin/api-keys'){
  if(!env.DICTIONARY_PARTNER_SIGNING_KEY)return respond({error:'Partner signing secret is not configured'},503);
  let body;try{body=await request.json()}catch{return respond({error:'Invalid JSON'},400)}
  const label=String(body.label||'').trim(),days=Number(body.days||90);
  if(!label||label.length>120||!Number.isInteger(days)||days<1||days>365)return respond({error:'Partner name and 1–365 day expiry are required'},400);
  const id=hex(crypto.getRandomValues(new Uint8Array(16)));
  await env.DB.prepare("INSERT INTO dictionary_api_keys(id,label,created_by,expires_at) VALUES(?1,?2,?3,datetime('now',?4))").bind(id,label,auth.userId,'+'+days+' days').run();
  return respond({id,key:'hdl_'+id+'.'+await sign(env.DICTIONARY_PARTNER_SIGNING_KEY,id)},201);
 }
 const match=/^\/api\/admin\/api-keys\/([a-f0-9]{32})$/.exec(url.pathname);
 if(match&&request.method==='DELETE'){
  await env.DB.prepare("UPDATE dictionary_api_keys SET revoked_at=datetime('now') WHERE id=?1 AND revoked_at IS NULL").bind(match[1]).run();
  return respond({success:true});
 }
 return respond({error:'Not found'},404);
}

import { isDailyD1QuotaError } from './database-availability.mjs';
// Public approved headwords only; never definitions, users, draft entries or IDs.
// Assets are generated offline. A one-row D1 revision lookup protects against
// continuing to use a snapshot after approved words are changed or removed.
const FILE = 'https://assets.local/headwords-v1.json';
const memory = new WeakMap();
const fold = word => word.replace(/[A-Z]/g, c => c.toLowerCase());
function binary(a,b) {
  if (a === b) return 0;
  // SQLite BINARY collation on UTF-8 follows Unicode scalar ordering.
  const A=Array.from(a), B=Array.from(b);
  for(let i=0;i<Math.min(A.length,B.length);i++){
    const d=A[i].codePointAt(0)-B[i].codePointAt(0);
    if(d)return d;
  }
  return A.length-B.length;
}
export function makeIndex(words) {
  return Array.from(new Set(words)).map(word=>({word,key:fold(word)}))
    .sort((a,b)=>binary(a.key,b.key)||binary(a.word,b.word));
}
export function prefixWords(index, query, limit, exclude=null) {
  const prefix=fold(query);
  if(!prefix)return [];
  let lo=0, hi=index.length;
  while(lo<hi){const mid=(lo+hi)>>>1;if(binary(index[mid].key,prefix)<0)lo=mid+1;else hi=mid;}
  const matches=[];
  for(let i=lo;i<index.length && index[i].key.startsWith(prefix);i++){
    const item=index[i];
    if(exclude!==null && item.key===fold(exclude))continue;
    if(binary(item.key,prefix+String.fromCodePoint(0x10ffff))>=0)break;
    matches.push(item.word);
  }
  return matches.sort(exclude===null
    ? (a,b)=>Array.from(a).length-Array.from(b).length||binary(a,b)
    : binary).slice(0,limit);
}
export async function loadHeadwordIndex(env) {
  const assets=env?.STATIC_SNAPSHOTS;
  if(!assets || !env.DB)return null;
  try {
    const row=await env.DB.prepare('SELECT revision FROM headword_index_revision WHERE id=1').first();
    if(!/^[a-f0-9]{32}$/.test(row?.revision||''))return null;
    const previous=memory.get(assets);
    if(previous?.payload?.revision===row.revision)return previous;
    if(previous?.missingRevision===row.revision && previous.retryAfter>Date.now())return null;
    const res=await assets.fetch(new Request(FILE));
    if(!res.ok){memory.set(assets,{missingRevision:row.revision,retryAfter:Date.now()+30000});return null;}
    const payload=await res.json();
    if(payload?.schema!==1 || payload.revision!==row.revision ||
      !Array.isArray(payload.en)||!Array.isArray(payload.mrh) ||
      ![...payload.en,...payload.mrh].every(w=>typeof w==='string' && w.length>0)){
      return null;
    }
    // Strict internal shape; external output below explicitly projects fields.
    const data={payload:{schema:1,revision:payload.revision,en:payload.en,mrh:payload.mrh},
      en:makeIndex(payload.en),mrh:makeIndex(payload.mrh)};
    memory.set(assets,data);
    return data;
  } catch (error) {
    // Do not follow a verified account quota error with an expensive fallback.
    if(isDailyD1QuotaError(error))throw error;
    return null;
  }
}
export async function indexedSuggest(env,lang,query){
  const data=await loadHeadwordIndex(env);
  return data?prefixWords(data[lang],query,8):null;
}
export async function indexedRelated(env,lang,lowerQ){
  const data=await loadHeadwordIndex(env);
  const prefix=lowerQ.length>=3?lowerQ.substring(0,3):lowerQ;
  return data?prefixWords(data[lang],prefix,10,lowerQ):null;
}
export async function headwordIndexResponse(env,headers={}){
  const data=await loadHeadwordIndex(env);
  const responseHeaders={...headers,'Content-Type':'application/json; charset=utf-8','X-Robots-Tag':'noindex','Cache-Control':'private, no-store'};
  if(!data)return new Response(JSON.stringify({error:'Headword index unavailable',code:'headword_index_unavailable'}),{status:503,headers:{...responseHeaders,'Retry-After':'3600'}});
  return new Response(JSON.stringify(data.payload),{status:200,headers:responseHeaders});
}

import { dailyQuotaResponse } from './database-availability.mjs';
// Static public aggregates and revision-checked sitemap; never scan D1 on a request.
const origin='https://assets.local/';
const get=(env,name)=>env.STATIC_SNAPSHOTS?.fetch(new Request(origin+name));
const headers=(h)=>({...h,'Content-Type':'application/json; charset=utf-8','Cache-Control':'public, max-age=3600'});
const json=(data,h,status=200)=>new Response(JSON.stringify(data),{status,headers:status===200?headers(h):{...h,'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','Retry-After':'3600'}});
const unavailable=h=>json({error:'Public metadata temporarily unavailable',code:'metadata_unavailable'},h,503);
export async function staticStats(env,h={}){
  try {
    const res=await get(env,'public-stats-v1.json');
    if(!res?.ok)return unavailable(h);
    const data=await res.json();
    const fields=['total_entries','unique_english','unique_mara','pos_count','with_definition','with_example'];
    if(!fields.every(k=>Number.isSafeInteger(data[k])&&data[k]>=0)||!Array.isArray(data.parts_of_speech)||!data.parts_of_speech.every(p=>typeof p.part_of_speech==='string'&&Number.isSafeInteger(p.count)&&p.count>=0)||!data.last_updated)return unavailable(h);
    return json({...Object.fromEntries(fields.map(k=>[k,data[k]])),parts_of_speech:data.parts_of_speech.map(({part_of_speech,count})=>({part_of_speech,count})),last_updated:data.last_updated},h);
  } catch {return unavailable(h);}
}
export async function staticSitemap(url,env,h={}){
  const lang=(url.searchParams.get('lang')||'en').toLowerCase();
  const offset=Math.max(0,parseInt(url.searchParams.get('offset')||'0',10));
  const limit=Math.min(45000,Math.max(1,parseInt(url.searchParams.get('limit')||'45000',10)));
  if(!['en','mrh'].includes(lang)||!Number.isSafeInteger(offset)||!Number.isSafeInteger(limit))return json({error:'Invalid sitemap parameters'},h,400);
  try{
    const manifest=await get(env,'public-sitemap-v1.json');
    if(!manifest?.ok)return unavailable(h);
    const meta=await manifest.json();
    if(meta.schema!==1||!meta.languages?.[lang])return unavailable(h);
    const row=await env.DB.prepare('SELECT revision FROM headword_index_revision WHERE id=1').first();
    if(!row?.revision||row.revision!==meta.revision)return unavailable(h);
    const {total,first}=meta.languages[lang];
    if(offset>=total)return json({lang,offset,limit,total,words:[]},h);
    if(offset===0&&limit===1)return json({lang,offset,limit,total,words:first},h);
    const res=await get(env,'sitemap-'+lang+'-v1.json');
    if(!res?.ok)return unavailable(h);
    if(offset===0&&limit===45000)return new Response(res.body,{headers:headers(h)});
    const data=await res.json();
    if(data.total!==total||!Array.isArray(data.words))return unavailable(h);
    return json({lang,offset,limit,total,words:data.words.slice(offset,offset+limit)},h);
  }catch(error){return dailyQuotaResponse(error,h)||unavailable(h);}
}

import test from 'node:test';
import assert from 'node:assert/strict';
import { staticStats, staticSitemap } from '../src/public-metadata.mjs';
const revision='a'.repeat(32);
const counts={total_entries:2,unique_english:2,unique_mara:1,pos_count:1,with_definition:1,with_example:0,parts_of_speech:[{part_of_speech:'noun',count:1}],last_updated:'2026-11-19T10:41:02.119Z'};
const words=[{word:'hello',lastmod:null},{word:'world',lastmod:null}];
function env(rev=revision){
 let reads=0;
 return {get reads(){return reads;},DB:{prepare(sql){assert.equal(sql,'SELECT revision FROM headword_index_revision WHERE id=1');reads++;return {first:async()=>({revision:rev})};}},STATIC_SNAPSHOTS:{async fetch(r){
 const files={'public-stats-v1.json':counts,'public-sitemap-v1.json':{schema:1,revision,languages:{en:{total:2,first:words.slice(0,1)}}},'sitemap-en-v1.json':{lang:'en',offset:0,limit:45000,total:2,words}};
 const value=files[new URL(r.url).pathname.slice(1)];
 return value?Response.json(value):new Response(null,{status:404});
 }}};
}
test('approved stats asset uses zero D1 calls and preserves snapshot date',async()=>{const e=env();const r=await staticStats(e);assert.equal(r.status,200);assert.deepEqual(await r.json(),counts);assert.equal(e.reads,0);});
test('missing stats asset fails closed without reading D1',async()=>{const e=env();delete e.STATIC_SNAPSHOTS;assert.equal((await staticStats(e)).status,503);assert.equal(e.reads,0);});
test('sitemap full, count and pagination each do exactly one revision lookup',async()=>{const e=env();for(const [q,expected] of [['',words],['&limit=1',words.slice(0,1)],['&offset=1&limit=1',words.slice(1)],['&offset=9',[]]]){const r=await staticSitemap(new URL('https://test/api/sitemap-words?lang=en'+q),e);assert.equal(r.status,200);assert.deepEqual((await r.json()).words,expected);}assert.equal(e.reads,4);});
test('stale sitemap asset fails closed: no D1 scans or removed words',async()=>{const e=env('b'.repeat(32));const r=await staticSitemap(new URL('https://test/api/sitemap-words?lang=en'),e);assert.equal(r.status,503);assert.equal(e.reads,1);});
test('invalid pagination and unsupported language need no database',async()=>{const e=env();for(const q of ['lang=xx','offset=abc','limit=abc'])assert.equal((await staticSitemap(new URL('https://test/api/sitemap-words?'+q),e)).status,400);assert.equal(e.reads,0);});

import worker from '../src/worker.js';
import {onRequest as webApi} from '../../functions/web-api/[[path]].js';
test('actual About web gateway to Worker private stats, no D1 even on cache miss',async()=>{
 const e=env();
 e.DICTIONARY_API_PRIVATE='1';e.DICTIONARY_INTERNAL_TOKEN='fixture-secret';e.DICTIONARY_API_LIMIT={limit:async()=>({success:true})};e.LOG_REQUESTS='0';
 const ctx={waitUntil(){}};
 e.API={fetch:r=>worker.fetch(r,e,ctx)};
 const call=()=>webApi({request:new Request('https://dic.example.invalid/web-api/api/stats'),env:e,waitUntil(){}});
 const response=await call();assert.equal(response.status,200);assert.deepEqual(await response.json(),counts);assert.equal(e.reads,0);
 assert.equal((await worker.fetch(new Request('https://api.example.invalid/api/stats'),e,ctx)).status,401);
 assert.equal(e.reads,0);
});
test('actual private nearest endpoint never falls back to D1 word scans',async()=>{
 const e=env();
 e.DICTIONARY_API_PRIVATE='1';e.DICTIONARY_INTERNAL_TOKEN='fixture-secret';e.LOG_REQUESTS='0';
 const old=e.STATIC_SNAPSHOTS.fetch;
 e.STATIC_SNAPSHOTS.fetch=async r=>new URL(r.url).pathname==='/headwords-v1.json'?Response.json({schema:1,revision,en:['hello','help'],mrh:['samaw','chibai']}):old(r);
 const response=await worker.fetch(new Request('https://api.example.invalid/api/nearest?q=samav&lang=mrh',{headers:{'X-Dictionary-Internal':'fixture-secret'}}),e,{waitUntil(){}});
 assert.equal(response.status,200);assert.deepEqual((await response.json()).nearest,['samaw']);assert.equal(e.reads,1);
});

test('private requests with abusive pagination or wildcard-only search never reach dictionary D1',async()=>{
 const e=env();e.DICTIONARY_API_PRIVATE='1';e.DICTIONARY_INTERNAL_TOKEN='fixture-secret';e.LOG_REQUESTS='0';
 const call=p=>worker.fetch(new Request('https://api.example.invalid'+p,{headers:{'X-Dictionary-Internal':'fixture-secret'}}),e,{waitUntil(){}});
 for(const path of ['/api/search?q=%25%25','/api/search?q=word&offset=3001','/api/browse?letter=%20','/api/browse?page=101','/api/updates?since=2026-01-01&offset=50001','/api/word?q='+('x'.repeat(101))])assert.equal((await call(path)).status,400,path);
 assert.equal(e.reads,0);
});
test('stale autocomplete is unavailable without a related prefix corpus read',async()=>{
 const e=env('b'.repeat(32));e.DICTIONARY_API_PRIVATE='1';e.DICTIONARY_INTERNAL_TOKEN='fixture-secret';e.LOG_REQUESTS='0';
 const response=await worker.fetch(new Request('https://api.example.invalid/api/suggest?q=a',{headers:{'X-Dictionary-Internal':'fixture-secret'}}),e,{waitUntil(){}});
 assert.equal(response.status,503);assert.equal(e.reads,1);
});
import {onRequestGet as wordPage} from '../../functions/word/[lang]/[term].js';
test('SEO word routes reject named AI crawler before upstream, but forward Googlebot through rate-limited web gateway',async()=>{
 let fetches=0;
 const env={DICTIONARY_INTERNAL_TOKEN:'fixture-secret',API:{fetch:async req=>{
  fetches++;assert.equal(req.headers.get('User-Agent'),'Googlebot');assert.equal(req.headers.get('CF-Connecting-IP'),'192.0.2.1');assert.equal(req.headers.get('X-Dictionary-Web'),'1');
  return new Response(JSON.stringify({results:[]}),{status:200});
 }},ASSETS:{fetch:async()=>new Response('test page')}};
 const req=agent=>new Request('https://dic.example.invalid/word/en/hello',{headers:{'User-Agent':agent,'CF-Connecting-IP':'192.0.2.1'}});
 assert.equal((await wordPage({request:req('GPTBot'),params:{lang:'en',term:'hello'},env})).status,403);assert.equal(fetches,0);
 await wordPage({request:req('Googlebot'),params:{lang:'en',term:'hello'},env});assert.equal(fetches,1);
});

test('mobile delta and version report verified quota 503, not 500 or repeated scans',async()=>{
 let attempts=0;
 const e={DICTIONARY_API_PRIVATE:'1',DICTIONARY_LEGACY_MOBILE_SYNC:'1',DICTIONARY_SYNC_LIMITS:'1',DICTIONARY_API_LIMIT:{limit:async()=>({success:true})},DICTIONARY_DELTA_LIMIT:{limit:async()=>({success:true})},LOG_REQUESTS:'0',DB:{prepare(){attempts++;throw Error("D1_ERROR: Your account has exceeded D1's free tier daily row read limit");}}};
 const call=p=>worker.fetch(new Request('https://api.example.invalid'+p),e,{waitUntil(){}});
 for(const p of ['/api/version','/api/updates?since=2026-12-30T00:00:00Z']){const r=await call(p);assert.equal(r.status,503);assert.equal((await r.json()).code,'d1_daily_quota_exceeded');assert.ok(Number(r.headers.get('Retry-After'))>0);}
 assert.equal(attempts,2);
 e.DICTIONARY_DELTA_LIMIT={limit:async()=>({success:false})};const blocked=await call('/api/changelog?since=2026-12-29');assert.equal(blocked.status,429);assert.ok(Number(blocked.headers.get('Retry-After'))>0);assert.equal(attempts,2);
});
test('web gateway clean 429 and network error 503 include Retry-After',async()=>{
 const e={DICTIONARY_WEB_LIMIT:{limit:async()=>({success:false})}};
 const call=()=>webApi({request:new Request('https://dic.example.invalid/web-api/api/stats'),env:e});
 let r=await call();assert.equal(r.status,429);assert.equal((await r.json()).code,'rate_limited');assert.ok(Number(r.headers.get('Retry-After'))>0);
 e.DICTIONARY_WEB_LIMIT.limit=async()=>({success:true});e.API={fetch(){throw Error('private network error')}};
 r=await call();assert.equal(r.status,503);assert.equal((await r.json()).code,'unavailable');assert.ok(Number(r.headers.get('Retry-After'))>0);
});
test('private public DB error does not expose backend details but keeps a Request ID',async()=>{
 const e={DICTIONARY_API_PRIVATE:'1',DICTIONARY_INTERNAL_TOKEN:'fixture-secret',LOG_REQUESTS:'0',DB:{prepare(){throw Error('internal hypothetical backend detail');}}};
 const r=await worker.fetch(new Request('https://api.example.invalid/api/search?q=water',{headers:{'X-Dictionary-Internal':'fixture-secret'}}),e,{waitUntil(){}});
 assert.equal(r.status,500);assert.ok(r.headers.get('X-Request-Id'));const body=await r.json();assert.equal(body.details,undefined);assert.ok(body.code);
});

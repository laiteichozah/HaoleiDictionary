import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { indexedSuggest,indexedRelated,headwordIndexResponse,makeIndex,prefixWords } from '../src/headword-index.mjs';

const rev='a'.repeat(32);
const payload={schema:1,revision:rev,en:['apple','App','apt','Application','ape','app','apple','appetite','Banana'],mrh:['âpa','Âpa','âpalai','âp','saw']};
test('static suggestions preserve ASCII NOCASE, binary and length sorting',()=>{
 const ix=makeIndex(payload.en);
 assert.deepEqual(prefixWords(ix,'AP',8),['App','ape','app','apt','apple','appetite','Application']);
 assert.deepEqual(prefixWords(ix,'app',10,'apple'),['App','Application','app','appetite']);
 assert.deepEqual(prefixWords(makeIndex(payload.mrh),'Â',8),['Âpa']);
});
test('Worker reads only revision, reloads after change, falls back stale',async()=>{
 let revision=rev, assetReads=0, dbReads=0, current=payload;
 const env={DB:{prepare(sql){assert.match(sql,/SELECT revision FROM headword_index_revision/);dbReads++;return{first:async()=>({revision})}}},STATIC_SNAPSHOTS:{fetch:async req=>{assert.match(req.url,/headwords-v1.json$/);assetReads++;return Response.json(current)}}};
 assert.deepEqual(await indexedSuggest(env,'en','app'),['App','app','apple','appetite','Application']);
 assert.deepEqual(await indexedRelated(env,'en','apple'),['App','Application','app','appetite']);
 assert.equal(assetReads,1);assert.equal(dbReads,2);
 revision='b'.repeat(32);
 assert.equal(await indexedRelated(env,'en','apple'),null);
 assert.equal((await headwordIndexResponse(env)).status,503);
 current={...payload,revision,en:['app']};
 assert.deepEqual(await indexedSuggest(env,'en','app'),['app']);
 const response=await headwordIndexResponse(env);
 assert.equal(response.headers.get('Cache-Control'),'private, no-store');
 assert.deepEqual(Object.keys(await response.json()).sort(),['en','mrh','revision','schema']);
});
test('browser real API.suggest uses one fetch then local; 503 stops fallback; older 404 API keeps fallback',async()=>{
 const src=fs.readFileSync(new URL('../../dictionary/script.js',import.meta.url),'utf8');
 const start=src.indexOf('const API =');
 const end=src.indexOf('// ───',start);
 assert.ok(start>=0&&end>start);
 const calls=[];let clock=1000000;
 const context={Config:{API_BASE:'/web-api'},Network:{isOnline:()=>true},AbortSignal,Date:{now:()=>clock,parse:Date.parse},fetch:async url=>{
  calls.push(url);
  if(url.endsWith('/headword-index'))return Response.json(payload);
  return Response.json({suggestions:['fallback']});
 }};
 vm.createContext(context);vm.runInContext(src.slice(start,end)+';globalThis.API=API;',context);
 assert.deepEqual(Array.from(await context.API.suggest('AP','en')),['App','ape','app','apt','apple','appetite','Application']);
 assert.deepEqual(Array.from(await context.API.suggest('âp','mrh')),['âp','âpa','âpalai']);
 assert.equal(calls.length,1);
 clock+=300001;
 context.fetch=async url=>{calls.push(url);return url.endsWith('/headword-index')?new Response('',{status:503}):Response.json({suggestions:['fallback']})};
 assert.deepEqual(Array.from(await context.API.suggest('a','en')),[]);
 assert.deepEqual(Array.from(await context.API.suggest('ap','en')),[]);
 assert.equal(calls.filter(x=>x.endsWith('/headword-index')).length,2);
 assert.equal(calls.length,2);
 clock+=60001;
 context.fetch=async url=>{calls.push(url);return url.endsWith('/headword-index')?new Response('',{status:404}):Response.json({suggestions:['fallback']})};
 assert.deepEqual(Array.from(await context.API.suggest('a','en')),['fallback']);
});
test('actual Pages gateway protects index with bot policy and rate limiter',async()=>{
 const source=fs.readFileSync(new URL('../../functions/web-api/[[path]].js',import.meta.url),'utf8').replace(/^import .*\r?\n/gm,'').replace('export async function','async function');
 let calls=0;
 const context={URL,Headers,Response,attachWebQuotaTimezone:async res=>res,upstreamApi:async()=>{calls++;return Response.json(payload);}};
 vm.createContext(context);vm.runInContext(source+';globalThis.handle=onRequest;',context);
 const env={DICTIONARY_WEB_LIMIT:{limit:async()=>({success:true})}};
 const req=(agent='browser')=>new Request('https://dic.example.invalid/web-api/api/headword-index',{headers:{'User-Agent':agent}});
 assert.equal((await context.handle({request:req('GPTBot'),env})).status,403);
 assert.equal(calls,0);
 assert.equal((await context.handle({request:req(),env})).status,200);
 assert.equal(calls,1);
 env.DICTIONARY_WEB_LIMIT.limit=async()=>({success:false});
 assert.equal((await context.handle({request:req(),env})).status,429);
 assert.equal(calls,1);
});

test('verified D1 quota stops revision fallback and a fresh in-browser index still works without requests', async () => {
 const quota = new Error("D1_ERROR: Your account has exceeded D1's free tier daily row read limit. Upgrade to a paid plan or wait until tomorrow (midnight UTC) to continue.");
 let reads=0;
 const env={DB:{prepare(){reads++;throw quota;}},STATIC_SNAPSHOTS:{fetch(){throw Error('must not fetch static asset after quota');}}};
 await assert.rejects(indexedSuggest(env,'en','app'),/daily row read limit/);
 assert.equal(reads,1);
 const src=fs.readFileSync(new URL('../../dictionary/script.js',import.meta.url),'utf8');
 let clock=Date.parse('2026-12-29T10:30:00Z'), calls=0;
 const context={Config:{API_BASE:'/web-api'},Network:{isOnline:()=>true},AbortSignal,Date:{now:()=>clock,parse:Date.parse},fetch:async()=>{calls++;return Response.json(payload);}};
 vm.createContext(context);
 const start=src.indexOf('const API ='),end=src.indexOf('// ───',start);
 vm.runInContext(src.slice(start,end)+';globalThis.API=API;',context);
 await context.API.suggest('AP','en');
 context.API.rememberIssue({kind:'quota',resetAt:'2026-12-30T00:00:00.000Z'});
 assert.deepEqual(Array.from(await context.API.suggest('AP','en')),['App','ape','app','apt','apple','appetite','Application']);
 assert.equal(calls,1);
 clock+=300001;
 assert.deepEqual(Array.from(await context.API.suggest('AP','en')),[]);
 assert.equal(calls,1);
});

test('headword index is not a public, mobile or partner Worker API', async () => {
 const { privateApiGate } = await import('../src/private-api.mjs');
 const env={DICTIONARY_API_PRIVATE:'1',DICTIONARY_LEGACY_MOBILE_SYNC:'1',DICTIONARY_INTERNAL_TOKEN:'synthetic-test-token',DICTIONARY_API_LIMIT:{limit:async()=>({success:true})},DB:{prepare(){throw Error('no D1 access permitted')}}};
 const url='https://api.example.invalid/api/headword-index';
 assert.equal((await privateApiGate(new Request(url),env)).status,401);
 assert.equal((await privateApiGate(new Request(url,{headers:{'X-Install-Id':'public-mobile-install','Authorization':'Bearer synthetic'}}),env)).status,401);
 assert.equal(await privateApiGate(new Request(url,{headers:{'X-Dictionary-Internal':'synthetic-test-token','X-Dictionary-Web':'1'}}),env),null);
});
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import worker from '../src/worker.js';
import { onRequest as middleware } from '../../functions/_middleware.js';
const req=(host,path,ua,method='GET')=>new Request('https://'+host+path,{method,headers:{'User-Agent':ua}});
test('both Meta AI crawler tokens blocked before any D1, credential, rate-limit or asset work including mixed case',async()=>{
 const env=new Proxy({LOG_REQUESTS:'0',DICTIONARY_API_PRIVATE:'1'},{get(o,key){if(['LOG_REQUESTS','DICTIONARY_API_PRIVATE'].includes(key))return o[key];throw Error('Unexpected binding '+String(key));}});
 for(const ua of ['meta-webindexer/1.1','Meta-ExternalAgent/1.1','Mozilla/5.0 (MeTa-WeBiNdExEr/2)'])for(const path of ['/api/search?q=a','/api/word?q=love','/api/stats','/api/version','/api/health','/api/admin/stats']){
   const r=await worker.fetch(req('api.example.invalid',path,ua),env,{waitUntil(){}});assert.equal(r.status,403,path);assert.equal(r.headers.get('Cache-Control'),'no-store');assert.equal((await r.json()).code,'forbidden');
 }
});
test('Pages blocks before next function for every DB/content route, old Pages hostname, and root; preserves search/social crawlers',async()=>{
 for(const host of ['dic.example.invalid','pages.example.invalid','l.project.example.invalid'])for(const path of ['/','/about.html','/word/en/love','/browse/en/1','/sitemap.xml','/sitemap/mrh/1','/web-api/api/stats'])for(const ua of ['meta-webindexer/1.1','META-EXTERNALAGENT/1.1']){
   const r=await middleware({request:req(host,path,ua),next:()=>assert.fail('must not invoke downstream')});assert.equal(r.status,403);assert.equal(r.headers.get('Cache-Control'),'no-store');
 }
 for(const ua of ['Mozilla/5.0','Googlebot/2.1','bingbot/2.0','facebookexternalhit/1.1']){
   const r=await middleware({request:req('dic.example.invalid','/word/en/love',ua),next:()=>new Response('ok')});assert.equal(r.status,200);assert.equal(await r.text(),'ok');
   const health=await worker.fetch(req('api.example.invalid','/api/health',ua),{DICTIONARY_API_PRIVATE:'1',LOG_REQUESTS:'0',DB:{prepare(){throw Error('health should not query')}}},{waitUntil(){}});assert.equal(health.status,200);
 }
});
test('robots explicitly disallows both Meta AI agents but allows normal indexers and Facebook previews',async()=>{
 const robots=fs.readFileSync(new URL('../../dictionary/robots.txt',import.meta.url),'utf8');
 const before=robots.split('User-agent: *')[0];assert.match(before,/User-agent: Meta-WebIndexer/i);assert.match(before,/User-agent: Meta-ExternalAgent/i);assert.doesNotMatch(before,/Googlebot|bingbot|facebookexternalhit/i);assert.match(robots,/User-agent: \*\s+Allow: \//);
 const workerRobots=await worker.fetch(req('api.example.invalid','/robots.txt','meta-webindexer/1.1'),{DICTIONARY_API_PRIVATE:'1',LOG_REQUESTS:'0'},{waitUntil(){}});assert.equal(workerRobots.status,200);assert.match(await workerRobots.text(),/User-agent: Meta-WebIndexer\nUser-agent: Meta-ExternalAgent\nDisallow: \//i);
});

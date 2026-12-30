import test from 'node:test';
import assert from 'node:assert/strict';
import {gunzipSync} from 'node:zlib';
import {createHash} from 'node:crypto';
import worker from '../src/worker.js';
import {createTestDb,applyMigration,seedDictionary} from './helpers/db.mjs';
import {buildStaticSnapshot} from '../scripts/build-static-snapshot.mjs';
test('R2-free snapshots match existing app contract; protected routes do not read D1',async()=>{
 const db=createTestDb();seedDictionary(db);
 for(const m of ['015_app_feedback.sql','016_snapshots.sql','017_content_features.sql','018_translations_index.sql','019_translations_change_clock.sql','020_credits.sql','021_help_translate.sql','022_approved_headword_index.sql','023_sitemap_headword_order.sql','024_repair_entries_fts.sql','025_partner_api_keys.sql'])applyMigration(db,m);
 const {file,manifest}=await buildStaticSnapshot(db,123);
 const data=JSON.parse(gunzipSync(file));
 assert.equal(data.version,123);assert.equal(data.entries.length,manifest.entries);assert.equal(manifest.sha256,createHash('sha256').update(file).digest('hex'));assert.ok(manifest.bytes<=25*1024*1024);
 const env={DB:{prepare(){throw Error('no D1 reads for snapshots')}},STATIC_SNAPSHOTS:{fetch:async request=>{
  const p=new URL(request.url).pathname;
  if(p==='/snapshot-manifest.json')return Response.json(manifest);
  if(p==='/snapshot-v123.json.gz')return new Response(file,{headers:{'Content-Length':String(file.length)}});
  return new Response(null,{status:404});
 }},DICTIONARY_API_PRIVATE:'1',DICTIONARY_LEGACY_MOBILE_SYNC:'1',DICTIONARY_API_LIMIT:{limit:async()=>({success:true})},LOG_REQUESTS:'0'};
 const req=(p,opts)=>worker.fetch(new Request('https://test.invalid'+p,opts),env,{waitUntil(){}});
 const res=await req('/api/snapshot');assert.equal(res.status,200);const info=await res.json();assert.equal(info.url,'https://test.invalid/api/snapshot/snapshot-v123.json.gz');assert.equal(info.sha256,manifest.sha256);
 const full=await req('/api/snapshot/snapshot-v123.json.gz');assert.equal(full.status,200);assert.deepEqual(Buffer.from(await full.arrayBuffer()),file);
 const part=await req('/api/snapshot/snapshot-v123.json.gz',{headers:{Range:'bytes=0-9'}});assert.equal(part.status,206);assert.deepEqual(Buffer.from(await part.arrayBuffer()),file.subarray(0,10));
 const head=await req('/api/snapshot/snapshot-v123.json.gz',{method:'HEAD'});assert.equal(head.headers.get('Content-Length'),String(file.length));
 assert.equal((await req('/snapshot-manifest.json')).status,404);
 assert.equal((await req('/api/snapshot/snapshot-v122.json.gz')).status,404);
 env.DICTIONARY_LEGACY_MOBILE_SYNC='0';assert.equal((await req('/api/snapshot')).status,401);
});

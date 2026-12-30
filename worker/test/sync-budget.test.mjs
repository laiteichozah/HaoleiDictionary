import test from 'node:test';
import assert from 'node:assert/strict';
import {privateApiGate} from '../src/private-api.mjs';
import {handleVersion,dataUpdatedAt} from '../src/sync.mjs';
import {createTestDb,seedDictionary} from './helpers/db.mjs';
test('version checks reuse exact snapshot count when clock agrees, but changed corpus returns current count',async()=>{
 const db=createTestDb();seedDictionary(db);
 const clock=await dataUpdatedAt(db);
 let calls=0;
 const observed={prepare(sql){calls++;if(/COUNT\(\*\)/i.test(sql))throw Error('unnecessary count');return db.prepare(sql)}};
 const res=await handleVersion(observed,{}, {entries:4,data_updated_at:clock});
 assert.equal(res.status,200);assert.equal((await res.json()).approved_entries,4);assert.equal(calls,2);
 const changed=await handleVersion(db,{}, {entries:999,data_updated_at:'2000-01-01T00:00:00Z'});
 assert.equal((await changed.json()).approved_entries,4);
});
test('fourth manifest/full-file refresh is rejected before any DB read; ordinary delta has separate budget',async()=>{
 const seen=new Map(),limit={limit:async({key})=>{const n=(seen.get(key)||0)+1;seen.set(key,n);return {success:n<=3}}};
 const env={DICTIONARY_API_PRIVATE:'1',DICTIONARY_LEGACY_MOBILE_SYNC:'1',DICTIONARY_SYNC_LIMITS:'1',DICTIONARY_API_LIMIT:{limit:async()=>({success:true})},DICTIONARY_SNAPSHOT_LIMIT:limit,DICTIONARY_DELTA_LIMIT:{limit:async()=>({success:true})},DB:{prepare(){throw Error('DB used')}}};
 const req=p=>new Request('https://test.invalid'+p,{headers:{'CF-Connecting-IP':'192.0.2.1','X-Install-Id':'test-123456'}});
 for(let i=0;i<3;i++){assert.equal(await privateApiGate(req('/api/snapshot'),env),null);assert.equal(await privateApiGate(req('/api/snapshot/snapshot-v14.json.gz'),env),null)}
 assert.equal((await privateApiGate(req('/api/snapshot'),env)).status,429);
 const blocked=await privateApiGate(req('/api/snapshot/snapshot-v14.json.gz'),env);assert.equal(blocked.status,429);assert.equal(blocked.headers.get('Retry-After'),'60');
 assert.equal(await privateApiGate(req('/api/updates?since=2026-11-19T10:41:02Z'),env),null);
 delete env.DICTIONARY_SNAPSHOT_LIMIT;assert.equal((await privateApiGate(req('/api/snapshot'),env)).status,429);
});
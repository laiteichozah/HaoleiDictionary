import test from 'node:test';
import assert from 'node:assert/strict';
import {gunzipSync} from 'node:zlib';
import {createTestDb,seedDictionary,applyMigration} from './helpers/db.mjs';
import {buildStaticSnapshot} from '../scripts/build-static-snapshot.mjs';
import {refresh,budgetRunner} from '../scripts/refresh-static-snapshot.mjs';
function fixture(){
 const db=createTestDb();seedDictionary(db);
 for(const m of ['015_app_feedback.sql','016_snapshots.sql','017_content_features.sql','018_translations_index.sql','019_translations_change_clock.sql','020_credits.sql','021_help_translate.sql','022_approved_headword_index.sql'])applyMigration(db,m);
 return db;
}
test('refresh matches existing app snapshot and skips unchanged corpus',async()=>{
 const db=fixture(),run=async sql=>db.sqlite.prepare(sql).all().map(r=>({...r}));
 const generated=await refresh(run,null,{pageSize:2});
 const baseline=await buildStaticSnapshot(db,generated.manifest.version);
 assert.deepEqual(JSON.parse(gunzipSync(generated.file)),JSON.parse(gunzipSync(baseline.file)));
 let queries=0;assert.deepEqual(await refresh(async sql=>{queries++;return run(sql)},generated.manifest),{action:'unchanged'});assert.equal(queries,2);
 db.sqlite.prepare("UPDATE entries SET updated_at='2026-12-28T12:00:00.000Z' WHERE id=1").run();
 const changed=await refresh(run,generated.manifest,{pageSize:2});assert.ok(changed.manifest.version>generated.manifest.version);
 assert.notEqual(changed.manifest.data_updated_at,generated.manifest.data_updated_at);
});
test('budget and failure stop without generating candidate',async()=>{
 const run=budgetRunner(async ()=>({success:true,meta:{rows_read:11,rows_written:0},results:[]}),10);
 await assert.rejects(run('SELECT 1'),/budget/);
 const db=fixture();let n=0;
 await assert.rejects(refresh(async sql=>{if(++n===4)throw Error('database unavailable');return db.sqlite.prepare(sql).all()}),/database unavailable/);
});

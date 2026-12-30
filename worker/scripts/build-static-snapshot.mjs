// Offline-only builder for an explicitly authorized local normalized D1 SQLite copy.
import { DatabaseSync } from 'node:sqlite';
import { gzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { mkdirSync,writeFileSync,existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SQL,toEntries } from '../src/snapshot.mjs';
import { dataUpdatedAt,query } from '../src/sync.mjs';
export async function buildStaticSnapshot(db,version){
 if(!Number.isInteger(version)||version<1||version>999999999)throw Error('A valid monotonic version is required');
 const clock=await dataUpdatedAt(db);
 const entries=[];let after=0;
 while(true){
   const page=await query(db,SQL.page,[after,300]);
   if(!page.length)break;
   entries.push(...await toEntries(db,page));after=page.at(-1).id;
 }
 if(!entries.length||!clock)throw Error('No approved entries or change clock');
 const file=gzipSync(Buffer.from(JSON.stringify({version,data_updated_at:clock,entries}).normalize('NFC')));
 if(file.length>25*1024*1024)throw Error('Snapshot exceeds Cloudflare 25 MiB asset limit; client-compatible redesign needed');
 return {file,manifest:{version,data_updated_at:clock,entries:entries.length,bytes:file.length,sha256:createHash('sha256').update(file).digest('hex')}};
}
function readOnlyAdapter(sqlite){
 return {prepare(sql){
   function bind(...args){return {all:async()=>({results:sqlite.prepare(sql).all(...args).map(row=>({...row}))}),first:async(col)=>{const r=sqlite.prepare(sql).get(...args);return col?r?.[col]:r?{...r}:null}}}
   return {...bind(),bind};
 }};
}
async function main(){
 const [input,versionRaw,output]=process.argv.slice(2);
 if(!input||!versionRaw||!output)throw Error('Usage: node scripts/build-static-snapshot.mjs <approved local normalized SQLite> <new-version> <new-output-directory>');
 if(!existsSync(input)||existsSync(output))throw Error('Input must exist and output must be a new directory');
 const sqlite=new DatabaseSync(input,{readOnly:true});sqlite.exec('BEGIN');
 try{
  const version=Number(versionRaw);
  const previous=sqlite.prepare('SELECT COALESCE(MAX(version),0) AS v FROM snapshots').get().v;
  if(version<=previous)throw Error('Version must exceed existing snapshot versions');
  const {file,manifest}=await buildStaticSnapshot(readOnlyAdapter(sqlite),version);
  mkdirSync(output);writeFileSync(path.join(output,'snapshot-v'+version+'.json.gz'),file,{flag:'wx'});
  writeFileSync(path.join(output,'snapshot-manifest.json'),JSON.stringify(manifest,null,2)+'\n',{flag:'wx'});
  console.log(JSON.stringify(manifest)); // metadata only; no dictionary contents, admin or credential data
 } finally {sqlite.exec('ROLLBACK');sqlite.close();}
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))await main();

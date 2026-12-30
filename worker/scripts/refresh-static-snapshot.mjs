import { gzipSync,gunzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { mkdirSync,writeFileSync,readFileSync,existsSync,renameSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { asIso,SQL as syncSQL } from '../src/sync.mjs';
export const FORMAT=3;
const json=v=>JSON.parse(v||'[]');
const array=(query)=>"(SELECT json_group_array(json_object("+query+")))";
export function pageSQL(after,limit) {
 if(!Number.isSafeInteger(after)||after<0||!Number.isSafeInteger(limit)||limit<1||limit>1000)throw Error('Invalid page');
 return `SELECT e.concept_id AS id,e.headword AS english_word,COALESCE(mr.headword,'') AS mara_word,e.updated_at,
 (SELECT json_group_array(json_object('id',m.id,'part_of_speech',m.part_of_speech,'definition',m.definition,'grammar_note',m.grammar_note,'usage_note',m.usage_note,
 'examples',json((SELECT json_group_array(sentence) FROM (SELECT sentence FROM examples WHERE meaning_id=m.id ORDER BY display_order,id))),
 'translations',json((SELECT json_group_array(translation) FROM (SELECT translation FROM translations WHERE meaning_id=m.id AND language_id=2 ORDER BY is_preferred DESC,id)))))
 FROM (SELECT * FROM meanings WHERE entry_id=e.id ORDER BY display_order,id) m) AS senses,
 (SELECT json_group_array(json_object('relationship_type',relationship_type,'headword',headword)) FROM (SELECT r.relationship_type,t.headword FROM relationships r JOIN entries t ON t.id=r.target_entry_id WHERE r.source_entry_id=e.id AND t.status='approved' ORDER BY r.display_order,r.id)) AS rels,
 (SELECT json_group_array(category_id) FROM (SELECT category_id FROM entry_categories WHERE entry_id=e.id ORDER BY category_id)) AS categories,
 (SELECT json_object('ipa',ipa,'audio_url',audio_url,'accent',accent) FROM pronunciations WHERE entry_id=e.id ORDER BY is_default DESC,id LIMIT 1) AS pronunciation,
 (SELECT json_object('origin_language',origin_language,'origin_word',origin_word,'description',description) FROM etymologies WHERE entry_id=e.id ORDER BY id LIMIT 1) AS etymology
 FROM entries e INDEXED BY idx_entries_approved_concept LEFT JOIN entries mr INDEXED BY idx_entries_concept_id ON mr.concept_id=e.concept_id AND mr.language_id=2 AND mr.status='approved'
 WHERE e.status='approved' AND e.language_id=1 AND e.concept_id>${after} ORDER BY e.concept_id LIMIT ${limit}`;
}
export function convert(r){
 const senses=json(r.senses),rels=json(r.rels);
 const synonyms=rels.filter(x=>x.relationship_type==='synonym').map(x=>x.headword),antonyms=rels.filter(x=>x.relationship_type==='antonym').map(x=>x.headword);
 return {id:r.id,english_word:r.english_word,mara_word:r.mara_word,part_of_speech:senses[0]?.part_of_speech??null,pronunciation:r.pronunciation?JSON.parse(r.pronunciation):null,alternative_spellings:[],etymology:r.etymology?JSON.parse(r.etymology):null,grammar:senses[0]?.grammar_note??null,notes:senses[0]?.usage_note??null,updated_at:asIso(r.updated_at),meanings:senses.map(({id,part_of_speech,definition,examples,translations})=>({id,part_of_speech,definition,examples,translations,synonyms,antonyms})),categories:json(r.categories)};
}
export async function clock(run){
 const a=await run(syncSQL.maxPublic),b=await run(syncSQL.maxApproved);
 return [a[0]?.m,b[0]?.m].filter(Boolean).map(asIso).sort().at(-1);
}
export async function refresh(run,previous=null,{pageSize=1000,onProgress=()=>{}}={}){
 const initial=await clock(run);
 if(!initial)throw Error('Missing dictionary clock');
 if(previous?.format===FORMAT&&previous.data_updated_at===initial)return {action:'unchanged'};
 const last=await run('SELECT COALESCE(MAX(version),0) AS v FROM snapshots');
 const version=Math.max(last[0].v,previous?.version||0)+1;
 const entries=[];let after=0;
 while(true){
   const rows=await run(pageSQL(after,pageSize));
   if(!rows.length)break;
   for(const row of rows){if(row.id<=after)throw Error('Duplicate or unsorted concept');entries.push(convert(row));after=row.id;}
   onProgress(entries.length);
   if(rows.length<pageSize)break;
 }
 if(!entries.length||await clock(run)!==initial)throw Error('Dictionary changed during refresh or empty; keep old snapshot and retry later');
 const count=await run(syncSQL.approvedCount);
 if(count[0].n!==entries.length||await clock(run)!==initial)throw Error('Snapshot count or clock changed; keep old snapshot');
 const file=gzipSync(Buffer.from(JSON.stringify({version,data_updated_at:initial,entries}).normalize('NFC')));
 if(file.length>25*1024*1024)throw Error('25 MiB limit exceeded');
 return {action:'generated',file,manifest:{version,data_updated_at:initial,entries:entries.length,bytes:file.length,sha256:createHash('sha256').update(file).digest('hex'),format:FORMAT}};
}
export function saveCandidate(result,out){
 if(result.action==='unchanged')return;
 if(existsSync(out))throw Error('Output must not exist');
 const temp=out+'.partial-'+process.pid;
 mkdirSync(temp,{recursive:false});
 const name='snapshot-v'+result.manifest.version+'.json.gz';
 writeFileSync(path.join(temp,name),result.file,{flag:'wx'});
 writeFileSync(path.join(temp,'snapshot-manifest.json'),JSON.stringify(result.manifest,null,2)+'\n',{flag:'wx'});
 const check=readFileSync(path.join(temp,name));
 if(createHash('sha256').update(check).digest('hex')!==result.manifest.sha256||JSON.parse(gunzipSync(check)).entries.length!==result.manifest.entries)throw Error('Verification failed; old files untouched');
 renameSync(temp,out);
}
export function budgetRunner(execute,maxRows=750000){
 let reads=0;const run=async(sql)=>{
   if(!/^SELECT\s/i.test(sql.trim())||reads>=maxRows)throw Error('Read-only budget stopped refresh');
   const r=await execute(sql);
   if(!r.success||!Number.isSafeInteger(r.meta?.rows_read)||r.meta?.rows_written!==0)throw Error('Unknown query cost or unexpected write; stopped');
   reads+=r.meta.rows_read;
   if(reads>maxRows)throw Error('Snapshot read budget exceeded; old file untouched');
   return r.results;
 };run.reads=()=>reads;return run;
}
async function main(){
 throw new Error('Remote operations are disabled in this source review; use the offline snapshot builder and tests.');
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))await main();

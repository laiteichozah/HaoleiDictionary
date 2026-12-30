// Initializes only a new disposable local D1 fixture. Never uses real data.
import { readFileSync, writeFileSync, readdirSync, existsSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
const worker = fileURLToPath(new URL('../', import.meta.url));
const state = resolve(worker,'.local-d1');
if(existsSync(state)) throw Error('Local fixture already exists. Use a fresh extracted source copy; no existing state will be removed.');
const command = (args) => {
 const r=spawnSync(process.execPath,args,{cwd:worker,encoding:'utf8',env:{...process.env,WRANGLER_SEND_METRICS:'false'}});
 if(r.status!==0)throw Error(r.stderr || r.stdout || 'Local command failed');
};
command(['test/helpers/make-local-seed.mjs']);
const migrations=readdirSync(resolve(worker,'migrations')).filter(name=>name.endsWith('.sql')&&!name.endsWith('.down.sql')&&!/^00[1-5]_/.test(name)).sort();
mkdirSync(state);
const sql=resolve(state,'fixture-setup.sql');
writeFileSync(sql,migrations.map(name=>readFileSync(resolve(worker,'migrations',name),'utf8')).join(String.fromCharCode(10))+String.fromCharCode(10)+readFileSync(resolve(worker,'test/fixtures/seed-local.sql'),'utf8'));
command(['node_modules/wrangler/bin/wrangler.js','d1','execute','haolei-local-example','--local','--persist-to','.local-d1','--file',sql,'--json']);
console.log('Initialized disposable synthetic fixture: '+migrations.length+' migrations; no remote D1 access.');

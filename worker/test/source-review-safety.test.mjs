import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { upstreamApi } from '../../functions/_lib/private-api.js';
import dashboard from '../../dashboard/worker.js';
test('missing Pages service binding fails closed without network', async () => {
 const old = globalThis.fetch; globalThis.fetch = () => {throw Error('network forbidden');};
 try { const response=await upstreamApi({env:{}},'/api/word',new Request('https://example.invalid/web-api/api/word')); assert.equal(response.status,503); assert.equal(response.headers.get('Cache-Control'),'no-store'); }
 finally { globalThis.fetch=old; }
});
test('missing dashboard gate secret fails closed and does not forward',async()=>{
 for(const pathname of ['/','/api/admin/users','/api/auth/login']){
  const r=await dashboard.fetch(new Request('http://127.0.0.1:8789'+pathname),{API:{fetch(){throw Error('must not proxy')}},ASSETS:{fetch(){throw Error('must not serve')}}}); assert.equal(r.status,503);
 }
 const r=await dashboard.fetch(new Request('https://example.invalid/'),{TURNSTILE_SECRET:'test',ASSETS:{fetch(){throw Error('must not serve')}}});assert.equal(r.status,302);
});
test('source review remote commands reject before doing network work',()=>{
 for(const args of [['scripts/import-mara-words.mjs','pull-pairs','--out','unused.json'],['scripts/import-mara-new-words.mjs','pull-core-state'],['scripts/refresh-static-snapshot.mjs'],['scripts/check-snapshot-quota.mjs'],['scripts/migrate-to-lexica.mjs']]){
  const r=spawnSync(process.execPath,args,{encoding:'utf8',env:{...process.env,SNAPSHOT_READ_APPROVED:'1',WRANGLER_JS:'fake',CLOUDFLARE_API_TOKEN:'fake',CLOUDFLARE_ACCOUNT_ID:'fake'}});
  assert.notEqual(r.status,0);assert.match(r.stderr,/Remote operations are disabled/);
 }
});

test('malformed percent-encoded gate cookies fail closed rather than throwing', async () => {
 const env={TURNSTILE_SECRET:'local-test-only',API:{fetch(){throw Error('must not proxy')}},ASSETS:{fetch(){throw Error('must not serve')}}};
 for (const value of ['%', '%E0%A4%A', '%GG', 'bad.unsigned']) {
  const headers={Cookie:'gate_pass='+value};
  const page=await dashboard.fetch(new Request('https://example.invalid/',{headers}),env);
  assert.equal(page.status,302); assert.match(page.headers.get('Location'),/\/gate/);
  const api=await dashboard.fetch(new Request('https://example.invalid/api/admin/users',{headers}),env);
  assert.equal(api.status,403); assert.equal((await api.json()).error,'gate_required');
 }
});

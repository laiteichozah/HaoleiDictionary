import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createTestDb,addAdmin} from './helpers/db.mjs';
import {call,makeEnv,stubNetwork} from './helpers/app.mjs';
import dashboard from '../../dashboard/worker.js';
const hash=s=>createHash('sha256').update(s).digest('hex');
const future=()=>new Date(Date.now()+3600000).toISOString();
const post=(env,path,body,cookie)=>call(env,path,{method:'POST',body,cookie});
test('lower roles cannot manage admin or peer; can manage viewer; admin cannot manage self',async()=>{
 const stop=stubNetwork();try{
 const db=createTestDb(),env=makeEnv(db);
 const a=addAdmin(db),m=addAdmin(db,{role:'manager'}),v=addAdmin(db,{role:'viewer'});
 for(const [method,suffix,body] of [['POST','/password-link',{}],['POST','/ban',{}],['POST','/approve',{role:'viewer'}],['POST','/reject',{}],['POST','/unban',{}],['PUT','/role',{role:'viewer'}],['PUT','',{status:'banned'}],['DELETE','',{reason:'synthetic'}]]){
  const path='/api/admin/users/'+a.userId+suffix;
  assert.equal((await call(env,path,{method,body,cookie:m.cookie})).status,403,path);
 }
 assert.equal((await call(env,'/api/admin/users/'+m.userId+'/role',{method:'PUT',body:{role:'viewer'},cookie:m.cookie})).status,403);
 assert.equal((await post(env,'/api/admin/users',{email:'peer@example.test',role:'manager'},m.cookie)).status,403);
 assert.equal((await post(env,'/api/admin/users/'+v.userId+'/ban',{},m.cookie)).status,200);
 assert.equal((await call(env,'/api/admin/me',{cookie:v.cookie})).status,401);
 assert.equal((await call(env,'/api/admin/users/'+a.userId,{method:'PUT',body:{status:'banned'},cookie:a.cookie})).status,403);
 assert.throws(()=>db.sqlite.prepare('DELETE FROM admin_users WHERE id=?').run(a.userId),/last_approved_admin/);
 }finally{stop();}
});
test('OTP proof required, bound to email, expires, consumed and not minted twice',async()=>{
 const stop=stubNetwork();try{
 const db=createTestDb(),env=makeEnv(db),email='new@example.test';
 db.sqlite.prepare('INSERT INTO registration_otps(email,name,otp_hash,expires_at) VALUES(?,?,?,?)').run(email,'Synthetic',hash('TESTOTP'),future());
 const form={email,username:'newuser',password:'synthetic-password-123',confirm_password:'synthetic-password-123'};
 assert.equal((await post(env,'/api/auth/register',form)).status,400);
 const verified=await post(env,'/api/auth/verify-otp',{email,otp:'TESTOTP'});assert.equal(verified.status,200);
 const proof=verified.json.registration_proof;assert.ok(proof.length>=40);
 const proofStored=db.get('SELECT proof_hash FROM registration_otps WHERE email=?',email);
 assert.equal(proofStored.proof_hash,hash(proof));
 assert.equal((await post(env,'/api/auth/verify-otp',{email,otp:'WRONG'})).status,400);
 assert.equal((await post(env,'/api/auth/register',form)).status,400);
 assert.equal((await post(env,'/api/auth/register',{...form,email:'other@example.test',registration_proof:proof})).status,400);
 const expired='expired@example.test';
 db.sqlite.prepare('INSERT INTO registration_otps(email,name,otp_hash,expires_at,verified_at,proof_hash) VALUES(?,?,?,?,?,?)')
 .run(expired,'Synthetic',hash('TESTOTP'),new Date(Date.now()-3600000).toISOString(),new Date().toISOString(),hash(proof));
 assert.equal((await post(env,'/api/auth/register',{...form,email:expired,registration_proof:proof})).status,400);
 assert.equal((await post(env,'/api/auth/register',{...form,registration_proof:proof})).status,201);
 assert.equal((await post(env,'/api/auth/register',{...form,registration_proof:proof})).status,400);
 const row=db.get('SELECT proof_hash,consumed_at FROM registration_otps WHERE email=?',email);assert.equal(row.proof_hash,null);assert.ok(row.consumed_at);
 }finally{stop();}
});
test('approved lower role reset is one-time and invalidates sibling tokens and sessions',async()=>{
 const stop=stubNetwork();try{
 const db=createTestDb(),env=makeEnv(db),m=addAdmin(db,{role:'manager'}),v=addAdmin(db,{role:'viewer'});
 const p='/api/admin/users/'+v.userId+'/password-link';
 const first=(await post(env,p,{},m.cookie)).json.token,second=(await post(env,p,{},m.cookie)).json.token;
 const resets=await Promise.all([
  post(env,'/api/auth/set-password',{token:first,password:'synthetic-password-456'}),
  post(env,'/api/auth/set-password',{token:first,password:'synthetic-password-456'}),
 ]);
 assert.deepEqual(resets.map(x=>x.status).sort(),[200,400]);
 assert.equal((await call(env,'/api/admin/me',{cookie:v.cookie})).status,401);
 for(const token of [first,second])assert.equal((await post(env,'/api/auth/set-password',{token,password:'synthetic-password-789'})).status,400);
 assert.equal((await post(env,'/api/auth/login',{email:v.email,password:'synthetic-password-456'})).status,200);
 }finally{stop();}
});
test('historical user audit hashes redacted to reviewer and new audits omit them',async()=>{
 const stop=stubNetwork();try{
 const db=createTestDb(),env=makeEnv(db),a=addAdmin(db),v=addAdmin(db,{role:'viewer'}),r=addAdmin(db,{role:'reviewer'});
 db.sqlite.prepare('UPDATE admin_users SET password_hash=? WHERE id=?').run('synthetic-secret-marker',v.userId);
 db.sqlite.prepare('INSERT INTO audit_logs(action,table_name,record_id,performed_by,old_value,new_value) VALUES(?,?,?,?,?,?)').run('update_user','admin_users',v.userId,a.email,JSON.stringify({password_hash:'historic-secret-marker',email:v.email,role:'viewer'}),null);
 assert.equal((await post(env,'/api/admin/users/'+v.userId+'/ban',{},a.cookie)).status,200);
 const logs=await call(env,'/api/admin/audit-logs',{cookie:r.cookie});assert.equal(logs.status,200);
 assert.ok(!logs.text.includes('secret-marker'));assert.ok(!logs.text.includes(v.email));
 const latest=db.get('SELECT old_value FROM audit_logs ORDER BY id DESC LIMIT 1');assert.ok(!latest.old_value.includes('password_hash'));
 }finally{stop();}
});
test('dashboard missing secret or malformed cookie does not reach assets',async()=>{
 const assets={fetch(){throw Error('must not fetch')}};
 assert.equal((await dashboard.fetch(new Request('https://local.test/'),{ASSETS:assets})).status,503);
 assert.equal((await dashboard.fetch(new Request('https://local.test/',{headers:{Cookie:'gate_pass=%ZZ'}}),{ASSETS:assets,TURNSTILE_SECRET:'test'})).status,302);
});

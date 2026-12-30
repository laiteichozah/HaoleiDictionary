// Local-only smoke against an isolated freshly extracted candidate.
// Seed before running Wrangler, then exercise the real local API; verify DB only after server stops.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
const worker = fileURLToPath(new URL('../', import.meta.url));
const hash=s=>createHash('sha256').update(s).digest('hex');
const base='http://127.0.0.1:18787';
const future=()=>new Date(Date.now()+3600000).toISOString();
const identities=['admin','manager','viewer','reviewer'];
const syntheticToken=role=>'fixture-security-session-'+role;
const email=role=>role+'@fixture.example.test';
const localQuery=(sql,expectFailure=false)=>{
 const args=['node_modules/wrangler/bin/wrangler.js','d1','execute','haolei-local-example','--local','--persist-to','.local-d1','--json','--command',sql];
 const r=spawnSync(process.execPath,args,{cwd:worker,encoding:'utf8',env:{...process.env,WRANGLER_SEND_METRICS:'false'}});
 if(expectFailure){assert.notEqual(r.status,0);assert.match(r.stderr+r.stdout,/last_approved_admin/);return;}
 assert.equal(r.status,0,r.stderr);return JSON.parse(r.stdout);
};
const mode=process.argv[2];
if(mode==='seed'){
 const users=identities.map((role,i)=>"INSERT INTO admin_users(id,email,role,status,username,display_name) VALUES("+(100+i)+",'"+email(role)+"','"+role+"','approved','fixture-"+role+"','Synthetic "+role+"')");
 const sessions=identities.map((role,i)=>"INSERT INTO admin_sessions(token_hash,user_id,expires_at,user_agent) VALUES('"+hash(syntheticToken(role))+"',"+(100+i)+",'"+future()+"','synthetic test')");
 const otp="INSERT INTO registration_otps(email,name,otp_hash,expires_at) VALUES('new@fixture.example.test','Synthetic', '"+hash('TESTOTP')+"','"+future()+"')";
 localQuery([...users,...sessions,otp].join(';')+';');
 localQuery("DELETE FROM admin_users WHERE id=100",true);
 console.log('Local D1 seeded; last-admin trigger rejected deletion.');
}else if(mode==='test'){
 const call=async(path,method='GET',body,role)=>{
  const headers={}; if(body!==undefined)headers['Content-Type']='application/json';if(role)headers.Cookie='admin_session='+syntheticToken(role);
  const res=await fetch(base+path,{method,headers,body:body===undefined?undefined:JSON.stringify(body),redirect:'manual'});
  const text=await res.text();let json;try{json=JSON.parse(text)}catch{};return {status:res.status,json,text};
 };
 const post=(path,body,role)=>call(path,'POST',body,role);
 const eq=(r,n,label)=>{assert.equal(r.status,n,label+': '+r.status);};
 eq(await post('/api/admin/users/100/ban',{},'manager'),403,'manager cannot manage admin');
 eq(await post('/api/admin/users/101/password-link',{},'manager'),403,'manager cannot manage peer');
 eq(await call('/api/admin/users/100','PUT',{status:'banned'},'admin'),403,'self status denied');
 const form={email:'new@fixture.example.test',username:'fixture-newuser',password:'synthetic-password-123',confirm_password:'synthetic-password-123'};
 eq(await post('/api/auth/register',form),400,'registration requires proof');
 const v=await post('/api/auth/verify-otp',{email:form.email,otp:'TESTOTP'});eq(v,200,'OTP verify');assert.ok(v.json.registration_proof.length>=40);
 const proof=v.json.registration_proof;
 eq(await post('/api/auth/register',{...form,email:'other@fixture.example.test',registration_proof:proof}),400,'proof bound to email');
 const registers=await Promise.all([post('/api/auth/register',{...form,registration_proof:proof}),post('/api/auth/register',{...form,registration_proof:proof})]);assert.deepEqual(registers.map(x=>x.status).sort(),[201,400]);
 const path='/api/admin/users/102/password-link';const a=await post(path,{},'manager'),b=await post(path,{},'manager');eq(a,200,'first reset link');eq(b,200,'second reset link');
 const first=a.json.token,second=b.json.token;
 const resets=await Promise.all([post('/api/auth/set-password',{token:first,password:'synthetic-password-456'}),post('/api/auth/set-password',{token:first,password:'synthetic-password-456'})]);assert.deepEqual(resets.map(x=>x.status).sort(),[200,400]);
 eq(await call('/api/admin/me','GET',undefined,'viewer'),401,'old session revoked');
 eq(await post('/api/auth/set-password',{token:second,password:'synthetic-password-789'}),400,'sibling reset revoked');
 eq(await post('/api/auth/login',{email:email('viewer'),password:'synthetic-password-456'}),200,'new password login');
 const logs=await call('/api/admin/audit-logs','GET',undefined,'reviewer');eq(logs,200,'audit access');assert.ok(!logs.text.includes('password_hash'));
 console.log('Actual loopback auth flows passed: hierarchy, OTP proof race, reset race, session and sibling-token revocation, password login, audit allowlist.');
}else if(mode==='verify'){
 const r=localQuery("SELECT (SELECT COUNT(*) FROM admin_users WHERE id=100 AND role='admin' AND status='approved') AS admin_preserved,(SELECT COUNT(*) FROM registration_otps WHERE email='new@fixture.example.test' AND consumed_at IS NOT NULL AND proof_hash IS NULL) AS registration_consumed,(SELECT COUNT(*) FROM admin_password_tokens WHERE user_id=102 AND used_at IS NULL) AS reset_tokens_remaining");
 const row=r[0].results[0];assert.equal(row.admin_preserved,1);assert.equal(row.registration_consumed,1);assert.equal(row.reset_tokens_remaining,0);console.log('Local D1 post-check passed: admin preserved, OTP proof destroyed, reset tokens consumed.');
}else throw Error('Use seed, test or verify in a fresh local review copy only');

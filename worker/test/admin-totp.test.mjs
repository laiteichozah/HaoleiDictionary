import test from 'node:test';
import assert from 'node:assert/strict';
import {createTestDb,addAdmin} from './helpers/db.mjs';
import {call,makeEnv,stubNetwork} from './helpers/app.mjs';
import * as cryptoMfa from '../src/totp.mjs';
import dashboard from '../../dashboard/worker.js';
const password='test-only-password-012';
const key=Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64');
const base='/api/admin/me/mfa';
const post=(env,path,body,cookie)=>call(env,path,{method:'POST',body,cookie});
const login=(env,email)=>post(env,'/api/auth/login',{email,password});
const cookie=r=>r.headers.get('Set-Cookie')?.split(';')[0];
const decodeBase32=s=>{
 let acc=0,bits=0,out=[];
 for(const c of s){acc=(acc<<5)|'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c);bits+=5;if(bits>=8){bits-=8;out.push((acc>>>bits)&255);}}
 return new Uint8Array(out);
};
async function fixture(){
 const db=createTestDb(),env=makeEnv(db,{ADMIN_MFA_ENCRYPTION_KEY:key});
 const a=addAdmin(db),v=addAdmin(db,{role:'viewer'});
 const link=await post(env,'/api/admin/users/'+v.userId+'/password-link',{},a.cookie);
 assert.equal(link.status,200);
 assert.equal((await post(env,'/api/auth/set-password',{token:link.json.token,password})).status,200);
 const session=await login(env,v.email);assert.equal(session.status,200);assert.ok(cookie(session));
 return {db,env,a,v,current:cookie(session)};
}
async function enroll(f){
 const setup=await post(f.env,base+'/setup',{password},f.current);assert.equal(setup.status,200);
 const secret=decodeBase32(setup.json.manual_key),step=Math.floor(Date.now()/30000);
 const code=await cryptoMfa.totp(secret,step-1);
 const enabled=await post(f.env,base+'/enable',{password,setup:setup.json.setup,code},f.current);
 assert.equal(enabled.status,200,enabled.text);
 return {secret,step,codes:enabled.json.recovery_codes,setup:setup.json.setup};
}
test('RFC 6238 SHA1 vector and AES-GCM associated data',async()=>{
 const secret=new TextEncoder().encode('12345678901234567890');
 for(const [time,expected] of [[59,'94287082'],[1111111109,'07081804'],[1111111111,'14050471'],[1234567890,'89005924'],[2000000000,'69279037'],[20000000000,'65353130']])
 assert.equal(await cryptoMfa.totp(secret,Math.floor(time/30),8),expected);
 const env={ADMIN_MFA_ENCRYPTION_KEY:key},cipher=await cryptoMfa.encryptSecret(env,1,secret);
 assert.deepEqual(await cryptoMfa.decryptSecret(env,1,cipher),secret);
 await assert.rejects(()=>cryptoMfa.decryptSecret(env,2,cipher));
 assert.ok(!cipher.includes(cryptoMfa.base32(secret)));
});
test('enrollment requires password, valid code, same account setup, encrypted secret and hashed recovery',async()=>{
 const stop=stubNetwork();try{
 const f=await fixture(),other=await login(f.env,f.v.email);assert.ok(cookie(other));
 assert.equal((await post(f.env,base+'/setup',{password:'wrong'},f.current)).status,400);
 const pending=await post(f.env,base+'/setup',{password},f.current);assert.equal(pending.status,200);
 assert.equal((await post(f.env,base+'/enable',{password,setup:pending.json.setup,code:'wrong'},f.current)).status,400);
 assert.equal((await post(f.env,base+'/enable',{password,setup:pending.json.setup,code:'123456'},f.a.cookie)).status,400);
 await f.db.prepare('UPDATE admin_mfa_pending SET expires_at=?1 WHERE user_id=?2').bind('2000-01-01T00:00:00.000Z',f.v.userId).run();
 assert.equal((await post(f.env,base+'/enable',{password,setup:pending.json.setup,code:'123456'},f.current)).status,400);
 const e=await enroll(f);assert.equal(e.codes.length,10);
 assert.equal((await call(f.env,'/api/admin/me',{cookie:cookie(other)})).status,401);
 const row=f.db.get('SELECT secret_cipher,last_step FROM admin_mfa WHERE user_id=?',f.v.userId);
 assert.equal(row.last_step,e.step-1);assert.deepEqual(await cryptoMfa.decryptSecret(f.env,f.v.userId,row.secret_cipher),e.secret);
 const recovery=f.db.rows('SELECT code_hash FROM admin_mfa_recovery WHERE user_id=?',f.v.userId);
 const firstHash=await cryptoMfa.recoveryHash(e.codes[0]);
 assert.ok(recovery.some(r=>r.code_hash===firstHash));
 assert.ok(recovery.every(r=>/^[a-f0-9]{64}$/.test(r.code_hash)));
 assert.equal((await call(f.env,base,{cookie:f.current})).json.recovery_codes_remaining,10);
 }finally{stop();}
});
test('login requires one-use fresh challenge, TOTP replay denied, recovery consumes once and revokes others',async()=>{
 const stop=stubNetwork();try{
 const f=await fixture(),e=await enroll(f);
 const first=await login(f.env,f.v.email);assert.ok(first.json.mfa_required);assert.equal(cookie(first),undefined);
 assert.equal(f.db.get('SELECT challenge_hash FROM admin_mfa_challenges WHERE user_id=?',f.v.userId).challenge_hash,await cryptoMfa.sha(first.json.challenge));
 assert.equal((await post(f.env,'/api/auth/mfa',{challenge:first.json.challenge,code:'not-code'})).status,400);
 const code=await cryptoMfa.totp(e.secret,e.step);
 const completed=await post(f.env,'/api/auth/mfa',{challenge:first.json.challenge,code});assert.equal(completed.status,200);assert.ok(cookie(completed));
 assert.equal((await post(f.env,'/api/auth/mfa',{challenge:first.json.challenge,code})).status,400);
 const second=await login(f.env,f.v.email);
 assert.equal((await post(f.env,'/api/auth/mfa',{challenge:second.json.challenge,code})).status,400);
 const recovered=await post(f.env,'/api/auth/mfa',{challenge:second.json.challenge,code:e.codes[0]});assert.equal(recovered.status,200);
 assert.equal((await call(f.env,'/api/admin/me',{cookie:cookie(completed)})).status,401);
 const third=await login(f.env,f.v.email);
 assert.equal((await post(f.env,'/api/auth/mfa',{challenge:third.json.challenge,code:e.codes[0]})).status,400);
 assert.equal((await call(f.env,base,{cookie:cookie(recovered)})).json.recovery_codes_remaining,9);
 }finally{stop();}
});
test('reset invalidates outstanding challenge but preserves MFA; no key fails closed only enrolled users',async()=>{
 const stop=stubNetwork();try{
 const f=await fixture();
 const old=await login({...f.env,ADMIN_MFA_ENCRYPTION_KEY:undefined},f.v.email);assert.equal(old.status,200);assert.ok(cookie(old));
 const e=await enroll(f);
 const challenge=await login(f.env,f.v.email);assert.ok(challenge.json.mfa_required);
 const link=await post(f.env,'/api/admin/users/'+f.v.userId+'/password-link',{},f.a.cookie);
 assert.equal((await post(f.env,'/api/auth/set-password',{token:link.json.token,password})).status,200);
 assert.equal((await post(f.env,'/api/auth/mfa',{challenge:challenge.json.challenge,code:e.codes[0]})).status,400);
 assert.ok((await login(f.env,f.v.email)).json.mfa_required);
 assert.equal((await login({...f.env,ADMIN_MFA_ENCRYPTION_KEY:undefined},f.v.email)).status,503);
 assert.equal((await call(f.env,'/api/admin/me',{cookie:f.current})).status,401);
 }finally{stop();}
});
test('recovery regeneration and disable require reauthentication and factor; cannot change another account',async()=>{
 const stop=stubNetwork();try{
 const f=await fixture(),e=await enroll(f);
 assert.equal((await post(f.env,base+'/disable',{password:'wrong',code:e.codes[0]},f.current)).status,400);
 const regen=await post(f.env,base+'/recovery',{password,code:e.codes[0]},f.current);assert.equal(regen.status,200);
 assert.equal((await post(f.env,base+'/disable',{password,code:e.codes[1]},f.current)).status,400);
 assert.equal((await post(f.env,'/api/admin/users/'+f.v.userId+'/mfa/disable',{password,code:regen.json.recovery_codes[0]},f.a.cookie)).status,404);
 assert.equal((await post(f.env,base+'/disable',{password,code:regen.json.recovery_codes[0]},f.current)).status,200);
 assert.equal((await call(f.env,base,{cookie:f.current})).json.enabled,false);
 assert.ok(cookie(await login(f.env,f.v.email)));
 }finally{stop();}
});

test('concurrent challenge consumes one recovery code once; expired challenge and account cap fail closed',async()=>{
 const stop=stubNetwork();try{
 const f=await fixture(),e=await enroll(f),start=await login(f.env,f.v.email);
 const outcomes=await Promise.all([post(f.env,'/api/auth/mfa',{challenge:start.json.challenge,code:e.codes[0]}),post(f.env,'/api/auth/mfa',{challenge:start.json.challenge,code:e.codes[0]})]);
 assert.deepEqual(outcomes.map(x=>x.status).sort(),[200,400]);
 assert.equal(outcomes.filter(x=>cookie(x)).length,1);
 const expired=await login(f.env,f.v.email);
 f.db.run('UPDATE admin_mfa_challenges SET expires_at=? WHERE user_id=?','2000-01-01T00:00:00.000Z',f.v.userId);
 assert.equal((await post(f.env,'/api/auth/mfa',{challenge:expired.json.challenge,code:e.codes[1]})).status,400);
 const attempts=await login(f.env,f.v.email);
 for(let i=0;i<5;i++)assert.equal((await post(f.env,'/api/auth/mfa',{challenge:attempts.json.challenge,code:'wrong'})).status,400);
 assert.equal((await post(f.env,'/api/auth/mfa',{challenge:attempts.json.challenge,code:e.codes[1]})).status,400);
 const fresh=await login(f.env,f.v.email);
 f.db.run('UPDATE admin_mfa_limits SET count=10 WHERE user_id=?',f.v.userId);
 assert.equal((await post(f.env,'/api/auth/mfa',{challenge:fresh.json.challenge,code:e.codes[1]})).status,429);
 }finally{stop();}
});
test('dashboard rejects cross-origin MFA writes before forwarding',async()=>{
 const orig=globalThis.fetch;try{
 globalThis.fetch=async()=>new Response(JSON.stringify({success:true}),{status:200});
 const secret='synthetic-gate-secret';
 const gate=await dashboard.fetch(new Request('https://local.test/api/gate-verify',{method:'POST',body:JSON.stringify({token:'dummy'})}),{TURNSTILE_SECRET:secret});
 const c=gate.headers.get('Set-Cookie').split(';')[0];
 for(const path of [base+'/setup','/api/auth/mfa']){
  const res=await dashboard.fetch(new Request('https://local.test'+path,{method:'POST',body:'{}',headers:{Cookie:c,Origin:'https://other.test'}}),{TURNSTILE_SECRET:secret,API:{fetch(){throw Error('must not proxy')}}});
  assert.equal(res.status,403);
 }
 }finally{globalThis.fetch=orig;}
});

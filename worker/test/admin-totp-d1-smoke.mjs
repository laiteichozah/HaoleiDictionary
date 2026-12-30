// Local-only Authenticator smoke; run after 091 and 092 synthetic fixture tests.
// Never logs or exports test setup material, recovery codes, challenges, keys, or passwords.
import assert from 'node:assert/strict';
import {createHash,createHmac} from 'node:crypto';
import {totp} from '../src/totp.mjs';
const api='http://127.0.0.1:18787',dash='http://127.0.0.1:18789';
const base='/api/admin/me/mfa',password='synthetic-password-456',email='viewer@fixture.example.test';
const expire=String(Date.now()+600000);
const gate='gate_pass='+expire+'.'+createHmac('sha256',createHash('sha256').update('synthetic-local-gate-only:gate-cookie-v1').digest()).update(expire).digest('hex');
function decodeBase32(s){let acc=0,bits=0,out=[];for(const c of s){acc=(acc<<5)|'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c);bits+=5;if(bits>=8){bits-=8;out.push((acc>>>bits)&255);}}return new Uint8Array(out);}
const request=async(host,path,method='GET',cookie='',body,more={})=>{
 const headers={...more};if(cookie)headers.Cookie=cookie;if(body!==undefined)headers['Content-Type']='application/json';
 const r=await fetch(host+path,{method,headers,body:body===undefined?undefined:JSON.stringify(body),redirect:'manual'});
 const text=await r.text();let json;try{json=JSON.parse(text)}catch{};return {status:r.status,json,text,headers:r.headers};
};
const post=(path,body,cookie=gate,origin=dash)=>request(dash,path,'POST',cookie,body,{Origin:origin});
const login=()=>post('/api/auth/login',{email,password});
const session=r=>r.headers.get('Set-Cookie')?.split(';')[0];
if(process.argv[2]==='missing'){
 const r=await request(api,'/api/auth/login','POST','',{email,password});assert.equal(r.status,503);assert.ok(!session(r));
 console.log('Actual no-key login fails closed for enrolled synthetic account.');
}else {
 const first=await login();assert.equal(first.status,200);assert.ok(session(first));const cookie=gate+'; '+session(first);
 const home=await request(dash,'/','GET',cookie);assert.equal(home.status,200);assert.match(home.text,/Authenticator \(2FA\)/);
 assert.equal((await post(base+'/setup',{password},cookie,'https://other.example.test')).status,403);
 assert.equal((await post(base+'/setup',{password:'bad'},cookie)).status,400);
 const setup=await post(base+'/setup',{password},cookie);assert.equal(setup.status,200);
 const secret=decodeBase32(setup.json.manual_key),step=Math.floor(Date.now()/30000);
 const enabled=await post(base+'/enable',{password,setup:setup.json.setup,code:await totp(secret,step-1)},cookie);
 assert.equal(enabled.status,200);const recovery=enabled.json.recovery_codes;assert.equal(recovery.length,10);
 const challenge=await login();assert.equal(challenge.status,200);assert.ok(challenge.json.mfa_required);assert.ok(!session(challenge));
 const code=await totp(secret,step);
 const verified=await post('/api/auth/mfa',{challenge:challenge.json.challenge,code});assert.equal(verified.status,200);assert.ok(session(verified));
 assert.equal((await post('/api/auth/mfa',{challenge:challenge.json.challenge,code})).status,400);
 const second=await login();assert.ok(second.json.mfa_required);
 assert.equal((await post('/api/auth/mfa',{challenge:second.json.challenge,code})).status,400);
 const recovered=await Promise.all([post('/api/auth/mfa',{challenge:second.json.challenge,code:recovery[0]}),post('/api/auth/mfa',{challenge:second.json.challenge,code:recovery[0]})]);
 assert.deepEqual(recovered.map(x=>x.status).sort(),[200,400]);const winner=recovered.find(x=>x.status===200);
 assert.equal((await request(api,'/api/admin/me','GET',session(verified))).status,401);
 const info=await request(dash,base,'GET',gate+'; '+session(winner));assert.equal(info.status,200);assert.equal(info.json.recovery_codes_remaining,9);
 const third=await login();assert.ok(third.json.mfa_required);
 assert.equal((await post('/api/auth/mfa',{challenge:third.json.challenge,code:recovery[0]})).status,400);
 const limited=await login();assert.ok(limited.json.mfa_required);for(let i=0;i<5;i++){const r=await post('/api/auth/mfa',{challenge:limited.json.challenge,code:'wrong'});assert.ok([400,429].includes(r.status));}
 const r=await post('/api/auth/mfa',{challenge:limited.json.challenge,code:recovery[1]});assert.ok([400,429].includes(r.status));
 console.log('Actual loopback MFA UI/API passed: password-required manual enrollment, cross-origin denied, password challenge without cookie, real TOTP, replay denied, concurrent recovery consumed once, prior session revoked, 9 recovery codes remaining, bounded challenge attempts.');
}

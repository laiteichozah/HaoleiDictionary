// Local-only smoke: run after admin-security-d1-smoke.mjs test in the same freshly seeded fixture.
// The dashboard must run on loopback with --var TURNSTILE_SECRET:synthetic-local-gate-only.
import assert from 'node:assert/strict';
import {createHash,createHmac} from 'node:crypto';
const api='http://127.0.0.1:18787',dash='http://127.0.0.1:18789';
const route='/api/admin/me/sessions';
const expire=String(Date.now()+600000);
const secret='synthetic-local-gate-only';
const gate='gate_pass='+expire+'.'+createHmac('sha256',createHash('sha256').update(secret+':gate-cookie-v1').digest()).update(expire).digest('hex');
const request=async(base,path,method='GET',cookie='',body,more={})=>{
 const headers={...more};if(cookie)headers.Cookie=cookie;if(body!==undefined)headers['Content-Type']='application/json';
 const r=await fetch(base+path,{method,headers,body:body===undefined?undefined:JSON.stringify(body),redirect:'manual'});
 const text=await r.text();let json;try{json=JSON.parse(text)}catch{};return {status:r.status,json,text,headers:r.headers};
};
const login=async(ua)=>{
 const r=await request(dash,'/api/auth/login','POST',gate,{email:'viewer@fixture.example.test',password:'synthetic-password-456'},{'User-Agent':ua,'X-Country':'ZZ','X-City':'SyntheticCity'});
 assert.equal(r.status,200); const value=r.headers.get('Set-Cookie');assert.match(value,/admin_session=/);return value.split(';')[0];
};
const cookie1=await login('Mozilla/5.0 (Windows NT 10.0) Edg/123.0');
const cookie2=await login('Mozilla/5.0 (iPhone) CriOS/123.0');
const both=gate+'; '+cookie1;
const home=await request(dash,'/','GET',both);assert.equal(home.status,200);assert.match(home.text,/Active Devices/);
const list=await request(dash,route,'GET',both);assert.equal(list.status,200);assert.ok(list.json.results.length>=2);assert.equal(list.json.results[0].current,true);assert.equal(list.json.results[0].device,'Computer');assert.equal(list.json.results[0].browser,'Edge');
assert.ok(list.json.results.some(x=>x.device==='Phone'&&x.browser==='Chrome'));
assert.ok(list.json.results.every(x=>/^[a-f0-9]{32}$/.test(x.id)&&x.country!=='ZZ'));
for(const forbidden of ['token_hash','admin_session','Mozilla','SyntheticCity','fixture-security-session'])assert.ok(!list.text.includes(forbidden));
const admin=await request(api,route,'GET','admin_session=fixture-security-session-admin');assert.equal(admin.status,200);
const otherId=admin.json.results[0].id;
const denied=await request(dash,route+'/'+otherId,'DELETE',both,undefined,{Origin:dash});assert.equal(denied.status,404);
assert.equal((await request(dash,route+'/others','DELETE',both,undefined,{Origin:'https://other.example.test'})).status,403);
const other=await request(dash,route+'/others','DELETE',both,undefined,{Origin:dash});assert.equal(other.status,200);assert.ok(other.json.revoked>=1);
assert.equal((await request(api,route,'GET',cookie2)).status,401);
assert.equal((await request(api,route,'GET','admin_session=fixture-security-session-admin')).status,200);
const kept=await request(dash,route,'GET',both);assert.equal(kept.json.results.length,1);
const signOut=await request(dash,route+'/'+kept.json.results[0].id,'DELETE',both,undefined,{Origin:dash});assert.equal(signOut.status,200);assert.equal(signOut.json.current,true);assert.match(signOut.headers.get('Set-Cookie'),/Max-Age=0/);
assert.equal((await request(api,route,'GET',cookie1)).status,401);
console.log('Actual loopback dashboard UI and device API passed: current session, device/browser labels, opaque IDs, no spoofed country or raw metadata, cross-account/cross-origin denial, logout others and current logout.');

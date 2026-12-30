import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createTestDb,addAdmin} from './helpers/db.mjs';
import {call,makeEnv,stubNetwork} from './helpers/app.mjs';
import worker from '../src/worker.js';
import dashboard from '../../dashboard/worker.js';
const route='/api/admin/me/sessions';
const digest=s=>createHash('sha256').update(s).digest('hex');
function session(db,user,token,age=0){
 db.sqlite.prepare('INSERT INTO admin_sessions(token_hash,user_id,expires_at, user_agent) VALUES (?,?,?,?)')
 .run(digest(token),user.userId,new Date(Date.now()+3600000-age).toISOString(),'Mozilla/5.0 (iPhone) CriOS/1.0');
 return 'admin_session='+token;
}
test('lists only own sessions with opaque IDs and safe labels, current marked and expired omitted',async()=>{
 const db=createTestDb(),env=makeEnv(db),a=addAdmin(db),v=addAdmin(db,{role:'viewer'});
 session(db,a,'synthetic-older-cookie');session(db,a,'synthetic-expired-cookie',7200000);
 const list=await call(env,route,{cookie:a.cookie});
 assert.equal(list.status,200);assert.equal(list.json.results.length,2);assert.equal(list.json.results[0].current,true);
 assert.ok(list.json.results.every(x=>/^[a-f0-9]{32}$/.test(x.id)));
 assert.equal(list.json.results[1].device,'Phone');assert.equal(list.json.results[1].browser,'Chrome');assert.equal(list.json.results[1].country,null);
 assert.ok(!list.text.includes('synthetic-older-cookie'));assert.ok(!list.text.includes('token_hash'));assert.ok(!list.text.includes('Mozilla'));assert.ok(!list.text.includes(v.email));
 const other=(await call(env,route,{cookie:v.cookie})).json.results[0];
 assert.equal((await call(env,route+'/'+other.id,{method:'DELETE',cookie:a.cookie})).status,404);
 assert.equal((await call(env,route+'/INVALID',{method:'DELETE',cookie:a.cookie})).status,404);
 assert.equal((await call(env,route)).status,401);
});
test('logout others keeps current and other accounts; current logout clears cookie',async()=>{
 const db=createTestDb(),env=makeEnv(db),a=addAdmin(db),v=addAdmin(db,{role:'viewer'});
 const s=session(db,a,'synthetic-other-cookie');
 const list=(await call(env,route,{cookie:a.cookie})).json.results;
 const other=list.find(x=>!x.current),current=list.find(x=>x.current);
 assert.equal((await call(env,route+'/'+other.id,{method:'DELETE',cookie:a.cookie})).status,200);
 assert.equal((await call(env,route,{cookie:s})).status,401);
 const s2=session(db,a,'synthetic-2nd-cookie');
 const others=await call(env,route+'/others',{method:'DELETE',cookie:a.cookie});
 assert.equal(others.status,200);assert.equal(others.json.revoked,1);
 assert.equal((await call(env,route,{cookie:s2})).status,401);
 assert.equal((await call(env,route,{cookie:v.cookie})).status,200);
 const logout=await call(env,route+'/'+current.id,{method:'DELETE',cookie:a.cookie});
 assert.equal(logout.status,200);assert.equal(logout.json.current,true);
 assert.ok(logout.headers.get('Set-Cookie').includes('Max-Age=0'));
 assert.equal((await call(env,route,{cookie:a.cookie})).status,401);
});
test('new login stores only derived labels and trusted country, not raw UA, city or supplied headers',async()=>{
 const stop=stubNetwork();try{
 const db=createTestDb(),env=makeEnv(db),a=addAdmin(db),v=addAdmin(db,{role:'viewer'});
 const link=await call(env,'/api/admin/users/'+v.userId+'/password-link',{method:'POST',body:{},cookie:a.cookie});
 assert.equal(link.status,200);
 assert.equal((await call(env,'/api/auth/set-password',{method:'POST',body:{token:link.json.token,password:'synthetic-password-123'}})).status,200);
 const req=new Request('https://api.test/api/auth/login',{method:'POST',headers:{'Content-Type':'application/json','User-Agent':'Mozilla Windows Edg/123','X-Country':'FR'},body:JSON.stringify({email:v.email,password:'synthetic-password-123'})});
 Object.defineProperty(req,'cf',{value:{country:'MM',city:'SyntheticCity',latitude:'0',longitude:'0'}});
 const login=await worker.fetch(req,env,{waitUntil(){}});
 assert.equal(login.status,200);
 const row=db.get('SELECT user_agent,device_label,browser_label,country_code FROM admin_sessions WHERE user_id=?',v.userId);
 assert.equal(row.user_agent,null);assert.equal(row.device_label,'Computer');assert.equal(row.browser_label,'Edge');assert.equal(row.country_code,'MM');
 const cookie=login.headers.get('Set-Cookie').split(';')[0];
 const list=await call(env,route,{cookie});assert.equal(list.json.results[0].country,'MM');assert.ok(!list.text.includes('SyntheticCity'));assert.ok(!list.text.includes('FR'));
 }finally{stop();}
});
test('dashboard origin guard prevents cross-origin device revocation before proxy',async()=>{
 const original=globalThis.fetch;try{
 globalThis.fetch=async()=>new Response(JSON.stringify({success:true}),{status:200});
 const secret='synthetic-gate-secret';
 const gate=await dashboard.fetch(new Request('https://local.test/api/gate-verify',{method:'POST',body:JSON.stringify({token:'synthetic'})}),{TURNSTILE_SECRET:secret});
 const cookie=gate.headers.get('Set-Cookie').split(';')[0];
 const res=await dashboard.fetch(new Request('https://local.test'+route+'/others',{method:'DELETE',headers:{Cookie:cookie,Origin:'https://other.test'}}),{TURNSTILE_SECRET:secret,API:{fetch(){throw Error('must not proxy')}}});
 assert.equal(res.status,403);
 }finally{globalThis.fetch=original;}
});

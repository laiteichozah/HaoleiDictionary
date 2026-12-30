/** RFC 4226 dynamic truncation and RFC 6238 TOTP; Web Crypto only.
 * References: https://www.rfc-editor.org/rfc/rfc4226.html
 * https://www.rfc-editor.org/rfc/rfc6238.html
 * Original implementation, no bundled library, no external service.
 */
const enc=new TextEncoder();
const alphabet='ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const bytes=n=>crypto.getRandomValues(new Uint8Array(n));
const b64=a=>btoa(String.fromCharCode(...a));
const unb64=s=>Uint8Array.from(atob(s),c=>c.charCodeAt(0));
export const hex=a=>Array.from(a,b=>b.toString(16).padStart(2,'0')).join('');
export const randomToken=()=>hex(bytes(32));
export const sha=async s=>hex(new Uint8Array(await crypto.subtle.digest('SHA-256',enc.encode(s))));
export function base32(a) {
 let n=0,bits=0,out='';
 for(const b of a){n=(n<<8)|b;bits+=8;while(bits>=5){bits-=5;out+=alphabet[(n>>>bits)&31];}}
 if(bits)out+=alphabet[(n<<(5-bits))&31];
 return out;
}
export const makeSecret=()=>bytes(20);
async function key(env){
 try {
  if(typeof env.ADMIN_MFA_ENCRYPTION_KEY!=='string')return null;
  const raw=unb64(env.ADMIN_MFA_ENCRYPTION_KEY);
  if(raw.length!==32)return null;
  return await crypto.subtle.importKey('raw',raw,'AES-GCM',false,['encrypt','decrypt']);
 }catch{return null;}
}
export async function configured(env){return !!await key(env);}
export async function encryptSecret(env,id,secret){
 const k=await key(env);if(!k)throw Error('MFA unavailable');
 const iv=bytes(12);
 const ciphertext=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:enc.encode('haolei-totp-v1:'+id)},k,secret);
 return b64(iv)+'.'+b64(new Uint8Array(ciphertext));
}
export async function decryptSecret(env,id,cipher){
 const k=await key(env);if(!k)throw Error('MFA unavailable');
 const [iv,c]=cipher.split('.');
 return new Uint8Array(await crypto.subtle.decrypt({name:'AES-GCM',iv:unb64(iv),additionalData:enc.encode('haolei-totp-v1:'+id)},k,unb64(c)));
}
export async function totp(secret,step,digits=6){
 const msg=new ArrayBuffer(8);new DataView(msg).setBigUint64(0,BigInt(step),false);
 const k=await crypto.subtle.importKey('raw',secret,{name:'HMAC',hash:'SHA-1'},false,['sign']);
 const mac=new Uint8Array(await crypto.subtle.sign('HMAC',k,msg));
 const off=mac[mac.length-1]&15;
 const n=((mac[off]&127)<<24)|(mac[off+1]<<16)|(mac[off+2]<<8)|mac[off+3];
 return String(n%10**digits).padStart(digits,'0');
}
function equal(a,b){
 if(a.length!==b.length)return false;
 let diff=0;for(let i=0;i<a.length;i++)diff|=a.charCodeAt(i)^b.charCodeAt(i);return diff===0;
}
export async function acceptedStep(secret,code,now=Date.now()){
 if(!/^\d{6}$/.test(code))return null;
 const current=Math.floor(now/30000);let found=null;
 // Compute every candidate; never stop early on a matching code.
 for(const step of [current-1,current,current+1])if(step>=0 && equal(await totp(secret,step),code))found=step;
 return found;
}
export function recoveryCodes(){
 return Array.from({length:10},()=>hex(bytes(16)).match(/.{1,8}/g).join('-'));
}
const normalized=s=>String(s||'').trim().toLowerCase().replace(/-/g,'');
export async function recoveryHash(code){
 const n=normalized(code);return /^[a-f0-9]{32}$/.test(n)?sha(n):null;
}
export async function consumeFactor(db,env,row,code){
 if(!await configured(env))return null;
 const input=String(code||'').trim();
 if(/^\d{6}$/.test(input)){
  let step;try{step=await acceptedStep(await decryptSecret(env,row.user_id,row.secret_cipher),input);}catch{return null;}
  if(step===null)return null;
  const result=await db.prepare('UPDATE admin_mfa SET last_step=?1 WHERE user_id=?2 AND version=?3 AND last_step<?1')
    .bind(step,row.user_id,row.version).run();
  return result.meta.changes?'totp':null;
 }
 const h=await recoveryHash(input);if(!h)return null;
 const result=await db.prepare(`DELETE FROM admin_mfa_recovery WHERE user_id=?1 AND code_hash=?2
   AND EXISTS(SELECT 1 FROM admin_mfa WHERE user_id=?1 AND version=?3)`).bind(row.user_id,h,row.version).run();
 return result.meta.changes?'recovery':null;
}

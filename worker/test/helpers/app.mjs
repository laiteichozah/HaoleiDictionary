// Drives the real worker.js `fetch` handler in-process.
import worker from '../../src/worker.js';

export function makeEnv(db, extra = {}) {
  // LOG_REQUESTS=0 silences the per-request access log (tests that check the log re-enable it).
  return { DB: db, TURNSTILE_SECRET: 'test-turnstile-secret', RATE_LIMIT_SALT: 'test-rate-limit-salt', LOG_REQUESTS: '0', ...extra };
}

/**
 * @param {object} env
 * @param {string} pathAndQuery  e.g. '/api/search?q=wat'
 * @param {{method?:string, body?:any, cookie?:string, headers?:Record<string,string>, ip?:string}} [init]
 */
export async function call(env, pathAndQuery, init = {}) {
  const headers = new Headers(init.headers || {});
  if (init.cookie) headers.set('Cookie', init.cookie);
  if (init.ip) headers.set('CF-Connecting-IP', init.ip);
  let body;
  if (init.body !== undefined) {
    body = (typeof init.body === 'string' || init.body instanceof Uint8Array) ? init.body : JSON.stringify(init.body);   // bytes (an image upload) go as they are
    if (!headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  }
  const pending = [];
  const ctx = { waitUntil: (p) => { pending.push(Promise.resolve(p).catch(() => {})); }, passThroughOnException() {} };
  const res = await worker.fetch(new Request(`https://api.test${pathAndQuery}`, { method: init.method || 'GET', headers, body }), env, ctx);
  await Promise.all(pending);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: res.status, headers: res.headers, text, json };
}

/** Like call(), but the body is returned as bytes (for the gzip snapshot file). */
export async function callRaw(env, pathAndQuery, init = {}) {
  const headers = new Headers(init.headers || {});
  const pending = [];
  const ctx = { waitUntil: (p) => { pending.push(Promise.resolve(p).catch(() => {})); }, passThroughOnException() {} };
  const res = await worker.fetch(new Request(`https://api.test${pathAndQuery}`, { method: init.method || 'GET', headers }), env, ctx);
  await Promise.all(pending);
  return { status: res.status, headers: res.headers, bytes: new Uint8Array(await res.arrayBuffer()) };
}

/** Replace global fetch so Turnstile / Resend never touch the network. Returns restore(). */
export function stubNetwork() {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    calls.push(u);
    if (u.includes('challenges.cloudflare.com')) return new Response(JSON.stringify({ success: true }), { status: 200 });
    if (u.includes('api.resend.com')) return new Response(JSON.stringify({ id: 'stub' }), { status: 200 });
    throw new Error(`Unexpected network call in test: ${u}`);
  };
  const restore = () => { globalThis.fetch = original; };
  restore.calls = calls;
  return restore;
}

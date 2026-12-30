// Keeps the answer to a public read for a while in the data centre's own cache (the Workers Cache API), so the same question is
// not asked of D1 again and again. NOTHING is cached by Cloudflare on its own for a Worker or Pages Function: a response is stored
// only because this code puts it there.
//
// functions/_lib/edge-cache.js is a copy of this file for the website's Pages Functions (a test fails if they ever differ).
//
// Rules: only GET; only a 200 (or, where `statuses` says so, another status) that carries no cookie; the stored copy lives for `ttl`
// seconds (default: the response's s-maxage or max-age). A visitor's browser still gets the response's own Cache-Control. Without the Cache API
// (the tests, `wrangler dev` before a cache exists) it simply runs `produce`. A cache that fails is a cache miss, never an error.

const ORIGINAL_CC = 'X-Edge-Cache-Browser-Cc';
const STORED_AT = 'X-Edge-Cache-Stored-At';

function defaultCache() {
  return typeof caches !== 'undefined' && caches.default ? caches.default : null;
}

function sharedMaxAge(cacheControl) {
  const match = /(?:^|[\s,])s-maxage=(\d+)/i.exec(cacheControl)
    || /(?:^|[\s,])max-age=(\d+)/i.exec(cacheControl);
  return match ? Number(match[1]) : 0;
}

// Used for pages whose rendering depends only on the path. The epoch lets an editorial rollback
// retire all the old keys across data centres without querying D1 for a version on every request.
export function pageCacheKey(request, epoch) {
  const key = new URL(request.url);
  key.search = new URLSearchParams({ __dictionary_cache: epoch || '2' }).toString();
  return key.href;
}

function report(res, enabled, status) {
  if (!enabled) return res;
  const out = new Response(res.body, res);
  out.headers.set('X-Edge-Cache', status);
  return out;
}

/**
 * @param {Request} request
 * @param {{ waitUntil?: Function }|undefined} ctx
 * @param {() => Promise<Response>} produce
 * @param {{ cache?: object, ttl?: number|((res: Response) => number), statuses?: number[], key?: string, report?: boolean }} [opts]
 */
export async function edgeCached(request, ctx, produce, opts = {}) {
  const cache = opts.cache === undefined ? defaultCache() : opts.cache;
  if (!cache || request.method !== 'GET' || request.headers.has('Authorization') || request.headers.has('Cookie') || request.headers.has('Range')) {
    return report(await produce(), opts.report, 'bypass');
  }
  const key = new Request(opts.key || request.url);

  try {
    const hit = await cache.match(key);
    if (hit) {
      const headers = new Headers(hit.headers);
      const browser = headers.get(ORIGINAL_CC);
      const storedAt = headers.get(STORED_AT);
      headers.delete(ORIGINAL_CC);
      headers.delete(STORED_AT);
      if (storedAt) headers.set('Age', String(Math.max(Number(headers.get('Age')) || 0, Math.floor((Date.now() - Number(storedAt)) / 1000))));
      if (browser !== null) headers.set('Cache-Control', browser);
      headers.set('X-Edge-Cache', 'hit');
      return new Response(hit.body, { status: hit.status, headers });
    }
  } catch (_) { /* a cache that does not answer is a miss */ }

  const res = await produce();
  const statuses = opts.statuses || [200];
  const miss = () => report(res, opts.report, 'miss');
  if (!statuses.includes(res.status) || res.headers.has('Set-Cookie') || res.headers.has('Vary')) return miss();
  const own = res.headers.get('Cache-Control') || '';
  const ttl = typeof opts.ttl === 'function' ? opts.ttl(res) : (opts.ttl ?? sharedMaxAge(own));
  if (!(ttl > 0) || !/(?:^|[\s,])public(?:$|[\s,])/i.test(own) || /no-store|no-cache|private/i.test(own)) return miss();

  try {
    const headers = new Headers(res.headers);
    headers.set(ORIGINAL_CC, own);
    headers.set(STORED_AT, String(Date.now()));
    headers.set('Cache-Control', `public, max-age=${ttl}`);
    const stored = new Response(res.clone().body, { status: res.status, headers });
    const put = cache.put(key, stored).catch(() => {});
    if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(put);
  } catch (_) { /* not stored; the answer is still returned */ }
  return miss();
}

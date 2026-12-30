import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { onRequest } from '../../functions/_lib/maintenance-page.js';
import maintenanceWorker from '../src/maintenance-entry.mjs';

const poison = new Proxy({}, { get(_target, key) { throw new Error('Unexpected binding access: ' + String(key)); } });
const next = () => { throw new Error('Unexpected downstream Pages function'); };

test('Pages production routes restrict Functions to intended public routes', async () => {
  const routes = JSON.parse(await readFile(new URL('../../dictionary/_routes.json', import.meta.url), 'utf8'));
  // During an explicitly activated maintenance window all routes must be gated.
  const middleware = await readFile(new URL('../../functions/_middleware.js', import.meta.url), 'utf8').catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (middleware?.includes('./_lib/maintenance-page.js')) {
    assert.equal(middleware.trim(), "export { onRequest } from './_lib/maintenance-page.js';");
    assert.deepEqual(routes, { version: 1, include: ['/*'], exclude: [] });
  } else if (middleware?.includes('isBlockedMetaCrawler')) {
    assert.equal(routes.version,1); assert.deepEqual(routes.exclude,[]);
    assert.deepEqual(routes.include.slice(0,6), ['/web-api/*','/word/*','/browse/*','/sitemap.xml','/sitemap/*','/sitemap-pages.xml']);
    assert.ok(routes.include.includes('/') && routes.include.includes('/about.html'));
    assert.ok(!routes.include.includes('/*') && !routes.include.includes('/robots.txt') && !routes.include.includes('/script.js'));
  } else {
    assert.deepEqual(routes, { version: 1, include: ['/web-api/*','/word/*','/browse/*','/sitemap.xml','/sitemap/*','/sitemap-pages.xml'], exclude: [] });
  }
});

for (const path of ['/', '/index.html', '/word/en/hello', '/browse/mrh/1', '/sitemap.xml', '/sitemap/en/1', '/sitemap-pages.xml', '/robots.txt', '/script.js', '/unknown']) {
  test('Pages maintenance stops ' + path + ' before any downstream function', async () => {
    const result = onRequest({ request: new Request('https://dic.example.invalid' + path), env: poison, next });
    assert.equal(result.status, 503);
    assert.equal(result.headers.get('Retry-After'), '3600');
    assert.equal(result.headers.get('Cache-Control'), 'no-store, max-age=0');
    const text = await result.text();
    assert.match(text, /temporarily under maintenance/);
    assert.doesNotMatch(text, /<script\b|<link\b/);
    // The only image sources are the two self-contained authentic logo PNGs.
    const assetTags = [...text.matchAll(/<(img|source)\b[^>]*\b(?:src|srcset)="([^"]+)"[^>]*>/g)];
    assert.equal(assetTags.length, 2);
    for (const [, , src] of assetTags) {
      assert.match(src, /^data:image\/png;base64,[A-Za-z0-9+/=]+$/);
      const png = Buffer.from(src.split(',')[1], 'base64');
      assert.deepEqual(png.subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
      assert.equal(png.readUInt32BE(16), 76);
      assert.equal(png.readUInt32BE(20), 76);
    }
    assert.doesNotMatch(text, /url\(\s*["']?https?:/i);
    assert.match(result.headers.get('Content-Security-Policy'), /img-src data:;/);
  });
}

test('Maintenance branding keeps fixed image dimensions and a reduced-motion-safe icon', async () => {
  const result = onRequest({ request: new Request('https://dic.example.invalid/'), env: poison, next });
  const text = await result.text();
  assert.match(text, /<picture class="brand-logo">/);
  assert.match(text, /<source media="\(prefers-color-scheme: dark\)" srcset="data:image\/png;base64,/);
  assert.match(text, /<img src="data:image\/png;base64,[^"]+" width="38" height="38" alt="">/);
  assert.match(text, /\.brand-logo \{[^}]*width: 38px; height: 38px; flex: 0 0 38px;/);
  assert.match(text, /\.brand-meta \{[^}]*flex-wrap: wrap;[^}]*min-width: 0;/);
  assert.match(text, /\.maintenance-icon \{[^}]*width: 28px; height: 28px;[^}]*animation: maintenance-turn 18s linear infinite;/);
  assert.match(text, /@media \(prefers-reduced-motion: reduce\) \{ \.maintenance-icon \{ animation: none; \} \}/);
  assert.match(text, /@keyframes maintenance-turn \{ to \{ transform: rotate\(360deg\); \} \}/);
  assert.match(text, /<svg class="maintenance-icon"[^>]*aria-hidden="true"/);
  assert.match(text, /\.wrap \{ width: min\(calc\(100% - 48px\), 720px\);/);
  assert.match(text, /@media \(max-width: 360px\) \{ \.wrap \{ width: calc\(100% - 36px\); \} \}/);
  // Container arithmetic at mobile through desktop sizes: fixed logo and gap
  // never exceed the available space and the brand text may wrap.
  for (const viewport of [320, 375, 768, 1440]) {
    const wrap = Math.min(viewport - (viewport <= 360 ? 36 : 48), 720);
    assert.ok(wrap <= viewport);
    assert.ok(wrap - 38 - 12 >= 200);
  }
});

test('Pages API-shaped paths have JSON 503 and HEAD has no body', async () => {
  for (const path of ['/api', '/api/search?q=hello', '/web-api/api/stats']) {
    const result = onRequest({ request: new Request('https://dic.example.invalid' + path), env: poison, next });
    assert.equal(result.status, 503);
    assert.equal((await result.json()).code, 'maintenance');
  }
  const result = onRequest({ request: new Request('https://dic.example.invalid/', { method: 'HEAD' }), env: poison, next });
  assert.equal(result.status, 503);
  assert.equal(await result.text(), '');
});

const apiPaths = [
  ['GET', '/api/search?q=hello'], ['GET', '/api/suggest?q=a'], ['GET', '/api/word?q=test'],
  ['GET', '/api/browse?page=1'], ['GET', '/api/stats'], ['GET', '/api/sitemap-words'],
  ['GET', '/api/health?deep=1'], ['GET', '/api/public-config'], ['GET', '/api/updates'],
  ['GET', '/api/version'], ['GET', '/api/categories'], ['GET', '/api/recent'],
  ['GET', '/api/snapshot'], ['GET', '/api/snapshot/snapshot-v1.json.gz'],
  ['GET', '/api/openapi.json'], ['POST', '/api/suggestions'], ['POST', '/api/feedback'],
  ['POST', '/api/app/feedback'], ['GET', '/api/app/suggestions/1'],
  ['POST', '/api/auth/login'], ['GET', '/api/admin/entries'],
  ['PATCH', '/api/admin/suggestions/1'], ['OPTIONS', '/api/search'], ['GET', '/'],
  ['HEAD', '/api/word?q=hello'], ['GET', '/api/unknown'],
];
for (const host of ['api.example.invalid', 'api-worker.example.invalid']) {
  for (const [method, path] of apiPaths) {
    test('API rejects ' + method + ' ' + host + path + ' before any binding', async () => {
      const result = await maintenanceWorker.fetch(new Request('https://' + host + path, { method }), poison, poison);
      assert.equal(result.status, 503);
      assert.equal(result.headers.get('Retry-After'), '3600');
      assert.equal(result.headers.get('Cache-Control'), 'no-store, max-age=0');
      assert.ok(result.headers.get('X-Request-Id'));
      if (method === 'HEAD') assert.equal(await result.text(), '');
      else assert.equal((await result.json()).code, 'maintenance');
    });
  }
}
test('Snapshot cron does not access bindings or queue any work', async () => {
  await maintenanceWorker.scheduled(poison, poison, poison);
});
test('Wrangler uses normal API entry, with R2-free static snapshots', async () => {
  const text = await readFile(new URL('../wrangler.toml', import.meta.url), 'utf8');
  assert.match(text, /^main = "src\/worker\.js"$/m); assert.match(text, /binding = "STATIC_SNAPSHOTS"/); assert.doesNotMatch(text, /^\[\[r2_buckets\]\]/m);
});

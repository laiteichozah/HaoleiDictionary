// What a visit costs Cloudflare D1, pinned. D1 bills by ROWS READ (rows scanned, not rows returned) and keeps no table statistics, so
// SQLite plans every query "blind". This file reproduces that blindness (the test database has no sqlite_stat1 either) and fails when a
// public query goes back to a plan that walks a whole language, and when a public answer stops being kept in the data centre's cache.
//
//   node --import ./test/helpers/register.mjs --test test/cost.test.mjs
//
// What went wrong before (measured on a replica of the production schema, 121,000 English + 19,000 Mara rows, no statistics):
//   - the dictionary join read every Mara entry once per result row:  search "water" (9 hits)  ~1,040,000 steps  ->  ~1,750;
//     the statistics call ran for ever (> 60,000,000 steps)  ->  ~1,450,000
//   - every word page looked the word up through idx_entries_language_id (all English entries): ~600,000 steps  ->  ~100
//   - suggestions, "related words" and "did you mean" scanned every approved word: ~230,000-290,000 steps each  ->  ~200-8,000
//   - nothing was cached: the same question from the next visitor, or the next crawler, was asked of D1 again.
import { test, describe, before, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTestDb, applyMigration, readMigration } from './helpers/db.mjs';
import { makeEnv, call } from './helpers/app.mjs';
import { countingDb } from './helpers/r2.mjs';
import { edgeCached } from '../src/edge-cache.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const WORKER_SRC = read('worker/src/worker.js');

// ─── a database with the words of a small dictionary ────────────────────────────────────────────────────────────────
const WORDS = [
  // [english, mara, status]
  ['tomorrow', 'Pathaihna', 'approved'],
  ['today', 'Pathaina', 'approved'],
  ['toad', 'Pakhi', 'approved'],
  ['to', 'Ei', 'approved'],
  ['Tomato', 'Tomatu', 'approved'],
  ['water', 'Tui', 'approved'],
  ['waterfall', 'Tuipui', 'approved'],
  ['pending-word', 'Hidden', 'pending'],
];

function seed(db) {
  const s = db.sqlite;
  WORDS.forEach(([en, mr, status], i) => {
    const n = i + 1;
    s.prepare("INSERT INTO concepts (id, uuid, created_at) VALUES (?, ?, '2026-01-01 00:00:00')").run(n, `c-${n}`);
    for (const [lang, hw] of [[1, en], [2, mr]]) {
      s.prepare("INSERT INTO entries (uuid, headword, language_id, status, version, approved_by, approved_at, created_at, updated_at, concept_id) VALUES (?, ?, ?, ?, 1, 't', '2026-01-02T00:00:00.000Z', '2026-01-01 00:00:00', '2026-01-02T00:00:00.000Z', ?)").run(`e-${n}-${lang}`, hw, lang, status, n);
    }
  });
  return db;
}

/** A database built like production: the migrations, and (withIndex) the approved-headword index of 022. No statistics. */
function makeDb({ withIndex = true } = {}) {
  const db = createTestDb();
  if (withIndex) applyMigration(db, '022_approved_headword_index.sql');
  return seed(db);
}

/** A db handle that remembers every statement the Worker runs, with its parameters. */
function recording(db) {
  const seen = [];
  const handle = (sql, params) => ({
    bind: (...p) => handle(sql, p),
    first: (...a) => { seen.push({ sql, params }); return db.prepare(sql).bind(...params).first(...a); },
    all: () => { seen.push({ sql, params }); return db.prepare(sql).bind(...params).all(); },
    run: () => { seen.push({ sql, params }); return db.prepare(sql).bind(...params).run(); },
  });
  return { db: { prepare: (sql) => handle(sql, []), batch: (s) => db.batch(s), exec: (s) => db.exec(s), sqlite: db.sqlite }, seen };
}

const planOf = (db, sql, params) => db.sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params).map((r) => r.detail);

// A plan that walks every row of a language (language_id=? alone on idx_entries_language_id), or scans a whole table of entries.
const WALKS_A_LANGUAGE = /USING (COVERING )?INDEX idx_entries_language_id \(language_id=\?\)/;
const FULL_SCAN = /^SCAN (entries|e_en|e_mrh|e|s)\b(?! USING)/;

const PUBLIC_READS = [
  ['suggest, English', '/api/suggest?q=to&lang=en'],
  ['suggest, Mara', '/api/suggest?q=Pa&lang=mrh'],
  ['did you mean, English', '/api/nearest?q=tomorow&lang=en'],
  ['did you mean, Mara', '/api/nearest?q=Pathaihnb&lang=mrh'],
  ['word page lookup, English', '/api/word?q=tomorrow&lang=en'],
  ['word page lookup, Mara', '/api/word?q=Pathaihna&lang=mrh'],
  ['search, English', '/api/search?q=to&lang=en'],
  ['search, English, one letter', '/api/search?q=t&lang=en'],
  ['search, Mara', '/api/search?q=Pa&lang=mrh'],
  ['search, Mara, one letter', '/api/search?q=P&lang=mrh'],
  ['statistics', '/api/stats'],
];

describe('no public read walks a whole language (the plan a database without statistics picks)', () => {
  for (const [name, url] of PUBLIC_READS) {
    test(name, async () => {
      const { db, seen } = recording(makeDb());
      const res = await call(makeEnv(db), url);
      assert.equal(res.status, 200, res.text);
      const selects = seen.filter((q) => /^\s*(WITH|SELECT)/i.test(q.sql));
      assert.ok(selects.length > 0, 'the endpoint ran no query');
      for (const { sql, params } of selects) {
        const plan = planOf(db, sql, params);
        const bad = plan.filter((line) => WALKS_A_LANGUAGE.test(line) || FULL_SCAN.test(line));
        assert.deepEqual(bad, [], `${url}\n${sql.trim().slice(0, 160)}...\n${plan.join('\n')}`);
      }
    });
  }

  test('the guard has teeth: without the "+" on the Mara join, the same search plan does walk every Mara entry', async () => {
    const { db, seen } = recording(makeDb());
    await call(makeEnv(db), '/api/search?q=to&lang=en');
    const q = seen.find((x) => /entries_fts/.test(x.sql));
    assert.ok(q, 'search ran no full-text query');
    assert.ok(q.sql.includes('+e_mrh.language_id = 2'));
    const plan = planOf(db, q.sql.replace('+e_mrh.language_id = 2', 'e_mrh.language_id = 2'), q.params).join('\n');
    assert.match(plan, /e_mrh USING INDEX idx_entries_language_id \(language_id=\?\)/);
  });

  test('worker.js keeps the "+" and says why', () => {
    assert.match(WORKER_SRC, /LEFT JOIN entries e_mrh ON e_mrh\.concept_id = c\.id AND \+e_mrh\.language_id = 2/);
    assert.match(WORKER_SRC, /unary `\+` .* is deliberate/s);
  });
});

describe('the cheaper queries answer exactly what the old ones did', () => {
  const REPLIES = [
    ['/api/suggest?q=to&lang=en', (j) => assert.deepEqual(j.suggestions, ['to', 'toad', 'today', 'Tomato', 'tomorrow'])],
    ['/api/suggest?q=TO&lang=en', (j) => assert.deepEqual(j.suggestions, ['to', 'toad', 'today', 'Tomato', 'tomorrow'])],
    ['/api/suggest?q=Pa&lang=mrh', (j) => assert.deepEqual(j.suggestions, ['Pakhi', 'Pathaina', 'Pathaihna'])],
    ['/api/suggest?q=pend&lang=en', (j) => assert.deepEqual(j.suggestions, [])],
    ['/api/suggest?q=%25&lang=en', (j) => assert.deepEqual(j.suggestions, [])],
    ['/api/suggest?q=t_&lang=en', (j) => assert.deepEqual(j.suggestions, [])],
    ['/api/nearest?q=tomorow&lang=en', (j) => assert.equal(j.nearest[0], 'tomorrow')],
    ['/api/nearest?q=Pathaihnb&lang=mrh', (j) => assert.equal(j.nearest[0], 'Pathaihna')],
    ['/api/word?q=tomorrow&lang=en', (j) => { assert.equal(j.count, 1); assert.equal(j.results[0].mara_word, 'Pathaihna'); assert.deepEqual(j.related, ['Tomato']); }],
    ['/api/word?q=TOMORROW&lang=en', (j) => assert.equal(j.results[0].english_word, 'tomorrow')],
    ['/api/word?q=Pathaihna&lang=mrh', (j) => { assert.equal(j.count, 1); assert.equal(j.results[0].english_word, 'tomorrow'); }],
    ['/api/word?q=pending-word&lang=en', (j) => assert.equal(j.count, 0)],
    ['/api/word?q=nothing&lang=en', (j) => assert.equal(j.count, 0)],
    ['/api/search?q=wat&lang=en', (j) => assert.deepEqual(j.results.map((r) => r.english_word), ['water', 'waterfall'])],
    ['/api/search?q=Tui&lang=mrh', (j) => assert.deepEqual(j.results.map((r) => r.mara_word), ['Tui', 'Tuipui'])],
    ['/api/stats', (j) => { assert.equal(j.total_entries, 7); assert.equal(j.unique_english, 7); assert.equal(j.unique_mara, 7); }],
  ];
  const strip = (j) => { const c = JSON.parse(JSON.stringify(j)); delete c.last_updated; return c; };

  for (const [url, check] of REPLIES) {
    test(url, async () => {
      const withIndex = await call(makeEnv(makeDb({ withIndex: true })), url);
      assert.equal(withIndex.status, 200, withIndex.text);
      check(withIndex.json);
      // A database that has not had migration 022 yet (the Worker is deployed first): the same answer, by the plain query.
      const without = await call(makeEnv(makeDb({ withIndex: false })), url);
      assert.equal(without.status, 200, without.text);
      assert.deepEqual(strip(without.json), strip(withIndex.json));
    });
  }
});

describe('migration 022', () => {
  test('is one partial index on approved headwords, safe to run twice, and the down file removes it', () => {
    const db = createTestDb();
    applyMigration(db, '022_approved_headword_index.sql');
    applyMigration(db, '022_approved_headword_index.sql');
    const row = db.get("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_entries_approved_headword'");
    assert.ok(row, 'index missing');
    assert.match(row.sql, /ON entries \(language_id, headword COLLATE NOCASE\)/);
    assert.match(row.sql, /WHERE status = 'approved'/);
    db.sqlite.exec(readMigration('022_approved_headword_index.down.sql'));
    assert.equal(db.get("SELECT name FROM sqlite_master WHERE name = 'idx_entries_approved_headword'"), null);
  });

  test('browse, sitemap and prefix fallback are compatible before migration 022', async () => {
    for (const path of ['/api/browse?lang=mrh&letter=p', '/api/sitemap-words?lang=mrh&limit=2&offset=1',
      '/api/sitemap-words?lang=en&offset=1000', '/api/search?q=water-&lang=en', '/api/search?q=tui-&lang=mrh']) {
      const before = await call(makeEnv(makeDb({ withIndex: false })), path);
      const after = await call(makeEnv(makeDb()), path);
      assert.equal(before.status, 200, before.text);
      assert.equal(after.status, 200, after.text);
      assert.deepEqual(before.json, after.json, path);
    }
  });
});

// ─── the data centre's cache ────────────────────────────────────────────────────────────────────────────────────────
function fakeCache() {
  const store = new Map();
  return {
    store,
    async match(req) { const r = store.get(req.url); return r ? r.clone() : undefined; },
    async put(req, res) { store.set(req.url, res.clone()); },
  };
}
afterEach(() => { delete globalThis.caches; });

describe('edgeCached (worker/src/edge-cache.mjs)', () => {
  const get = (url = 'https://x.test/a') => new Request(url);
  const ok = (body = 'hello', cc = 'public, max-age=60', extra = {}) => () => Promise.resolve(new Response(body, { status: 200, headers: { 'Cache-Control': cc, ...extra } }));
  const waiting = () => { const p = []; return { waitUntil: (x) => p.push(x), done: () => Promise.all(p) }; };

  test('the first request runs the query and stores the answer; the next is served from the cache without running it', async () => {
    const cache = fakeCache(); const ctx = waiting(); let runs = 0;
    const produce = () => { runs++; return ok()(); };
    const first = await edgeCached(get(), ctx, produce, { cache });
    await ctx.done();
    assert.equal(first.status, 200); assert.equal(await first.text(), 'hello'); assert.equal(first.headers.get('X-Edge-Cache'), null);
    const second = await edgeCached(get(), ctx, produce, { cache });
    assert.equal(runs, 1);
    assert.equal(await second.text(), 'hello'); assert.equal(second.headers.get('X-Edge-Cache'), 'hit');
  });

  test('the stored copy lives for the answer\'s own max-age, and the visitor still gets the answer\'s own Cache-Control', async () => {
    const cache = fakeCache(); const ctx = waiting();
    await edgeCached(get(), ctx, ok('x', 'public, max-age=300'), { cache }); await ctx.done();
    assert.equal(cache.store.get('https://x.test/a').headers.get('Cache-Control'), 'public, max-age=300');
    const hit = await edgeCached(get(), ctx, () => assert.fail('must not run'), { cache });
    assert.equal(hit.headers.get('Cache-Control'), 'public, max-age=300');
    assert.equal(hit.headers.get('X-Edge-Cache-Browser-Cc'), null, 'the helper header is not shown to the visitor');
  });

  test('ttl may differ from what the browser is told, and may depend on the response', async () => {
    const cache = fakeCache(); const ctx = waiting();
    await edgeCached(get(), ctx, ok('x', 'public, max-age=300'), { cache, ttl: 6 * 3600 }); await ctx.done();
    assert.equal(cache.store.get('https://x.test/a').headers.get('Cache-Control'), 'public, max-age=21600');
    const hit = await edgeCached(get(), ctx, () => assert.fail('must not run'), { cache });
    assert.equal(hit.headers.get('Cache-Control'), 'public, max-age=300');
    await edgeCached(get('https://x.test/b'), ctx, ok('y', 'public, max-age=10'), { cache, ttl: (res) => (res.status === 200 ? 99 : 1) }); await ctx.done();
    assert.equal(cache.store.get('https://x.test/b').headers.get('Cache-Control'), 'public, max-age=99');
  });

  test('keeps nothing that is not a plain, public 200: other methods, errors, cookies, no-store, private, no max-age', async () => {
    const cache = fakeCache(); const ctx = waiting();
    const cases = [
      ['POST', () => new Response('x', { headers: { 'Cache-Control': 'public, max-age=60' } }), new Request('https://x.test/p', { method: 'POST', body: 'x' })],
      ['404', () => new Response('x', { status: 404, headers: { 'Cache-Control': 'public, max-age=60' } }), get('https://x.test/n')],
      ['500', () => new Response('x', { status: 500, headers: { 'Cache-Control': 'public, max-age=60' } }), get('https://x.test/e')],
      ['cookie', () => new Response('x', { headers: { 'Cache-Control': 'public, max-age=60', 'Set-Cookie': 'a=b' } }), get('https://x.test/c')],
      ['no-store', () => new Response('x', { headers: { 'Cache-Control': 'no-store' } }), get('https://x.test/s')],
      ['private', () => new Response('x', { headers: { 'Cache-Control': 'private, max-age=60' } }), get('https://x.test/v')],
      ['no max-age', () => new Response('x'), get('https://x.test/m')],
    ];
    for (const [, produce, req] of cases) await edgeCached(req, ctx, async () => produce(), { cache });
    await ctx.done();
    assert.equal(cache.store.size, 0, [...cache.store.keys()].join(', '));
  });

  test('statuses lets a page that is not a 200 be kept', async () => {
    const cache = fakeCache(); const ctx = waiting();
    await edgeCached(get(), ctx, async () => new Response('gone', { status: 404, headers: { 'Cache-Control': 'public, max-age=60' } }), { cache, statuses: [200, 404] });
    await ctx.done();
    const hit = await edgeCached(get(), ctx, () => assert.fail('must not run'), { cache });
    assert.equal(hit.status, 404);
  });

  test('a cache that fails is a miss, never an error; with no cache the query just runs', async () => {
    const broken = { match: async () => { throw new Error('down'); }, put: async () => { throw new Error('down'); } };
    const ctx = waiting();
    const res = await edgeCached(get(), ctx, ok('fine'), { cache: broken });
    await ctx.done();
    assert.equal(await res.text(), 'fine');
    const bare = await edgeCached(get(), ctx, ok('plain'), { cache: null });
    assert.equal(await bare.text(), 'plain');
    const noGlobal = await edgeCached(get(), ctx, ok('plain'));   // `caches` does not exist in Node
    assert.equal(await noGlobal.text(), 'plain');
  });

  test('the website\'s copy is the same file', () => {
    assert.equal(read('functions/_lib/edge-cache.js'), read('worker/src/edge-cache.mjs'));
  });
});

describe('the Worker answers a repeated public read from the cache, not from D1', () => {
  let db; let counter; let env;
  before(() => { const c = countingDb(makeDb()); db = c.db; counter = c.counter; env = makeEnv(db); });

  const ASKED_OFTEN = ['/api/word?q=tomorrow&lang=en', '/api/search?q=wat&lang=en', '/api/suggest?q=to&lang=en',
    '/api/nearest?q=tomorow&lang=en', '/api/stats'];
  for (const url of ASKED_OFTEN) {
    test(url, async () => {
      globalThis.caches = { default: fakeCache() };
      const first = await call(env, url);
      assert.equal(first.status, 200);
      assert.equal(first.headers.get('X-Edge-Cache'), 'miss');
      const asked = counter.queries;
      assert.ok(asked > 0);
      const second = await call(env, url);
      assert.equal(counter.queries, asked, 'a repeat reached D1');
      assert.equal(second.headers.get('X-Edge-Cache'), 'hit');
      assert.equal(second.headers.get('Cache-Control'), first.headers.get('Cache-Control'));
      assert.equal(second.headers.get('Access-Control-Allow-Origin'), '*');
      assert.deepEqual(second.json, first.json);
    });
  }

  test('a different question is a different answer', async () => {
    globalThis.caches = { default: fakeCache() };
    await call(env, '/api/word?q=tomorrow&lang=en');
    const asked = counter.queries;
    const other = await call(env, '/api/word?q=today&lang=en');
    assert.ok(counter.queries > asked);
    assert.equal(other.json.results[0].english_word, 'today');
  });

  test('errors, other methods and the admin API are never kept', async () => {
    const cache = fakeCache();
    globalThis.caches = { default: cache };
    assert.equal((await call(env, '/api/word')).status, 400);
    assert.equal((await call(env, '/api/search?q=x&lang=zz')).status, 400);
    assert.equal((await call(env, '/api/admin/stats')).status, 401);
    await call(env, '/api/suggestions', { method: 'POST', body: {} });
    assert.equal(cache.store.size, 0, [...cache.store.keys()].join(', '));
  });

  test('without the Cache API (wrangler dev, these tests) every read still works', async () => {
    delete globalThis.caches;
    const a = await call(env, '/api/suggest?q=to&lang=en');
    const b = await call(env, '/api/suggest?q=to&lang=en');
    assert.deepEqual(a.json, b.json);
    assert.equal(b.headers.get('X-Edge-Cache'), 'bypass');
  });
});

describe('the website\'s Pages Functions keep a page they built', () => {
  const ORIGIN = 'https://dic.example.invalid';
  const mod = (rel) => import(new URL(`../../functions/${rel}`, import.meta.url).href);
  const wordRow = { id: 1, english_word: 'tomorrow', mara_word: 'Pathaihna', part_of_speech: 'noun', definition: 'the day after today', example_sentence: null, meanings: [] };

  /** Run `fn` with the Worker's API faked (counted) and a cache; `reply(url)` returns [status, body]. */
  async function withApi(reply, fn) {
    const realFetch = globalThis.fetch; const urls = [];
    globalThis.fetch = async (url) => {
      urls.push(String(url));
      const [status, body] = reply(String(url));
      return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    };
    globalThis.caches = { default: fakeCache() };
    try { await fn(urls); } finally { globalThis.fetch = realFetch; }
  }
  const pageCall = async (m, path, params, extra = {}) => {
    const pending = [];
    const env = { API: { fetch: request => globalThis.fetch(request.url) }, ASSETS: { fetch: async () => new Response(read('dictionary/index.html'), { status: 200 }) } };
    const res = await m.onRequestGet({ params, request: new Request(`${ORIGIN}${path}`), env, waitUntil: (p) => pending.push(p), ...extra });
    await Promise.all(pending);
    return res;
  };

  test('a word page is built once, then served from the cache (one Worker call, so one D1 query, for many visits)', async () => {
    const m = await mod('word/[lang]/[term].js');
    await withApi(() => [200, { results: [wordRow], related: [] }], async (urls) => {
      const a = await pageCall(m, '/word/en/tomorrow', { lang: 'en', term: 'tomorrow' });
      const b = await pageCall(m, '/word/en/tomorrow', { lang: 'en', term: 'tomorrow' });
      assert.equal(a.status, 200); assert.equal(b.status, 200);
      assert.equal(urls.length, 1, urls.join('\n'));
      assert.equal(b.headers.get('X-Edge-Cache'), 'hit');
      assert.equal(await b.text(), await a.text());
      await pageCall(m, '/word/en/today', { lang: 'en', term: 'today' });
      assert.equal(urls.length, 2);
    });
  });

  test('a word that does not exist is kept too, and so is the redirect to the stored spelling', async () => {
    const m = await mod('word/[lang]/[term].js');
    await withApi((u) => [200, u.includes('q=nothing') ? { results: [] } : { results: [wordRow], related: [] }], async (urls) => {
      for (let i = 0; i < 3; i++) assert.equal((await pageCall(m, '/word/en/nothing', { lang: 'en', term: 'nothing' })).status, 404);
      for (let i = 0; i < 3; i++) assert.equal((await pageCall(m, '/word/en/Tomorrow', { lang: 'en', term: 'Tomorrow' })).status, 301);
      assert.equal(urls.length, 2, urls.join('\n'));
    });
  });

  test('a word page built while the Worker was failing is told to nobody to keep', async () => {
    const m = await mod('word/[lang]/[term].js');
    await withApi(() => [500, { error: 'Database error' }], async (urls) => {
      const a = await pageCall(m, '/word/en/tomorrow', { lang: 'en', term: 'tomorrow' });
      assert.equal(a.status, 503);
      assert.equal(a.headers.get('Retry-After'), '60');
      assert.equal(a.headers.get('Cache-Control'), 'no-store');
      await pageCall(m, '/word/en/tomorrow', { lang: 'en', term: 'tomorrow' });
      assert.equal(urls.length, 2, 'a failure was kept');
    });
  });

  test('a sitemap chunk is kept 6 hours; a chunk the Worker could not give is not kept', async () => {
    const m = await mod('sitemap/[lang]/[page].js');
    await withApi(() => [200, { words: [{ word: 'tomorrow', lastmod: '2026-01-02 00:00:00' }], total: 1 }], async (urls) => {
      const a = await pageCall(m, '/sitemap/en/1', { lang: 'en', page: '1' });
      const b = await pageCall(m, '/sitemap/en/1', { lang: 'en', page: '1' });
      assert.match(await a.text(), /<loc>https:\/\/dic\.example\.invalid\/word\/en\/tomorrow<\/loc>/);
      assert.equal(b.headers.get('X-Edge-Cache'), 'hit');
      assert.equal(urls.length, 1);
    });
    await withApi(() => [500, {}], async (urls) => {
      assert.equal((await pageCall(m, '/sitemap/en/1', { lang: 'en', page: '1' })).status, 502);
      assert.equal((await pageCall(m, '/sitemap/en/1', { lang: 'en', page: '1' })).status, 502);
      assert.equal(urls.length, 2);
    });
  });

  test('the sitemap index is kept; one built from a count that failed is not', async () => {
    const m = await mod('sitemap.xml.js');
    await withApi(() => [200, { total: 19000 }], async (urls) => {
      const a = await pageCall(m, '/sitemap.xml', {});
      const b = await pageCall(m, '/sitemap.xml', {});
      assert.match(await a.text(), /sitemap\/en\/1/);
      assert.equal(b.headers.get('X-Edge-Cache'), 'hit');
      assert.equal(urls.length, 2, 'two counts, once');
    });
    await withApi(() => [500, {}], async (urls) => {
      const a = await pageCall(m, '/sitemap.xml', {});
      assert.equal(a.headers.get('Cache-Control'), 'no-store');
      assert.match(await a.text(), /sitemap\/en\/1/, 'the index still names the first chunk');
      await pageCall(m, '/sitemap.xml', {});
      assert.equal(urls.length, 4);
    });
  });
});

const LEGACY_SEARCH = `WITH dict AS (
  SELECT c.id, e_en.id AS en_id, e_mrh.id AS mrh_id, e_en.headword AS english_word,
         COALESCE(e_mrh.headword, '') AS mara_word, m.part_of_speech, m.definition, ex.sentence AS example_sentence
  FROM concepts c
  JOIN entries e_en ON e_en.concept_id = c.id AND e_en.language_id = 1
  LEFT JOIN entries e_mrh ON e_mrh.concept_id = c.id AND +e_mrh.language_id = 2
  LEFT JOIN meanings m ON m.entry_id = e_en.id AND m.display_order = 0
  LEFT JOIN examples ex ON ex.meaning_id = m.id AND ex.display_order = 0
  WHERE e_en.status = 'approved'
)`;

function legacySearch(lang, fts) {
  const sourceId = lang === 'en' ? 'en_id' : 'mrh_id';
  const word = lang === 'en' ? 'english_word' : 'mara_word';
  const matches = fts ? `${sourceId} IN (
    SELECT e.id FROM entries_fts f CROSS JOIN entries e ON e.id = f.rowid
    WHERE entries_fts MATCH ?1 AND e.language_id = ?2
  )` : `${word} LIKE ?1 COLLATE NOCASE`;
  const rank = fts ? `(${word} = ?5 COLLATE NOCASE) DESC, (${word} LIKE ?6 ESCAPE '!') DESC, ${word} COLLATE NOCASE, ` : '';
  return `${LEGACY_SEARCH} SELECT id, english_word, mara_word, part_of_speech, definition, example_sentence
    FROM dict WHERE ${matches} ORDER BY ${rank}${word} LIMIT ?3 OFFSET ?4`;
}

function searchFixture() {
  const db = makeDb();
  const words = [
    ['clear water', 'tî', 'approved', 'approved'], ['waterway', 'ti-zing', 'approved', 'approved'],
    ['water lily', 'a ti-ri', 'approved', 'approved'], ['Water', 'Ti', 'approved', 'pending'],
    ['wet', 'ti-vaw', 'pending', 'approved'], ['watered', 'ti-za', 'archived', 'approved'],
    ['waterwheel', null, 'approved'], ['new water', 'ti mí', 'approved', 'approved'],
    ['river', 'ti-chô', 'approved', 'approved'],
  ];
  const concept = db.sqlite.prepare('INSERT INTO concepts (id, uuid) VALUES (?, ?)');
  const entry = db.sqlite.prepare('INSERT INTO entries (id, uuid, concept_id, language_id, headword, status) VALUES (?, ?, ?, ?, ?, ?)');
  words.forEach(([en, mara, enStatus, mrhStatus], i) => {
    const n = 100 + i;
    concept.run(n, `test-concept-${n}`);
    entry.run(n * 2, `test-en-${n}`, n, 1, en, enStatus);
    if (mara) entry.run(n * 2 + 1, `test-mrh-${n}`, n, 2, mara, mrhStatus);
  });
  const meaning = db.sqlite.prepare('INSERT INTO meanings (id, uuid, entry_id, part_of_speech, definition) VALUES (?, ?, 206, ?, ?)');
  meaning.run(1, 'test-meaning-1', 'noun', 'First definition');
  meaning.run(2, 'test-meaning-2', 'verb', 'Second definition');
  db.sqlite.exec(`INSERT INTO examples (meaning_id, language_id, sentence) VALUES (1, 1, 'First example'), (1, 2, 'Second example')`);
  return db;
}

describe('search candidates preserve legacy result rows and bound joins', () => {
  for (const [lang, q, ftsQuery] of [
    ['en', 'water', 'headword:water*'], ['en', 'w', 'headword:w*'],
    ['en', 'clear wat', 'headword:clear* headword:wat*'], ['mrh', 'Ti', 'headword:Ti*'],
    ['mrh', 'tî', 'headword:tî*'], ['mrh', 'ti mí', 'headword:ti* headword:mí*'],
    ['mrh', 'ti-', null], ['mrh', 'ti-chô', null], ['mrh', 'ti-_', null], ['mrh', '%', null], ['en', 'water-', null],
  ]) {
    test(`${lang} ${q} matches the original results page by page`, async () => {
      const db = searchFixture();
      const sql = legacySearch(lang, Boolean(ftsQuery));
      for (const [limit, offset] of [[30, 0], [1, 0], [1, 1], [2, 2], [2, 6], [30, 100]]) {
        const args = [ftsQuery || `${q}%`, lang === 'en' ? 1 : 2, limit, offset];
        if (ftsQuery) args.push(q, `${q}%`);
        const params = new URLSearchParams({ lang, q, limit: String(limit), offset: String(offset) });
        const res = await call(makeEnv(db), `/api/search?${params}`);
        assert.equal(res.status, 200, res.text);
        const expected = db.rows(sql, ...args);
        assert.deepEqual(res.json, { query: q, lang, count: expected.length, results: expected });
      }
    });
  }

  test('Mara FTS drives the rowid join and falls back to a NOCASE prefix seek before enrichment', async () => {
    const { db, seen } = recording(searchFixture());
    const env = makeEnv(db);
    const fts = await call(env, '/api/search?q=ti&lang=mrh');
    assert.equal(fts.status, 200, fts.text);
    const ftsPlan = planOf(db, seen[0].sql, seen[0].params).join('\n');
    const baselineFts = planOf(db, legacySearch('mrh', true), ['headword:ti*', 2, 30, 0, 'ti', 'ti%']).join('\n');
    assert.match(baselineFts, /SEARCH e_en USING.*(?:language_id|status)=/);
    assert.match(ftsPlan, /SCAN entries_fts VIRTUAL TABLE[^\n]*\nSEARCH s USING INTEGER PRIMARY KEY/);
    assert.match(ftsPlan, /SEARCH e_en USING INDEX idx_entries_concept_id/);
    assert.ok(ftsPlan.indexOf('SCAN candidates') < ftsPlan.indexOf('SEARCH m USING INDEX'), ftsPlan);
    const fallback = await call(env, '/api/search?q=ti-&lang=mrh');
    assert.equal(fallback.status, 200, fallback.text);
    const last = seen.at(-1);
    const fallbackPlan = planOf(db, last.sql, last.params).join('\n');
    const baselineFallback = planOf(db, legacySearch('mrh', false), ['ti-%', 2, 30, 0]).join('\n');
    assert.doesNotMatch(baselineFallback, /headword>\? AND headword<\?/);
    assert.match(fallbackPlan, /SEARCH s USING INDEX idx_entries_headword \(headword>\? AND headword<\?\)/);
    assert.ok(fallbackPlan.indexOf('SCAN candidates') < fallbackPlan.indexOf('SEARCH m USING INDEX'), fallbackPlan);
  });

  test('suggestion and related-word range seeks work with or without 022', async () => {
    for (const withIndex of [false, true]) {
      const { db, seen } = recording(makeDb({ withIndex }));
      const env = makeEnv(db);
      assert.equal((await call(env, '/api/suggest?q=Pa&lang=mrh')).status, 200);
      assert.equal((await call(env, '/api/word?q=Pathaihna&lang=mrh')).status, 200);
      const executed = seen.filter(({ sql }) => /AND headword >=/.test(sql) &&
        (withIndex || !sql.includes('idx_entries_approved_headword')));
      assert.equal(executed.length, 2);
      for (const { sql, params } of executed) {
        assert.match(planOf(db, sql, params).join('\n'), /SEARCH entries USING (?:COVERING )?INDEX .*headword>\? AND headword<\?/);
      }
    }
  });

  test('a missing FTS table uses LIKE and an unavailable database does not issue a second query', async () => {
    const db = searchFixture();
    db.sqlite.exec('DROP TABLE entries_fts');
    const fallback = await call(makeEnv(db), '/api/search?q=ti-&lang=mrh');
    assert.equal(fallback.status, 200, fallback.text);
    assert.deepEqual(fallback.json.results.map(row => row.mara_word), ['ti-chô', 'ti-zing']);
    let attempted = 0;
    const offline = { prepare: () => ({ bind: () => ({ all: () => { attempted++; throw new Error('D1 quota exceeded'); } }) }) };
    assert.equal((await call(makeEnv(offline), '/api/search?q=ti&lang=mrh')).status, 500);
    assert.equal(attempted, 1);
  });
});

describe('public caching and crawler traffic', () => {
  test('normalizes equivalent inputs and preserves echoed spelling, language and pagination', async () => {
    const cache = fakeCache();
    globalThis.caches = { default: cache };
    const { db, counter } = countingDb(searchFixture());
    const env = makeEnv(db);
    const first = await call(env, '/api/search?q=%20ti%20&lang=MRH&ignored=1');
    assert.equal(first.headers.get('X-Edge-Cache'), 'miss');
    const afterFirst = counter.queries;
    const same = await call(env, '/api/search?offset=0&limit=30&lang=mrh&q=ti&q=other');
    assert.deepEqual(same.json, first.json);
    assert.equal(same.headers.get('X-Edge-Cache'), 'hit');
    assert.equal(counter.queries, afterFirst);
    for (const path of ['/api/search?q=Ti&lang=mrh', '/api/search?q=ti&lang=mrh&offset=1', '/api/search?q=ti&lang=en']) {
      assert.equal((await call(env, path)).headers.get('X-Edge-Cache'), 'miss');
    }
    assert.equal((await call(env, '/api/search?q=ti&lang=mrh', {method: 'HEAD'})).text, '');
    assert.equal((await call(env, '/api/search?q=ti&lang=mrh', {method: 'HEAD'})).headers.get('X-Edge-Cache'), 'hit');
  });

  test('caches empty and LIKE results, bypasses credentials and invalidates by epoch after editorial changes', async () => {
    const cache = fakeCache();
    globalThis.caches = { default: cache };
    const db = searchFixture();
    const env = makeEnv(db);
    for (const [path, ttl] of [['/api/search?q=ti-&lang=mrh', 900], ['/api/search?q=zzzzz&lang=mrh', 120],
      ['/api/word?q=missing&lang=mrh', 120], ['/api/suggest?q=missing&lang=mrh', 120]]) {
      assert.equal((await call(env, path)).headers.get('X-Edge-Cache'), 'miss');
      assert.equal((await call(env, path)).headers.get('X-Edge-Cache'), 'hit');
      const request = new URL(path, 'https://api.test');
      const stored = [...cache.store].find(([key]) => {
        const parsed = new URL(key);
        return parsed.pathname === request.pathname && parsed.searchParams.get('q') === request.searchParams.get('q');
      })?.[1];
      assert.equal(stored?.headers.get('Cache-Control'), `public, max-age=${ttl}`);
    }
    const path = '/api/word?q=Pathaihna&lang=mrh';
    assert.equal((await call(env, path)).json.count, 1);
    db.sqlite.exec("UPDATE entries SET status = 'pending' WHERE headword = 'tomorrow'");
    assert.equal((await call(env, path)).json.count, 1);
    for (const headers of [{ Authorization: 'Bearer private' }, { Cookie: 'admin_session=private' }]) {
      const bypass = await call(env, path, { headers });
      assert.equal(bypass.headers.get('X-Edge-Cache'), 'bypass');
      assert.equal(bypass.json.count, 0);
    }
    const fresh = await call({ ...env, DICTIONARY_CACHE_EPOCH: 'edited' }, path);
    assert.equal(fresh.headers.get('X-Edge-Cache'), 'miss');
    assert.equal(fresh.json.count, 0);
  });

  test('only identified high-volume Meta crawlers are limited on cold API requests', async () => {
    const cache = fakeCache();
    globalThis.caches = { default: cache };
    const { db, counter } = countingDb(makeDb());
    const keys = [];
    const env = makeEnv(db, { DICTIONARY_CRAWLERS: { limit: async ({ key }) => { keys.push(key); return { success: false }; } } });
    const lookup = '/api/word?q=water&lang=en';
    const cold = await call(env, lookup, { headers: { 'User-Agent': 'facebookexternalhit/1.1' } });
    assert.equal(cold.status, 429);
    assert.equal(cold.headers.get('Retry-After'), '60');
    assert.equal(cold.headers.get('Cache-Control'), 'no-store');
    assert.equal(counter.queries, 0);
    assert.equal(cache.store.size, 0);
    for (const agent of ['', 'Googlebot', 'Dalvik Android', 'meta-externalfetcher/1.1']) {
      assert.equal((await call(env, lookup, { headers: { 'User-Agent': agent } })).status, 200);
    }
    assert.equal((await call(env, lookup, { headers: { 'User-Agent': 'meta-externalagent/1.1' } })).status, 403);
    assert.equal((await call(env, '/api/search?q=ti&lang=mrh', { headers: { 'User-Agent': 'meta-externalagent/1.1' } })).status, 403);
    assert.deepEqual(keys, ['facebookexternalhit']);
    const robots = await call(env, '/robots.txt');
    assert.match(robots.text, /Disallow: \/api\/word/);
    assert.doesNotMatch(read('dictionary/robots.txt'), /Disallow: \/(?:word|browse|sitemap)/);
  });
});

test('migration 023 streams sitemap groups and rolls back without changing the sitemap response', async () => {
  const fixture = searchFixture();
  fixture.sqlite.exec(`
    INSERT INTO concepts (id, uuid) VALUES (500, 'sitemap-case-variant');
    INSERT INTO entries (concept_id, uuid, language_id, headword, status, updated_at)
    VALUES (500, 'sitemap-case-en', 1, 'liquid', 'approved', '2026-03-01T00:00:00Z'),
           (500, 'sitemap-case-mrh', 2, 'TUI', 'approved', '2026-03-01T00:00:00Z');
    UPDATE entries SET updated_at = '2026-01-01T00:00:00Z' WHERE headword = 'Tui';
  `);
  const path = '/api/sitemap-words?lang=mrh&offset=0&limit=15';
  const before = await call(makeEnv(fixture), path);
  assert.equal(before.status, 200, before.text);
  assert.deepEqual(before.json.words.filter(row => row.word.toLowerCase() === 'tui'), [
    { word: 'TUI', lastmod: '2026-03-01T00:00:00Z' },
  ]);
  applyMigration(fixture, '023_sitemap_headword_order.sql');
  applyMigration(fixture, '023_sitemap_headword_order.sql');
  const { db, seen } = recording(fixture);
  const after = await call(makeEnv(db), path);
  assert.deepEqual(after.json, before.json);
  const page = seen.find(({sql}) => sql.includes('GROUP BY LOWER(headword)'));
  const plan = planOf(db, page.sql, page.params).join('\n');
  assert.match(plan, /SEARCH entries USING INDEX idx_entries_sitemap_headword/);
  assert.doesNotMatch(plan, /TEMP B-TREE/);
  applyMigration(fixture, '023_sitemap_headword_order.down.sql');
  assert.deepEqual((await call(makeEnv(fixture), path)).json, before.json);
});

test('migration 024 repairs stale FTS matches and keeps future edits indexed', async () => {
  const db = searchFixture();
  const env = makeEnv(db);
  const get = async (q) => (await call(env, `/api/search?lang=mrh&q=${encodeURIComponent(q)}`)).json.results;
  db.run('UPDATE entries SET headword = ? WHERE id = 203', 'pachô');
  assert.ok((await get('ti')).some(row => row.english_word === 'waterway'), 'old FTS posting survives a rename');
  applyMigration(db, '024_repair_entries_fts.sql');
  assert.ok(!(await get('ti')).some(row => row.english_word === 'waterway'));
  assert.deepEqual((await get('pachô')).map(row => row.english_word), ['waterway']);

  db.run('UPDATE entries SET headword = ? WHERE id = 203', 'chôpa');
  assert.deepEqual(await get('pachô'), []);
  assert.deepEqual((await get('chôpa')).map(row => row.english_word), ['waterway']);
  db.run("UPDATE entries SET status = 'pending' WHERE id = 202");
  assert.deepEqual(await get('chôpa'), []);
  db.run("UPDATE entries SET status = 'approved' WHERE id = 202");
  assert.deepEqual((await get('chôpa')).map(row => row.english_word), ['waterway']);
  db.run('DELETE FROM entries WHERE id = 203');
  assert.deepEqual(db.rows("SELECT rowid FROM entries_fts WHERE entries_fts MATCH 'chôpa'"), []);
  applyMigration(db, '024_repair_entries_fts.sql');
  assert.deepEqual(await get('chôpa'), []);
});

test('an exact lookup keeps all senses when their IDs exceed the D1 parameter limit', async () => {
  const db = makeDb();
  db.sqlite.exec(`
    WITH RECURSIVE ids(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM ids WHERE n < 101)
    INSERT INTO meanings (uuid, entry_id, part_of_speech, definition, display_order)
    SELECT 'sense-' || n, 1, 'noun', 'Definition ' || n, n FROM ids;
  `);
  const { db: handle, seen } = recording(db);
  const reply = await call(makeEnv(handle), '/api/word?q=tomorrow');
  assert.equal(reply.status, 200, reply.text);
  assert.equal(reply.json.results[0].meanings.length, 101);
  assert.ok(seen.some(({sql}) => sql.includes('json_each')));
  assert.ok(seen.every(({params}) => params.length <= 100));
});

// Contract tests for the endpoints the public web site (dictionary/script.js) uses.
// They were written against the code BEFORE the sync-foundations work and must stay
// green: every existing response shape is frozen (new fields may only be ADDED to
// /api/updates, which the site reads defensively).
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { createTestDb, seedDictionary } from './helpers/db.mjs';
import { makeEnv, call } from './helpers/app.mjs';

let env;
before(() => {
  const db = createTestDb();
  seedDictionary(db);
  env = makeEnv(db);
});

const keys = (o) => Object.keys(o).sort();

test('GET /api/health', async () => {
  const r = await call(env, '/api/health');
  assert.equal(r.status, 200);
  assert.deepEqual(keys(r.json), ['status', 'timestamp']);
  assert.equal(r.json.status, 'ok');
});

test('GET /api/search - shape, prefix match, approved only', async () => {
  const r = await call(env, '/api/search?q=wat&lang=en');
  assert.equal(r.status, 200);
  assert.deepEqual(keys(r.json), ['count', 'lang', 'query', 'results']);
  assert.deepEqual(r.json.results.map((x) => x.english_word), ['water', 'waterfall']);
  assert.deepEqual(keys(r.json.results[0]), ['definition', 'english_word', 'example_sentence', 'id', 'mara_word', 'part_of_speech']);
  assert.equal(r.json.results[0].id, 2, 'id is the concept id');
  assert.equal(r.json.results[0].mara_word, 'ti');
  assert.match(r.headers.get('cache-control') || '', /max-age=300/);
});

test('GET /api/search - Mara side and validation errors keep {"error"}', async () => {
  const mrh = await call(env, '/api/search?q=sam&lang=mrh');
  assert.equal(mrh.json.results[0].english_word, 'hello');
  const bad = await call(env, '/api/search?q=&lang=en');
  assert.equal(bad.status, 400);
  assert.equal(typeof bad.json.error, 'string');
  const badLang = await call(env, '/api/search?q=x&lang=fr');
  assert.equal(badLang.status, 400);
});

test('GET /api/suggest', async () => {
  const r = await call(env, '/api/suggest?q=wat&lang=en');
  assert.deepEqual(keys(r.json), ['suggestions']);
  assert.deepEqual(r.json.suggestions, ['water', 'waterfall']);
});

test('GET /api/nearest', async () => {
  const r = await call(env, '/api/nearest?q=wter&lang=en');
  assert.deepEqual(keys(r.json), ['lang', 'nearest', 'query']);
  assert.ok(r.json.nearest.includes('water'));
});

test('GET /api/word - detail shape incl. synonyms/antonyms', async () => {
  const r = await call(env, '/api/word?q=water&lang=en');
  assert.equal(r.status, 200);
  assert.deepEqual(keys(r.json), ['count', 'lang', 'query', 'related', 'results']);
  const w = r.json.results[0];
  assert.deepEqual(keys(w), ['definition', 'english_word', 'example_sentence', 'id', 'mara_word', 'meanings', 'part_of_speech']);
  assert.deepEqual(keys(w.meanings[0]), ['antonyms', 'definition', 'examples', 'labels', 'part_of_speech', 'synonyms', 'translations']);
  assert.deepEqual(w.meanings[0].synonyms, ['liquid']);
  assert.deepEqual(w.meanings[0].antonyms, ['hello']);
  assert.deepEqual(w.meanings[0].examples, ['Ti a dei.']);
  const missing = await call(env, '/api/word?q=nonexistent');
  assert.equal(missing.status, 200);
  assert.equal(missing.json.count, 0);
});

test('GET /api/browse', async () => {
  const r = await call(env, '/api/browse?letter=w&lang=en');
  assert.deepEqual(keys(r.json), ['lang', 'letter', 'page', 'perPage', 'total', 'totalPages', 'words']);
  assert.deepEqual(r.json.words.map((x) => x.word), ['water', 'waterfall']);
  assert.deepEqual(keys(r.json.words[0]), ['part_of_speech', 'word']);
});

test('GET /api/stats', async () => {
  const r = await call(env, '/api/stats');
  for (const k of ['total_entries', 'unique_english', 'unique_mara', 'pos_count', 'with_definition', 'with_example', 'parts_of_speech', 'last_updated']) {
    assert.ok(k in r.json, `missing ${k}`);
  }
  assert.equal(r.json.total_entries, 4, 'hello, water, waterfall, liquid are approved');
});

test('GET /api/updates - legacy contract used by dictionary/script.js', async () => {
  const r = await call(env, '/api/updates?since=1970-01-01T00:00:00.000Z&limit=200&offset=0');
  assert.equal(r.status, 200);
  for (const k of ['since', 'count', 'results', 'hasMore']) assert.ok(k in r.json, `missing ${k}`);
  assert.equal(r.json.since, '1970-01-01T00:00:00.000Z');
  assert.equal(r.json.count, r.json.results.length);
  assert.equal(r.json.results.length, 4);
  for (const k of ['id', 'english_word', 'mara_word', 'part_of_speech', 'definition', 'example_sentence', 'updated_at']) {
    assert.ok(k in r.json.results[0], `row missing ${k}`);
  }
  assert.equal(r.headers.get('cache-control'), 'no-store');
  const missing = await call(env, '/api/updates');
  assert.equal(missing.status, 400);
  assert.equal(typeof missing.json.error, 'string');
});

test('unknown route, wrong method', async () => {
  const nf = await call(env, '/api/nope');
  assert.equal(nf.status, 404);
  assert.deepEqual(nf.json, { error: 'Not found' });
  const m = await call(env, '/api/search?q=a', { method: 'DELETE' });
  assert.equal(m.status, 405);
});

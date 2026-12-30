// Foundations for app sync. Written BEFORE the implementation: each test fails on
// the old code / old schema and passes with migration 014 + the worker changes.
//
//   node --import ./test/helpers/register.mjs --test test/foundations.test.mjs
//   WITHOUT_014=1 ...   builds the database as it was before migration 014
import { test, describe, mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createTestDb, seedDictionary, addAdmin, applyMigration, T } from './helpers/db.mjs';
import { makeEnv, call, stubNetwork } from './helpers/app.mjs';
import { SQL } from '../src/sync.mjs';

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const SENTINEL = '2000-01-01T00:00:00.000Z';
const SINCE_EPOCH = '1970-01-01T00:00:00.000Z';

function fresh(extra) {
  const db = createTestDb();
  seedDictionary(db);
  return { db, env: makeEnv(db, extra) };
}
const ids = (r) => r.json.results.map((x) => x.id);

// ───────────────────────────────────────────────────────────── /api/updates
describe('GET /api/updates', () => {
  test('since is INCLUSIVE (>=)', async () => {
    const { env } = fresh();
    const r = await call(env, `/api/updates?since=${encodeURIComponent(T.water)}`);
    assert.equal(r.status, 200);
    assert.deepEqual(ids(r), [2], 'the row stamped exactly at `since` must be returned');
  });

  test('hasMore is exact (fetches limit+1)', async () => {
    const { env } = fresh();
    const all = await call(env, `/api/updates?since=${SINCE_EPOCH}&limit=4`);
    assert.equal(all.json.count, 4);
    assert.equal(all.json.hasMore, false, 'exactly 4 rows exist, so there is no next page');
    const part = await call(env, `/api/updates?since=${SINCE_EPOCH}&limit=3`);
    assert.equal(part.json.count, 3);
    assert.equal(part.json.hasMore, true);
  });

  test('ordering is deterministic: (updated_at, id), also for ties and legacy offset paging', async () => {
    const { env } = fresh();
    const full = await call(env, `/api/updates?since=${SINCE_EPOCH}`);
    assert.deepEqual(ids(full), [1, 7, 8, 2], 'hello, then the 7/8 tie broken by id, then water');
    const pages = [];
    for (let offset = 0; offset < 4; offset++) {
      const p = await call(env, `/api/updates?since=${SINCE_EPOCH}&limit=1&offset=${offset}`);
      pages.push(...ids(p));
    }
    assert.deepEqual(pages, [1, 7, 8, 2]);
  });

  test('cursor paging visits every row exactly once, including ties', async () => {
    const { env } = fresh();
    const seen = [];
    let cursor = null;
    for (let i = 0; i < 10; i++) {
      const q = cursor ? `cursor=${encodeURIComponent(cursor)}` : `since=${SINCE_EPOCH}`;
      const r = await call(env, `/api/updates?${q}&limit=1`);
      assert.equal(r.status, 200);
      seen.push(...ids(r));
      assert.equal(typeof r.json.next_cursor, 'string');
      cursor = r.json.next_cursor;
      if (!r.json.hasMore) break;
    }
    assert.deepEqual(seen, [1, 7, 8, 2]);
    // resuming after the last row yields an empty page, not a repeat
    const tail = await call(env, `/api/updates?cursor=${encodeURIComponent(cursor)}&limit=5`);
    assert.deepEqual(ids(tail), []);
    assert.equal(tail.json.hasMore, false);
  });

  test('include=meanings returns meanings[] with ids; absent otherwise', async () => {
    const { env } = fresh();
    const plain = await call(env, `/api/updates?since=${SINCE_EPOCH}`);
    assert.ok(plain.json.results.every((x) => !('meanings' in x)), 'default response is unchanged');

    const r = await call(env, `/api/updates?since=${SINCE_EPOCH}&include=meanings`);
    assert.deepEqual(r.json.include, ['meanings']);
    const water = r.json.results.find((x) => x.id === 2);
    assert.equal(water.meanings.length, 1);
    const m = water.meanings[0];
    assert.equal(m.id, 3, 'meanings[].id is the meanings row id');
    assert.deepEqual(Object.keys(m).sort(), ['antonyms', 'definition', 'examples', 'id', 'part_of_speech', 'synonyms', 'translations']);
    assert.deepEqual(m.examples, ['Ti a dei.']);
    assert.deepEqual(m.synonyms, ['liquid']);
    assert.deepEqual(m.antonyms, ['hello']);
    const waterfall = r.json.results.find((x) => x.id === 7);
    assert.deepEqual(waterfall.meanings, [], 'entries without senses get an empty array');
  });

  test('include_removed lists concepts that left the public set; never-public ones are excluded', async () => {
    const { env } = fresh();
    const without = await call(env, `/api/updates?since=${SINCE_EPOCH}`);
    assert.ok(!('removed' in without.json));
    const r = await call(env, `/api/updates?since=${SINCE_EPOCH}&include_removed=1`);
    // cat (3: unpublished after being public) and tree (5: archived). dog (4) and zebra (6) never were public.
    assert.deepEqual(r.json.removed, [3, 5]);
    assert.ok(!r.json.results.some((x) => [3, 4, 5, 6].includes(x.id)));
  });

  test('every status change reaches the feed in the same write (publish/unpublish/archive/restore)', async () => {
    const { env, db } = fresh();
    const admin = addAdmin(db, { role: 'admin' });
    const post = (p, body) => call(env, p, { method: 'POST', cookie: admin.cookie, body });
    const feed = async () => (await call(env, `/api/updates?since=${SENTINEL}&include_removed=1`)).json;

    const a = await post('/api/admin/entries/3/approve');
    assert.equal(a.status, 200);
    assert.ok(ids({ json: await feed() }).includes(3), 'published concept appears');

    assert.equal((await post('/api/admin/entries/3/unpublish')).status, 200);
    let f = await feed();
    assert.ok(!ids({ json: f }).includes(3));
    assert.ok(f.removed.includes(3), 'unpublished concept is reported as removed');

    assert.equal((await post('/api/admin/entries/2/archive', { reason: 'test' })).status, 200);
    f = await feed();
    assert.ok(f.removed.includes(2));
    assert.equal((await post('/api/admin/entries/2/restore')).status, 200);
    f = await feed();
    assert.ok(ids({ json: f }).includes(2));
  });

  test('rows stored in the legacy space format are found after 014a_normalize_timestamps', async () => {
    const { env, db } = fresh();
    const since = '2026-06-26T10:00:00.000Z'; // same DAY as hello (stored as "2026-06-26 14:42:42")
    // Without 014a, ' ' < 'T' makes the string comparison skip hello - that is why 014a exists.
    applyMigration(db, '014a_normalize_timestamps.sql');
    const after = await call(env, `/api/updates?since=${encodeURIComponent(since)}`);
    const hello = after.json.results.find((x) => x.id === 1);
    assert.ok(hello, 'hello must be returned for a same-day ISO cursor');
    assert.match(hello.updated_at, ISO);

    // never-public rows are deliberately left alone
    assert.equal(db.get('SELECT updated_at FROM entries WHERE id = 7').updated_at, T.dog);
    // idempotent
    const snapshot = JSON.stringify(db.rows('SELECT id, updated_at FROM entries ORDER BY id'));
    applyMigration(db, '014a_normalize_timestamps.sql');
    assert.equal(JSON.stringify(db.rows('SELECT id, updated_at FROM entries ORDER BY id')), snapshot);
  });

  test('data_updated_at is returned and tracks the newest public change', async () => {
    const { env } = fresh();
    const r = await call(env, `/api/updates?since=${SINCE_EPOCH}`);
    assert.equal(r.json.data_updated_at, T.tree, 'the archive of "tree" (2026-08-01) is the latest public change');
  });

  test('validation errors carry code + fields and keep "error"', async () => {
    const { env } = fresh();
    const bad = await call(env, '/api/updates?since=banana');
    assert.equal(bad.status, 400);
    assert.equal(bad.json.code, 'invalid_since');
    assert.equal(typeof bad.json.error, 'string');
    assert.equal(typeof bad.json.fields.since, 'string');
    const badCursor = await call(env, '/api/updates?cursor=%%%');
    assert.equal(badCursor.status, 400);
    assert.equal(badCursor.json.code, 'invalid_cursor');
    const none = await call(env, '/api/updates');
    assert.equal(none.status, 400);
    assert.equal(none.json.code, 'missing_since');
    assert.equal(typeof none.json.error, 'string');
  });

  test('410 resync_required once a concept has ever been physically deleted (e.g. _clear.sql)', async () => {
    const { env, db } = fresh();
    db.run('DELETE FROM entries WHERE concept_id = 6');
    db.run('DELETE FROM concepts WHERE id = 6');
    const stale = await call(env, `/api/updates?since=${SINCE_EPOCH}&include_removed=1`);
    assert.equal(stale.status, 410);
    assert.equal(stale.json.code, 'resync_required');
    // a client that synced after the deletion is fine
    const later = new Date(Date.now() + 3_600_000).toISOString();
    assert.equal((await call(env, `/api/updates?since=${encodeURIComponent(later)}&include_removed=1`)).status, 200);
    // clients that do not ask for removals (the website) are unaffected
    assert.equal((await call(env, `/api/updates?since=${SINCE_EPOCH}`)).status, 200);
  });
});

// ───────────────────────────────────────────────────────────── /api/version
describe('GET /api/version', () => {
  test('reports api version, data_updated_at and approved count', async () => {
    const { env } = fresh();
    const r = await call(env, '/api/version');
    assert.equal(r.status, 200);
    assert.equal(r.json.api_version, 1);
    assert.equal(r.json.data_updated_at, T.tree);
    assert.equal(r.json.approved_entries, 4);
    assert.match(r.headers.get('cache-control') || '', /max-age=60/);
  });
});

// ───────────────────────────────── updated_at bump on EVERY admin write path
describe('every admin write path bumps the parent entry clock', () => {
  // English entry 3 = water (concept 2). Meaning 3 is its only sense.
  const WATER = 3;
  const cases = [];
  const add = (name, run) => cases.push({ name, run });

  const must = (r, status, label) => assert.equal(r.status, status, `${label}: ${r.status} ${r.text}`);

  add('POST entries (create)', async ({ api }) => {
    must(await api('POST', '/api/admin/entries', { english_word: 'newword', mara_word: 'nw', part_of_speech: 'noun', definition: 'd' }), 201, 'create');
    return 'new';
  });
  add('PUT entries (flat fields)', async ({ api }) => {
    must(await api('PUT', '/api/admin/entries/2', { english_word: 'water', mara_word: 'ti', part_of_speech: 'noun', definition: 'A clear liquid, H2O.' }), 200, 'put');
  });
  add('PUT entries (meanings[])', async ({ api }) => {
    must(await api('PUT', '/api/admin/entries/2', { english_word: 'water', mara_word: 'ti', meanings: [{ part_of_speech: 'noun', definition: 'x', example: 'e', synonyms: ['liquid'] }] }), 200, 'put');
  });
  add('POST approve', async ({ api, db }) => {
    db.run("UPDATE entries SET updated_at = ? WHERE id = 5", SENTINEL);
    must(await api('POST', '/api/admin/entries/3/approve'), 200, 'approve');
    return 5;
  });
  add('POST unpublish', async ({ api }) => { must(await api('POST', '/api/admin/entries/2/unpublish'), 200, 'unpublish'); });
  add('POST archive', async ({ api }) => { must(await api('POST', '/api/admin/entries/2/archive', { reason: 'r' }), 200, 'archive'); });
  add('POST restore', async ({ api, db }) => {
    db.run("UPDATE entries SET updated_at = ? WHERE id = 9", SENTINEL);
    must(await api('POST', '/api/admin/entries/5/restore'), 200, 'restore');
    return 9;
  });
  add('POST revisions/:id/approve', async ({ api, env, db }) => {
    const tr = addAdmin(db, { role: 'translator', email: 'tr@example.test' });
    const rev = await call(env, '/api/admin/entries/2', { method: 'PUT', cookie: tr.cookie, body: { english_word: 'water', mara_word: 'ti', part_of_speech: 'noun', definition: 'Proposed.' } });
    must(rev, 202, 'propose');
    db.run('UPDATE entries SET updated_at = ? WHERE id = ?', SENTINEL, WATER);
    must(await api('POST', `/api/admin/revisions/${rev.json.revision_id}/approve`), 200, 'approve revision');
  });

  // enrichment child tables (all four share one config in worker.js)
  for (const [seg, create, update] of [
    ['pronunciations', { ipa: '/wo/' }, { ipa: '/wa/' }],
    ['etymologies', { origin_word: 'wæter' }, { origin_word: 'water' }],
    ['word-forms', { form: 'waters', form_type: 'plural' }, { form: 'watered', form_type: 'past' }],
    ['media', { media_type: 'image', url: 'https://x.test/a.png' }, { media_type: 'image', url: 'https://x.test/b.png' }],
  ]) {
    add(`${seg}: create`, async ({ api }) => { must(await api('POST', `/api/admin/entries/2/${seg}`, create), 201, 'create'); });
    add(`${seg}: update`, async ({ api, db }) => {
      const id = (await api('POST', `/api/admin/entries/2/${seg}`, create)).json.id;
      db.run('UPDATE entries SET updated_at = ? WHERE id = ?', SENTINEL, WATER);
      must(await api('PUT', `/api/admin/${seg}/${id}`, update), 200, 'update');
    });
    add(`${seg}: delete`, async ({ api, db }) => {
      const id = (await api('POST', `/api/admin/entries/2/${seg}`, create)).json.id;
      db.run('UPDATE entries SET updated_at = ? WHERE id = ?', SENTINEL, WATER);
      must(await api('DELETE', `/api/admin/${seg}/${id}`), 200, 'delete');
    });
  }

  // taxonomy assignment
  add('categories: assign to entry', async ({ api }) => {
    const c = await api('POST', '/api/admin/categories', { name: 'Nature' });
    must(await api('POST', '/api/admin/entries/2/categories', { category_id: c.json.id }), 200, 'assign');
  });
  add('categories: unassign from entry', async ({ api, db }) => {
    const c = await api('POST', '/api/admin/categories', { name: 'Nature' });
    await api('POST', '/api/admin/entries/2/categories', { category_id: c.json.id });
    db.run('UPDATE entries SET updated_at = ? WHERE id = ?', SENTINEL, WATER);
    must(await api('DELETE', `/api/admin/entries/2/categories/${c.json.id}`), 200, 'unassign');
  });
  add('categories: delete a category that is assigned', async ({ api, db }) => {
    const c = await api('POST', '/api/admin/categories', { name: 'Nature' });
    await api('POST', '/api/admin/entries/2/categories', { category_id: c.json.id });
    db.run('UPDATE entries SET updated_at = ? WHERE id = ?', SENTINEL, WATER);
    must(await api('DELETE', `/api/admin/categories/${c.json.id}`), 200, 'delete category');
  });
  add('labels: assign to meaning', async ({ api }) => {
    const l = await api('POST', '/api/admin/labels', { name: 'informal' });
    must(await api('POST', '/api/admin/meanings/3/labels', { label_id: l.json.id }), 200, 'assign label');
  });
  add('labels: unassign from meaning', async ({ api, db }) => {
    const l = await api('POST', '/api/admin/labels', { name: 'informal' });
    await api('POST', '/api/admin/meanings/3/labels', { label_id: l.json.id });
    db.run('UPDATE entries SET updated_at = ? WHERE id = ?', SENTINEL, WATER);
    must(await api('DELETE', `/api/admin/meanings/3/labels/${l.json.id}`), 200, 'unassign label');
  });
  add('labels: delete a label that is assigned', async ({ api, db }) => {
    const l = await api('POST', '/api/admin/labels', { name: 'informal' });
    await api('POST', '/api/admin/meanings/3/labels', { label_id: l.json.id });
    db.run('UPDATE entries SET updated_at = ? WHERE id = ?', SENTINEL, WATER);
    must(await api('DELETE', `/api/admin/labels/${l.json.id}`), 200, 'delete label');
  });

  for (const c of cases) {
    test(c.name, async () => {
      const { env, db } = fresh();
      const admin = addAdmin(db, { role: 'admin' });
      const api = (method, p, body) => call(env, p, { method, cookie: admin.cookie, body });
      db.run('UPDATE entries SET updated_at = ? WHERE id = ?', SENTINEL, WATER);
      const target = await c.run({ api, env, db });
      if (target === 'new') {
        const row = db.get("SELECT updated_at FROM entries WHERE headword = 'newword' AND language_id = 1");
        assert.match(row.updated_at, ISO);
        return;
      }
      const entryId = typeof target === 'number' ? target : WATER;
      const { updated_at } = db.get('SELECT updated_at FROM entries WHERE id = ?', entryId);
      assert.match(updated_at, ISO, 'must be an ISO-8601 UTC instant');
      assert.ok(updated_at > SENTINEL, `entry ${entryId} updated_at was not bumped (${updated_at})`);
    });
  }

  test('a bump makes the entry show up in /api/updates from a cursor taken before it', async () => {
    const { env, db } = fresh();
    const admin = addAdmin(db, { role: 'admin' });
    const before = (await call(env, `/api/updates?since=${SINCE_EPOCH}`)).json.data_updated_at;
    const r = await call(env, '/api/admin/entries/2/pronunciations', { method: 'POST', cookie: admin.cookie, body: { ipa: '/wo/' } });
    assert.equal(r.status, 201);
    const after = await call(env, `/api/updates?since=${encodeURIComponent(before)}`);
    assert.ok(ids(after).includes(2), 'water must be re-sent after its pronunciation changed');
  });
});

// ───────────────────────────────────────────────────── data-fix scripts
describe('014b_dedupe_meanings.sql', () => {
  test('removes the duplicated "hello" sense, keeps examples, bumps the entry, is idempotent', () => {
    const { db } = fresh();
    db.run("INSERT INTO examples (meaning_id, language_id, sentence, display_order) VALUES (2, 2, 'Chibai!', 1)"); // only on the surplus row
    db.run('UPDATE entries SET updated_at = ? WHERE id = 1', SENTINEL);
    assert.equal(db.rows('SELECT id FROM meanings WHERE entry_id = 1').length, 2);

    applyMigration(db, '014b_dedupe_meanings.sql');

    assert.deepEqual(db.rows('SELECT id FROM meanings WHERE entry_id = 1').map((r) => r.id), [1], 'lowest id is kept');
    assert.deepEqual(db.rows('SELECT sentence FROM examples WHERE meaning_id = 1 ORDER BY sentence').map((r) => r.sentence),
      ['Chibai!', 'Samaw!'], 'the identical example is dropped, the unique one is moved');
    assert.equal(db.rows('SELECT id FROM examples WHERE meaning_id = 2').length, 0);
    assert.ok(db.get('SELECT updated_at FROM entries WHERE id = 1').updated_at > SENTINEL, 'clients resync the entry');

    const state = JSON.stringify([db.rows('SELECT * FROM meanings'), db.rows('SELECT * FROM examples')]);
    applyMigration(db, '014b_dedupe_meanings.sql');
    assert.equal(JSON.stringify([db.rows('SELECT * FROM meanings'), db.rows('SELECT * FROM examples')]), state);
  });

  test('does not touch senses that merely share a part of speech', () => {
    const { db } = fresh();
    db.run("INSERT INTO meanings (id, uuid, entry_id, part_of_speech, definition, display_order) VALUES (50, 'm-50', 1, 'interjection', 'A different sense.', 2)");
    applyMigration(db, '014b_dedupe_meanings.sql');
    assert.deepEqual(db.rows('SELECT id FROM meanings WHERE entry_id = 1 ORDER BY id').map((r) => r.id), [1, 50]);
  });
});

describe('admin write path no longer creates duplicate senses', () => {
  test('PUT with two identical meanings stores one', async () => {
    const { env, db } = fresh();
    const admin = addAdmin(db, { role: 'admin' });
    const m = { part_of_speech: 'noun', definition: 'A clear liquid.' };
    const r = await call(env, '/api/admin/entries/2', { method: 'PUT', cookie: admin.cookie, body: { english_word: 'water', mara_word: 'ti', meanings: [m, { ...m }] } });
    assert.equal(r.status, 200);
    assert.equal(db.rows('SELECT id FROM meanings WHERE entry_id = 3').length, 1);
  });
});

// ───────────────────────────────────────────── privacy: rate-limit keys
describe('rate-limit tables no longer hold raw IPs or emails', () => {
  const IP = '203.0.113.7';
  const HEX = /^[0-9a-f]{32}$/;

  test('login, feedback, suggestions, request-otp, forgot-password store keyed hashes', async () => {
    const restore = stubNetwork();
    try {
      const { env, db } = fresh();
      await call(env, '/api/auth/login', { method: 'POST', ip: IP, body: { email: 'nobody@example.test', password: 'x' } });
      await call(env, '/api/feedback', { method: 'POST', ip: IP, body: { subject: 's', message: 'm', turnstile_token: 't' } });
      await call(env, '/api/suggestions', { method: 'POST', ip: IP, body: { source_word: 'w', source_lang: 'en', suggested_definition: 'd', turnstile_token: 't' } });
      await call(env, '/api/auth/request-otp', { method: 'POST', ip: IP, body: { name: 'N', email: 'person@example.org', turnstile_token: 't' } });
      await call(env, '/api/auth/forgot-password', { method: 'POST', ip: IP, body: { email: 'person@example.org' } });

      const check = (table, col) => {
        const rows = db.rows(`SELECT ${col} AS k FROM ${table}`);
        assert.equal(rows.length, 1, `${table} should have one counter row`);
        assert.match(rows[0].k, HEX, `${table}.${col} must be a keyed hash`);
        assert.notEqual(rows[0].k, IP);
        assert.ok(!rows[0].k.includes('person@example.org'));
      };
      check('admin_login_rate_limits', 'ip_hash');
      check('feedback_rate_limits', 'ip_hash');
      check('suggestion_rate_limits', 'ip_hash');
      check('otp_request_rate_limits', 'ip_hash');
      check('forgot_password_rate_limits', 'ip_hash');
      check('otp_email_rate_limits', 'email');
    } finally { restore(); }
  });

  test('limiter still works on hashed keys (21st login attempt from one IP is 429)', async () => {
    const { env } = fresh();
    let last;
    for (let i = 0; i < 21; i++) last = await call(env, '/api/auth/login', { method: 'POST', ip: IP, body: { email: 'a@b.example.test', password: 'x' } });
    assert.equal(last.status, 429);
    const other = await call(env, '/api/auth/login', { method: 'POST', ip: '198.51.100.9', body: { email: 'a@b.example.test', password: 'x' } });
    assert.equal(other.status, 401, 'a different IP is not affected');
  });

  test('IP keys are salted per UTC day (cannot be correlated across days)', async () => {
    const { env, db } = fresh();
    mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 13, 12, 0, 0) });
    try {
      await call(env, '/api/auth/login', { method: 'POST', ip: IP, body: { email: 'a@b.example.test', password: 'x' } });
      mock.timers.setTime(Date.UTC(2026, 10, 14, 12, 0, 0));
      await call(env, '/api/auth/login', { method: 'POST', ip: IP, body: { email: 'a@b.example.test', password: 'x' } });
    } finally { mock.timers.reset(); }
    const keys = db.rows('SELECT ip_hash FROM admin_login_rate_limits').map((r) => r.ip_hash);
    assert.equal(keys.length, 2);
    assert.notEqual(keys[0], keys[1]);
  });

  test('rows older than 48 h are purged on every check; recent ones are kept', async () => {
    const { env, db } = fresh();
    const ago = (h) => new Date(Date.now() - h * 3_600_000).toISOString().slice(0, 19).replace('T', ' ');
    db.run("INSERT INTO admin_login_rate_limits (ip_hash, count, window_start) VALUES ('stale', 3, ?)", ago(72));
    db.run("INSERT INTO admin_login_rate_limits (ip_hash, count, window_start) VALUES ('recent', 3, ?)", ago(5));
    await call(env, '/api/auth/login', { method: 'POST', ip: IP, body: { email: 'a@b.example.test', password: 'x' } });
    const keys = db.rows('SELECT ip_hash FROM admin_login_rate_limits').map((r) => r.ip_hash);
    assert.ok(!keys.includes('stale'));
    assert.ok(keys.includes('recent'));
  });

  test('014c empties counters written by the old code', () => {
    const { db } = fresh();
    db.run("INSERT INTO admin_login_rate_limits (ip_hash, count) VALUES ('203.0.113.7', 4)");
    db.run("INSERT INTO otp_email_rate_limits (email, count) VALUES ('person@example.org', 2)");
    applyMigration(db, '014c_purge_raw_ip_rate_limits.sql');
    assert.equal(db.rows('SELECT * FROM admin_login_rate_limits').length, 0);
    assert.equal(db.rows('SELECT * FROM otp_email_rate_limits').length, 0);
  });
});

// ───────────────────────────────────────────── migration 014 itself
describe('migration 014', () => {
  const triggers = (db) => db.rows("SELECT name FROM sqlite_master WHERE type = 'trigger'").map((r) => r.name);

  test('is idempotent, and its .down.sql removes every object it created (round trip)', () => {
    const db = createTestDb({ foundations: false });
    assert.ok(!triggers(db).some((n) => n.startsWith('trg_bump_')));
    applyMigration(db, '014_foundations.sql');
    applyMigration(db, '014_foundations.sql'); // second run must not throw
    assert.equal(triggers(db).filter((n) => n.startsWith('trg_bump_')).length, 27);
    assert.ok(triggers(db).includes('trg_concepts_after_delete'));
    assert.ok(db.get("SELECT 1 AS x FROM sqlite_master WHERE name = 'meta'"));

    applyMigration(db, '014_foundations.down.sql');
    assert.deepEqual(triggers(db).filter((n) => n.startsWith('trg_bump_') || n === 'trg_concepts_after_delete'), []);
    assert.equal(db.get("SELECT 1 AS x FROM sqlite_master WHERE name IN ('meta', 'idx_entries_public_updated', 'idx_entries_approved_updated')"), null);
    assert.ok(triggers(db).includes('trg_entries_fts_after_insert'), 'pre-existing triggers are untouched');

    applyMigration(db, '014_foundations.sql'); // and it can be re-applied
    assert.equal(triggers(db).filter((n) => n.startsWith('trg_bump_')).length, 27);
  });

  test('the PRODUCTION feed queries use the tiny partial indexes (never a scan of the 121k pending rows)', () => {
    const { db } = fresh();
    const plan = (sql, ...p) => db.rows(`EXPLAIN QUERY PLAN ${sql}`, ...p).map((r) => r.detail);
    const check = (name, sql, binds, index) => {
      const steps = plan(sql, ...binds);
      const main = steps.find((d) => /^(SEARCH|SCAN) (e|entries)\b/.test(d));
      assert.ok(main && main.includes(index), `${name}: expected the outer loop on ${index}\n${steps.join('\n')}`);
      // a table scan is "SCAN entries" with no "USING ... INDEX"; scanning the tiny partial index is fine
      assert.ok(!steps.some((d) => /idx_entries_language_id|^SCAN (e|entries)\s*$/.test(d)), `${name}: must not use the language_id index or scan the table\n${steps.join('\n')}`);
    };
    check('approvedSince', SQL.approvedSince, [SENTINEL, 201, 0], 'idx_entries_approved_updated');
    check('approvedCursor', SQL.approvedCursor, [SENTINEL, 1, 201], 'idx_entries_approved_updated');
    check('removed', SQL.removed, [SENTINEL, 5001], 'idx_entries_public_updated');
    check('maxPublic', SQL.maxPublic, [], 'idx_entries_public_updated');
    check('maxApproved', SQL.maxApproved, [], 'idx_entries_approved_updated');
    check('approvedCount', SQL.approvedCount, [], 'idx_entries_approved_updated');
    // the paged queries are ordered by the index itself - no sorting step
    assert.ok(!plan(SQL.approvedSince, SENTINEL, 201, 0).some((d) => /TEMP B-TREE/.test(d)));
  });

  test('deploying the Worker BEFORE migration 014 never breaks the feed (falls back to un-pinned queries)', async () => {
    const db = createTestDb({ foundations: false });
    seedDictionary(db);
    const env = makeEnv(db);
    const r = await call(env, `/api/updates?since=${SINCE_EPOCH}&include_removed=1`);
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(ids(r), [1, 7, 8, 2]);
    assert.deepEqual(r.json.removed, [3, 5]);
    assert.equal((await call(env, '/api/version')).status, 200);
  });
});

// ───────────────────────────────────────────── hostname / route
describe('deployment config', () => {
  const toml = readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../wrangler.toml'), 'utf8');
  test('review configuration has no live routes and uses a dummy D1 ID', () => {
    assert.doesNotMatch(toml, /^routes\s*=|^route\s*=|^account_id\s*=/m);
    assert.match(toml, /^name\s*=\s*"haolei-dictionary-example"\s*$/m);
    assert.match(toml, /^database_id\s*=\s*"00000000-0000-4000-8000-000000000001"/m);
  });
  test('public Workers.dev and previews are disabled for the source review', () => {
    assert.match(toml, /^workers_dev\s*=\s*false\s*$/m);
    assert.match(toml, /^preview_urls\s*=\s*false\s*$/m);
    assert.ok(toml.search(/^workers_dev\s*=/m) < toml.search(/^\[\[/m));
  });
});

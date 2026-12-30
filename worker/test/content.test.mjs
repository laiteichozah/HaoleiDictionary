// F5 (topics / categories) and F6 (word of the day, recent, changelog). Written BEFORE the implementation.
//
//   node --import ./test/helpers/register.mjs --test test/content.test.mjs
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { gunzipSync } from 'node:zlib';
import { createTestDb, seedDictionary, applyMigration, readMigration } from './helpers/db.mjs';
import { makeEnv, call, callRaw } from './helpers/app.mjs';
import { fakeR2 } from './helpers/r2.mjs';
import { runSnapshotTick, SNAPSHOT_FORMAT } from '../src/snapshot.mjs';

const ROW_KEYS = ['id', 'english_word', 'mara_word', 'part_of_speech', 'definition', 'example_sentence', 'updated_at'];
const DAY = 86_400_000;
const today = () => new Date().toISOString().slice(0, 10);
const shift = (d, n) => new Date(Date.parse(`${d}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);

/**
 * Seeded dictionary (approved: hello=1, water=2, waterfall=7, liquid=8; pending: cat=3, dog=4, zebra=6; archived: tree=5)
 * plus categories: Nature{water, liquid, dog(pending), tree(archived)}, Greetings{hello}, Empty{}, and two names that
 * collide as slugs ("Food & Drink", "Food-Drink").
 */
function setup(extra = {}, { migrate017 = true } = {}) {
  const db = createTestDb();
  applyMigration(db, '015_app_feedback.sql'); applyMigration(db, '016_snapshots.sql');
  if (migrate017) applyMigration(db, '017_content_features.sql');
  seedDictionary(db);
  const s = db.sqlite;
  const clocks = s.prepare('SELECT id, updated_at FROM entries').all();
  s.exec("INSERT INTO categories (id, name) VALUES (1, 'Nature'), (2, 'Greetings'), (3, 'Empty'), (4, 'Food & Drink'), (5, 'Food-Drink')");
  for (const [entry, cat] of [[3, 1], [15, 1], [1, 2], [7, 1], [9, 1]]) s.prepare('INSERT INTO entry_categories (entry_id, category_id) VALUES (?, ?)').run(entry, cat);
  for (const c of clocks) s.prepare('UPDATE entries SET updated_at = ? WHERE id = ?').run(c.updated_at, c.id);   // undo the change-clock triggers
  return { db, env: makeEnv(db, extra) };
}

/** extra approved English+Mara entries (concept ids from firstId), each with a definition */
function addApproved(db, n, firstId = 100) {
  const s = db.sqlite;
  for (let i = 0; i < n; i++) {
    const c = firstId + i;
    s.prepare("INSERT INTO concepts (id, uuid, created_at) VALUES (?, ?, '2026-01-01 00:00:00')").run(c, `c-${c}`);
    for (const [lang, id, word] of [[1, 1000 + c * 2, `word${c}`], [2, 1001 + c * 2, `mara${c}`]]) {
      s.prepare("INSERT INTO entries (id, uuid, headword, language_id, status, version, approved_by, approved_at, updated_by, created_at, concept_id, updated_at) VALUES (?, ?, ?, ?, 'approved', 1, 'seed@test', '2026-05-01T00:00:00.000Z', 'seed@test', '2026-01-01', ?, '2026-05-01T00:00:00.000Z')")
        .run(id, `e-${id}`, word, lang, c);
    }
    s.prepare("INSERT INTO meanings (entry_id, uuid, part_of_speech, definition, display_order) VALUES (?, ?, 'noun', ?, 0)").run(1000 + c * 2, `m-${c}`, `definition ${c}`);
  }
}

const ids = (r) => r.json.results.map((x) => x.id);

// ─────────────────────────────────────────────────────────── migration 017
describe('migration 017', () => {
  test('adds word_of_the_day and snapshots.format (existing snapshots stay format 1); down removes them', () => {
    const db = createTestDb();
    applyMigration(db, '016_snapshots.sql');
    db.sqlite.prepare("INSERT INTO snapshots (version, status) VALUES (1, 'ready')").run();
    applyMigration(db, '017_content_features.sql');
    assert.equal(db.rows('SELECT format FROM snapshots')[0].format, 1);
    assert.deepEqual(db.rows('PRAGMA table_info(word_of_the_day)').map((c) => c.name), ['date', 'concept_id', 'created_at']);
    db.sqlite.exec(readMigration('017_content_features.down.sql'));
    assert.equal(db.rows("SELECT name FROM sqlite_master WHERE name = 'word_of_the_day'").length, 0);
    assert.ok(!db.rows('PRAGMA table_info(snapshots)').some((c) => c.name === 'format'));
    assert.equal(db.rows('SELECT COUNT(*) n FROM snapshots')[0].n, 1, 'snapshot rows survive');
  });
});

// ────────────────────────────────────────────────────── F5: GET /api/categories
describe('GET /api/categories', () => {
  test('[{id,name,slug,count}], only APPROVED entries counted, empty categories left out, ordered by name', async () => {
    const { env } = setup();
    const r = await call(env, '/api/categories');
    assert.equal(r.status, 200);
    assert.ok(Array.isArray(r.json), 'a bare array, as specified');
    assert.deepEqual(r.json, [
      { id: 2, name: 'Greetings', slug: 'greetings', count: 1 },
      { id: 1, name: 'Nature', slug: 'nature', count: 2 },          // water + liquid; the pending dog and archived tree do not count
    ]);
  });

  test('lang=mrh counts only entries that have a Mara word; lang defaults to en; a bad lang is 400', async () => {
    const { env, db } = setup();
    // an approved concept with NO Mara entry, in Nature
    db.sqlite.prepare("INSERT INTO concepts (id, uuid, created_at) VALUES (50, 'c-50', '2026-01-01')").run();
    db.sqlite.prepare("INSERT INTO entries (id, uuid, headword, language_id, status, version, approved_by, approved_at, created_at, concept_id, updated_at) VALUES (500, 'e-500', 'tide', 1, 'approved', 1, 'x', '2026-06-26T14:42:42.739Z', '2026-01-01', 50, '2026-06-01T00:00:00.000Z')").run();
    db.sqlite.prepare('INSERT INTO entry_categories (entry_id, category_id) VALUES (500, 1)').run();
    const en = (await call(env, '/api/categories?lang=en')).json.find((c) => c.id === 1);
    const mrh = (await call(env, '/api/categories?lang=mrh')).json.find((c) => c.id === 1);
    assert.equal(en.count, 3); assert.equal(mrh.count, 2);
    assert.equal((await call(env, '/api/categories')).json.find((c) => c.id === 1).count, 3, 'default is en');
    const bad = await call(env, '/api/categories?lang=fr');
    assert.equal(bad.status, 400); assert.equal(bad.json.code, 'validation_failed'); assert.ok('lang' in bad.json.fields);
  });

  test('slugs: lower-case, URL friendly, accents kept, stable and unique even when names collide', async () => {
    const { env, db } = setup();
    db.sqlite.exec("INSERT INTO categories (id, name) VALUES (6, 'Tlâh  Ô!'), (7, '???')");
    // give every category one approved entry so all of them are listed
    for (const cat of [3, 4, 5, 6, 7]) db.sqlite.prepare('INSERT INTO entry_categories (entry_id, category_id) VALUES (3, ?)').run(cat);
    const slugs = Object.fromEntries((await call(env, '/api/categories')).json.map((c) => [c.id, c.slug]));
    assert.equal(slugs[4], 'food-drink');
    assert.equal(slugs[5], 'food-drink-5', 'the later one of two colliding names gets its id appended');
    assert.equal(slugs[6], 'tlâh-ô', 'Unicode letters survive: Mara accents are never stripped');
    assert.equal(slugs[7], 'category-7', 'a name with no letters falls back to the id');
    assert.equal(new Set(Object.values(slugs)).size, Object.values(slugs).length);
  });

  test('cacheable: Cache-Control, ETag, 304', async () => {
    const { env } = setup();
    const first = await call(env, '/api/categories');
    assert.match(first.headers.get('Cache-Control'), /public, max-age=\d+/);
    const again = await call(env, '/api/categories', { headers: { 'If-None-Match': first.headers.get('ETag') } });
    assert.equal(again.status, 304);
  });
});

// ──────────────────────────────────── F5: GET /api/categories/{id}/words
describe('GET /api/categories/{id}/words', () => {
  test('rows have the /api/updates row shape; alphabetical; only approved; envelope {category,count,results,hasMore,next_cursor}', async () => {
    const { env } = setup();
    const r = await call(env, '/api/categories/1/words');
    assert.equal(r.status, 200);
    assert.deepEqual(Object.keys(r.json), ['category', 'count', 'results', 'hasMore', 'next_cursor']);
    assert.deepEqual(r.json.category, { id: 1, name: 'Nature', slug: 'nature', count: 2 });
    assert.deepEqual(r.json.results.map((x) => x.english_word), ['liquid', 'water']);
    assert.deepEqual(Object.keys(r.json.results[1]), ROW_KEYS);
    assert.equal(r.json.results[1].mara_word, 'ti'); assert.equal(r.json.results[1].definition, 'A clear liquid.');
    assert.equal(r.json.hasMore, false);
  });

  test('limit + cursor visit every row exactly once; hasMore is exact', async () => {
    const { env, db } = setup();
    addApproved(db, 5, 100);
    for (let c = 100; c < 105; c++) db.sqlite.prepare('INSERT INTO entry_categories (entry_id, category_id) VALUES (?, 1)').run(1000 + c * 2);
    const seen = []; let cursor = null; let pages = 0; let sawMore = [];
    do {
      const r = await call(env, `/api/categories/1/words?limit=3${cursor ? `&cursor=${cursor}` : ''}`);
      assert.equal(r.status, 200);
      seen.push(...r.json.results.map((x) => x.english_word)); sawMore.push(r.json.hasMore);
      cursor = r.json.hasMore ? r.json.next_cursor : null; pages++;
    } while (cursor && pages < 10);
    assert.equal(seen.length, 7); assert.equal(new Set(seen).size, 7);
    assert.deepEqual(seen, [...seen].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase())), 'alphabetical across pages');
    assert.deepEqual(sawMore, [true, true, false]);
  });

  test('include=meanings adds meanings[] with ids', async () => {
    const { env } = setup();
    const water = (await call(env, '/api/categories/1/words?include=meanings')).json.results.find((x) => x.english_word === 'water');
    assert.deepEqual(water.meanings, [{ id: 3, part_of_speech: 'noun', definition: 'A clear liquid.', examples: ['Ti a dei.'], translations: [], synonyms: ['liquid'], antonyms: ['hello'] }]);
  });

  test('an existing category without approved words is 200 and empty; unknown or non-numeric ids are 404; a bad cursor is 400', async () => {
    const { env } = setup();
    const empty = await call(env, '/api/categories/3/words');
    assert.equal(empty.status, 200); assert.deepEqual(empty.json.results, []); assert.equal(empty.json.category.count, 0); assert.equal(empty.json.next_cursor, null);
    const missing = await call(env, '/api/categories/999/words');
    assert.equal(missing.status, 404); assert.equal(missing.json.code, 'not_found');
    assert.equal((await call(env, '/api/categories/abc/words')).status, 404);
    const bad = await call(env, '/api/categories/1/words?cursor=%25%25');
    assert.equal(bad.status, 400); assert.equal(bad.json.code, 'invalid_cursor');
  });
});

// ───────────────────────────── F5: include=categories + the snapshot
describe('categories in /api/updates and in the snapshot', () => {
  test('/api/updates?include=categories adds categories:[ids]; without it the rows are exactly as before', async () => {
    const { env } = setup();
    const withCats = await call(env, '/api/updates?since=1970-01-01T00:00:00.000Z&include=categories');
    const byId = Object.fromEntries(withCats.json.results.map((r) => [r.id, r]));
    assert.deepEqual(byId[2].categories, [1]); assert.deepEqual(byId[1].categories, [2]); assert.deepEqual(byId[7].categories, []);
    assert.deepEqual(withCats.json.include, ['categories']);
    const both = await call(env, '/api/updates?since=1970-01-01T00:00:00.000Z&include=meanings,categories');
    assert.ok(both.json.results[0].meanings && both.json.results[0].categories);
    const plain = await call(env, '/api/updates?since=1970-01-01T00:00:00.000Z');
    assert.deepEqual(Object.keys(plain.json.results[0]), ROW_KEYS, 'the website keeps working unchanged');
  });

  test('assigning or removing a category moves the change clock, so the app re-syncs that word', async () => {
    const { env, db } = setup();
    const before = (await call(env, '/api/version')).json.data_updated_at;
    db.sqlite.prepare('INSERT INTO entry_categories (entry_id, category_id) VALUES (3, 2)').run();
    const feed = await call(env, `/api/updates?since=${before}&include=categories`);
    assert.deepEqual(feed.json.results.find((r) => r.id === 2).categories, [1, 2]);
  });

  async function publish(env, db, extra) {
    const r2 = fakeR2();
    const e = { ...env, SNAPSHOTS: r2, ...extra };
    assert.equal((await runSnapshotTick(e, Date.UTC(2026, 10, 13))).action, 'published');
    const info = (await call(e, '/api/snapshot')).json;
    const file = await callRaw(e, new URL(info.url).pathname);
    return { e, r2, info, data: JSON.parse(gunzipSync(file.bytes).toString('utf8')) };
  }

  test('every snapshot entry carries categories:[ids]', async () => {
    const { env, db } = setup();
    const { data } = await publish(env, db);
    const byId = Object.fromEntries(data.entries.map((e) => [e.id, e]));
    assert.deepEqual(byId[2].categories, [1]); assert.deepEqual(byId[1].categories, [2]); assert.deepEqual(byId[8].categories, [1]); assert.deepEqual(byId[7].categories, []);
    assert.deepEqual(Object.keys(byId[2]).slice(-3), ['updated_at', 'meanings', 'categories']);
  });

  test('a snapshot published in the OLD format is rebuilt once, even though the data did not change', async () => {
    const { env, db } = setup({ SNAPSHOT_MIN_INTERVAL_MIN: '0' });
    const { e } = await publish(env, db);
    db.sqlite.prepare('UPDATE snapshots SET format = 1').run();           // what production holds: version 1, built before categories
    const first = await runSnapshotTick(e, Date.UTC(2026, 10, 14));
    assert.equal(first.action, 'published');
    assert.equal(db.rows('SELECT format FROM snapshots WHERE version = 2')[0].format, SNAPSHOT_FORMAT);
    assert.equal((await runSnapshotTick(e, Date.UTC(2026, 10, 15))).action, 'idle', 'and not again');
  });

  test('a snapshot published in format 2 (before the Mara words of each sense) is rebuilt once as well', async () => {
    const { env, db } = setup({ SNAPSHOT_MIN_INTERVAL_MIN: '0' });
    const { e } = await publish(env, db);
    db.sqlite.prepare('UPDATE snapshots SET format = 2').run();           // what production held until translations were added
    assert.equal((await runSnapshotTick(e, Date.UTC(2026, 10, 14))).action, 'published');
    assert.equal(db.rows('SELECT format FROM snapshots WHERE version = 2')[0].format, SNAPSHOT_FORMAT);
    assert.equal((await runSnapshotTick(e, Date.UTC(2026, 10, 15))).action, 'idle');
  });

  test('before migration 017 the snapshot job does nothing (and the published snapshot keeps being served)', async () => {
    const { env, db } = setup({}, { migrate017: false });
    const r2 = fakeR2();
    const e = { ...env, SNAPSHOTS: r2 };
    assert.equal((await runSnapshotTick(e)).action, 'migration_required');
    db.sqlite.prepare("INSERT INTO snapshots (version, status, data_updated_at, entries, bytes, sha256, r2_key, finished_at) VALUES (1, 'ready', 'x', 4, 10, 'ab', 'snapshot-v1.json.gz', '2026-11-01T00:00:00.000Z')").run();
    assert.equal((await call(e, '/api/snapshot')).status, 200);
  });
});

// ───────────────────────────────────────── F6: GET /api/word-of-the-day
describe('GET /api/word-of-the-day', () => {
  const KEYS = ['date', ...ROW_KEYS, 'meanings'];

  test('one approved entry in the /api/updates row shape + meanings (with ids), for today (UTC) by default', async () => {
    const { env } = setup();
    const r = await call(env, '/api/word-of-the-day');
    assert.equal(r.status, 200);
    assert.deepEqual(Object.keys(r.json), KEYS);
    assert.equal(r.json.date, today());
    assert.ok([1, 2, 7, 8].includes(r.json.id), 'an approved entry');
    assert.ok(Array.isArray(r.json.meanings) && r.json.meanings.every((m) => Number.isInteger(m.id)));
  });

  test('prefers entries that have BOTH a definition and an example', async () => {
    const { env } = setup();
    // hello (1) and water (2) have both; liquid (8) has no example; waterfall (7) has nothing
    for (const d of [shift(today(), -1), today(), shift(today(), 1)].slice(0, 1)) {
      assert.ok([1, 2].includes((await call(env, `/api/word-of-the-day?date=${d}`)).json.id));
    }
  });

  test('stable: the same date always gives the same word, it is stored once, and simultaneous requests agree', async () => {
    const { env, db } = setup();
    const results = await Promise.all(Array.from({ length: 5 }, () => call(env, `/api/word-of-the-day?date=${today()}`)));
    assert.equal(new Set(results.map((r) => r.json.id)).size, 1);
    assert.equal((await call(env, `/api/word-of-the-day?date=${today()}`)).json.id, results[0].json.id);
    assert.equal(db.rows('SELECT COUNT(*) n FROM word_of_the_day')[0].n, 1);
  });

  test('yesterday, today and tomorrow are accepted (clients in other time zones) and give three different words', async () => {
    const { env } = setup();
    const picks = [];
    for (const n of [0, 1, -1]) { const r = await call(env, `/api/word-of-the-day?date=${shift(today(), n)}`); assert.equal(r.status, 200, `offset ${n}`); picks.push(r.json.id); }
    assert.equal(new Set(picks).size, 3);
  });

  test('anything else is a 400: out of range, malformed, impossible, empty', async () => {
    const { env } = setup();
    for (const [d, code] of [[shift(today(), 2), 'date_out_of_range'], [shift(today(), -2), 'date_out_of_range'], ['20261113', 'invalid_date'],
      ['yesterday', 'invalid_date'], ['2026-02-30', 'invalid_date'], ['2026-13-01', 'invalid_date'], ['', 'invalid_date']]) {
      const r = await call(env, `/api/word-of-the-day?date=${encodeURIComponent(d)}`);
      assert.equal(r.status, 400, d); assert.equal(r.json.code, code, d); assert.ok('date' in r.json.fields, d);
    }
  });

  test('never repeats within 365 days: with 364 earlier picks recorded, the next one is a word not shown in that window', async () => {
    const { env, db } = setup();
    addApproved(db, 396, 100);                                           // 400 approved entries in all
    const insert = db.sqlite.prepare('INSERT INTO word_of_the_day (date, concept_id) VALUES (?, ?)');
    const used = new Set();
    for (let k = 1; k <= 364; k++) { const c = 100 + k - 1; insert.run(shift(today(), -k), c); used.add(c); }
    const r = await call(env, `/api/word-of-the-day?date=${today()}`);
    assert.equal(r.status, 200);
    assert.ok(!used.has(r.json.id), `concept ${r.json.id} was already shown in the last 364 days`);
    assert.ok([1, 2].includes(r.json.id), 'and among the unused ones it prefers a word with a definition and an example');
  });

  test('a small dictionary cycles through every word before repeating (it can never have 365 distinct ones)', async () => {
    const { env, db } = setup();
    db.sqlite.prepare('UPDATE entries SET status = \'pending\' WHERE concept_id NOT IN (1, 2)').run();   // 2 approved entries
    const t = today();
    const a = (await call(env, `/api/word-of-the-day?date=${t}`)).json.id;
    const next = (await call(env, `/api/word-of-the-day?date=${shift(t, 1)}`)).json.id;
    const prev = (await call(env, `/api/word-of-the-day?date=${shift(t, -1)}`)).json.id;
    assert.notEqual(a, next); assert.notEqual(a, prev);
  });

  test('if the stored word is un-published later, the date gets a replacement that is approved (and then stays stable)', async () => {
    const { env, db } = setup();
    const first = (await call(env, `/api/word-of-the-day?date=${today()}`)).json.id;
    db.sqlite.prepare("UPDATE entries SET status = 'pending' WHERE concept_id = ?").run(first);
    const second = await call(env, `/api/word-of-the-day?date=${today()}`);
    assert.equal(second.status, 200); assert.notEqual(second.json.id, first);
    assert.equal((await call(env, `/api/word-of-the-day?date=${today()}`)).json.id, second.json.id);
    assert.equal(db.rows('SELECT COUNT(*) n FROM word_of_the_day')[0].n, 1);
  });

  test('no approved entries -> 404 no_entries; migration 017 missing -> 503 migration_required', async () => {
    const empty = setup();
    empty.db.sqlite.prepare("UPDATE entries SET status = 'pending'").run();
    const r = await call(empty.env, '/api/word-of-the-day');
    assert.equal(r.status, 404); assert.equal(r.json.code, 'no_entries');
    const old = setup({}, { migrate017: false });
    const m = await call(old.env, '/api/word-of-the-day');
    assert.equal(m.status, 503); assert.equal(m.json.code, 'migration_required');
  });

  test('cacheable: public, ETag, 304', async () => {
    const { env } = setup();
    const first = await call(env, `/api/word-of-the-day?date=${today()}`);
    assert.match(first.headers.get('Cache-Control'), /public, max-age=\d+/);
    const again = await call(env, `/api/word-of-the-day?date=${today()}`, { headers: { 'If-None-Match': first.headers.get('ETag') } });
    assert.equal(again.status, 304);
  });
});

// ─────────────────────────── F6: the word of the day is never an offensive or distressing word
describe('the word of the day is never an offensive or distressing word', () => {
  const wotd = (env, date = today()) => call(env, `/api/word-of-the-day?date=${date}`);
  /** The word the picker takes on `date` in an untouched dictionary: the one every test below then makes unsuitable. */
  async function naturalPick(date = today()) { return (await wotd(setup().env, date)).json.id; }
  const english = (db, concept) => db.sqlite.prepare('SELECT id FROM entries WHERE concept_id = ? AND language_id = 1').get(concept).id;

  test('a word whose headword is on the list is skipped, and the next candidate is taken', async () => {
    const first = await naturalPick();
    const { env, db } = setup();
    db.sqlite.prepare("UPDATE entries SET headword = 'bastard' WHERE concept_id = ? AND language_id = 1").run(first);
    const r = await wotd(env);
    assert.equal(r.status, 200);
    assert.notEqual(r.json.id, first);
    assert.notEqual(r.json.english_word, 'bastard');
  });

  test('a word with an offensive or distressing definition, usage note or example is skipped', async () => {
    const first = await naturalPick();
    for (const [column, table] of [['definition', 'meanings'], ['usage_note', 'meanings']]) {
      const { env, db } = setup();
      db.sqlite.prepare(`UPDATE ${table} SET ${column} = 'to murder a person' WHERE entry_id = ?`).run(english(db, first));
      assert.notEqual((await wotd(env)).json.id, first, `${table}.${column}`);
    }
    const { env, db } = setup();
    db.sqlite.prepare("UPDATE examples SET sentence = 'They will torture him.' WHERE meaning_id IN (SELECT id FROM meanings WHERE entry_id = ?)").run(english(db, first));
    assert.notEqual((await wotd(env)).json.id, first, 'examples.sentence');
  });

  test('a word with an offensive usage label is skipped; informal, slang or British labels do not matter', async () => {
    const first = await naturalPick();
    const label = (db, name) => {
      db.sqlite.prepare('INSERT INTO labels (name) VALUES (?)').run(name);
      db.sqlite.prepare('INSERT INTO meaning_labels (meaning_id, label_id) SELECT m.id, l.id FROM meanings m, labels l WHERE m.entry_id = ? AND l.name = ?').run(english(db, first), name);
    };
    const harmless = setup();
    for (const name of ['informal', 'slang', 'British']) label(harmless.db, name);
    assert.equal((await wotd(harmless.env)).json.id, first, 'ordinary labels change nothing');

    for (const name of ['offensive', 'Derogatory', 'Vulgar slang']) {
      const { env, db } = setup();
      label(db, name);
      assert.notEqual((await wotd(env)).json.id, first, name);
    }
  });

  test('a word that was already stored for the date, and is unsuitable now, is replaced once and then stays', async () => {
    const { env, db } = setup();
    const first = (await wotd(env)).json.id;
    db.sqlite.prepare("UPDATE entries SET headword = 'bastard' WHERE concept_id = ? AND language_id = 1").run(first);
    const second = await wotd(env);
    assert.equal(second.status, 200);
    assert.notEqual(second.json.id, first);
    assert.equal((await wotd(env)).json.id, second.json.id, 'stable again');
    assert.deepEqual(db.rows('SELECT concept_id FROM word_of_the_day').map((r) => r.concept_id), [second.json.id], 'one row, now the replacement');
  });

  test('simultaneous requests agree on the replacement', async () => {
    const { env, db } = setup();
    const first = (await wotd(env)).json.id;
    db.sqlite.prepare("UPDATE entries SET headword = 'bastard' WHERE concept_id = ? AND language_id = 1").run(first);
    const results = await Promise.all(Array.from({ length: 6 }, () => wotd(env)));
    assert.equal(new Set(results.map((r) => r.json.id)).size, 1);
    assert.notEqual(results[0].json.id, first);
    assert.equal(db.rows('SELECT COUNT(*) n FROM word_of_the_day')[0].n, 1);
  });

  test('a suitable stored word is never touched: it stays on every request', async () => {
    const { env, db } = setup();
    const first = (await wotd(env)).json.id;
    for (let i = 0; i < 3; i++) assert.equal((await wotd(env)).json.id, first);
    assert.equal(db.rows('SELECT COUNT(*) n FROM word_of_the_day')[0].n, 1);
  });

  test('yesterday, today and tomorrow are all suitable words, even when only three words in the dictionary are', async () => {
    const { env, db } = setup();
    addApproved(db, 30, 100);
    const safe = [2, 105, 120];
    // everything else gets an offensive headword (the seeded entries have no sense text to rely on)
    db.sqlite.prepare(`UPDATE entries SET headword = 'killer ' || concept_id WHERE language_id = 1 AND concept_id NOT IN (${safe.join(',')})`).run();
    const picks = [];
    for (const n of [-1, 0, 1]) {
      const r = await wotd(env, shift(today(), n));
      assert.equal(r.status, 200);
      picks.push(r.json.id);
    }
    assert.deepEqual(picks.slice().sort((a, b) => a - b), safe, 'exactly the three suitable words, one per day');
  });

  test('when no word is suitable there is no word of the day (404 no_entries), not an offensive one', async () => {
    const { env, db } = setup();
    db.sqlite.prepare("UPDATE entries SET headword = 'killer ' || concept_id WHERE language_id = 1").run();
    const r = await wotd(env);
    assert.equal(r.status, 404);
    assert.equal(r.json.code, 'no_entries');
    assert.equal(db.rows('SELECT COUNT(*) n FROM word_of_the_day')[0].n, 0, 'nothing was stored');
  });

  test('the screened candidates are the same best-first order as before: with nothing to skip, the pick is the one it always was', async () => {
    // hello (1) and water (2) have a definition AND an example, so they come before liquid (8) and waterfall (7).
    for (const n of [-1, 0, 1]) assert.ok([1, 2].includes(await naturalPick(shift(today(), n))), `day ${n}`);
  });
});

// ───────────────────────────────────────────────── F6: GET /api/recent
describe('GET /api/recent', () => {
  test('most recently published/updated approved entries first, in the /api/updates row shape', async () => {
    const { env } = setup();
    const r = await call(env, '/api/recent');
    assert.equal(r.status, 200);
    assert.deepEqual(Object.keys(r.json), ['count', 'results']);
    assert.deepEqual(ids(r), [2, 8, 7, 1], 'water, then liquid/waterfall (same instant: higher id first), then hello');
    assert.deepEqual(Object.keys(r.json.results[0]), ROW_KEYS);
    assert.equal(r.json.count, 4);
  });

  test('limit (default 20, at most 50) and include=meanings; pending/archived never appear', async () => {
    const { env, db } = setup();
    assert.deepEqual(ids(await call(env, '/api/recent?limit=2')), [2, 8]);
    addApproved(db, 60, 100);
    assert.equal((await call(env, '/api/recent')).json.count, 20);
    assert.equal((await call(env, '/api/recent?limit=500')).json.count, 50);
    const meanings = (await call(env, '/api/recent?limit=1&include=meanings')).json.results[0].meanings;
    assert.ok(Array.isArray(meanings));
    assert.ok(!ids(await call(env, '/api/recent?limit=50')).some((i) => [3, 4, 5, 6].includes(i)));
  });

  test('moves when a word is edited: an edit puts it first', async () => {
    const { env, db } = setup();
    db.sqlite.prepare("UPDATE entries SET updated_at = '2026-12-31T00:00:00.000Z' WHERE concept_id = 1").run();
    assert.equal(ids(await call(env, '/api/recent?limit=1'))[0], 1);
  });

  test('cacheable for a minute, with an ETag', async () => {
    const { env } = setup();
    const r = await call(env, '/api/recent');
    assert.match(r.headers.get('Cache-Control'), /public, max-age=60/);
    assert.equal((await call(env, '/api/recent', { headers: { 'If-None-Match': r.headers.get('ETag') } })).status, 304);
  });
});

// ─────────────────────────────────────────────── F6: GET /api/changelog
describe('GET /api/changelog', () => {
  function clocked() {
    const s = setup();
    const set = s.db.sqlite.prepare('UPDATE entries SET approved_at = ?, updated_at = ? WHERE concept_id = ?');
    set.run('2026-06-26 14:42:42', '2026-06-26T14:42:42.000Z', 1);               // hello: legacy-format approved_at
    set.run('2026-07-11T15:00:00.000Z', '2026-08-05T00:00:00.000Z', 2);         // water: approved in July, edited in August
    set.run('2026-08-02T00:00:00.000Z', '2026-08-02T00:00:00.000Z', 7);         // waterfall: new in August
    set.run('2026-08-03T00:00:00.000Z', '2026-08-03T00:00:00.000Z', 8);         // liquid: new in August
    // "removed" comes from the audit trail of un-publish/archive actions (created_at is SQLite CURRENT_TIMESTAMP: UTC, no 'T')
    const audit = s.db.sqlite.prepare("INSERT INTO audit_logs (action, table_name, record_id, performed_by, created_at) VALUES (?, 'concepts', ?, 'admin@example.test', ?)");
    audit.run('unpublish_entry', 3, '2026-03-01 10:00:00');                     // cat
    audit.run('archive_entry', 5, '2026-08-01 00:00:00');                       // tree
    return s;
  }

  test('{added, updated, removed, examples}: new words, edited words, un-published words, up to 5 new examples (newest first)', async () => {
    const { env } = clocked();
    const r = await call(env, '/api/changelog?since=2026-08-01T00:00:00.000Z');
    assert.equal(r.status, 200);
    assert.deepEqual(r.json, { added: 2, updated: 1, removed: 1, examples: ['liquid', 'waterfall'] });
  });

  test('"removed" counts un-publish/archive ACTIONS since the date, not mere edits to words that are not public (production case)', async () => {
    const { env, db } = clocked();
    // housekeeping touched the long-ago un-published word today (a migration deleting a duplicate sense does this): not a removal
    db.sqlite.prepare("UPDATE entries SET updated_at = '2026-11-13T05:37:04.182Z' WHERE concept_id = 3").run();
    assert.equal((await call(env, '/api/changelog?since=2026-11-01T00:00:00.000Z')).json.removed, 0);
    // a word that was un-published and then published again is not removed
    db.sqlite.prepare("INSERT INTO audit_logs (action, table_name, record_id, performed_by, created_at) VALUES ('unpublish_entry', 'concepts', 2, 'a@b.example.test', '2026-10-01 00:00:00')").run();
    assert.equal((await call(env, '/api/changelog?since=2026-09-01T00:00:00.000Z')).json.removed, 0, 'water is approved again');
    // a real un-publish in the window counts, once, even if it was archived afterwards too
    db.sqlite.prepare("UPDATE entries SET status = 'archived' WHERE concept_id = 8").run();
    const audit = db.sqlite.prepare("INSERT INTO audit_logs (action, table_name, record_id, performed_by, created_at) VALUES (?, 'concepts', 8, 'a@b.example.test', ?)");
    audit.run('unpublish_entry', '2026-11-05 12:00:00'); audit.run('archive_entry', '2026-11-06 12:00:00');
    assert.equal((await call(env, '/api/changelog?since=2026-11-01T00:00:00.000Z')).json.removed, 1);
  });

  test('since is inclusive, like /api/updates; from the beginning everything is "added" and the ever-removed words are "removed"', async () => {
    const { env } = clocked();
    assert.deepEqual((await call(env, '/api/changelog?since=1970-01-01T00:00:00.000Z')).json,
      { added: 4, updated: 0, removed: 2, examples: ['liquid', 'waterfall', 'water', 'hello'] });
    assert.equal((await call(env, '/api/changelog?since=2026-08-03T00:00:00.000Z')).json.added, 1, 'liquid was stamped exactly at since');
    assert.deepEqual((await call(env, '/api/changelog?since=2099-01-01T00:00:00.000Z')).json, { added: 0, updated: 0, removed: 0, examples: [] });
  });

  test('a legacy "YYYY-MM-DD HH:MM:SS" approved_at is understood', async () => {
    const { env } = clocked();
    assert.equal((await call(env, '/api/changelog?since=2026-06-26T10:00:00.000Z')).json.added, 4);
    assert.equal((await call(env, '/api/changelog?since=2026-06-26T15:00:00.000Z')).json.added, 3);
  });

  test('at most 5 examples', async () => {
    const { env, db } = clocked();
    addApproved(db, 8, 100);
    db.sqlite.prepare("UPDATE entries SET approved_at = '2026-09-01T00:00:00.000Z', updated_at = '2026-09-01T00:00:00.000Z' WHERE concept_id >= 100").run();
    const r = await call(env, '/api/changelog?since=2026-09-01T00:00:00.000Z');
    assert.equal(r.json.added, 8); assert.equal(r.json.examples.length, 5);
  });

  test('since is required and validated, with code + fields', async () => {
    const { env } = clocked();
    const missing = await call(env, '/api/changelog');
    assert.equal(missing.status, 400); assert.equal(missing.json.code, 'missing_since'); assert.ok('since' in missing.json.fields);
    const bad = await call(env, '/api/changelog?since=banana');
    assert.equal(bad.status, 400); assert.equal(bad.json.code, 'invalid_since');
  });

  test('cacheable for a minute', async () => {
    const { env } = clocked();
    assert.match((await call(env, '/api/changelog?since=2026-08-01T00:00:00.000Z')).headers.get('Cache-Control'), /public, max-age=60/);
  });
});

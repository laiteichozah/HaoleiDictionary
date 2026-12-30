// The Mara words of each SENSE (the `translations` table) are part of the public API.
// Written BEFORE the implementation:
//
//   node --import ./test/helpers/register.mjs --test test/translations.test.mjs
//
// Why: the import stored every sense's own Mara words (41,184 of them) but no endpoint returned them, so a word like "past"
// (sense 1 "pai haw, lei haw, khô haw", sense 2 "hlâno", sense 3 "eikha nota", sense 4 "hnôhlâ") showed only the first
// sense's Mara words. The field is ADDITIVE: apps that do not know it ignore it (the Android app's Json has ignoreUnknownKeys).
//
//   GET /api/word                              meanings[].translations   ["ti", "vahti", ...]  preferred first
//   GET /api/updates?include=meanings          meanings[].translations
//   the snapshot file                          entries[].meanings[].translations
//
// And migration 019: translations was the only child table of `meanings` without a change-clock trigger, so a new Mara word
// for a sense did not reach apps through /api/updates. Now it does, like every other child row (migration 014).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createTestDb, seedDictionary, applyMigration, readMigration } from './helpers/db.mjs';
import { makeEnv, call } from './helpers/app.mjs';
import { validate } from './helpers/schema.mjs';
import { SNAPSHOT_FORMAT } from '../src/snapshot.mjs';

const ISO = /^\d{4}-\d{2}-\d{2}T/;

function setup({ migrate019 = true } = {}) {
  const db = createTestDb();
  applyMigration(db, '018_translations_index.sql');
  if (migrate019) applyMigration(db, '019_translations_change_clock.sql');
  seedDictionary(db);                                  // water (concept 2, entry 3, meaning 3) and hello (concept 1, meanings 1 and 2) are approved
  const s = db.sqlite;
  const add = (meaning, text, preferred, lang = 2) => s.prepare('INSERT INTO translations (meaning_id, language_id, translation, is_preferred) VALUES (?, ?, ?, ?)').run(meaning, lang, text, preferred);
  add(3, 'vahti', 0); add(3, 'ti', 1); add(3, 'vâsua', 0);   // inserted out of order on purpose: the preferred one must come first
  add(3, 'aqua', 1, 1);                                       // another language: never returned as a Mara word
  return { db, s, env: makeEnv(db) };
}

describe('GET /api/word', () => {
  test('each meaning carries the Mara words of that sense, the preferred one first, then in the order they were added', async () => {
    const { env } = setup();
    const w = (await call(env, '/api/word?q=water')).json.results[0];
    assert.deepEqual(w.meanings[0].translations, ['ti', 'vahti', 'vâsua']);
  });

  test('a sense without any is an empty array, never missing', async () => {
    const { env } = setup();
    const hello = (await call(env, '/api/word?q=hello')).json.results[0];
    for (const m of hello.meanings) assert.deepEqual(m.translations, []);
  });

  test('a pending word stays hidden, translations or not', async () => {
    const { env, s } = setup();
    s.prepare("UPDATE entries SET status = 'pending' WHERE concept_id = 2").run();
    assert.equal((await call(env, '/api/word?q=water')).json.count, 0);
  });
});

describe('the sync feed and the snapshot', () => {
  test('GET /api/updates?include=meanings carries them on each sense', async () => {
    const { env } = setup();
    const feed = (await call(env, '/api/updates?since=2000-01-01T00:00:00.000Z&include=meanings')).json;
    const water = feed.results.find((r) => r.english_word === 'water');
    assert.deepEqual(water.meanings[0].translations, ['ti', 'vahti', 'vâsua']);
    for (const r of feed.results) for (const m of r.meanings) assert.ok(Array.isArray(m.translations), `${r.english_word}`);
  });

  test('the snapshot file format is bumped so the next build includes them', () => {
    assert.equal(SNAPSHOT_FORMAT, 3);
  });
});

describe('documented in openapi.json, and the real responses validate against it', () => {
  test('Meaning and UpdateMeaning list `translations`', async () => {
    const { env } = setup();
    const spec = (await call(env, '/api/openapi.json')).json;
    for (const name of ['Meaning', 'UpdateMeaning']) {
      const schema = spec.components.schemas[name];
      assert.ok(schema.properties.translations, `${name}.translations`);
      assert.ok(schema.required.includes('translations'), `${name}.translations is always present`);
    }
  });

  test('/api/word and /api/updates responses conform (the validator rejects fields the document does not mention)', async () => {
    const { env } = setup();
    const spec = (await call(env, '/api/openapi.json')).json;
    const word = (await call(env, '/api/word?q=water')).json;
    assert.deepEqual(validate(spec, { $ref: '#/components/schemas/WordResult' }, word.results[0]), []);
    const feed = (await call(env, '/api/updates?since=2000-01-01T00:00:00.000Z&include=meanings')).json;
    for (const row of feed.results) assert.deepEqual(validate(spec, { $ref: '#/components/schemas/UpdateRow' }, row), [], row.english_word);
  });
});

describe('migration 019: a change to a sense\'s Mara words is a change to the word', () => {
  const OLD = '2026-01-01T00:00:00.000Z';
  const clock = (s, id = 3) => s.prepare('SELECT updated_at FROM entries WHERE id = ?').get(id).updated_at;

  test('insert, update and delete bump the English entry\'s updated_at, and only that entry\'s', () => {
    const { s } = setup();
    s.prepare('UPDATE entries SET updated_at = ?').run(OLD);
    s.prepare('INSERT INTO translations (meaning_id, language_id, translation, is_preferred) VALUES (3, 2, ?, 0)').run('new word');
    assert.ok(clock(s) > OLD && ISO.test(clock(s)), 'insert');
    assert.equal(clock(s, 1), OLD, 'hello is untouched');
    s.prepare('UPDATE entries SET updated_at = ?').run(OLD);
    s.prepare("UPDATE translations SET translation = 'renamed' WHERE translation = 'new word'").run();
    assert.ok(clock(s) > OLD, 'update');
    s.prepare('UPDATE entries SET updated_at = ?').run(OLD);
    s.prepare("DELETE FROM translations WHERE translation = 'renamed'").run();
    assert.ok(clock(s) > OLD, 'delete');
    assert.equal(clock(s, 1), OLD);
  });

  test('without the migration nothing moves (this is the gap it closes)', () => {
    const { s } = setup({ migrate019: false });
    s.prepare('UPDATE entries SET updated_at = ?').run(OLD);
    s.prepare('INSERT INTO translations (meaning_id, language_id, translation, is_preferred) VALUES (3, 2, ?, 0)').run('x');
    assert.equal(clock(s), OLD);
  });

  test('is idempotent and can be rolled back', () => {
    const { db, s } = setup();
    applyMigration(db, '019_translations_change_clock.sql');
    const triggers = () => s.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'translations' ORDER BY name").all().map((r) => r.name);
    assert.deepEqual(triggers(), ['trg_bump_translations_ad', 'trg_bump_translations_ai', 'trg_bump_translations_au']);
    s.exec(readMigration('019_translations_change_clock.down.sql'));
    assert.deepEqual(triggers(), []);
  });
});

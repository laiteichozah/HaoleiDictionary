// Fourth stage of the Mara import: (1) the hand-entered core words (go, come, eat, ...) and (2) the source words that are not in the
// database at all. Written together with scripts/import-mara-new-words.mjs.
//
//   node --import ./test/helpers/register.mjs --test test/import-mara-new-words.test.mjs
//
// Rules under test:
//   - the maintainer's own English entry, Mara word, senses and examples are never changed, only added to;
//   - new words arrive 'pending' and are invisible until published; the existing approve script then publishes them;
//   - a word the database already has (in any letter case) is never added a second time, a stale plan cannot overwrite an editor;
//   - every statement is index-driven, files are idempotent, and the rollbacks remove exactly what was added.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { createTestDb, applyMigration } from './helpers/db.mjs';
import { makeEnv, call } from './helpers/app.mjs';
import { SOURCE_TAG, MAX_HEADWORD } from '../scripts/import-mara-words.mjs';
import { parseRichEntry } from '../scripts/import-mara-extras.mjs';
import { APPROVE_TAG, buildApproval, renderApprovalSql } from '../scripts/approve-imported-words.mjs';
import {
  NEW_TAG, CORE_TAG, MARK, like, uuid5, buildNewWords, buildCoreWords, renderNewWordsSql, renderCoreSql, renderCoreApprovalSql, isCoreWord, CORE_STATE_SQL,
} from '../scripts/import-mara-new-words.mjs';

const SCRIPT = fileURLToPath(new URL('../scripts/import-mara-new-words.mjs', import.meta.url));
const NOW = new Date(Date.now() + 3_600_000).toISOString();            // later than any trigger-made clock, whatever day the test runs
const LATER = new Date(Date.now() + 2 * 3_600_000).toISOString();

// ── fixtures ────────────────────────────────────────────────────────────────
const sense = ({ h = 'n', def = null, mara = null, ex = [], rel = [] } = {}) =>
  `<s id="1">${h === null ? '' : `<h value="${h}"/>`}${def ? `<g l="0"><t>${def}</t></g>` : ''}${mara ? `<g l="3"><t>${mara}</t></g>` : ''}<g l="2"><t>မြန်မာ</t></g>`
  + ex.map((e) => `<x><f l="0"><t>${e}</t></f></x>`).join('') + rel.map((r) => `<r type="${r.t}" ref="E${r.id}"/>`).join('') + '</s>';
const xmlOf = (id, name, ...senses) => `<e id="${id}"><l><f l="0"><t>${name}</t></f></l>${senses.join('')}</e>`;
const entry = (id, name, hom, ...senses) => parseRichEntry({ id, name, homonym_index: hom, type: 1, xml: xmlOf(id, name, ...senses) });
const pair = (cid, en, extra = {}) => ({ cid, en_id: cid * 10, en, en_status: 'pending', mr_id: null, mr: null, mr_status: null, mr_imported: 0, ...extra });
const corePair = (cid, en, mr, extra = {}) => pair(cid, en, { mr_id: cid * 10 + 1, mr, mr_status: 'pending', ...extra });

// source dictionary
const SOURCE = [
  entry(1, 'alpha', 0,
    sense({ h: 'n (Bot.)', def: 'first letter plant', mara: 'ala ; alb', ex: ['The alpha grows.'], rel: [{ t: 'Syn', id: 9 }, { t: 'Ant', id: 2 }, { t: 'Syn', id: 3 }] }),
    sense({ h: 'adj', def: 'foremost', mara: 'alc' })),
  entry(2, 'gamma', 0, sense({ def: 'third letter', mara: 'ga', rel: [{ t: 'Syn', id: 1 }] })),
  entry(3, 'delta', 0, sense({ def: 'fourth letter', mara: 'de' })),                         // in the database: not new
  entry(4, 'don’t', 0, sense({ def: 'do not', mara: 'dn' })),                                 // curly apostrophe: the database has don't
  entry(5, 'Monday', 0, sense({ def: 'first day', mara: 'mo' })),                              // the database has monday: not new
  entry(6, 'nomara', 0, sense({ def: 'no Mara here' })),                                       // no Mara text at all
  entry(7, 'I', 0, sense({ h: 'pron', def: 'the speaker', mara: 'ka' })),
  entry(8, 'i', 0, sense({ def: 'a letter', mara: 'ki' })),                                    // differs from I only by case
  entry(9, 'nodef', 0, sense({ mara: 'zz ; yy' })),                                            // Mara but no English definition
  entry(10, 'x'.repeat(MAX_HEADWORD + 1), 0, sense({ def: 'too long', mara: 'ka' })),
  entry(11, 'go', 0, sense({ h: 'v (p went, pp gone)', def: 'depart', mara: 'sie ; chakâ ; charei ; âdi', ex: ['Go home.'], rel: [{ t: 'Syn', id: 12 }, { t: 'Ant', id: 13 }] })),
  entry(12, 'leave', 0, sense({ def: 'go away', mara: 'lv' })),
  entry(13, 'come', 0, sense({ def: 'To approach.', mara: 'vy ; vyh' })),                      // the maintainer wrote the same definition
  entry(14, 'ghost', 0, sense({ def: 'unresolvable target', mara: 'gh' })),
  entry(15, 'phrase (all) in all', 0, sense({ h: 'idm', def: 'completely', mara: 'a ; b' })),
  entry(17, 'trek', 0, sense({ def: 'a long journey', mara: 'sie ; chakâ ; charei ; âdi', ex: ['A long trek.'] })),
  entry(16, 'back', 0, sense({ def: 'rear', mara: 'bk', rel: [{ t: 'Syn', id: 99 }] })),      // E99 is not in the source
];
const PAIRS = [
  pair(2, 'delta', { mr_id: 21, mr: 'de', mr_imported: 1 }),
  pair(3, "don't"),
  pair(4, 'monday'),
  corePair(51, 'go', 'sie'),
  corePair(52, 'come', 'vy, vyh'),
  corePair(78, "a'body", 'ss'),
  corePair(80, 'leave', 'lv', { en_status: 'approved' }),   // public: not a core word
  pair(90, 'beta', { mr_id: 901, mr: 'be', mr_status: 'pending', mr_imported: 1 }),
];

describe('buildNewWords', () => {
  const r = buildNewWords({ source: SOURCE, pairs: PAIRS });
  const by = Object.fromEntries(r.words.map((w) => [w.name, w]));

  test('plans only source words that are not in the database, in code-point order', () => {
    assert.deepEqual(r.words.map((w) => w.name), ['I', 'alpha', 'back', 'gamma', 'ghost', 'nodef', 'phrase (all) in all', 'trek']);
    assert.equal(r.counts.in_database, 5, "delta, go, leave, come, and don’t (written with a curly apostrophe) = don't");
    assert.equal(r.counts.case_only_in_database, 1, 'Monday is the database\'s monday');
    assert.equal(r.counts.no_mara_gloss, 1);
  });

  test('two words that differ only by letter case are one lookup in the database: the richer one is kept', () => {
    assert.ok(by.I && !by.i);
    assert.deepEqual(r.skipped.filter((s) => s.reason === 'case_variant'), [{ name: 'i', reason: 'case_variant', of: 'I' }]);
  });

  test('a headword longer than the limit is skipped and listed', () => {
    assert.ok(!r.words.some((w) => w.name.length > MAX_HEADWORD));
    assert.deepEqual(r.skipped.filter((s) => s.reason === 'headword_too_long').map((s) => s.name.length), [MAX_HEADWORD + 1]);
  });

  test('the Mara headword is the first Mara-bearing sense, up to three alternatives joined with ", "', () => {
    assert.equal(by.trek.mara, 'sie, chakâ, charei');
    assert.equal(by.alpha.mara, 'ala, alb');
    assert.ok(by.trek.flags.includes('more_alternatives'));
  });

  test('senses, Mara words per sense (every alternative, NFC), labels and examples come along', () => {
    assert.deepEqual(by.alpha.meanings.map((m) => [m.order, m.pos, m.definition, m.translations, m.labels, m.examples.map((e) => e.sentence)]), [
      [0, 'noun', 'first letter plant', ['ala', 'alb'], ['botany'], ['The alpha grows.']],
      [1, 'adjective', 'foremost', ['alc'], [], []],
    ]);
    assert.deepEqual(by.trek.meanings[0].translations, ['sie', 'chakâ', 'charei', 'âdi'], 'all four, although the headword keeps three');
    assert.equal(by.nodef.meanings.length, 0, 'a word with Mara text but no English definition is still a word');
    assert.equal(by['phrase (all) in all'].meanings[0].pos, 'idiom');
  });

  test('similar / opposite words link to database words by id and to other new words by uuid; the rest is counted', () => {
    assert.deepEqual(by.alpha.relations, [
      { type: 'synonym', tname: 'nodef', tuuid: by.nodef.euuid },        // E9: another new word
      { type: 'antonym', tname: 'gamma', tuuid: by.gamma.euuid },        // E2: another new word
      { type: 'synonym', tname: 'delta', tid: 20 },                      // E3: a word the database has
    ]);
    assert.deepEqual(by.gamma.relations, [{ type: 'synonym', tname: 'alpha', tuuid: by.alpha.euuid }]);
    assert.equal(r.counts.relations_target_missing, 1, 'E99 is not a source entry at all');
    assert.equal(r.counts.relations, 4);
  });

  test('uuids carry the marker no randomUUID() can produce, and are stable', () => {
    const w = by.alpha;
    assert.match(w.cuuid, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-8[0-9a-f]{3}-ec0de5[0-9a-f]{6}$/);
    assert.match(w.euuid, /-ec0de3[0-9a-f]{6}$/);
    assert.match(w.muuid, /-ec0de4[0-9a-f]{6}$/);
    assert.match(w.meanings[0].uuid, /-ec0de1[0-9a-f]{6}$/);
    assert.equal(new Set([w.cuuid, w.euuid, w.muuid, w.meanings[0].uuid, w.meanings[1].uuid]).size, 5);
    assert.equal(uuid5('en:alpha', MARK.enEntry), w.euuid);
  });

  test('is deterministic regardless of input order', () => {
    assert.deepEqual(buildNewWords({ source: [...SOURCE].reverse(), pairs: [...PAIRS].reverse() }).words, r.words);
  });
});

describe('buildCoreWords', () => {
  const r = buildCoreWords({ source: SOURCE, pairs: PAIRS });
  test('only hand-entered words that are still pending (not imported, not public) are in scope; the typo word is excluded and listed', () => {
    assert.deepEqual(PAIRS.filter(isCoreWord).map((p) => p.en), ['go', 'come', "a'body"]);
    assert.deepEqual(r.words.map((w) => w.en), ['go', 'come']);
    assert.deepEqual(r.excluded.map((e) => e.en), ["a'body"]);
  });
  test('the source adds senses and Mara alternatives; the headword\'s own Mara words are kept for the maintainer\'s senses', () => {
    const go = r.words[0];
    assert.deepEqual(go.meanings.map((m) => [m.definition, m.translations]), [['depart', ['sie', 'chakâ', 'charei', 'âdi']]]);
    assert.deepEqual(go.headwordParts, ['sie']);
    assert.deepEqual(r.words[1].headwordParts, ['vy', 'vyh']);
    assert.match(go.meanings[0].uuid, /-ec0de2[0-9a-f]{6}$/);
  });
  test('relations only reach words that exist in the database', () => {
    assert.deepEqual(r.words[0].relations, [{ type: 'synonym', tname: 'leave', tid: 800 }, { type: 'antonym', tname: 'come', tid: 520 }]);
    assert.equal(r.counts.relations_unresolved, 0);
  });
});

// ── SQL on the real schema ──────────────────────────────────────────────────
describe('renderCoreSql / renderCoreApprovalSql applied to the real schema', () => {
  function world() {
    const db = createTestDb();
    applyMigration(db, '018_translations_index.sql');
    applyMigration(db, '019_translations_change_clock.sql');
    const s = db.sqlite;
    const word = (cid, en, mara, { enStatus = 'pending', by = 'maintainer@x.example.test', version = 3, approvedBy = 'maintainer@x.example.test' } = {}) => {
      s.prepare("INSERT INTO concepts (id, uuid, created_at) VALUES (?, ?, '2026-01-01 00:00:00')").run(cid, `c-${cid}`);
      s.prepare("INSERT INTO entries (id, uuid, headword, language_id, status, version, updated_by, approved_by, approved_at, created_at, updated_at, concept_id) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, '2026-01-01 00:00:00', '2026-02-01T00:00:00.000Z', ?)").run(cid * 10, `en-${cid}`, en, enStatus, version, by, approvedBy, approvedBy ? '2026-03-01T00:00:00.000Z' : null, cid);
      s.prepare("INSERT INTO entries (id, uuid, headword, language_id, status, version, updated_by, approved_by, approved_at, created_at, updated_at, concept_id) VALUES (?, ?, ?, 2, 'pending', ?, ?, ?, ?, '2026-01-01 00:00:00', '2026-02-01T00:00:00.000Z', ?)").run(cid * 10 + 1, `mr-${cid}`, mara, version, by, approvedBy, approvedBy ? '2026-03-01T00:00:00.000Z' : null, cid);
    };
    word(51, 'go', 'sie'); word(52, 'come', 'vy, vyh'); word(53, 'eat', 'nie', { approvedBy: null, version: 1 }); word(80, 'leave', 'lv', { enStatus: 'approved' }); word(81, 'depart', 'dp', { by: 'x' });
    const meaning = (id, entryId, def) => s.prepare("INSERT INTO meanings (id, uuid, entry_id, part_of_speech, definition, display_order) VALUES (?, ?, ?, 'verb', ?, 0)").run(id, `22222222-2222-4222-8222-${String(id).padStart(12, '0')}`, entryId, def);
    meaning(81, 510, 'To move to another place.'); meaning(82, 520, 'To approach.'); meaning(83, 530, 'To consume food.');
    s.prepare("INSERT INTO examples (meaning_id, language_id, sentence, display_order) VALUES (81, 2, 'Handwritten example.', 0)").run();
    s.prepare("UPDATE entries SET updated_at = '2026-02-01T00:00:00.000Z'").run();                       // the triggers above moved the clock; start from a known one
    return { db, s, env: makeEnv(db) };
  }
  const pairsOf = (s) => s.prepare(`
    SELECT c.id AS cid, en.id AS en_id, en.headword AS en, en.status AS en_status, mr.id AS mr_id, mr.headword AS mr, mr.status AS mr_status,
           CASE WHEN mr.updated_by = ? THEN 1 ELSE 0 END AS mr_imported
    FROM concepts c JOIN entries en ON en.concept_id = c.id AND en.language_id = 1
    LEFT JOIN entries mr ON mr.concept_id = c.id AND mr.language_id = 2 ORDER BY c.id`).all(SOURCE_TAG).map((r) => ({ ...r }));
  const stateOf = (s) => s.prepare('SELECT id, concept_id, language_id, headword, status, version, updated_by, updated_at, approved_by, approved_at FROM entries ORDER BY id').all().map((r) => ({ ...r }));
  const src = [
    entry(1, 'go', 0, sense({ h: 'v (p went, pp gone)', def: 'depart', mara: 'sie ; chakâ ; charei', ex: ['Go home.'], rel: [{ t: 'Syn', id: 5 }, { t: 'Ant', id: 2 }] })),
    entry(2, 'come', 0, sense({ def: 'To approach.', mara: 'vy ; other' }), sense({ def: 'arrive', mara: 'tlô' })),
    entry(3, 'eat', 0, sense({ def: 'consume as sustenance', mara: 'nie ; bawh' }), sense({ def: 'ingest slowly' })),
    entry(4, 'leave', 0, sense({ def: 'go away', mara: 'lv' })),
    entry(5, 'depart', 0, sense({ def: 'x', mara: 'dp' })),
  ];
  const plan = (s) => buildCoreWords({ source: src, pairs: pairsOf(s) });
  const count = (s, table, where = '1=1') => s.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get().n;
  const defs = (s, entryId) => s.prepare('SELECT definition, display_order, uuid FROM meanings WHERE entry_id = ? ORDER BY display_order, id').all(entryId).map((m) => [m.definition, m.display_order]);

  test('plans the pending, hand-entered words (go, come, eat); the public one and the imported ones are out of scope', () => {
    const w = world();
    assert.deepEqual(plan(w.s).words.map((x) => x.en), ['go', 'come', 'eat', 'depart']);
  });

  test("keeps the maintainer's rows and adds senses after them; a sense with the same definition is not added again", () => {
    const w = world();
    const out = renderCoreSql(plan(w.s).words, { now: NOW });
    const before = stateOf(w.s);
    w.s.exec(out.sql);
    const after = stateOf(w.s);
    assert.deepEqual(after.map((e) => [e.id, e.headword, e.status, e.version, e.updated_by]), before.map((e) => [e.id, e.headword, e.status, e.version, e.updated_by]), 'no entry changes headword, status, version or owner');
    assert.deepEqual(defs(w.s, 510), [['To move to another place.', 0], ['depart', 1]]);
    assert.deepEqual(defs(w.s, 520).map((d) => d[0]), ['To approach.', 'arrive'], '"To approach." was written by the maintainer already: not added again');
    assert.equal(w.s.prepare('SELECT sentence FROM examples WHERE meaning_id = 81').get().sentence, 'Handwritten example.');
    const ex = w.s.prepare("SELECT x.sentence, x.language_id FROM examples x JOIN meanings m ON m.id = x.meaning_id WHERE m.entry_id = 510 AND m.display_order = 1").all();
    assert.deepEqual(ex.map((e) => ({ ...e })), [{ sentence: 'Go home.', language_id: 1 }]);
  });

  test("the maintainer's senses get the Mara words of the headword, the added ones the source's, nothing is attached twice", () => {
    const w = world();
    w.s.exec(renderCoreSql(plan(w.s).words, { now: NOW }).sql);
    const tr = (entryId) => w.s.prepare('SELECT m.display_order AS o, t.translation, t.is_preferred, t.notes FROM translations t JOIN meanings m ON m.id = t.meaning_id WHERE m.entry_id = ? ORDER BY m.display_order, t.id').all(entryId).map((r) => ({ ...r }));
    assert.deepEqual(tr(510), [
      { o: 0, translation: 'sie', is_preferred: 1, notes: CORE_TAG },
      { o: 1, translation: 'sie', is_preferred: 1, notes: CORE_TAG }, { o: 1, translation: 'chakâ', is_preferred: 0, notes: CORE_TAG }, { o: 1, translation: 'charei', is_preferred: 0, notes: CORE_TAG },
    ]);
    assert.deepEqual(tr(520).filter((t) => t.o === 0).map((t) => t.translation), ['vy', 'vyh'], 'the headword "vy, vyh" is two alternatives');
    assert.deepEqual(tr(520).filter((t) => t.o !== 0).map((t) => t.translation), ['tlô']);
  });

  test("a sense the source gives no Mara word for does not borrow the headword's: only the maintainer's own senses do", () => {
    const w = world();
    w.s.exec(renderCoreSql(plan(w.s).words, { now: NOW }).sql);
    const rows = w.s.prepare("SELECT m.definition AS def, (SELECT COUNT(*) FROM translations t WHERE t.meaning_id = m.id) AS n FROM meanings m WHERE m.entry_id = 530 ORDER BY m.display_order").all().map((r) => ({ ...r }));
    assert.deepEqual(rows, [{ def: 'To consume food.', n: 1 }, { def: 'consume as sustenance', n: 2 }, { def: 'ingest slowly', n: 0 }]);
  });

  test('the relationships reach database words and carry the tag; nothing is added to words that are public or edited', () => {
    const w = world();
    w.s.exec(renderCoreSql(plan(w.s).words, { now: NOW }).sql);
    const rel = w.s.prepare("SELECT relationship_type, target_entry_id, note FROM relationships WHERE source_entry_id = 510").all().map((r) => ({ ...r }));
    assert.deepEqual(rel, [{ relationship_type: 'synonym', target_entry_id: 810, note: CORE_TAG }, { relationship_type: 'antonym', target_entry_id: 520, note: CORE_TAG }]);
  });

  test('is idempotent: applying the file again changes nothing', () => {
    const w = world();
    const out = renderCoreSql(plan(w.s).words, { now: NOW });
    w.s.exec(out.sql);
    const snap = () => JSON.stringify(['meanings', 'examples', 'translations', 'relationships', 'meaning_labels', 'labels'].map((t) => w.s.prepare(`SELECT * FROM ${t} ORDER BY 1, 2`).all()));
    const first = snap();
    w.s.exec(out.sql);
    assert.equal(snap(), first);
  });

  test('guards: a word published, or whose Mara word was edited, after planning is not touched', () => {
    const w = world();
    const out = renderCoreSql(plan(w.s).words, { now: NOW });
    w.s.prepare("UPDATE entries SET status = 'approved' WHERE id = 510").run();                                 // go published meanwhile
    w.s.prepare("UPDATE entries SET status = 'archived' WHERE id = 521").run();                                 // come's Mara entry no longer pending
    w.s.exec(out.sql);
    assert.deepEqual(defs(w.s, 510), [['To move to another place.', 0]]);
    assert.deepEqual(defs(w.s, 520), [['To approach.', 0]]);
    assert.deepEqual(defs(w.s, 530).map((d) => d[0]), ['To consume food.', 'consume as sustenance', 'ingest slowly'], 'eat is still planned');
  });

  test('rollback removes exactly the added rows and keeps the maintainer\'s', () => {
    const w = world();
    const out = renderCoreSql(plan(w.s).words, { now: NOW });
    w.s.exec(out.sql);
    w.s.prepare("INSERT INTO translations (meaning_id, language_id, translation, is_preferred) VALUES (83, 2, 'by hand', 1)").run();
    w.s.exec(out.rollback);
    assert.deepEqual(defs(w.s, 510), [['To move to another place.', 0]]);
    assert.equal(count(w.s, 'translations', `notes = '${CORE_TAG}'`), 0);
    assert.equal(count(w.s, 'translations', "translation = 'by hand'"), 1);
    assert.equal(count(w.s, 'relationships'), 0);
    assert.equal(count(w.s, 'examples'), 1, 'only the maintainer\'s example is left');
    assert.equal(count(w.s, 'audit_logs', "action = 'rollback_import_mara_core_words'"), 1);
  });

  test('publishing: both entries of every core word are approved like the dashboard does, and the rollback restores them exactly', () => {
    const w = world();
    const words = plan(w.s).words.filter((x) => x.en !== 'depart');
    const state = stateOf(w.s);
    const out = renderCoreApprovalSql(words, state, { now: NOW });
    w.s.exec(out.sql);
    const rows = w.s.prepare('SELECT concept_id, language_id, status, updated_by, updated_at, approved_by, approved_at, version FROM entries WHERE concept_id IN (51, 52, 53) ORDER BY id').all();
    assert.equal(rows.length, 6);
    assert.ok(rows.every((r) => r.status === 'approved' && r.updated_by === APPROVE_TAG && r.approved_by === APPROVE_TAG && r.updated_at === NOW && r.approved_at === NOW));
    assert.equal(w.s.prepare("SELECT status FROM entries WHERE id = 810").get().status, 'pending', 'not in the list: untouched');
    assert.equal(count(w.s, 'audit_logs', "action = 'bulk_approve_core_words'"), 1);
    const again = stateOf(w.s);
    w.s.exec(out.sql);
    assert.deepEqual(stateOf(w.s), again, 'idempotent');
    w.s.exec(out.rollback);
    assert.deepEqual(stateOf(w.s), state, 'every entry is back exactly as it was, including who approved it before');
  });

  test("the approval rollback leaves alone a word an editor changed after it was published", () => {
    const w = world();
    const words = plan(w.s).words.filter((x) => x.en !== 'depart');
    const state = stateOf(w.s);
    const out = renderCoreApprovalSql(words, state, { now: NOW });
    w.s.exec(out.sql);
    w.s.prepare("UPDATE entries SET headword = 'sie (edited)', updated_by = 'editor@x.example.test' WHERE id = 511").run();
    w.s.exec(out.rollback);
    assert.equal(w.s.prepare('SELECT status FROM entries WHERE id = 511').get().status, 'approved', "the editor's Mara word stays published");
    assert.equal(w.s.prepare('SELECT status FROM entries WHERE id = 521').get().status, 'pending', 'the others are back as they were');
  });

  test('publishing refuses a state file that does not cover the words, and skips entries that changed since', () => {
    const w = world();
    const words = plan(w.s).words;
    assert.throws(() => renderCoreApprovalSql(words, stateOf(w.s).filter((e) => e.id !== 531), { now: NOW }), /missing entry 531/);
    const out = renderCoreApprovalSql(words, stateOf(w.s), { now: NOW });
    w.s.prepare("UPDATE entries SET headword = 'sie-edited' WHERE id = 511").run();                            // an editor changed go's Mara word
    w.s.exec(out.sql);
    assert.equal(w.s.prepare('SELECT status FROM entries WHERE id = 510').get().status, 'pending', 'go: neither half is published');
    assert.equal(w.s.prepare('SELECT status FROM entries WHERE id = 520').get().status, 'approved');
  });

  test('every statement is index-driven', () => {
    const w = world();
    const out = renderCoreSql(plan(w.s).words, { now: NOW });
    const stmts = out.sql.split(/;\n\n/).map((x) => x.replace(/^--.*\n/gm, '').trim().replace(/;$/, '')).filter((x) => /^(WITH|INSERT)/.test(x) && !x.includes('INSERT INTO audit_logs'));
    assert.ok(stmts.length >= 5);
    for (const s of stmts) {
      if (/FROM entries mr\b/.test(s)) assert.match(s, /FROM entries mr INDEXED BY idx_entries_concept_id\b/);
      for (const d of w.s.prepare(`EXPLAIN QUERY PLAN ${s}`).all().map((r) => r.detail)) {
        assert.ok(!/\bSCAN (translations|entries|meanings|relationships|examples|concepts)\b/.test(d), `table scan: ${d}`);
        assert.ok(!/idx_entries_status/.test(d), `low-selectivity index: ${d}`);
      }
    }
  });

  test('published words show everything through the real API', async () => {
    const w = world();
    w.s.exec(renderCoreSql(plan(w.s).words, { now: NOW }).sql);
    w.s.exec(renderCoreApprovalSql(plan(w.s).words, stateOf(w.s), { now: LATER }).sql);
    const r = (await call(w.env, '/api/word?q=go')).json.results[0];
    assert.equal(r.mara_word, 'sie');
    assert.deepEqual(r.meanings.map((m) => [m.definition, m.translations]), [['To move to another place.', ['sie']], ['depart', ['sie', 'chakâ', 'charei']]]);
  });
});

describe('renderNewWordsSql applied to the real schema', () => {
  const fixtures = [
    entry(1, 'alpha', 0, sense({ h: 'n (Bot.)', def: 'first letter plant', mara: 'ala ; alb', ex: ['The alpha grows.'], rel: [{ t: 'Syn', id: 2 }, { t: 'Ant', id: 3 }] }), sense({ h: 'adj', def: "it's the \"first\"", mara: 'alc' })),
    entry(2, 'gamma', 0, sense({ def: 'third letter', mara: 'ga', rel: [{ t: 'Syn', id: 1 }] })),
    entry(3, 'beta', 0, sense({ def: 'second letter', mara: 'be' })),
    entry(4, 'Don’t', 0, sense({ def: 'do not', mara: 'dn' })),
    entry(5, 'zeta', 0, sense({ mara: 'ze' })),
  ];
  function world() {
    const db = createTestDb();
    applyMigration(db, '018_translations_index.sql');
    applyMigration(db, '019_translations_change_clock.sql');
    const s = db.sqlite;
    s.prepare("INSERT INTO concepts (id, uuid, created_at) VALUES (1, 'c-1', '2026-01-01 00:00:00')").run();
    s.prepare("INSERT INTO entries (id, uuid, headword, language_id, status, version, created_at, updated_at, concept_id) VALUES (10, 'en-1', 'beta', 1, 'pending', 1, '2026-01-01 00:00:00', '2026-02-01 00:00:00', 1)").run();
    return { db, s, env: makeEnv(db) };
  }
  const pairsOf = (s) => s.prepare(`
    SELECT c.id AS cid, en.id AS en_id, en.headword AS en, en.status AS en_status, mr.id AS mr_id, mr.headword AS mr, mr.status AS mr_status,
           CASE WHEN mr.updated_by = ? THEN 1 ELSE 0 END AS mr_imported
    FROM concepts c JOIN entries en ON en.concept_id = c.id AND en.language_id = 1
    LEFT JOIN entries mr ON mr.concept_id = c.id AND mr.language_id = 2 ORDER BY c.id`).all(SOURCE_TAG).map((r) => ({ ...r }));
  const planFor = (s) => buildNewWords({ source: fixtures, pairs: pairsOf(s) });
  const run = (s, out) => { for (const f of [...out.files, ...out.relFiles]) s.exec(f.sql); };
  const count = (s, table, where = '1=1') => s.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get().n;
  const snap = (s) => JSON.stringify(['concepts', 'entries', 'meanings', 'examples', 'translations', 'relationships', 'meaning_labels', 'labels'].map((t) => s.prepare(`SELECT * FROM ${t} ORDER BY 1`).all()));

  test('plans alpha, gamma, Don\'t (as don\'t) and zeta; beta is in the database', () => {
    const w = world();
    assert.deepEqual(planFor(w.s).words.map((x) => x.name), ["Don't", 'alpha', 'gamma', 'zeta']);
  });

  test('creates concept + English entry + Mara entry per word, pending and stamped, with the senses attached to the English entry', () => {
    const w = world();
    const out = renderNewWordsSql(planFor(w.s).words, { now: NOW });
    run(w.s, out);
    assert.equal(count(w.s, 'concepts'), 5);
    const e = w.s.prepare(`SELECT en.headword AS en, mr.headword AS mr, en.status AS s1, mr.status AS s2, en.updated_by AS b1, mr.updated_by AS b2, en.version AS v, en.updated_at AS ua, en.language_id AS l1, mr.language_id AS l2
      FROM entries en JOIN entries mr ON mr.concept_id = en.concept_id AND mr.language_id = 2 WHERE en.language_id = 1 AND en.uuid LIKE '${like(MARK.enEntry)}' ORDER BY en.headword`).all().map((r) => ({ ...r }));
    assert.deepEqual(e.map((r) => [r.en, r.mr]), [["Don't", 'dn'], ['alpha', 'ala, alb'], ['gamma', 'ga'], ['zeta', 'ze']]);
    assert.ok(e.every((r) => r.s1 === 'pending' && r.s2 === 'pending' && r.b1 === SOURCE_TAG && r.b2 === SOURCE_TAG && r.v === 1 && r.l1 === 1 && r.l2 === 2));
    const alpha = w.s.prepare("SELECT id FROM entries WHERE headword = 'alpha' AND language_id = 1").get().id;
    const ms = w.s.prepare('SELECT * FROM meanings WHERE entry_id = ? ORDER BY display_order').all(alpha);
    assert.deepEqual(ms.map((m) => [m.display_order, m.part_of_speech, m.definition]), [[0, 'noun', 'first letter plant'], [1, 'adjective', "it's the \"first\""]]);
    assert.ok(ms.every((m) => new RegExp(`^${like(MARK.newMeaning).replace(/_/g, '.')}$`).test(m.uuid)));
    const tr = w.s.prepare('SELECT translation, is_preferred, language_id, notes FROM translations WHERE meaning_id = ? ORDER BY id').all(ms[0].id).map((t) => ({ ...t }));
    assert.deepEqual(tr, [{ translation: 'ala', is_preferred: 1, language_id: 2, notes: NEW_TAG }, { translation: 'alb', is_preferred: 0, language_id: 2, notes: NEW_TAG }]);
    assert.deepEqual(w.s.prepare('SELECT sentence, language_id FROM examples WHERE meaning_id = ?').all(ms[0].id).map((x) => ({ ...x })), [{ sentence: 'The alpha grows.', language_id: 1 }]);
    assert.deepEqual(w.s.prepare('SELECT l.name FROM meaning_labels ml JOIN labels l ON l.id = ml.label_id WHERE ml.meaning_id = ?').all(ms[0].id).map((l) => l.name), ['botany']);
  });

  test('similar / opposite words link new words to new words and to database words', () => {
    const w = world();
    run(w.s, renderNewWordsSql(planFor(w.s).words, { now: NOW }));
    const rel = w.s.prepare(`SELECT s.headword AS s, t.headword AS t, r.relationship_type AS type, r.note FROM relationships r JOIN entries s ON s.id = r.source_entry_id JOIN entries t ON t.id = r.target_entry_id ORDER BY s.headword, r.relationship_type`).all().map((r) => ({ ...r }));
    assert.deepEqual(rel, [
      { s: 'alpha', t: 'beta', type: 'antonym', note: NEW_TAG },
      { s: 'alpha', t: 'gamma', type: 'synonym', note: NEW_TAG },
      { s: 'gamma', t: 'alpha', type: 'synonym', note: NEW_TAG },
    ]);
  });

  test('a word with Mara text and no English definition is still added (a headword with its Mara word)', () => {
    const w = world();
    run(w.s, renderNewWordsSql(planFor(w.s).words, { now: NOW }));
    assert.equal(count(w.s, 'meanings', "entry_id = (SELECT id FROM entries WHERE headword = 'zeta' AND language_id = 1)"), 0);
    assert.equal(w.s.prepare("SELECT headword FROM entries WHERE concept_id = (SELECT concept_id FROM entries WHERE headword = 'zeta') AND language_id = 2").get().headword, 'ze');
  });

  test('is idempotent: applying every file again changes nothing', () => {
    const w = world();
    const out = renderNewWordsSql(planFor(w.s).words, { now: NOW, wordsPerFile: 2, relationsPerFile: 2 });
    assert.ok(out.files.length >= 2 && out.relFiles.length >= 2);
    run(w.s, out);
    const first = snap(w.s);
    run(w.s, out);
    assert.equal(snap(w.s), first);
  });

  test('re-running after an interrupted file finishes the job without duplicates', () => {
    const w = world();
    const out = renderNewWordsSql(planFor(w.s).words, { now: NOW });
    const first = out.files[0].sql.split(/;\n\n/);
    w.s.exec(first.slice(0, 2).join(';\n\n') + ';');             // only the concepts and the English entries made it
    assert.ok(count(w.s, 'concepts') > 1 && count(w.s, 'meanings') === 0);
    run(w.s, out);
    assert.equal(count(w.s, 'concepts', `uuid LIKE '${like(MARK.concept)}'`), 4);
    assert.equal(count(w.s, 'entries', `uuid LIKE '${like(MARK.enEntry)}'`), 4);
    assert.equal(count(w.s, 'entries', `uuid LIKE '${like(MARK.mrEntry)}'`), 4);
  });

  test('guards: a word the database got in the meantime (any letter case) is not added a second time', () => {
    const w = world();
    const out = renderNewWordsSql(planFor(w.s).words, { now: NOW });
    w.s.prepare("INSERT INTO concepts (id, uuid, created_at) VALUES (7, 'c-7', '2026-01-01 00:00:00')").run();
    w.s.prepare("INSERT INTO entries (uuid, headword, language_id, status, version, created_at, concept_id) VALUES ('en-7', 'ALPHA', 1, 'pending', 1, '2026-01-01 00:00:00', 7)").run();
    run(w.s, out);
    assert.equal(count(w.s, 'entries', "lower(headword) = 'alpha' AND language_id = 1"), 1, 'only the existing ALPHA');
    assert.equal(count(w.s, 'concepts', `uuid LIKE '${like(MARK.concept)}'`), 3, 'gamma, zeta, don\'t');
    assert.equal(count(w.s, 'meanings', "definition = 'first letter plant'"), 0, 'nothing is attached to the existing word');
  });

  test('guards: a new word an editor edited after its entries were made gets no senses and no links', () => {
    const w = world();
    const out = renderNewWordsSql(planFor(w.s).words, { now: NOW });
    const stmts = out.files[0].sql.split(/;\n\n/);
    w.s.exec(stmts.slice(0, 3).join(';\n\n') + ';');                   // the concepts, the English entries and the Mara entries
    w.s.prepare("UPDATE entries SET updated_by = 'editor@x.example.test' WHERE headword = 'alpha' AND language_id = 1").run();
    run(w.s, out);
    const alpha = "(SELECT id FROM entries WHERE headword = 'alpha' AND language_id = 1)";
    assert.equal(count(w.s, 'meanings', `entry_id = ${alpha}`), 0, 'alpha is left as the editor has it');
    assert.equal(count(w.s, 'relationships', `source_entry_id = ${alpha}`), 0);
    assert.equal(count(w.s, 'meanings', "entry_id = (SELECT id FROM entries WHERE headword = 'gamma' AND language_id = 1)"), 1, 'the other words are complete');
    assert.equal(count(w.s, 'relationships', "source_entry_id = (SELECT id FROM entries WHERE headword = 'gamma' AND language_id = 1)"), 1);
  });

  test('writes one audit row per file, with the running total', () => {
    const w = world();
    const out = renderNewWordsSql(planFor(w.s).words, { now: NOW, wordsPerFile: 2 });
    run(w.s, out);
    const logs = w.s.prepare("SELECT performed_by, new_value FROM audit_logs WHERE action = 'import_mara_new_words' ORDER BY id").all().map((l) => ({ by: l.performed_by, ...JSON.parse(l.new_value) }));
    assert.equal(logs.length, out.files.length);
    assert.equal(logs.at(-1).new_words_total, 4);
    assert.equal(logs[0].by, SOURCE_TAG);
  });

  test('statements stay under the D1 size limit and files are bounded', () => {
    const big = 'x'.repeat(900);
    const words = Array.from({ length: 30 }, (_, i) => ({
      name: `w${i}`, cuuid: `c${i}`, euuid: `e${i}`, muuid: `m${i}`, mara: big, flags: [], relations: [],
      meanings: Array.from({ length: 10 }, (_, k) => ({ uuid: `${i}-${k}`, order: k, pos: 'noun', definition: big, grammar: null, labels: [], translations: [big], examples: [{ sentence: big, translated: null }] })),
    }));
    const out = renderNewWordsSql(words, { now: NOW, wordsPerFile: 10 });
    assert.equal(out.files.length, 3);
    for (const f of out.files) for (const stmt of f.sql.split(/;\n\n/)) assert.ok(Buffer.byteLength(stmt) < 90_000, `statement of ${Buffer.byteLength(stmt)} bytes`);
  });

  test('NOTHING is public until published; the existing approve script then publishes both entries and the real API shows the word', async () => {
    const w = world();
    run(w.s, renderNewWordsSql(planFor(w.s).words, { now: NOW }));
    assert.equal((await call(w.env, '/api/word?q=alpha')).json.count, 0, 'pending words stay hidden');
    const plan = buildApproval({ pairs: pairsOf(w.s) });
    assert.deepEqual(plan.words.map((x) => x.en).sort(), ["Don't", 'alpha', 'gamma', 'zeta'], 'the new words carry the imported Mara word, so the approve script finds them');
    for (const f of renderApprovalSql(plan.words, { now: LATER }).files) w.s.exec(f.sql);
    w.s.prepare("UPDATE entries SET status = 'approved' WHERE id = 10").run();            // beta (an opposite of alpha) is public too
    const shown = (await call(w.env, '/api/word?q=alpha')).json.results[0];
    assert.equal(shown.mara_word, 'ala, alb');
    assert.deepEqual(shown.meanings.map((m) => [m.part_of_speech, m.definition, m.translations, m.examples, m.synonyms, m.antonyms, m.labels]), [
      ['noun', 'first letter plant', ['ala', 'alb'], ['The alpha grows.'], ['gamma'], ['beta'], ['botany']],
      ['adjective', "it's the \"first\"", ['alc'], [], ['gamma'], ['beta'], []],
    ]);
    const don = (await call(w.env, "/api/word?q=don't")).json;
    assert.equal(don.count, 1, "found with a straight apostrophe, the way people type it");
  });

  test('rollback removes exactly the added rows, keeps what an editor changed and what existed before', () => {
    const w = world();
    const before = snap(w.s);
    const out = renderNewWordsSql(planFor(w.s).words, { now: NOW });
    run(w.s, out);
    w.s.prepare("UPDATE entries SET updated_by = 'editor@x.example.test' WHERE headword = 'gamma' AND language_id = 1").run();       // gamma is now an editor's
    w.s.exec(out.rollback);
    assert.deepEqual(w.s.prepare(`SELECT headword FROM entries WHERE uuid LIKE '${like(MARK.enEntry)}'`).all().map((r) => r.headword), ['gamma'], 'only the edited English entry stays');
    assert.equal(count(w.s, 'entries', `uuid LIKE '${like(MARK.mrEntry)}'`), 1, 'with its Mara entry');
    assert.equal(count(w.s, 'concepts', `uuid LIKE '${like(MARK.concept)}'`), 1, 'and its concept');
    assert.equal(count(w.s, 'meanings', `uuid LIKE '${like(MARK.newMeaning)}'`), 1, 'and its sense');
    assert.equal(count(w.s, 'translations', `notes = '${NEW_TAG}'`), 1);
    assert.equal(count(w.s, 'relationships'), 0, 'links to or from the removed words are gone');
    assert.equal(count(w.s, 'entries', "headword = 'beta'"), 1, 'the pre-existing word is untouched');
    assert.equal(count(w.s, 'audit_logs', "action = 'rollback_import_mara_new_words'"), 1);
    assert.notEqual(snap(w.s), before);
  });

  test('rollback of an untouched import restores the database to the state before it', () => {
    const w = world();
    const before = JSON.stringify(['concepts', 'entries', 'meanings', 'examples', 'translations', 'relationships', 'meaning_labels', 'labels'].map((t) => w.s.prepare(`SELECT * FROM ${t} ORDER BY 1`).all()));
    const out = renderNewWordsSql(planFor(w.s).words, { now: NOW });
    run(w.s, out);
    w.s.exec(out.rollback);
    const after = JSON.stringify(['concepts', 'entries', 'meanings', 'examples', 'translations', 'relationships', 'meaning_labels', 'labels'].map((t) => w.s.prepare(`SELECT * FROM ${t} ORDER BY 1`).all()));
    assert.equal(after, before);
  });

  test('a word that was published without anyone changing updated_by is not removed either', () => {
    const w = world();
    const out = renderNewWordsSql(planFor(w.s).words, { now: NOW });
    run(w.s, out);
    w.s.prepare("UPDATE entries SET status = 'approved' WHERE headword = 'alpha' AND language_id = 1").run();
    w.s.exec(out.rollback);
    assert.deepEqual(w.s.prepare(`SELECT headword FROM entries WHERE uuid LIKE '${like(MARK.enEntry)}'`).all().map((r) => r.headword), ['alpha']);
    assert.equal(count(w.s, 'meanings', `uuid LIKE '${like(MARK.newMeaning)}'`), 2, "alpha keeps its senses");
  });

  test('an approved word is never removed by the rollback (the approve rollback has to run first)', () => {
    const w = world();
    const out = renderNewWordsSql(planFor(w.s).words, { now: NOW });
    run(w.s, out);
    for (const f of renderApprovalSql(buildApproval({ pairs: pairsOf(w.s) }).words, { now: LATER }).files) w.s.exec(f.sql);
    w.s.exec(out.rollback);
    assert.equal(count(w.s, 'entries', `uuid LIKE '${like(MARK.enEntry)}'`), 4);
    assert.equal(count(w.s, 'meanings', `uuid LIKE '${like(MARK.newMeaning)}'`), 4, 'alpha 2, gamma 1, Don\'t 1');
  });

  // The first production trial of stage two ran for 100 s because a statement scanned a table per row. These insert thousands of rows.
  test('every statement is index-driven: no table scans, the NOCASE index for the existing-word check', () => {
    const w = world();
    const out = renderNewWordsSql(planFor(w.s).words, { now: NOW });
    const stmts = [...out.files, ...out.relFiles].flatMap((f) => f.sql.split(/;\n\n/))
      .map((x) => x.replace(/^--.*\n/gm, '').trim().replace(/;$/, ''))
      .filter((x) => /^(WITH|INSERT)/.test(x) && !x.includes('INSERT INTO audit_logs'));
    assert.ok(stmts.length >= 9);
    // The statements only see what the earlier ones made, so run them in order and explain each right before it runs.
    for (const s of stmts) {
      for (const d of w.s.prepare(`EXPLAIN QUERY PLAN ${s}`).all().map((r) => r.detail)) {
        assert.ok(!/\bSCAN (translations|entries|meanings|relationships|examples|concepts)\b/.test(d), `table scan: ${d}\n${s.slice(0, 200)}`);
        assert.ok(!/idx_entries_status|idx_entries_language_id/.test(d), `low-selectivity index: ${d}`);
      }
      w.s.exec(`${s};`);
    }
    assert.ok(stmts.some((s) => /INDEXED BY idx_entries_headword/.test(s)));
  });
});

describe('CORE_STATE_SQL is a read-only query for the entries of the planned words', () => {
  test('selects entry rows by concept id, nothing personal beyond who last edited them, and no writes', () => {
    const sql = CORE_STATE_SQL([1, 2, 3]);
    assert.match(sql, /^SELECT /);
    assert.match(sql, /concept_id IN \(1,2,3\)/);
    assert.ok(!/\b(INSERT|UPDATE|DELETE|DROP|ALTER)\b/i.test(sql));
    assert.match(CORE_STATE_SQL(['5; DROP TABLE x']), /concept_id IN \(NaN\)/, 'ids are numbers, never text');
  });
});

describe('plan-new CLI', () => {
  test('writes every file from a source file, a pairs file and a state file, and never modifies the source', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'mara-new-'));
    try {
      const sqlite = path.join(dir, 'source.sqlite');
      const d = new DatabaseSync(sqlite);
      d.exec('CREATE TABLE entries (id INTEGER PRIMARY KEY, name TEXT NOT NULL, homonym_index INTEGER NOT NULL, type INTEGER NOT NULL, num_senses INTEGER NOT NULL, summary TEXT NOT NULL, xml TEXT NOT NULL)');
      const ins = d.prepare("INSERT INTO entries VALUES (?, ?, 0, 1, 1, '', ?)");
      const rows = [[1, 'go', sense({ def: 'depart', mara: 'sie ; chakâ' })], [2, 'newword', sense({ def: 'a source word', mara: 'nw' })]];
      for (const [id, name, sn] of rows) ins.run(id, name, xmlOf(id, name, sn));
      d.close();
      const pairs = path.join(dir, 'pairs.json');
      writeFileSync(pairs, JSON.stringify([corePair(51, 'go', 'sie')]));
      const state = path.join(dir, 'state.json');
      writeFileSync(state, JSON.stringify([
        { id: 510, concept_id: 51, language_id: 1, headword: 'go', status: 'pending', version: 2, updated_by: 'm@x.example.test', updated_at: '2026-02-01T00:00:00.000Z', approved_by: null, approved_at: null },
        { id: 511, concept_id: 51, language_id: 2, headword: 'sie', status: 'pending', version: 2, updated_by: 'm@x.example.test', updated_at: '2026-02-01T00:00:00.000Z', approved_by: null, approved_at: null },
      ]));
      const before = readFileSync(sqlite);
      const out = path.join(dir, 'out');
      const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', SCRIPT, 'plan-new', '--source', sqlite, '--pairs', pairs, '--core-state', state, '--out', out, '--now', '2026-11-19T10:00:00.000Z'], { encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
      const names = readdirSync(out).sort();
      assert.deepEqual(names, ['core-approve.rollback.sql', 'core-approve.sql', 'core-rollback.sql', 'core-words-review.csv', 'core.sql', 'new-001.sql', 'new-rollback.sql', 'new-words-review.csv', 'new-words-skipped.csv', 'new-words-summary.json']);
      const summary = JSON.parse(readFileSync(path.join(out, 'new-words-summary.json'), 'utf8'));
      assert.equal(summary.new_words.planned, 1);
      assert.equal(summary.core_words.planned, 1);
      assert.match(r.stdout, /new words/);
      assert.deepEqual(readFileSync(sqlite), before, 'the source file is not modified');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test('refuses to write inside src/ or the test folder, a missing source, and a missing state file', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'mara-new-'));
    try {
      const pairs = path.join(dir, 'p.json'); writeFileSync(pairs, '[]');
      const bad = (args) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', SCRIPT, 'plan-new', ...args], { encoding: 'utf8' });
      assert.notEqual(bad(['--source', path.join(dir, 'nope.sqlite'), '--pairs', pairs, '--core-state', pairs]).status, 0);
      const protectedOut = fileURLToPath(new URL('../src/generated', import.meta.url));
      const r = bad(['--source', pairs, '--pairs', pairs, '--core-state', pairs, '--out', protectedOut]);
      assert.notEqual(r.status, 0);
      assert.ok(!existsSync(protectedOut));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

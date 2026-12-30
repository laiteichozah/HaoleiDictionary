// Second stage of the Mara import: definitions, parts of speech, usage labels, per-sense Mara words,
// example sentences, synonyms and antonyms for the words whose Mara word was imported by
// scripts/import-mara-words.mjs. Written BEFORE the implementation (scripts/import-mara-extras.mjs).
//
//   node --import ./test/helpers/register.mjs --test test/import-mara-extras.test.mjs
//
// Rules under test:
//   - only English words that are still pending, still carry the UNTOUCHED imported Mara word and have no
//     meanings of their own get anything; an editor's work is never overwritten;
//   - everything attaches to the pending English entry, so nothing is public until an editor approves it;
//   - every imported row can be identified again (marker uuid / relationship note) and removed without
//     touching rows an editor created;
//   - applying a file twice changes nothing.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { createTestDb, applyMigration, readMigration } from './helpers/db.mjs';
import { makeEnv, call } from './helpers/app.mjs';
import { SOURCE_TAG, PAIRS_SQL } from '../scripts/import-mara-words.mjs';
import {
  MEANING_UUID_LIKE, extractRichSenses, parsePos, parseRichEntry, buildExtras, renderExtrasSql,
} from '../scripts/import-mara-extras.mjs';

const SCRIPT = fileURLToPath(new URL('../scripts/import-mara-extras.mjs', import.meta.url));
const A_CIRC = 'â';

// ── fixtures ────────────────────────────────────────────────────────────────
const sense = ({ h = 'n', def = null, mara = null, ex = [], rel = [] } = {}) =>
  `<s id="1">${h === null ? '' : `<h value="${h}"/>`}${def ? `<g l="0"><t>${def}</t></g>` : ''}${mara ? `<g l="3"><t>${mara}</t></g>` : ''}<g l="2"><t>မြန်မာ</t></g>`
  + ex.map((e) => `<x><f l="0"><t>${e.s}</t></f>${e.m ? `<a><f l="3"><t>${e.m}</t></f></a>` : ''}${e.b ? `<a><f l="2"><t>${e.b}</t></f></a>` : ''}</x>`).join('')
  + rel.map((r) => `<r type="${r.t}" ref="E${r.id}"/>`).join('') + '</s>';
const xmlOf = (id, name, ...senses) => `<e id="${id}"><l><f l="0"><t>${name}</t></f></l>${senses.join('')}</e>`;
const entry = (id, name, hom, ...senses) => parseRichEntry({ id, name, homonym_index: hom, type: 1, xml: xmlOf(id, name, ...senses) });
const pair = (cid, en, extra = {}) => ({ cid, en_id: cid * 10, en, en_status: 'pending', mr_id: cid * 10 + 1, mr: 'm', mr_status: 'pending', mr_imported: 1, ...extra });

describe('extractRichSenses', () => {
  test('reads part of speech, English definition, Mara glosses, examples and Syn/Ant references per sense', () => {
    const xml = `<e id="9"><l><f l="0"><t>x</t></f></l>${sense({
      h: 'n (Bot.)', def: 'a plant', mara: 'aaa ; bbb',
      ex: [{ s: 'A sentence.', m: 'In Mara.', b: 'Burmese' }, { s: 'Second.' }],
      rel: [{ t: 'Syn', id: 12 }, { t: 'Ant', id: 13 }],
    })}${sense({ h: null })}</e>`;
    assert.deepEqual(extractRichSenses(xml), [
      { pos: 'n (Bot.)', definition: 'a plant', mara: ['aaa ; bbb'], examples: [{ sentence: 'A sentence.', mara: 'In Mara.' }, { sentence: 'Second.', mara: null }],
        relations: [{ type: 'synonym', ref: 12 }, { type: 'antonym', ref: 13 }] },
      { pos: '', definition: null, mara: [], examples: [], relations: [] },
    ]);
  });

  test("drops the source's example bullet and stray private-use font glyphs", () => {
    const xml = `<e id="9">${sense({ def: 'a bank', ex: [{ s: '❍ Several people were fishing.' }, { s: '❏  Second   one.' }] })}</e>`;
    const [s] = extractRichSenses(xml);
    assert.deepEqual(s.examples.map((e) => e.sentence), ['Several people were fishing.', 'Second one.']);
    assert.equal(s.definition, 'a bank');
  });

  test('decodes entities, ignores other reference types and non-entry references', () => {
    const xml = `<e id="9"><s id="1"><h value="v (p &amp; pp abandoned)"/><g l="0"><t>don&apos;t &lt;go&gt;</t></g><r type="subentry" ref="28953"/><r type="Syn" ref="oops"/></s></e>`;
    assert.deepEqual(extractRichSenses(xml), [{ pos: 'v (p & pp abandoned)', definition: "don't <go>", mara: [], examples: [], relations: [] }]);
  });
});

describe('parseRichEntry', () => {
  test("names an entry with a curly apostrophe the way the database does, so its senses reach the existing word", () => {
    assert.equal(entry(1, 'won’t', 0, sense({ def: 'refuse', mara: 'ka' })).name, "won't");
    const r = buildExtras({ source: [entry(1, 'won’t', 0, sense({ def: 'refuse', mara: 'ka' }))], pairs: [pair(1, "won't")] });
    assert.deepEqual(r.words.map((w) => [w.en, w.meanings.map((m) => m.definition)]), [["won't", ['refuse']]]);
  });
});

describe('parsePos', () => {
  const p = (s) => parsePos(s);
  test('plain codes become the full words the database already uses', () => {
    assert.deepEqual(p('n'), { pos: 'noun', labels: [], grammar: null });
    assert.equal(p('adj').pos, 'adjective');
    assert.equal(p('adv').pos, 'adverb');
    assert.equal(p('prep').pos, 'preposition');
    assert.equal(p('interj').pos, 'interjection');
    assert.equal(p('comb form').pos, 'combining form');
    assert.equal(p('phrv').pos, 'phrasal verb');
  });
  test('verbs keep their transitivity as a grammar note', () => {
    assert.deepEqual(p('v'), { pos: 'verb', labels: [], grammar: null });
    assert.deepEqual(p('vt'), { pos: 'verb', labels: [], grammar: 'transitive' });
    assert.deepEqual(p('vi'), { pos: 'verb', labels: [], grammar: 'intransitive' });
  });
  test('inflections go to grammar, register and subject tags go to labels', () => {
    assert.deepEqual(p('adj (-ier, -iest)'), { pos: 'adjective', labels: [], grammar: '-ier, -iest' });
    assert.deepEqual(p('v (p & pp abandoned)'), { pos: 'verb', labels: [], grammar: 'p & pp abandoned' });
    assert.deepEqual(p('n (Bot.)'), { pos: 'noun', labels: ['botany'], grammar: null });
    assert.deepEqual(p('idm (infml)'), { pos: 'idiom', labels: ['informal'], grammar: null });
    assert.deepEqual(p('n (Brit ⚠ infml)'), { pos: 'noun', labels: ['British', 'informal'], grammar: null });
    assert.deepEqual(p('adj (-ier, -iest)(infml'), { pos: 'adjective', labels: ['informal'], grammar: '-ier, -iest' });
  });
  test('combined parts of speech use the first and keep the original as a note', () => {
    assert.deepEqual(p('prep & adv'), { pos: 'preposition', labels: [], grammar: 'prep & adv' });
    assert.equal(p('adj, adv').pos, 'adjective');
    assert.deepEqual(p('adj compar. sincerer'), { pos: 'adjective', labels: [], grammar: 'compar. sincerer' });
  });
  test('pronunciation respellings in brackets (often damaged by the source font) are not part of a grammar note', () => {
    assert.deepEqual(p('vt (broke [brṓk], broken [brṓkən]'), { pos: 'verb', labels: [], grammar: 'transitive; broke, broken' });
    assert.equal(p('v (p & pp abode [əbṓd] or abided)').grammar, 'p & pp abode or abided');
  });
  test('spelled-out and alternative forms are recognised too', () => {
    assert.equal(p('prefix.').pos, 'prefix');
    assert.equal(p('suffix.').pos, 'suffix');
    assert.equal(p('short form').pos, 'abbreviation');
  });
  test('missing, numeric or non-Latin parts of speech fall back to "other"; Burmese text is dropped', () => {
    for (const s of ['', '1', '3', undefined]) assert.equal(p(s).pos, 'other');
    assert.deepEqual(p('n တရားသူကြီး။'), { pos: 'noun', labels: [], grammar: null });
    assert.deepEqual(p('sl.'), { pos: 'other', labels: ['slang'], grammar: null });
  });
});

describe('buildExtras', () => {
  const source = [
    entry(1, 'abandon', 0,
      sense({ h: 'v (p &amp; pp abandoned)', def: 'leave sb behind', mara: `âheihsai ; b${A_CIRC}sai`, ex: [{ s: 'He abandoned them.', m: 'Mara translation' }], rel: [{ t: 'Syn', id: 5 }, { t: 'Syn', id: 99 }, { t: 'Ant', id: 1 }, { t: 'Syn', id: 10 }] }),
      sense({ h: 'vt', def: 'renounce sth', mara: 'bâsai ; hny' }),
      sense({ h: 'vt', def: 'renounce sth', mara: 'hny ; extra', ex: [{ s: 'He abandoned them.' }, { s: 'Another one.' }] }),   // identical sense: stored once
      sense({ h: 'v', mara: 'only-mara' })),                                                                   // no English definition
    entry(2, 'abandon', 1, sense({ h: 'n (infml)', def: 'carefree manner', mara: 'ka' })),                     // homonym
    entry(5, 'leave', 0, sense({ def: 'go away', mara: 'sie' })),
    entry(7, 'gamma', 0, sense({ def: 'x', mara: 'g' })),
    entry(8, 'delta', 0, sense({ def: 'x', mara: 'd' })),
    entry(9, 'nodef', 0, sense({ mara: 'zz' })),
    entry(10, 'ghost', 0, sense({ def: 'a source word that is not in the database', mara: 'gh' })),
  ];
  const pairs = [
    pair(1, 'abandon'),
    pair(2, 'leave', { mr_imported: 0 }),                    // a plain pending word (a valid synonym target)
    pair(3, 'gamma', { en_status: 'approved' }),             // public: never touched
    pair(4, 'delta', { mr_imported: 0, mr: 'hand-made' }),   // not imported: never touched
    pair(5, 'nodef'),                                        // imported, but no sense has an English definition
    pair(6, 'not in source'),
  ];
  const r = buildExtras({ source, pairs });

  test('only imported, still-pending words in the source get extras', () => {
    assert.deepEqual(r.words.map((w) => w.en), ['abandon']);
    assert.equal(r.counts.words_in_scope, 3);          // abandon, nodef, not in source
    assert.equal(r.counts.words_with_meanings, 1);
  });

  test('senses with an English definition become meanings, in source order, identical senses merged', () => {
    const w = r.words[0];
    assert.deepEqual(w.meanings.map((m) => [m.order, m.pos, m.definition, m.grammar, m.labels]), [
      [0, 'verb', 'leave sb behind', 'p & pp abandoned', []],
      [1, 'verb', 'renounce sth', 'transitive', []],
      [2, 'noun', 'carefree manner', null, ['informal']],        // the second homonym follows the first
    ]);
    assert.match(w.meanings[0].uuid, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-8[0-9a-f]{3}-ec0de0[0-9a-f]{6}$/);
    assert.equal(new Set(w.meanings.map((m) => m.uuid)).size, 3);
  });

  test('every Mara alternative of a sense is kept as a translation, the first one preferred', () => {
    const [m0, m1] = r.words[0].meanings;
    assert.deepEqual(m0.translations, ['âheihsai', 'bâsai']);               // NFC
    assert.deepEqual(m1.translations, ['bâsai', 'hny', 'extra']);            // merged from the identical sense, no repeats
  });

  test('examples keep the English sentence and a Mara translation only when the source has one', () => {
    const [m0, m1] = r.words[0].meanings;
    assert.deepEqual(m0.examples, [{ sentence: 'He abandoned them.', translated: 'Mara translation' }]);
    assert.deepEqual(m1.examples, [{ sentence: 'He abandoned them.', translated: null }, { sentence: 'Another one.', translated: null }]);
  });

  test('synonyms and antonyms are linked only to words that exist in the database, never to themselves', () => {
    assert.deepEqual(r.words[0].relations, [{ type: 'synonym', tid: 20, tname: 'leave' }]);
    assert.equal(r.counts.relations_target_missing, 1);   // E99 is not a source entry at all
    assert.equal(r.counts.relations_self, 1);             // the antonym that points back at "abandon"
    assert.equal(r.counts.relations_not_in_database, 1);  // "ghost" exists in the source but not in the database
  });

  test('senses that have no English definition are counted, not invented', () => {
    assert.equal(r.counts.senses_without_definition, 2);              // abandon #4 and nodef
    assert.equal(r.counts.senses_without_definition_with_mara, 2);
  });

  test('is deterministic regardless of input order', () => {
    assert.deepEqual(buildExtras({ source: [...source].reverse(), pairs: [...pairs].reverse() }).words, r.words);
  });
});

// ── SQL on the real schema ──────────────────────────────────────────────────
describe('renderExtrasSql applied to the real schema', () => {
  const NOW = '2026-11-17T10:00:00.000Z';

  const fixtures = [
    entry(1, 'alpha', 0,
      sense({ h: 'n (Bot.)', def: 'first letter plant', mara: 'ala ; alb', ex: [{ s: 'The alpha grows.', m: `Mara${A_CIRC}` }], rel: [{ t: 'Syn', id: 2 }, { t: 'Ant', id: 3 }] }),
      sense({ h: 'adj (-er, -est)', def: "it's the \"first\"", mara: 'alc' })),
    entry(2, 'beta', 0, sense({ def: 'second letter', mara: 'be' })),
    entry(3, 'gamma', 0, sense({ def: 'third letter', mara: 'ga' })),
    entry(4, 'delta', 0, sense({ def: 'fourth letter', mara: 'de', rel: [{ t: 'Syn', id: 2 }] })),   // delta has an editor-written meaning: no meaning AND no relationship may be added
    entry(5, 'epsilon', 0, sense({ def: 'fifth letter', mara: 'ep' })),
    entry(6, 'zeta', 0, sense({ def: 'sixth letter', mara: 'ze' })),
  ];

  function world() {
    const db = createTestDb();
    applyMigration(db, '018_translations_index.sql');      // required before stage two (see the migration)
    const s = db.sqlite;
    const word = (cid, en, { enStatus = 'pending', maraBy = SOURCE_TAG, maraStatus = 'pending' } = {}) => {
      s.prepare("INSERT INTO concepts (id, uuid, created_at) VALUES (?, ?, '2026-01-01 00:00:00')").run(cid, `c-${cid}`);
      s.prepare("INSERT INTO entries (uuid, headword, language_id, status, version, created_at, updated_at, concept_id) VALUES (?, ?, 1, ?, 1, '2026-01-01 00:00:00', '2026-02-01 00:00:00', ?)").run(`en-${cid}`, en, enStatus, cid);
      s.prepare("INSERT INTO entries (uuid, headword, language_id, status, version, updated_by, created_at, updated_at, concept_id) VALUES (?, ?, 2, ?, 1, ?, '2026-01-01 00:00:00', '2026-02-01 00:00:00', ?)").run(`mr-${cid}`, `m-${en}`, maraStatus, maraBy, cid);
    };
    word(10, 'alpha'); word(11, 'beta'); word(12, 'gamma', { enStatus: 'approved' }); word(13, 'delta'); word(14, 'epsilon', { maraBy: 'editor@x.example.test' });
    word(15, 'zeta');
    // delta already has a meaning an editor wrote
    const dEntry = s.prepare("SELECT id FROM entries WHERE concept_id = 13 AND language_id = 1").get().id;
    s.prepare("INSERT INTO meanings (uuid, entry_id, part_of_speech, definition, display_order) VALUES ('11111111-1111-4111-8111-111111111111', ?, 'noun', 'written by an editor', 0)").run(dEntry);
    return { db, s, env: makeEnv(db) };
  }
  const pairsOf = (s) => s.prepare(`
    SELECT c.id AS cid, en.id AS en_id, en.headword AS en, en.status AS en_status, mr.id AS mr_id, mr.headword AS mr, mr.status AS mr_status,
           CASE WHEN mr.updated_by = ? THEN 1 ELSE 0 END AS mr_imported
    FROM concepts c JOIN entries en ON en.concept_id = c.id AND en.language_id = 1
    LEFT JOIN entries mr ON mr.concept_id = c.id AND mr.language_id = 2 ORDER BY c.id`).all(SOURCE_TAG).map((r) => ({ ...r }));
  const buildFor = (s) => buildExtras({ source: fixtures, pairs: pairsOf(s) });
  const count = (s, table, where = '1=1') => s.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get().n;
  const OURS = `uuid LIKE '${MEANING_UUID_LIKE}'`;

  test('plans only the pending words whose imported Mara word is untouched and which have no meanings yet', () => {
    const { s } = world();
    // delta has an editor-written meaning: it is still planned (the SQL guard, not the plan, protects it)
    assert.deepEqual(buildFor(s).words.map((w) => w.en), ['alpha', 'beta', 'delta', 'zeta'], 'epsilon (edited Mara word) and gamma (public) are out of scope');
  });

  const run = (s, sql) => s.exec(sql);

  test('applies meanings, labels, translations, examples and relationships to the right entries only', () => {
    const w = world();
    const out = renderExtrasSql(buildFor(w.s).words, { now: NOW });
    const en = (cid) => w.s.prepare("SELECT id FROM entries WHERE concept_id = ? AND language_id = 1").get(cid).id;
    const before = w.s.prepare("SELECT concept_id, language_id, headword, status, version, approved_by FROM entries ORDER BY id").all();
    for (const f of out.files) run(w.s, f.sql);
    const after = w.s.prepare("SELECT concept_id, language_id, headword, status, version, approved_by FROM entries ORDER BY id").all();
    assert.deepEqual(after, before, 'no entry changes status, headword, version or owner');

    const ms = w.s.prepare("SELECT * FROM meanings WHERE entry_id = ? ORDER BY display_order").all(en(10));
    assert.deepEqual(ms.map((m) => [m.display_order, m.part_of_speech, m.definition, m.grammar_note, m.usage_note]), [
      [0, 'noun', 'first letter plant', null, null],
      [1, 'adjective', 'it\'s the "first"', '-er, -est', null],
    ]);
    assert.ok(ms.every((m) => new RegExp('^' + MEANING_UUID_LIKE.replace(/_/g, '.') + '$').test(m.uuid)));
    assert.equal(count(w.s, 'meanings', `entry_id = ${en(13)}`), 1, 'the editor-written meaning of delta is the only one');
    assert.equal(count(w.s, 'meanings', `entry_id = ${en(12)} OR entry_id = ${en(14)}`), 0, 'public / edited words get nothing');
    assert.equal(count(w.s, 'relationships', `source_entry_id = ${en(13)}`), 0, 'no relationship on a word whose own meanings were kept');

    const tr = w.s.prepare("SELECT translation, is_preferred, language_id FROM translations WHERE meaning_id = ? ORDER BY id").all(ms[0].id);
    assert.deepEqual(tr.map((t) => [t.translation, t.is_preferred, t.language_id]), [['ala', 1, 2], ['alb', 0, 2]]);
    const ex = w.s.prepare("SELECT sentence, translated_sentence, language_id, display_order FROM examples WHERE meaning_id = ?").all(ms[0].id);
    assert.deepEqual(ex.map((e) => ({ ...e })), [{ sentence: 'The alpha grows.', translated_sentence: 'Maraâ', language_id: 1, display_order: 0 }]);
    const labels = w.s.prepare("SELECT l.name FROM meaning_labels ml JOIN labels l ON l.id = ml.label_id WHERE ml.meaning_id = ?").all(ms[0].id).map((l) => l.name);
    assert.deepEqual(labels, ['botany']);
    const rel = w.s.prepare("SELECT relationship_type, target_entry_id, note FROM relationships WHERE source_entry_id = ?").all(en(10)).map((r) => ({ ...r }));
    assert.deepEqual(rel, [{ relationship_type: 'synonym', target_entry_id: en(11), note: SOURCE_TAG }, { relationship_type: 'antonym', target_entry_id: en(12), note: SOURCE_TAG }]);
  });

  test('is idempotent: applying every file again changes nothing', () => {
    const w = world();
    const out = renderExtrasSql(buildFor(w.s).words, { now: NOW, wordsPerFile: 2 });
    assert.ok(out.files.length >= 2);
    for (const f of out.files) run(w.s, f.sql);
    const snap = () => JSON.stringify(['meanings', 'examples', 'translations', 'relationships', 'meaning_labels', 'labels'].map((t) => w.s.prepare(`SELECT * FROM ${t} ORDER BY 1, 2`).all()));
    const first = snap();
    for (const f of out.files) run(w.s, f.sql);
    assert.equal(snap(), first);
  });

  test('guards: a word approved, edited or given its own meanings after planning is not touched', () => {
    const w = world();
    const out = renderExtrasSql(buildFor(w.s).words, { now: NOW });
    const en = (cid) => w.s.prepare("SELECT id FROM entries WHERE concept_id = ? AND language_id = 1").get(cid).id;
    w.s.prepare("UPDATE entries SET status = 'approved' WHERE concept_id = 10 AND language_id = 1").run();                    // alpha published meanwhile
    w.s.prepare("UPDATE entries SET updated_by = 'editor@x.example.test' WHERE concept_id = 11 AND language_id = 2").run();             // beta's Mara word edited meanwhile
    w.s.prepare("INSERT INTO meanings (uuid, entry_id, part_of_speech, definition, display_order) VALUES ('22222222-2222-4222-8222-222222222222', ?, 'noun', 'mine', 0)").run(en(15));  // zeta got a meaning
    for (const f of out.files) run(w.s, f.sql);
    assert.equal(count(w.s, 'meanings', `entry_id IN (${en(10)}, ${en(11)})`), 0);
    assert.equal(count(w.s, 'meanings', `entry_id = ${en(15)}`), 1);
    assert.equal(count(w.s, 'relationships'), 0);
    assert.equal(count(w.s, 'translations'), 0);
  });

  test('writes one audit row per file with running totals', () => {
    const w = world();
    const out = renderExtrasSql(buildFor(w.s).words, { now: NOW, wordsPerFile: 2 });
    for (const f of out.files) run(w.s, f.sql);
    const logs = w.s.prepare("SELECT performed_by, new_value FROM audit_logs WHERE action = 'import_mara_extras' ORDER BY id").all().map((l) => ({ by: l.performed_by, ...JSON.parse(l.new_value) }));
    assert.equal(logs.length, out.files.length);
    assert.equal(logs[0].by, SOURCE_TAG);
    assert.equal(logs.at(-1).meanings_total, count(w.s, 'meanings', OURS));
    for (const f of out.files) run(w.s, f.sql);       // a re-run is visibly a no-op
    const again = w.s.prepare("SELECT new_value FROM audit_logs WHERE action = 'import_mara_extras' ORDER BY id DESC LIMIT 1").get();
    assert.equal(JSON.parse(again.new_value).meanings_total, logs.at(-1).meanings_total);
  });

  test('statements stay under the D1 size limit and files are bounded', () => {
    const big = 'x'.repeat(900);
    const words = Array.from({ length: 30 }, (_, i) => ({
      cid: 10, en_id: 1, en: 'alpha', relations: [],
      meanings: Array.from({ length: 10 }, (_, k) => ({ uuid: `${i}-${k}`, order: k, pos: 'noun', definition: big, grammar: null, labels: [], translations: [big], examples: [{ sentence: big, translated: null }] })),
    }));
    const out = renderExtrasSql(words, { now: NOW, wordsPerFile: 10 });
    assert.equal(out.files.length, 3);
    for (const f of out.files) for (const stmt of f.sql.split(/;\n/)) assert.ok(Buffer.byteLength(stmt) < 90_000, `statement of ${Buffer.byteLength(stmt)} bytes`);
  });

  test('NOTHING becomes public until an editor approves; then the real API shows everything', async () => {
    const w = world();
    const out = renderExtrasSql(buildFor(w.s).words, { now: NOW });
    for (const f of out.files) run(w.s, f.sql);
    const hidden = await call(w.env, '/api/word?q=alpha');
    assert.equal(hidden.json.count, 0, 'pending words stay hidden');
    // the editor publishes both entries of the concept, exactly like updateConceptStatus()
    w.s.prepare("UPDATE entries SET status = 'approved', updated_by = 'editor@x.example.test', approved_by = 'editor@x.example.test', approved_at = ?, updated_at = ? WHERE concept_id IN (10, 11)").run(NOW, NOW);
    const shown = await call(w.env, '/api/word?q=alpha');
    const r = shown.json.results[0];
    assert.equal(r.mara_word, 'm-alpha');
    assert.deepEqual(r.meanings.map((m) => [m.part_of_speech, m.definition, m.examples, m.synonyms, m.antonyms, m.labels]), [
      ['noun', 'first letter plant', ['The alpha grows.'], ['beta'], ['gamma'], ['botany']],
      ['adjective', 'it\'s the "first"', [], ['beta'], ['gamma'], []],
    ]);
    assert.equal(r.part_of_speech, 'noun');
    assert.equal(r.definition, 'first letter plant');
    assert.equal(r.example_sentence, 'The alpha grows.');
  });

  test('rollback removes exactly the imported rows and keeps what an editor created', () => {
    const w = world();
    const out = renderExtrasSql(buildFor(w.s).words, { now: NOW });
    for (const f of out.files) run(w.s, f.sql);
    const enOf = (cid) => w.s.prepare("SELECT id FROM entries WHERE concept_id = ? AND language_id = 1").get(cid).id;
    // an editor re-saves beta: the editor wipes its meanings and writes new ones with random uuids, plus their own label and relationship
    w.s.prepare("DELETE FROM meanings WHERE entry_id = ?").run(enOf(11));
    const mine = Number(w.s.prepare("INSERT INTO meanings (uuid, entry_id, part_of_speech, definition, display_order) VALUES ('33333333-3333-4333-8333-333333333333', ?, 'noun', 'edited by hand', 0)").run(enOf(11)).lastInsertRowid);
    w.s.prepare("INSERT INTO labels (name) VALUES ('my own label')").run();
    w.s.prepare("INSERT INTO meaning_labels (meaning_id, label_id) VALUES (?, (SELECT id FROM labels WHERE name = 'my own label'))").run(mine);
    w.s.prepare("INSERT INTO relationships (source_entry_id, target_entry_id, relationship_type, note) VALUES (?, ?, 'synonym', 'by hand')").run(enOf(11), enOf(10));

    run(w.s, out.rollback);
    assert.equal(count(w.s, 'meanings', OURS), 0);
    assert.equal(count(w.s, 'examples'), 0);
    assert.equal(count(w.s, 'translations'), 0);
    assert.equal(count(w.s, 'relationships', `note = '${SOURCE_TAG}'`), 0);
    assert.equal(count(w.s, 'relationships'), 1, "the editor's relationship stays");
    assert.equal(count(w.s, 'meanings', `entry_id = ${enOf(11)}`), 1, "the editor's meaning stays");
    assert.equal(count(w.s, 'meanings', `entry_id = ${enOf(13)}`), 1, 'and so does the one on delta');
    assert.equal(count(w.s, 'labels', "name = 'my own label'"), 1, "the editor's label stays");
    assert.equal(count(w.s, 'labels', `description = '${SOURCE_TAG}'`), 0, 'labels created by the import are removed once nothing uses them');
    assert.equal(count(w.s, 'audit_logs', "action = 'rollback_import_mara_extras'"), 1);
  });

  test('a label that already existed before the import is reused and never removed by the rollback', () => {
    const w = world();
    w.s.prepare("INSERT INTO labels (name, description) VALUES ('botany', 'curated by the maintainer')").run();
    const out = renderExtrasSql(buildFor(w.s).words, { now: NOW });
    for (const f of out.files) run(w.s, f.sql);
    assert.equal(count(w.s, 'labels', "name = 'botany'"), 1);
    assert.equal(count(w.s, 'meaning_labels'), 1);
    run(w.s, out.rollback);
    assert.equal(count(w.s, 'labels', "name = 'botany'"), 1);
    assert.equal(count(w.s, 'meaning_labels'), 0);
  });

  test('an empty plan renders no files', () => {
    assert.deepEqual(renderExtrasSql([], { now: NOW }).files, []);
  });

  // Regression for the first production trial: one 2,000-word file ran for 100 s and read 423 million rows, and the
  // public API stopped answering for about 95 s. Two causes: (1) the planner picked the low-selectivity
  // idx_entries_status for "does this concept still have its imported Mara word" (a scan of ~140,000 pending rows per probe),
  // (2) translations had no index on meaning_id (every meaning insert and every duplicate check scanned the whole table).
  test('every statement is index-driven: no table scans, and the Mara-entry guard is pinned to idx_entries_concept_id', () => {
    const w = world();
    const out = renderExtrasSql(buildFor(w.s).words, { now: NOW });
    const stmts = out.files.flatMap((f) => f.sql.split(/;\n\n/))
      .map((x) => x.replace(/^--.*\n/gm, '').trim().replace(/;$/, ''))
      .filter((x) => /^(WITH|INSERT)/.test(x) && !x.includes('INSERT INTO audit_logs'));
    assert.ok(stmts.length >= 5, 'meanings, labels link, translations, examples and relationships');
    for (const s of stmts) {
      if (/FROM entries mr\b/.test(s)) assert.match(s, /FROM entries mr INDEXED BY idx_entries_concept_id\b/);
      for (const d of w.s.prepare(`EXPLAIN QUERY PLAN ${s}`).all().map((r) => r.detail)) {
        assert.ok(!/\bSCAN (translations|entries|meanings|relationships|examples|concepts)\b/.test(d), `table scan: ${d}`);
        assert.ok(!/idx_entries_status/.test(d), `low-selectivity index: ${d}`);
      }
    }
  });
});

describe('migration 018: index on translations(meaning_id)', () => {
  const plan = (db, sql) => db.sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((r) => r.detail).join(' | ');
  test('gives every meaning insert/delete and duplicate check an index; idempotent; can be rolled back', () => {
    const db = createTestDb();
    assert.match(plan(db, 'SELECT 1 FROM translations WHERE meaning_id = 1'), /SCAN translations/, 'before: a full scan');
    applyMigration(db, '018_translations_index.sql');
    applyMigration(db, '018_translations_index.sql');
    assert.match(plan(db, 'SELECT 1 FROM translations WHERE meaning_id = 1'), /USING (COVERING )?INDEX idx_translations_meaning_id/);
    assert.match(plan(db, 'DELETE FROM meanings WHERE id = 1'), /idx_translations_meaning_id/, 'the ON DELETE CASCADE lookup uses it too');
    db.sqlite.exec(readMigration('018_translations_index.down.sql'));
    assert.doesNotMatch(plan(db, 'SELECT 1 FROM translations WHERE meaning_id = 1'), /idx_translations_meaning_id/);
  });
});

describe('PAIRS_SQL exposes whether the Mara word is the imported one, but no editor identity', () => {
  test('has mr_imported and never selects updated_by itself', () => {
    const sql = PAIRS_SQL(0, 10);
    assert.match(sql, /\bAS mr_imported\b/);
    assert.ok(!sql.replace(/CASE WHEN mr\.updated_by = '[^']*' THEN 1 ELSE 0 END/, '').includes('updated_by'), 'editor identities are never selected');
  });
});

describe('PAIRS_SQL is index-driven (it reads 121,000 rows from production, a bad join order would be quadratic)', () => {
  test('both joins are pinned to idx_entries_concept_id and nothing is scanned or sorted', () => {
    const db = createTestDb();
    const sql = PAIRS_SQL(0, 30000);
    assert.equal((sql.match(/INDEXED BY idx_entries_concept_id/g) || []).length, 2);
    const plan = db.sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((r) => r.detail);
    assert.ok(plan.every((d) => !/idx_entries_language_id|idx_entries_status/.test(d)), plan.join(' | '));
    assert.ok(plan.every((d) => !/TEMP B-TREE/.test(d)), 'concepts are read in primary-key order, no sort');
    assert.ok(plan.every((d) => !/SCAN (entries|en|mr)\b/.test(d)));
  });
});

describe('plan-extras CLI', () => {
  test('writes the extras files from a source file and a pairs file, and never modifies the source', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'mara-extras-'));
    try {
      const sqlite = path.join(dir, 'source.sqlite');
      const d = new DatabaseSync(sqlite);
      d.exec('CREATE TABLE entries (id INTEGER PRIMARY KEY, name TEXT NOT NULL, homonym_index INTEGER NOT NULL, type INTEGER NOT NULL, num_senses INTEGER NOT NULL, summary TEXT NOT NULL, xml TEXT NOT NULL)');
      const ins = d.prepare("INSERT INTO entries VALUES (?, ?, 0, 1, 1, '', ?)");
      const rows = [[1, 'water', sense({ def: 'a liquid', mara: 'ti', rel: [{ t: 'Syn', id: 2 }] })], [2, 'liquid', sense({ def: 'flowing', mara: 'tia' })]];
      for (const [id, name, sn] of rows) ins.run(id, name, xmlOf(id, name, sn));
      d.close();
      const pairs = path.join(dir, 'pairs.json');
      writeFileSync(pairs, JSON.stringify([pair(1, 'water'), pair(2, 'liquid', { mr_imported: 0 })]));
      const before = readFileSync(sqlite);
      const out = path.join(dir, 'out');
      const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', SCRIPT, 'plan-extras', '--source', sqlite, '--pairs', pairs, '--out', out, '--now', '2026-11-17T10:00:00.000Z'], { encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
      for (const n of ['extras-001.sql', 'extras-rollback.sql', 'extras-summary.json']) assert.ok(existsSync(path.join(out, n)), n);
      const summary = JSON.parse(readFileSync(path.join(out, 'extras-summary.json'), 'utf8'));
      assert.equal(summary.counts.words_with_meanings, 1);
      assert.equal(summary.counts.relations, 1);
      assert.deepEqual(readFileSync(sqlite), before);
      const bad = spawnSync(process.execPath, [SCRIPT, 'plan-extras', '--source', sqlite, '--pairs', pairs, '--out', path.join(path.dirname(SCRIPT), '..', 'src', 'x')], { encoding: 'utf8' });
      assert.notEqual(bad.status, 0);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

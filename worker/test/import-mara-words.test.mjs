// Fills the Mara side of existing English words from a decoded copy of a third-party
// English-Mara dictionary app. Written BEFORE the implementation (scripts/import-mara-words.mjs).
//
//   node --import ./test/helpers/register.mjs --test test/import-mara-words.test.mjs
//
// Rules under test (all from the standing constraints of this project):
//   - nothing becomes public by itself: new Mara rows are 'pending' and public visibility is
//     decided by the ENGLISH entry's status, which the import never touches;
//   - English words that are already public, and words that already have a Mara word, are left alone;
//   - Mara text is NFC and accents are never folded;
//   - re-running is a no-op, and the whole import can be rolled back.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { createTestDb, seedDictionary } from './helpers/db.mjs';
import { makeEnv, call } from './helpers/app.mjs';
import {
  SOURCE_TAG, MAX_HEADWORD, PAIRS_SQL, csvCell,
  nfc, matchKey, normalizeHeadword, extractSenses, cleanGloss, pickMaraWord, parseEntry, buildPlan, renderSql, readSourceEntries,
} from '../scripts/import-mara-words.mjs';

const SCRIPT = fileURLToPath(new URL('../scripts/import-mara-words.mjs', import.meta.url));
const A_CIRC = 'â';   // "a" + combining circumflex: how the source stores â

// ── helpers ─────────────────────────────────────────────────────────────────
const sense = (...g) => `<s id="1"><h value="n"/>${g.join('')}<r type="Syn" ref="2"/></s>`;
const gl = (l, t) => `<g l="${l}"><t>${t}</t></g>`;
const entryXml = (name, ...senses) => `<e id="1"><l><f l="0"><t>${name}</t></f></l>${senses.join('')}</e>`;
const src = (id, name, hom, ...senses) => parseEntry({ id, name, homonym_index: hom, type: 1, xml: entryXml(name, ...senses) });
const pair = (cid, en, extra = {}) => ({ cid, en_id: cid * 10, en, en_status: 'pending', en_version: 1, en_updated: '2026-02-01 00:00:00', mr_id: null, mr: null, mr_status: null, mr_updated: null, ...extra });

describe('extractSenses', () => {
  test('keeps only the Mara glosses (l=3), per sense, in order', () => {
    const xml = entryXml('go',
      sense(gl(0, 'depart'), gl(3, 'sie ; chakâ'), gl(2, 'သွား။')),
      sense(gl(0, 'leave')),
      sense(gl(3, 'charei')),
    );
    assert.deepEqual(extractSenses(xml), [{ mara: ['sie ; chakâ'] }, { mara: [] }, { mara: ['charei'] }]);
  });

  test('ignores Mara text that sits inside example translations', () => {
    const xml = entryXml('go', `<s id="1"><h value="v"/>${gl(3, 'sie')}<x><f l="0"><t>go home</t></f><a><f l="3"><t>EXAMPLE-IN-MARA</t></f></a></x></s>`);
    assert.deepEqual(extractSenses(xml), [{ mara: ['sie'] }]);
  });

  test('decodes XML entities and flattens nested markup', () => {
    const xml = entryXml('x', sense(gl(3, 'ka&apos;s &amp; ti &lt;3 &#226; &#xE2;<span class="i">z</span>')));
    assert.deepEqual(extractSenses(xml), [{ mara: ["ka's & ti <3 â âz"] }]);
  });

  test('an entry with no senses gives no senses', () => {
    assert.deepEqual(extractSenses(entryXml('…in my place')), []);
  });
});

describe('cleanGloss', () => {
  test('splits on ";", trims, drops empties and exact repeats, keeps order and case', () => {
    assert.deepEqual(cleanGloss('sie ; chakâ ;; Charei ;sie ').alternatives, ['sie', 'chakâ', 'Charei']);
  });

  test('composes decomposed accents to NFC and NEVER folds accents', () => {
    const out = cleanGloss(`th${A_CIRC}p${A_CIRC} ; thapa`).alternatives;
    assert.deepEqual(out, ['thâpâ', 'thapa']);                 // â (U+00E2) is kept distinct from a
    assert.equal(out[0], out[0].normalize('NFC'));
    assert.ok(out[0].includes('â') && !out[0].includes('̂'));
  });

  test('normalises no-break and zero-width spaces and collapses runs of whitespace', () => {
    assert.deepEqual(cleanGloss('ra  awh​  pie').alternatives, ['ra awh pie']);
  });

  test('drops Myanmar-script text and pure parenthetical notes, and says why', () => {
    const r = cleanGloss('ယခင်က။ ; (0-12 kô) ; hawti ; (note)');
    assert.deepEqual(r.alternatives, ['hawti']);
    assert.deepEqual(r.dropped.map((d) => d.reason).sort(), ['myanmar_script', 'note_only', 'note_only']);
  });

  test('keeps a comma inside one alternative and parentheses that are part of a phrase', () => {
    assert.deepEqual(cleanGloss('phei, byh ; siku hawti (chapaw)').alternatives, ['phei, byh', 'siku hawti (chapaw)']);
  });
});

describe('matchKey', () => {
  test('NFC + whitespace + case, but accents are never folded', () => {
    assert.equal(matchKey('  Go   Home '), 'go home');
    assert.equal(matchKey(`k${A_CIRC}`), matchKey('kâ'));
    assert.notEqual(matchKey('kâ'), matchKey('ka'));
  });
  test('nfc helper composes', () => assert.equal(nfc(A_CIRC), 'â'));
});

describe('normalizeHeadword (the source writes curly apostrophes, the database straight ones)', () => {
  test("don’t, o’clock and ca’canny become don't, o'clock and ca'canny; accents and case stay", () => {
    assert.equal(normalizeHeadword('don’t'), "don't");
    assert.equal(normalizeHeadword('‘tis oʼclock'), "'tis o'clock");
    assert.equal(normalizeHeadword(`  Cr${A_CIRC}me   brûlée `), 'Crâme brûlée');
    assert.equal(normalizeHeadword('plain'), 'plain');
  });

  test('parseEntry names the entry the way the database does, so the two can be matched', () => {
    assert.equal(src(1, 'don’t', 0, sense(gl(3, 'ka'))).name, "don't");
  });

  test('a database word with a straight apostrophe is planned from the source entry with a curly one', () => {
    const plan = buildPlan({ source: [src(1, 'don’t', 0, sense(gl(3, 'ka ; ki')))], pairs: [pair(1, "don't")] });
    assert.deepEqual(plan.rows.map((r) => [r.en, r.mara]), [["don't", 'ka, ki']]);
    assert.equal(plan.notInDatabase.length, 0, 'it is not reported as a missing word either');
  });
});

describe('pickMaraWord', () => {
  test('first Mara-bearing sense of the first Mara-bearing homonym, up to 3 alternatives, joined with ", "', () => {
    const e = src(10, 'go', 0, sense(gl(0, 'x')), sense(gl(3, 'sie ; chakâ ; charei ; âdi')), sense(gl(3, 'other')));
    const r = pickMaraWord([e], { maxAlternatives: 3 });
    assert.equal(r.text, 'sie, chakâ, charei');
    assert.deepEqual(r.available, ['sie', 'chakâ', 'charei', 'âdi']);
    assert.deepEqual(r.flags, ['more_alternatives', 'more_senses']);
    assert.equal(r.sourceEntryId, 10);
  });

  test('maxAlternatives is configurable (1 = primary word only)', () => {
    const e = src(10, 'go', 0, sense(gl(3, 'sie ; chakâ')));
    assert.equal(pickMaraWord([e], { maxAlternatives: 1 }).text, 'sie');
  });

  test('uses the lowest homonym that has Mara text and flags the others', () => {
    const second = src(21, 'bank', 2, sense(gl(3, 'ngûl')));
    const none = src(20, 'bank', 1, sense(gl(0, 'no mara here')));
    const first = src(22, 'bank', 3, sense(gl(3, 'rilô')));
    const r = pickMaraWord([second, first, none], { maxAlternatives: 3 });
    assert.equal(r.text, 'ngûl');
    assert.ok(r.flags.includes('homonyms'));
  });

  test('no Mara text anywhere -> skip no_mara_gloss', () => {
    assert.deepEqual(pickMaraWord([src(1, 'x', 0, sense(gl(0, 'only english'), gl(2, 'မြန်မာ')))], { maxAlternatives: 3 }), { skip: 'no_mara_gloss' });
    assert.deepEqual(pickMaraWord([src(1, 'x', 0, sense(gl(3, '(just a note)')))], { maxAlternatives: 3 }), { skip: 'no_mara_gloss' });
  });

  test(`stays within ${MAX_HEADWORD} characters by dropping whole trailing alternatives`, () => {
    const a = 'a'.repeat(60), b = 'b'.repeat(50), c = 'c'.repeat(30);
    const r = pickMaraWord([src(1, 'x', 0, sense(gl(3, `${a} ; ${b} ; ${c}`)))], { maxAlternatives: 3 });
    assert.equal(r.text, `${a}, ${b}`);                       // 60 + 2 + 50 = 112; adding c would be 144
    assert.ok(r.text.length <= MAX_HEADWORD);
    assert.ok(r.flags.includes('more_alternatives'));
    assert.deepEqual(pickMaraWord([src(1, 'x', 0, sense(gl(3, 'z'.repeat(MAX_HEADWORD + 1))))], { maxAlternatives: 3 }), { skip: 'too_long' });
  });

  test('quality flags: descriptive text, unbalanced parentheses, digits', () => {
    assert.ok(pickMaraWord([src(1, 'x', 0, sense(gl(3, 'noh tawhta 7na awhsi laipa ta hiahri')))], { maxAlternatives: 3 }).flags.includes('descriptive'));
    assert.ok(pickMaraWord([src(1, 'x', 0, sense(gl(3, 'ra-awh (pavaw')))], { maxAlternatives: 3 }).flags.includes('unbalanced_parens'));
    assert.ok(pickMaraWord([src(1, 'x', 0, sense(gl(3, 'kô 200na')))], { maxAlternatives: 3 }).flags.includes('digits'));
    assert.deepEqual(pickMaraWord([src(1, 'x', 0, sense(gl(3, 'ti')))], { maxAlternatives: 3 }).flags, []);
  });
});

describe('buildPlan', () => {
  const source = [
    src(1, 'water', 0, sense(gl(3, 'ti ; vahti'))),
    src(2, 'go', 0, sense(gl(3, 'sie'))),
    src(3, 'May', 0, sense(gl(3, 'thla 5na'))),               // case-only twin of prod "may"
    src(4, 'tree', 0, sense(gl(0, 'no mara'))),
    src(5, 'house', 0, sense(gl(3, 'o'))),
    src(6, 'approved', 0, sense(gl(3, 'phapa'))),
    src(7, 'only in source', 0, sense(gl(3, 'ka'))),
    src(8, 'stone', 0, sense(gl(3, 'alô'))),
  ];
  const pairs = [
    pair(1, 'water'),
    pair(2, 'go'),
    pair(3, 'may'),
    pair(4, 'tree'),
    pair(5, 'house', { mr_id: 55, mr: 'o', mr_status: 'pending' }),
    pair(6, 'approved', { en_status: 'approved' }),
    pair(8, 'stone', { mr_id: 88, mr: 'hand-made', mr_status: 'approved' }),
    pair(9, 'no entry in source'),
  ];
  const plan = buildPlan({ source, pairs, maxAlternatives: 3 });

  test('plans only words that are matched, non-public and without a Mara word', () => {
    assert.deepEqual(plan.rows.map((r) => [r.cid, r.en, r.mara]), [[1, 'water', 'ti, vahti'], [2, 'go', 'sie']]);
  });

  test('each planned row keeps which alternatives were used and which were left out (even with an inner comma)', () => {
    const p = buildPlan({
      source: [src(1, 'leg', 0, sense(gl(3, 'phei, byh ; ngialy ; tlâh ; ri ; sa')))],
      pairs: [pair(1, 'leg')], maxAlternatives: 2,
    });
    assert.deepEqual(p.rows[0].alternatives, ['phei, byh', 'ngialy']);
    assert.deepEqual(p.rows[0].available, ['phei, byh', 'ngialy', 'tlâh', 'ri', 'sa']);
    assert.equal(p.rows[0].mara, 'phei, byh, ngialy');
  });

  test('every other word is accounted for, with a reason', () => {
    assert.equal(plan.counts.planned, 2);
    assert.equal(plan.counts.english_approved, 1);
    assert.equal(plan.counts.has_mara, 2);
    assert.equal(plan.counts.case_only_match, 1);
    assert.equal(plan.counts.no_mara_gloss, 1);
    assert.equal(plan.counts.not_in_source, 1);
    assert.equal(plan.counts.total, pairs.length);
    const reasons = Object.fromEntries(plan.skipped.map((s) => [s.en, s.reason]));
    assert.equal(reasons.approved, 'english_approved');
    assert.equal(reasons.may, 'case_only_match');
    assert.equal(reasons.house, 'has_mara');
    assert.equal(reasons.tree, 'no_mara_gloss');
  });

  test('existing Mara words are never proposed for change, but the source suggestion is kept for review', () => {
    const stone = plan.skipped.find((s) => s.en === 'stone');
    assert.equal(stone.reason, 'has_mara');
    assert.equal(stone.existing, 'hand-made');
    assert.equal(stone.suggestion, 'alô');
  });

  test('source words with Mara text that are not in the database are listed, not added', () => {
    assert.deepEqual(plan.notInDatabase.map((n) => n.name), ['only in source']);
  });

  test('is deterministic and ordered by concept id regardless of input order', () => {
    const again = buildPlan({ source: [...source].reverse(), pairs: [...pairs].reverse(), maxAlternatives: 3 });
    assert.deepEqual(again.rows, plan.rows);
  });
});

// ── SQL: applied to the real schema ─────────────────────────────────────────
describe('renderSql applied to the real schema', () => {
  const NOW = '2026-11-16T10:00:00.000Z';

  function world() {
    const db = createTestDb();
    seedDictionary(db);                        // hello(1) water(2) cat(3) dog(4) tree(5) zebra(6, pending English only) ...
    const s = db.sqlite;
    const add = (cid, word, status = 'pending') => {
      s.prepare("INSERT INTO concepts (id, uuid, created_at) VALUES (?, ?, '2026-01-01 00:00:00')").run(cid, `c-${cid}`);
      s.prepare("INSERT INTO entries (uuid, headword, language_id, status, version, created_at, updated_at, concept_id) VALUES (?, ?, 1, ?, 1, '2026-01-01 00:00:00', '2026-02-01 00:00:00', ?)")
        .run(`en-${cid}`, word, status, cid);
    };
    add(20, 'aal'); add(21, 'aalii'); add(22, "o'clock"); add(23, 'publicword', 'approved');
    return { db, s, env: makeEnv(db) };
  }
  const rows = [
    { cid: 6, en: 'zebra', mara: 'zebra-mara' },                       // pending, English only (seed)
    { cid: 20, en: 'aal', mara: `th${A_CIRC}p${A_CIRC}, o'k, "q"; --x` },  // NFC + quotes
    { cid: 21, en: 'aalii', mara: 'ngûl' },
    { cid: 22, en: "o'clock", mara: 'tlâh' },
  ].map((r) => ({ ...r, mara: nfc(r.mara), flags: [] }));
  const apply = (s, sql) => s.exec(sql);
  const maraOf = (s, cid) => s.prepare('SELECT headword FROM entries WHERE concept_id = ? AND language_id = 2').get(cid)?.headword ?? null;
  const out = renderSql(rows, { now: NOW, chunkRows: 2, rowsPerFile: 3 });

  test('splits into files and statements of bounded size and every statement is a guarded INSERT', () => {
    assert.equal(out.files.length, 2);                                   // 4 rows, 3 per file
    assert.deepEqual(out.files.map((f) => f.rows), [3, 1]);
    assert.deepEqual(out.files.map((f) => f.name), ['import-001.sql', 'import-002.sql']);
    for (const f of out.files) {
      for (const stmt of f.sql.split(/;\n/)) assert.ok(Buffer.byteLength(stmt) < 90_000);
      assert.ok(!/\b(UPDATE|DELETE|DROP|ALTER)\b/i.test(f.sql.replace(/'[^']*(?:''[^']*)*'/g, "''")), 'import files only insert');
    }
  });

  test('inserts pending, ownerless, NFC Mara rows under the existing concept and touches nothing else', () => {
    const w = world();
    const before = w.s.prepare('SELECT id, headword, status, updated_at, version FROM entries WHERE language_id = 1 ORDER BY id').all();
    for (const f of out.files) apply(w.s, f.sql);
    const after = w.s.prepare('SELECT id, headword, status, updated_at, version FROM entries WHERE language_id = 1 ORDER BY id').all();
    assert.deepEqual(after, before, 'English entries (and their update clock) are untouched');
    assert.equal(maraOf(w.s, 6), 'zebra-mara');
    assert.equal(maraOf(w.s, 20), `thâpâ, o'k, "q"; --x`);
    assert.equal(maraOf(w.s, 22), 'tlâh');
    const r = w.s.prepare("SELECT * FROM entries WHERE concept_id = 20 AND language_id = 2").get();
    assert.equal(r.status, 'pending');
    assert.equal(r.version, 1);
    assert.equal(r.approved_by, null);
    assert.equal(r.approved_at, null);
    assert.equal(r.updated_by, SOURCE_TAG);
    assert.equal(r.created_at, NOW);
    assert.match(r.uuid, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.equal(r.headword, r.headword.normalize('NFC'));
  });

  test('is idempotent: applying every file again changes nothing', () => {
    const w = world();
    for (const f of out.files) apply(w.s, f.sql);
    const snap = () => JSON.stringify(w.s.prepare("SELECT * FROM entries WHERE language_id = 2 ORDER BY id").all());
    const first = snap();
    for (const f of out.files) apply(w.s, f.sql);
    assert.equal(snap(), first);
    assert.equal(w.s.prepare("SELECT COUNT(*) AS n FROM entries WHERE updated_by = ?").get(SOURCE_TAG).n, 4);
  });

  test('guards: existing Mara word, public English word, or a changed English headword are never touched', () => {
    const w = world();
    // somebody added a Mara word meanwhile (cid 21), approved the English word (cid 20) and renamed cid 22
    w.s.prepare("INSERT INTO entries (uuid, headword, language_id, status, version, created_at, concept_id) VALUES ('x-21', 'curated', 2, 'approved', 2, '2026-01-01', 21)").run();
    w.s.prepare("UPDATE entries SET status = 'approved' WHERE concept_id = 20 AND language_id = 1").run();
    w.s.prepare("UPDATE entries SET headword = 'oclock' WHERE concept_id = 22 AND language_id = 1").run();
    for (const f of out.files) apply(w.s, f.sql);
    assert.equal(maraOf(w.s, 21), 'curated');
    assert.equal(maraOf(w.s, 20), null);
    assert.equal(maraOf(w.s, 22), null);
    assert.equal(maraOf(w.s, 6), 'zebra-mara');
  });

  test('writes one audit_logs row per applied file', () => {
    const w = world();
    for (const f of out.files) apply(w.s, f.sql);
    const logs = w.s.prepare("SELECT action, table_name, performed_by, new_value FROM audit_logs WHERE action = 'import_mara_words' ORDER BY id").all();
    assert.equal(logs.length, 2);
    assert.equal(logs[0].table_name, 'entries');
    assert.equal(logs[0].performed_by, SOURCE_TAG);
    assert.equal(JSON.parse(logs[0].new_value).file, 'import-001.sql');
    assert.equal(JSON.parse(logs[1].new_value).rows, 1);
  });

  test('the audit row states the real running total, so a no-op re-run is visibly a no-op', () => {
    const w = world();
    for (const f of out.files) apply(w.s, f.sql);
    for (const f of out.files) apply(w.s, f.sql);                         // second run inserts nothing
    const totals = w.s.prepare("SELECT new_value FROM audit_logs WHERE action = 'import_mara_words' ORDER BY id").all()
      .map((r) => JSON.parse(r.new_value).imported_total);
    assert.deepEqual(totals, [3, 4, 4, 4]);                               // after file 1: 3 rows, after file 2: 4, then unchanged
  });

  test('NOTHING becomes public: pending English words stay hidden from the API until an editor approves them', async () => {
    const w = world();
    for (const f of out.files) apply(w.s, f.sql);
    const hidden = await call(w.env, '/api/search?q=aal&lang=en');
    assert.equal(hidden.status, 200);
    assert.deepEqual(hidden.json.results.filter((x) => x.english_word.startsWith('aal')), []);
    const mara = await call(w.env, '/api/search?q=th&lang=mrh');
    assert.deepEqual(mara.json.results, []);

    w.s.prepare("UPDATE entries SET status = 'approved' WHERE concept_id = 20 AND language_id = 1").run();   // the editor's decision
    const shown = await call(w.env, '/api/search?q=aal&lang=en');
    const row = shown.json.results.find((x) => x.english_word === 'aal');
    assert.equal(row.mara_word, `thâpâ, o'k, "q"; --x`);
    const back = await call(w.env, `/api/search?q=${encodeURIComponent('thâpâ')}&lang=mrh`);
    assert.ok(back.json.results.some((x) => x.english_word === 'aal'), 'English <=> Mara works in both directions');
  });

  test('rollback removes exactly the untouched imported rows', () => {
    const w = world();
    for (const f of out.files) apply(w.s, f.sql);
    w.s.prepare("UPDATE entries SET headword = 'edited by hand', updated_by = 'editor@x.example.test' WHERE concept_id = 21 AND language_id = 2").run();
    w.s.prepare("UPDATE entries SET status = 'approved' WHERE concept_id = 22 AND language_id = 2").run();
    const mara = w.s.prepare("SELECT COUNT(*) AS n FROM entries WHERE language_id = 2").get().n;
    apply(w.s, out.rollback);
    assert.equal(w.s.prepare("SELECT COUNT(*) AS n FROM entries WHERE language_id = 2").get().n, mara - 2);   // zebra + aal removed
    assert.equal(maraOf(w.s, 21), 'edited by hand');
    assert.equal(maraOf(w.s, 22), 'tlâh');
    assert.equal(maraOf(w.s, 6), null);
    assert.equal(maraOf(w.s, 20), null);
    assert.equal(w.s.prepare("SELECT COUNT(*) AS n FROM entries WHERE headword = 'zebra'").get().n, 1, 'the English word stays');
    assert.equal(w.s.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'rollback_import_mara_words'").get().n, 1);
  });

  test('rollback keeps the Mara word of a word an editor published through the real approve flow', () => {
    const w = world();
    for (const f of out.files) apply(w.s, f.sql);
    // exactly what updateConceptStatus() in src/worker.js does: both language entries of the concept
    w.s.prepare("UPDATE entries SET status = 'approved', updated_by = 'editor@x.example.test', updated_at = ?, approved_by = 'editor@x.example.test', approved_at = ? WHERE concept_id = 20")
      .run('2026-11-17T09:00:00.000Z', '2026-11-17T09:00:00.000Z');
    apply(w.s, out.rollback);
    assert.equal(maraOf(w.s, 20), `thâpâ, o'k, "q"; --x`);
    assert.equal(maraOf(w.s, 21), null, 'untouched imports are removed');
  });

  test('an empty plan renders no import files', () => {
    assert.deepEqual(renderSql([], { now: NOW }).files, []);
  });
});

describe('PAIRS_SQL (the only thing read from production)', () => {
  test('is a single read-only SELECT that exposes no personal or admin data', () => {
    assert.match(PAIRS_SQL(0, 100), /^\s*SELECT\b/i);
    assert.ok(!/;\s*\S/.test(PAIRS_SQL(0, 100)), 'one statement');
    assert.ok(!/\b(INSERT|UPDATE|DELETE|DROP|ALTER|REPLACE|PRAGMA|ATTACH)\b/i.test(PAIRS_SQL(0, 100)));
    assert.ok(!/admin_|feedback|suggestions|install|audit|otp|session/i.test(PAIRS_SQL(0, 100)));
  });
});

describe('csvCell', () => {
  test('quotes what needs quoting and defuses spreadsheet formulas', () => {
    assert.equal(csvCell('a,b'), '"a,b"');
    assert.equal(csvCell('say "hi"'), '"say ""hi"""');
    assert.equal(csvCell('plain'), 'plain');
    assert.equal(csvCell(null), '');
    for (const f of ['=1+1', '+1', '-ing', '@sum']) assert.equal(csvCell(f), `'${f}`);
  });
});

describe('readSourceEntries + CLI', () => {
  function fixture() {
    const dir = mkdtempSync(path.join(tmpdir(), 'mara-import-'));
    const sqlite = path.join(dir, 'source.sqlite');
    const d = new DatabaseSync(sqlite);
    d.exec('CREATE TABLE entries (id INTEGER PRIMARY KEY, name TEXT NOT NULL, homonym_index INTEGER NOT NULL, type INTEGER NOT NULL, num_senses INTEGER NOT NULL, summary TEXT NOT NULL, xml TEXT NOT NULL)');
    const ins = d.prepare('INSERT INTO entries VALUES (?, ?, ?, 1, 1, \'\', ?)');
    ins.run(1, 'water', 0, entryXml('water', sense(gl(3, `ti ; vah${A_CIRC}ti`))));
    ins.run(2, 'go', 0, entryXml('go', sense(gl(3, 'sie'))));
    ins.run(3, 'house', 0, entryXml('house', sense(gl(3, 'o'))));
    ins.run(4, 'only', 0, entryXml('only', sense(gl(3, 'ka'))));
    d.close();
    const pairs = path.join(dir, 'pairs.json');
    writeFileSync(pairs, JSON.stringify([pair(1, 'water'), pair(2, 'go', { en_status: 'approved' }), pair(3, 'house', { mr_id: 9, mr: 'o', mr_status: 'pending' }), pair(4, 'nothing')]));
    return { dir, sqlite, pairs };
  }

  test('readSourceEntries is read-only and ordered', () => {
    const f = fixture();
    try {
      const rows = readSourceEntries(f.sqlite);
      assert.deepEqual(rows.map((r) => r.id), [2, 3, 4, 1]);            // ordered by name
      assert.equal(typeof rows[0].xml, 'string');
    } finally { rmSync(f.dir, { recursive: true, force: true }); }
  });

  test('plan writes sql + rollback + review files and prints a summary; the source file is not modified', () => {
    const f = fixture();
    const out = path.join(f.dir, 'out');
    const before = readFileSync(f.sqlite);
    try {
      const r = spawnSync(process.execPath, [SCRIPT, 'plan', '--source', f.sqlite, '--pairs', f.pairs, '--out', out], { encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
      for (const name of ['import-001.sql', 'rollback.sql', 'review.csv', 'skipped.csv', 'not-in-database.csv', 'summary.json']) assert.ok(existsSync(path.join(out, name)), name);
      const summary = JSON.parse(readFileSync(path.join(out, 'summary.json'), 'utf8'));
      assert.equal(summary.counts.planned, 1);
      assert.equal(summary.counts.english_approved, 1);
      assert.equal(summary.counts.has_mara, 1);
      assert.equal(summary.counts.not_in_source, 1);
      const sql = readFileSync(path.join(out, 'import-001.sql'), 'utf8');
      assert.ok(sql.includes('ti, vahâti'.replace('hâti', 'hâti')), 'NFC Mara text is in the SQL');
      const review = readFileSync(path.join(out, 'review.csv'), 'utf8');
      assert.ok(review.startsWith('﻿'), 'UTF-8 BOM so spreadsheets read the accents');
      assert.match(review, /concept_id,english,mara_proposed/);
      assert.deepEqual(readFileSync(f.sqlite), before);
    } finally { rmSync(f.dir, { recursive: true, force: true }); }
  });

  test('plan refuses to write inside src/ or the test folder and refuses a missing source', () => {
    const f = fixture();
    try {
      const bad = spawnSync(process.execPath, [SCRIPT, 'plan', '--source', path.join(f.dir, 'nope.sqlite'), '--pairs', f.pairs, '--out', path.join(f.dir, 'o')], { encoding: 'utf8' });
      assert.notEqual(bad.status, 0);
      const inSrc = spawnSync(process.execPath, [SCRIPT, 'plan', '--source', f.sqlite, '--pairs', f.pairs, '--out', path.join(path.dirname(SCRIPT), '..', 'src', 'x')], { encoding: 'utf8' });
      assert.notEqual(inSrc.status, 0);
    } finally { rmSync(f.dir, { recursive: true, force: true }); }
  });
});

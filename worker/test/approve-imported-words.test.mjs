// Third step of the Mara import: publish the imported words (status 'approved'), exactly like the dashboard's approve
// does (updateConceptStatus in src/worker.js): BOTH entries of a concept, with the approval stamp, and with a fresh
// updated_at, because the Android app's sync feed picks changes up through it. Written BEFORE the implementation
// (scripts/approve-imported-words.mjs).
//
//   node --import ./test/helpers/register.mjs --test test/approve-imported-words.test.mjs
//
// Rules under test:
//   - only words whose English entry is still pending AND whose Mara entry is still the untouched import are approved,
//     and each statement re-checks that itself, so a stale plan cannot publish something an editor changed;
//   - a word is never left half approved (an interrupted run is completed by running the file again);
//   - applying a file twice changes nothing; the rollback un-approves exactly what this step approved;
//   - after approval the real API and the real sync feed show the word with everything imported before.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createTestDb, applyMigration } from './helpers/db.mjs';
import { makeEnv, call } from './helpers/app.mjs';
import { SOURCE_TAG, renderSql } from '../scripts/import-mara-words.mjs';
import { parseRichEntry, buildExtras, renderExtrasSql } from '../scripts/import-mara-extras.mjs';
import { APPROVE_TAG, buildApproval, renderApprovalSql } from '../scripts/approve-imported-words.mjs';

const SCRIPT = fileURLToPath(new URL('../scripts/approve-imported-words.mjs', import.meta.url));
const NOW = new Date(Date.now() + 3_600_000).toISOString();            // later than any trigger-made clock, whatever day the test runs
const LATER = new Date(Date.now() + 2 * 3_600_000).toISOString();
const DAY_AGO = new Date(Date.now() - 86_400_000).toISOString();
const sense = ({ h = 'n', def, mara, ex = [], rel = [] }) =>
  `<s id="1"><h value="${h}"/>${def ? `<g l="0"><t>${def}</t></g>` : ''}<g l="3"><t>${mara}</t></g>`
  + ex.map((e) => `<x><f l="0"><t>${e}</t></f></x>`).join('') + rel.map((r) => `<r type="Syn" ref="E${r}"/>`).join('') + '</s>';
const entry = (id, name, ...senses) => parseRichEntry({ id, name, homonym_index: 0, type: 1, xml: `<e id="${id}"><l><f l="0"><t>${name}</t></f></l>${senses.join('')}</e>` });

const WORDS = [['alpha', 10], ['beta', 11], ['gamma', 12], ['delta', 13], ['epsilon', 14], ['zeta', 15], ['eta', 16]];
const fixtures = [
  entry(1, 'alpha', sense({ def: 'first letter', mara: 'ala', ex: ['An alpha.'], rel: [2] })),
  entry(2, 'beta', sense({ def: 'second letter', mara: 'be' })),
  entry(3, 'gamma', sense({ def: 'third letter', mara: 'ga' })),
  entry(4, 'delta', sense({ def: 'fourth letter', mara: 'de' })),
  entry(5, 'epsilon', sense({ def: 'fifth letter', mara: 'ep' })),
  entry(6, 'zeta', sense({ def: 'sixth letter', mara: 'ze' })),
  entry(7, 'eta', sense({ def: 'seventh letter', mara: 'et' })),
];

/** English words only -> stage one -> stage two, exactly as production went. */
function world() {
  const db = createTestDb();
  applyMigration(db, '018_translations_index.sql');
  const s = db.sqlite;
  for (const [en, cid] of WORDS) {
    s.prepare("INSERT INTO concepts (id, uuid, created_at) VALUES (?, ?, '2026-01-01 00:00:00')").run(cid, `c-${cid}`);
    s.prepare("INSERT INTO entries (uuid, headword, language_id, status, version, created_at, updated_at, concept_id) VALUES (?, ?, 1, 'pending', 1, '2026-01-01 00:00:00', '2026-02-01 00:00:00', ?)").run(`en-${cid}`, en, cid);
  }
  const pairs = () => s.prepare(`
    SELECT c.id AS cid, en.id AS en_id, en.headword AS en, en.status AS en_status, mr.id AS mr_id, mr.headword AS mr, mr.status AS mr_status,
           CASE WHEN mr.updated_by = ? THEN 1 ELSE 0 END AS mr_imported
    FROM concepts c JOIN entries en ON en.concept_id = c.id AND en.language_id = 1
    LEFT JOIN entries mr ON mr.concept_id = c.id AND mr.language_id = 2 ORDER BY c.id`).all(SOURCE_TAG).map((r) => ({ ...r }));
  const stage1 = renderSql(pairs().map((p) => ({ cid: p.cid, en: p.en, mara: `m-${p.en}`, flags: [] })), { now: '2026-11-16T12:00:00.000Z' });
  for (const f of stage1.files) s.exec(f.sql);
  const extras = buildExtras({ source: fixtures, pairs: pairs() });
  for (const f of renderExtrasSql(extras.words, { now: '2026-11-16T13:00:00.000Z' }).files) s.exec(f.sql);
  return { db, s, env: makeEnv(db), pairs };
}
const row = (s, cid, lang) => s.prepare('SELECT status, updated_by, updated_at, approved_by, approved_at, version, headword FROM entries WHERE concept_id = ? AND language_id = ?').get(cid, lang);
const statuses = (s) => Object.fromEntries(s.prepare("SELECT language_id AS l, status, COUNT(*) AS n FROM entries GROUP BY 1, 2").all().map((r) => [`${r.l}/${r.status}`, r.n]));

describe('buildApproval', () => {
  test('selects only pending English words that still carry the untouched imported Mara word', () => {
    const w = world();
    w.s.prepare("UPDATE entries SET status = 'approved' WHERE concept_id = 11 AND language_id = 1").run();                  // beta already public
    w.s.prepare("UPDATE entries SET updated_by = 'editor@x.example.test' WHERE concept_id = 12 AND language_id = 2").run();          // gamma's Mara word edited
    w.s.prepare("UPDATE entries SET status = 'archived' WHERE concept_id = 13 AND language_id = 1").run();                 // delta archived
    const plan = buildApproval({ pairs: w.pairs() });
    assert.deepEqual(plan.words.map((x) => x.en), ['alpha', 'epsilon', 'zeta', 'eta']);
    assert.equal(plan.counts.words_in_scope, 4);
    assert.equal(plan.counts.total, 7);
    assert.ok(plan.words.every((x) => x.eid > 0 && x.mid > 0 && x.cid > 0));
  });
  test('is deterministic regardless of input order', () => {
    const w = world();
    assert.deepEqual(buildApproval({ pairs: [...w.pairs()].reverse() }).words, buildApproval({ pairs: w.pairs() }).words);
  });
});

describe('renderApprovalSql applied to the real schema', () => {
  test('approves BOTH entries of each concept with the same stamp the dashboard writes, and changes nothing else', () => {
    const w = world();
    const before = w.s.prepare('SELECT id, concept_id, language_id, headword, version FROM entries ORDER BY id').all().map((r) => ({ ...r }));
    const meaningsBefore = JSON.stringify(w.s.prepare('SELECT * FROM meanings ORDER BY id').all());
    const out = renderApprovalSql(buildApproval({ pairs: w.pairs() }).words, { now: NOW });
    for (const f of out.files) w.s.exec(f.sql);
    for (const [, cid] of WORDS) for (const lang of [1, 2]) {
      const r = row(w.s, cid, lang);
      assert.equal(r.status, 'approved');
      assert.equal(r.approved_by, APPROVE_TAG);
      assert.equal(r.approved_at, NOW);
      assert.equal(r.updated_by, APPROVE_TAG);
      assert.equal(r.updated_at, NOW, 'a fresh updated_at is what puts the word into the sync feed');
    }
    assert.deepEqual(w.s.prepare('SELECT id, concept_id, language_id, headword, version FROM entries ORDER BY id').all().map((r) => ({ ...r })), before, 'ids, headwords and versions are untouched');
    assert.equal(JSON.stringify(w.s.prepare('SELECT * FROM meanings ORDER BY id').all()), meaningsBefore, 'meanings are untouched');
    assert.equal(APPROVE_TAG === SOURCE_TAG, false);
    assert.ok(!APPROVE_TAG.includes('@'), 'the approver is a script tag, never a person impersonated in the database');
  });

  test('is idempotent: applying every file again changes nothing', () => {
    const w = world();
    const out = renderApprovalSql(buildApproval({ pairs: w.pairs() }).words, { now: NOW, wordsPerFile: 3 });
    assert.ok(out.files.length >= 2);
    for (const f of out.files) w.s.exec(f.sql);
    const snap = () => JSON.stringify(w.s.prepare('SELECT * FROM entries ORDER BY id').all());
    const first = snap();
    for (const f of out.files) w.s.exec(f.sql.replaceAll(NOW, LATER));       // even a re-generated file with a later clock
    assert.equal(snap(), first);
  });

  test('guards: a word published, renamed, edited or archived since the plan is left alone, and never half approved', () => {
    const w = world();
    const out = renderApprovalSql(buildApproval({ pairs: w.pairs() }).words, { now: NOW });
    w.s.prepare("UPDATE entries SET status = 'approved', approved_by = 'editor@x.example.test' WHERE concept_id = 10 AND language_id = 1").run();   // alpha published by an editor
    w.s.prepare("UPDATE entries SET headword = 'betta' WHERE concept_id = 11 AND language_id = 1").run();                               // beta renamed
    w.s.prepare("UPDATE entries SET updated_by = 'editor@x.example.test', headword = 'edited' WHERE concept_id = 12 AND language_id = 2").run();  // gamma's Mara word edited
    w.s.prepare("UPDATE entries SET status = 'archived' WHERE concept_id = 13 AND language_id = 1").run();                              // delta archived
    for (const f of out.files) w.s.exec(f.sql);
    assert.equal(row(w.s, 10, 1).approved_by, 'editor@x.example.test');
    assert.equal(row(w.s, 10, 2).status, 'pending', "an editor's own approval is not extended to the Mara entry by us");
    for (const cid of [11, 12, 13]) for (const lang of [1, 2]) assert.notEqual(row(w.s, cid, lang).approved_by, APPROVE_TAG, `concept ${cid}/${lang}`);
    for (const cid of [14, 15, 16]) for (const lang of [1, 2]) assert.equal(row(w.s, cid, lang).status, 'approved');
  });

  test('an interrupted run is completed by running the file again (no half-approved word survives)', () => {
    const w = world();
    const out = renderApprovalSql(buildApproval({ pairs: w.pairs() }).words, { now: NOW });
    const stmts = out.files[0].sql.split(/;\n\n/).filter((x) => /UPDATE entries/.test(x));
    assert.ok(stmts.length >= 2, 'one English statement and one Mara statement');
    w.s.exec(`${stmts[0]};`);                                       // only the English half ran
    assert.equal(row(w.s, 10, 1).status, 'approved');
    assert.equal(row(w.s, 10, 2).status, 'pending');
    w.s.exec(out.files[0].sql);                                      // the whole file again
    for (const [, cid] of WORDS) for (const lang of [1, 2]) assert.equal(row(w.s, cid, lang).approved_by, APPROVE_TAG, `concept ${cid}/${lang}`);
  });

  test('writes one audit row per file with the running total', () => {
    const w = world();
    const out = renderApprovalSql(buildApproval({ pairs: w.pairs() }).words, { now: NOW, wordsPerFile: 3 });
    for (const f of out.files) w.s.exec(f.sql);
    const logs = w.s.prepare("SELECT performed_by, new_value FROM audit_logs WHERE action = 'bulk_approve_imported_words' ORDER BY id").all().map((l) => ({ by: l.performed_by, ...JSON.parse(l.new_value) }));
    assert.equal(logs.length, out.files.length);
    assert.equal(logs[0].by, APPROVE_TAG);
    assert.equal(logs.at(-1).approved_total, 7);
    for (const f of out.files) w.s.exec(f.sql);
    const again = JSON.parse(w.s.prepare("SELECT new_value FROM audit_logs WHERE action = 'bulk_approve_imported_words' ORDER BY id DESC LIMIT 1").get().new_value);
    assert.equal(again.approved_total, 7, 'a re-run is visibly a no-op');
  });

  test('statements are bounded and every one is driven by primary keys (no scan of entries)', () => {
    const w = world();
    const out = renderApprovalSql(buildApproval({ pairs: w.pairs() }).words, { now: NOW });
    const stmts = out.files.flatMap((f) => f.sql.split(/;\n\n/)).map((x) => x.replace(/^--.*\n/gm, '').trim().replace(/;$/, '')).filter((x) => /^WITH/.test(x));
    assert.ok(stmts.length >= 2);
    for (const s of stmts) {
      assert.ok(Buffer.byteLength(s) < 90_000);
      for (const d of w.s.prepare(`EXPLAIN QUERY PLAN ${s}`).all().map((r) => r.detail)) {
        assert.ok(!/\bSCAN (entries|concepts|meanings)\b/.test(d), `scan: ${d}`);
        assert.ok(!/idx_entries_status/.test(d), `low-selectivity index: ${d}`);
      }
    }
    const big = Array.from({ length: 2500 }, (_, i) => ({ cid: i + 1, eid: i * 2 + 1, mid: i * 2 + 2, en: `word-${'x'.repeat(40)}-${i}` }));
    const sized = renderApprovalSql(big, { now: NOW, wordsPerFile: 1000 });
    assert.equal(sized.files.length, 3);
    for (const f of sized.files) for (const st of f.sql.split(/;\n\n/)) assert.ok(Buffer.byteLength(st) < 90_000);
  });

  test('the real API and sync feed show the approved word with everything imported before', async () => {
    const w = world();
    assert.equal((await call(w.env, '/api/word?q=alpha')).json.count, 0, 'hidden while pending');
    const before = await call(w.env, '/api/version');
    const out = renderApprovalSql(buildApproval({ pairs: w.pairs() }).words, { now: NOW });
    for (const f of out.files) w.s.exec(f.sql);

    const word = (await call(w.env, '/api/word?q=alpha')).json.results[0];
    assert.equal(word.mara_word, 'm-alpha');
    assert.deepEqual(word.meanings.map((m) => [m.part_of_speech, m.definition, m.examples, m.synonyms]), [['noun', 'first letter', ['An alpha.'], ['beta']]]);
    assert.equal((await call(w.env, `/api/search?q=${encodeURIComponent('m-alpha')}&lang=mrh`)).json.results[0]?.english_word, 'alpha', 'English <=> Mara in both directions');

    const version = (await call(w.env, '/api/version')).json;
    assert.equal(version.approved_entries, before.json.approved_entries + 7);
    assert.equal(version.data_updated_at, NOW);

    const feed = (await call(w.env, `/api/updates?since=${encodeURIComponent(DAY_AGO)}&include=meanings`)).json;
    assert.deepEqual(feed.results.map((r) => r.english_word).sort(), WORDS.map(([en]) => en).sort());
    const a = feed.results.find((r) => r.english_word === 'alpha');
    assert.equal(a.mara_word, 'm-alpha');
    assert.equal(a.updated_at, NOW);
    assert.equal(a.meanings[0].definition, 'first letter');
  });

  test('rollback un-approves exactly what this step approved and leaves later editor decisions alone', () => {
    const w = world();
    const out = renderApprovalSql(buildApproval({ pairs: w.pairs() }).words, { now: NOW });
    for (const f of out.files) w.s.exec(f.sql);
    // an editor un-publishes one word and edits another through the dashboard (both entries, their own email)
    w.s.prepare("UPDATE entries SET status = 'pending', updated_by = 'editor@x.example.test' WHERE concept_id = 14").run();
    w.s.prepare("UPDATE entries SET updated_by = 'editor@x.example.test', headword = 'zeta2' WHERE concept_id = 15 AND language_id = 2").run();
    w.s.exec(out.rollback);
    for (const cid of [10, 11, 12, 13, 16]) for (const lang of [1, 2]) {
      const r = row(w.s, cid, lang);
      assert.equal(r.status, 'pending');
      assert.equal(r.approved_by, null);
      assert.equal(r.approved_at, null);
      assert.equal(r.updated_by, lang === 2 ? SOURCE_TAG : null, 'the earlier stage can still be rolled back afterwards');
    }
    assert.equal(row(w.s, 15, 2).headword, 'zeta2');
    assert.equal(row(w.s, 15, 2).updated_by, 'editor@x.example.test');
    assert.equal(row(w.s, 15, 1).status, 'pending', 'zeta English was un-approved (still ours); the edited Mara entry keeps the editor identity');
    assert.equal(w.s.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'rollback_bulk_approve_imported_words'").get().n, 1);
  });

  test('an empty plan renders no files', () => {
    assert.deepEqual(renderApprovalSql([], { now: NOW }).files, []);
  });
});

describe('plan-approve CLI', () => {
  test('writes the approval files and a summary from a pairs file; refuses protected folders', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'mara-approve-'));
    try {
      const pairs = path.join(dir, 'pairs.json');
      const mk = (cid, en, extra = {}) => ({ cid, en_id: cid * 10, en, en_status: 'pending', mr_id: cid * 10 + 1, mr: 'm', mr_status: 'pending', mr_imported: 1, ...extra });
      writeFileSync(pairs, JSON.stringify([mk(1, 'one'), mk(2, 'two', { mr_imported: 0 }), mk(3, 'three', { en_status: 'approved' }), mk(4, 'four')]));
      const out = path.join(dir, 'out');
      const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', SCRIPT, 'plan-approve', '--pairs', pairs, '--out', out, '--now', NOW], { encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
      for (const n of ['approve-001.sql', 'approve-001.rollback.sql', 'approve-summary.json']) assert.ok(existsSync(path.join(out, n)), n);
      const summary = JSON.parse(readFileSync(path.join(out, 'approve-summary.json'), 'utf8'));
      assert.equal(summary.counts.words_in_scope, 2);
      assert.equal(summary.counts.total, 4);
      const bad = spawnSync(process.execPath, [SCRIPT, 'plan-approve', '--pairs', pairs, '--out', path.join(path.dirname(SCRIPT), '..', 'src', 'x')], { encoding: 'utf8' });
      assert.notEqual(bad.status, 0);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

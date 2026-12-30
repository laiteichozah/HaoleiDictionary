#!/usr/bin/env node
// Fourth stage of the Mara import. Two groups of words that the first three stages left out:
//
//   core words   the ~65 words the maintainer typed in by hand (go, come, eat, fire, ...). Their English entry and Mara word are the
//                maintainer's and stay exactly as written; this adds what the source dictionary also knows (more senses, every Mara
//                alternative of each sense, examples, similar and opposite words), gives the hand-written senses the Mara words of the
//                headword, and publishes them (core-approve.sql).
//   new words    the source dictionary's headwords, phrasal verbs and idioms that are not in the database at all (~7,900). Each becomes a
//                new concept with an English entry, a Mara entry, its senses, Mara words per sense, examples and similar/opposite words.
//                They are 'pending' like every other import; scripts/approve-imported-words.mjs publishes them afterwards.
//
//   node scripts/import-mara-new-words.mjs pull-core-state --pairs pairs.json --out core-state.json     (disabled in source review)
//   node scripts/import-mara-new-words.mjs plan-new --source mara.sqlite --pairs pairs.json --core-state core-state.json [--out dir]
//
// Safety, as in the earlier stages: every INSERT/UPDATE re-checks what it relies on (a pending entry nobody edited, the headword
// still the one that was planned), so a stale plan cannot overwrite an editor; files are idempotent; everything it creates is
// recognisable again (version-5 uuids ending in -ec0deN..., `translations.notes` / `relationships.note` carry NEW_TAG or CORE_TAG)
// so the rollbacks remove exactly these rows and never an editor's. Every statement is index-driven (the first production trial of
// stage two ran for 100 s because it was not, see import-mara-extras.test.mjs).
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  SOURCE_TAG, MAX_HEADWORD, nfc, squeeze, matchKey, normalizeHeadword, pickMaraWord, readSourceEntries, isProtectedOutput, DEFAULT_OUT,
} from './import-mara-words.mjs';
import { parseRichEntry, meaningsFromSenses, q, tuple, chunk, pushUnique } from './import-mara-extras.mjs';
import { APPROVE_TAG } from './approve-imported-words.mjs';

const WORKER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Tags written to `translations.notes` and `relationships.note`, so a rollback can tell these rows from anyone else's. */
export const NEW_TAG = `${SOURCE_TAG}:new-words`;
export const CORE_TAG = `${SOURCE_TAG}:core-words`;
/** Hand-entered words that are not a real word (the Mara side is a typo, "ss"); they are neither enriched nor published. */
export const CORE_EXCLUDE = new Set(["a'body"]);

// ── uuids ───────────────────────────────────────────────────────────────────
// A version-5 uuid whose last 12 hex digits start with a marker no randomUUID() can produce (its 13th digit is always 4).
export const MARK = { newMeaning: 'ec0de1', coreMeaning: 'ec0de2', enEntry: 'ec0de3', mrEntry: 'ec0de4', concept: 'ec0de5' };
export const like = (mark) => `________-____-5___-8___-${mark}______`;
export function uuid5(label, mark) {
  const h = createHash('sha1').update(`${SOURCE_TAG}:${label}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(12, 15)}-8${h.slice(15, 18)}-${mark}${h.slice(18, 24)}`;
}
const codepointCompare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// ── reading the source ──────────────────────────────────────────────────────
function indexSource(source) {
  const byName = new Map();
  const nameOf = new Map();
  for (const e of source) {
    const n = normalizeHeadword(e.name);
    if (!byName.has(n)) byName.set(n, []);
    byName.get(n).push(e);
    nameOf.set(e.id, n);
  }
  for (const list of byName.values()) list.sort((a, b) => (a.homonym - b.homonym) || (a.id - b.id));
  return { byName, nameOf };
}

function relationsOf(senses, { selfName, nameOf, resolve, counts }) {
  const out = [];
  for (const sn of senses) {
    for (const r of sn.relations) {
      const tname = nameOf.get(r.ref);
      if (tname === undefined) { counts.relations_target_missing++; continue; }
      if (tname === selfName) { counts.relations_self++; continue; }
      const target = resolve(tname);
      if (!target) { counts.relations_unresolved++; continue; }
      if (!out.some((x) => x.type === r.type && x.tname === target.tname)) out.push({ type: r.type, ...target });
    }
  }
  return out;
}

// ── new words ───────────────────────────────────────────────────────────────
/**
 * Source headwords that are not in the database (exact name, or the same name apart from letter case) and that have Mara text.
 * @param {{source: object[], pairs: object[], maxAlternatives?: number}} input source = parseRichEntry() results; pairs = pull-pairs rows
 */
export function buildNewWords({ source, pairs, maxAlternatives = 3 }) {
  const { byName, nameOf } = indexSource(source);
  const inDb = new Map(pairs.map((p) => [normalizeHeadword(p.en), p]));
  const inDbFold = new Set(pairs.map((p) => matchKey(p.en)));
  const counts = {
    source_names: byName.size, in_database: 0, case_only_in_database: 0, no_mara_gloss: 0, mara_too_long: 0, headword_too_long: 0, case_variant: 0,
    planned: 0, with_meanings: 0, without_definition: 0, meanings: 0, translations: 0, examples: 0, labels_used: 0, relations: 0,
    synonyms: 0, antonyms: 0, relations_target_missing: 0, relations_self: 0, relations_unresolved: 0, senses_without_definition: 0,
    senses_without_definition_with_mara: 0,
  };
  const skipped = [];

  const candidates = [];
  for (const name of [...byName.keys()].sort(codepointCompare)) {
    if (inDb.has(name)) { counts.in_database++; continue; }
    if (inDbFold.has(matchKey(name))) { counts.case_only_in_database++; skipped.push({ name, reason: 'case_only_in_database' }); continue; }
    const entries = byName.get(name);
    const pick = pickMaraWord(entries, { maxAlternatives });
    if (pick.skip === 'no_mara_gloss') { counts.no_mara_gloss++; continue; }
    if (pick.skip) { counts.mara_too_long++; skipped.push({ name, reason: 'mara_too_long' }); continue; }
    if (name.length > MAX_HEADWORD) { counts.headword_too_long++; skipped.push({ name, reason: 'headword_too_long' }); continue; }
    const defs = entries.reduce((n, e) => n + e.senses.filter((s) => s.definition).length, 0);
    candidates.push({ name, entries, pick, defs });
  }

  // Two source words that differ only in letter case (I / i, K / k) would be one lookup in the database (NOCASE): keep the richer one.
  const groups = new Map();
  for (const c of candidates) {
    const k = matchKey(c.name);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(c);
  }
  const kept = [];
  for (const g of groups.values()) {
    g.sort((a, b) => (b.defs - a.defs) || codepointCompare(a.name, b.name));
    kept.push(g[0]);
    for (const other of g.slice(1)) { counts.case_variant++; skipped.push({ name: other.name, reason: 'case_variant', of: g[0].name }); }
  }
  kept.sort((a, b) => codepointCompare(a.name, b.name));

  const words = kept.map((c) => ({
    name: c.name,
    cuuid: uuid5(`concept:${c.name}`, MARK.concept),
    euuid: uuid5(`en:${c.name}`, MARK.enEntry),
    muuid: uuid5(`mr:${c.name}`, MARK.mrEntry),
    mara: c.pick.text, flags: c.pick.flags, sourceEntryId: c.pick.sourceEntryId,
    senses: c.entries.flatMap((e) => e.senses),
    meanings: [], relations: [],
  }));
  const byNew = new Map(words.map((w) => [w.name, w]));
  const labelSet = new Set();
  for (const w of words) {
    w.meanings = meaningsFromSenses(w.senses, (order) => uuid5(`meaning:${w.name}:${order}`, MARK.newMeaning), counts);
    w.relations = relationsOf(w.senses, {
      selfName: w.name, nameOf, counts,
      resolve: (tname) => {
        const db = inDb.get(tname);
        if (db) return { tname: db.en, tid: db.en_id };
        const nw = byNew.get(tname);
        return nw ? { tname: nw.name, tuuid: nw.euuid } : null;
      },
    });
    delete w.senses;
    counts.planned++;
    if (w.meanings.length) counts.with_meanings++; else counts.without_definition++;
    counts.meanings += w.meanings.length;
    for (const m of w.meanings) { counts.translations += m.translations.length; counts.examples += m.examples.length; m.labels.forEach((l) => labelSet.add(l)); }
    counts.relations += w.relations.length;
    counts.synonyms += w.relations.filter((r) => r.type === 'synonym').length;
    counts.antonyms += w.relations.filter((r) => r.type === 'antonym').length;
  }
  counts.labels_used = labelSet.size;
  return { words, skipped, counts, labels: [...labelSet].sort() };
}

// ── core words (the hand-entered ones) ──────────────────────────────────────
/** The hand-entered, still pending words: an English entry and a Mara word nobody imported. */
export const isCoreWord = (p) => p.mr_id != null && !p.mr_imported && p.en_status === 'pending' && p.mr_status === 'pending' && p.en_id != null;

export function buildCoreWords({ source, pairs }) {
  const { byName, nameOf } = indexSource(source);
  const inDb = new Map(pairs.map((p) => [normalizeHeadword(p.en), p]));
  const counts = {
    in_scope: 0, excluded: 0, planned: 0, found_in_source: 0, new_meanings: 0, translations_from_source: 0, translations_from_headword: 0, examples: 0, relations: 0,
    relations_target_missing: 0, relations_self: 0, relations_unresolved: 0, senses_without_definition: 0, senses_without_definition_with_mara: 0,
  };
  const words = [];
  const excluded = [];
  for (const p of [...pairs].sort((a, b) => a.cid - b.cid)) {
    if (!isCoreWord(p)) continue;
    counts.in_scope++;
    const name = normalizeHeadword(p.en);
    if (CORE_EXCLUDE.has(name)) { counts.excluded++; excluded.push({ cid: p.cid, en: p.en, mara: p.mr }); continue; }
    const hits = byName.get(name);
    const senses = hits ? hits.flatMap((e) => e.senses) : [];
    if (hits) counts.found_in_source++;
    const meanings = meaningsFromSenses(senses, (order) => uuid5(`core-meaning:${p.cid}:${order}`, MARK.coreMeaning), counts);
    const relations = relationsOf(senses, {
      selfName: name, nameOf, counts,
      resolve: (tname) => { const t = inDb.get(tname); return t && t.cid !== p.cid ? { tname: t.en, tid: t.en_id } : null; },
    });
    const headwordParts = [];
    for (const part of String(p.mr).split(',')) { const t = squeeze(nfc(part)); if (t) pushUnique(headwordParts, t); }
    words.push({ cid: p.cid, en_id: p.en_id, mr_id: p.mr_id, en: p.en, mr: p.mr, meanings, relations, headwordParts });
    counts.planned++;
    counts.new_meanings += meanings.length;
    for (const m of meanings) { counts.translations_from_source += m.translations.length; counts.examples += m.examples.length; }
    counts.translations_from_headword += headwordParts.length;
    counts.relations += relations.length;
  }
  return { words, excluded, counts };
}

// ── SQL: new words ──────────────────────────────────────────────────────────
const LOW = (n) => String(n).padStart(3, '0');

/** What an untouched imported English entry of a new word looks like (the rollback and the later statements rely on it). */
const UNTOUCHED_EN = `uuid LIKE ${q(like(MARK.enEntry))} AND updated_by = ${q(SOURCE_TAG)} AND status = 'pending' AND version = 1`;

export function renderNewWordsSql(words, { now = new Date().toISOString(), wordsPerFile = 400, chunkRows = 250, relationsPerFile = 4000 } = {}) {
  const files = [];
  for (let start = 0; start < words.length; start += wordsPerFile) {
    const part = words.slice(start, start + wordsPerFile);
    const name = `new-${LOW(files.length + 1)}.sql`;
    const concepts = part.map((w) => tuple(w.cuuid, w.name));
    const english = part.map((w) => tuple(w.cuuid, w.euuid, w.name));
    const mara = part.map((w) => tuple(w.cuuid, w.muuid, w.mara));
    const meanings = [], links = [], trans = [], examples = [];
    const labels = new Set();
    for (const w of part) {
      for (const m of w.meanings) {
        meanings.push(tuple(m.uuid, w.euuid, m.pos, m.definition, m.grammar, m.order));
        for (const l of m.labels) { labels.add(l); links.push(tuple(m.uuid, l)); }
        m.translations.forEach((t, i) => trans.push(tuple(m.uuid, t, i === 0 ? 1 : 0, trans.length)));
        m.examples.forEach((e, i) => examples.push(tuple(m.uuid, i, e.sentence, e.translated)));
      }
    }
    const stmts = [];
    // NOCASE index: a word the database already has (in any letter case) is never added a second time.
    for (const rows of chunk(concepts, chunkRows)) {
      stmts.push(`WITH v(cuuid, en) AS (VALUES\n  ${rows.join(',\n  ')}\n)
INSERT INTO concepts (uuid, created_at, updated_at)
SELECT v.cuuid, ${q(now)}, ${q(now)} FROM v
WHERE NOT EXISTS (SELECT 1 FROM concepts c WHERE c.uuid = v.cuuid)
  AND NOT EXISTS (SELECT 1 FROM entries e INDEXED BY idx_entries_headword WHERE e.headword = v.en COLLATE NOCASE AND e.language_id = 1);`);
    }
    for (const [rowsList, lang, col] of [[english, 1, 'en'], [mara, 2, 'hw']]) {
      for (const rows of chunk(rowsList, chunkRows)) {
        stmts.push(`WITH v(cuuid, uuid, ${col}) AS (VALUES\n  ${rows.join(',\n  ')}\n)
INSERT INTO entries (uuid, headword, language_id, status, version, updated_by, updated_at, created_at, concept_id)
SELECT v.uuid, v.${col}, ${lang}, 'pending', 1, ${q(SOURCE_TAG)}, ${q(now)}, ${q(now)}, c.id FROM v JOIN concepts c ON c.uuid = v.cuuid
WHERE NOT EXISTS (SELECT 1 FROM entries e WHERE e.uuid = v.uuid);`);
      }
    }
    if (labels.size) stmts.push(`INSERT OR IGNORE INTO labels (name, description) VALUES\n  ${[...labels].sort().map((l) => tuple(l, SOURCE_TAG)).join(',\n  ')};`);
    for (const rows of chunk(meanings, chunkRows)) {
      stmts.push(`WITH v(uuid, euuid, pos, def, grammar, ord) AS (VALUES\n  ${rows.join(',\n  ')}\n)
INSERT INTO meanings (uuid, entry_id, part_of_speech, definition, usage_note, grammar_note, display_order, created_at)
SELECT v.uuid, e.id, v.pos, v.def, NULL, v.grammar, v.ord, ${q(now)} FROM v JOIN entries e ON e.uuid = v.euuid
WHERE e.status = 'pending' AND e.updated_by = ${q(SOURCE_TAG)}
  AND NOT EXISTS (SELECT 1 FROM meanings x WHERE x.uuid = v.uuid);`);
    }
    for (const rows of chunk(links, chunkRows)) {
      stmts.push(`WITH v(uuid, label) AS (VALUES\n  ${rows.join(',\n  ')}\n)
INSERT OR IGNORE INTO meaning_labels (meaning_id, label_id)
SELECT m.id, l.id FROM v JOIN meanings m ON m.uuid = v.uuid JOIN labels l ON l.name = v.label;`);
    }
    for (const rows of chunk(trans, chunkRows)) {
      stmts.push(`WITH v(uuid, tr, pref, n) AS (VALUES\n  ${rows.join(',\n  ')}\n)
INSERT INTO translations (meaning_id, language_id, translation, is_preferred, notes)
SELECT m.id, 2, v.tr, v.pref, ${q(NEW_TAG)} FROM v JOIN meanings m ON m.uuid = v.uuid
WHERE NOT EXISTS (SELECT 1 FROM translations t WHERE t.meaning_id = m.id AND t.language_id = 2 AND t.translation = v.tr)
ORDER BY v.n;`);
    }
    for (const rows of chunk(examples, chunkRows)) {
      stmts.push(`WITH v(uuid, ord, sentence, translated) AS (VALUES\n  ${rows.join(',\n  ')}\n)
INSERT INTO examples (meaning_id, language_id, sentence, translated_sentence, source, display_order)
SELECT m.id, 1, v.sentence, v.translated, NULL, v.ord FROM v JOIN meanings m ON m.uuid = v.uuid
WHERE NOT EXISTS (SELECT 1 FROM examples x WHERE x.meaning_id = m.id AND x.display_order = v.ord);`);
    }
    stmts.push(`INSERT INTO audit_logs (action, table_name, record_id, performed_by, old_value, new_value, created_at)
VALUES ('import_mara_new_words', 'entries', NULL, ${q(SOURCE_TAG)}, NULL, json_object('file', ${q(name)}, 'words', ${part.length}, 'meanings', ${meanings.length}, 'translations', ${trans.length}, 'examples', ${examples.length}, 'source', ${q(SOURCE_TAG)},
  'new_words_total', (SELECT COUNT(*) FROM concepts WHERE uuid LIKE ${q(like(MARK.concept))})), ${q(now)});`);
    const header = `-- ${name}: ${part.length} source words that were not in the database (concept, English entry, Mara entry, senses; status 'pending', nothing becomes public).\n`
      + `-- Generated by scripts/import-mara-new-words.mjs. Safe to run twice: every INSERT is guarded.\n`;
    files.push({ name, words: part.length, sql: `${header}\n${stmts.join('\n\n')}\n` });
  }

  // Similar / opposite words, in files of their own that run AFTER every new-NNN.sql (a target may be a new word of a later file).
  const dbRels = [], newRels = [];
  for (const w of words) for (const r of w.relations) (r.tid != null ? dbRels : newRels).push({ w, r });
  const relFiles = [];
  const relTuples = [
    ...dbRels.map(({ w, r }) => ({ kind: 'db', t: tuple(w.euuid, r.tid, r.tname, r.type) })),
    ...newRels.map(({ w, r }) => ({ kind: 'new', t: tuple(w.euuid, r.tuuid, r.tname, r.type) })),
  ];
  for (let start = 0; start < relTuples.length; start += relationsPerFile) {
    const part = relTuples.slice(start, start + relationsPerFile);
    const name = `new-rel-${LOW(relFiles.length + 1)}.sql`;
    const stmts = [];
    for (const kind of ['db', 'new']) {
      for (const rows of chunk(part.filter((x) => x.kind === kind).map((x) => x.t), chunkRows)) {
        stmts.push(kind === 'db'
          ? `WITH v(suuid, tid, tname, type) AS (VALUES\n  ${rows.join(',\n  ')}\n)
INSERT INTO relationships (source_entry_id, target_entry_id, relationship_type, display_order, note)
SELECT s.id, v.tid, v.type, 0, ${q(NEW_TAG)} FROM v JOIN entries s ON s.uuid = v.suuid
WHERE s.status = 'pending' AND s.updated_by = ${q(SOURCE_TAG)}
  AND EXISTS (SELECT 1 FROM entries t WHERE t.id = v.tid AND t.language_id = 1 AND t.headword = v.tname)
  AND NOT EXISTS (SELECT 1 FROM relationships r WHERE r.source_entry_id = s.id AND r.target_entry_id = v.tid AND r.relationship_type = v.type);`
          : `WITH v(suuid, tuuid, tname, type) AS (VALUES\n  ${rows.join(',\n  ')}\n)
INSERT INTO relationships (source_entry_id, target_entry_id, relationship_type, display_order, note)
SELECT s.id, t.id, v.type, 0, ${q(NEW_TAG)} FROM v JOIN entries s ON s.uuid = v.suuid JOIN entries t ON t.uuid = v.tuuid
WHERE s.status = 'pending' AND s.updated_by = ${q(SOURCE_TAG)} AND t.headword = v.tname
  AND NOT EXISTS (SELECT 1 FROM relationships r WHERE r.source_entry_id = s.id AND r.target_entry_id = t.id AND r.relationship_type = v.type);`);
      }
    }
    stmts.push(`INSERT INTO audit_logs (action, table_name, record_id, performed_by, old_value, new_value, created_at)
VALUES ('import_mara_new_word_relations', 'relationships', NULL, ${q(SOURCE_TAG)}, NULL, json_object('file', ${q(name)}, 'relations', ${part.length}, 'source', ${q(SOURCE_TAG)},
  'relations_total', (SELECT COUNT(*) FROM relationships WHERE note = ${q(NEW_TAG)})), ${q(now)});`);
    relFiles.push({ name, relations: part.length, sql: `-- ${name}: ${part.length} similar / opposite word links between new words and existing words. Run after every new-NNN.sql.\n\n${stmts.join('\n\n')}\n` });
  }

  const mine = `SELECT id FROM meanings WHERE uuid LIKE ${q(like(MARK.newMeaning))} AND entry_id IN (SELECT id FROM entries WHERE ${UNTOUCHED_EN})`;
  const rollback = `-- Removes the words new-*.sql added, as long as nobody has touched them since: an English entry that is still pending, version 1 and\n`
    + `-- stamped ${SOURCE_TAG} (if they were published, run the approve rollbacks first). Everything an editor wrote stays.\n`
    + `-- Deleting a concept makes the sync feed tell the apps to resync once (trg_concepts_after_delete).\n`
    + `DELETE FROM relationships WHERE note = ${q(NEW_TAG)} AND source_entry_id IN (SELECT id FROM entries WHERE ${UNTOUCHED_EN});\n`
    + `DELETE FROM relationships WHERE note = ${q(NEW_TAG)} AND target_entry_id IN (SELECT id FROM entries WHERE ${UNTOUCHED_EN});\n`
    + `DELETE FROM meaning_labels WHERE meaning_id IN (${mine});\n`
    + `DELETE FROM examples WHERE meaning_id IN (${mine});\n`
    + `DELETE FROM translations WHERE meaning_id IN (${mine});\n`
    + `DELETE FROM meanings WHERE uuid LIKE ${q(like(MARK.newMeaning))} AND entry_id IN (SELECT id FROM entries WHERE ${UNTOUCHED_EN});\n`
    + `DELETE FROM entries WHERE uuid LIKE ${q(like(MARK.mrEntry))} AND updated_by = ${q(SOURCE_TAG)} AND status = 'pending' AND version = 1\n`
    + `  AND concept_id IN (SELECT concept_id FROM entries WHERE ${UNTOUCHED_EN});\n`
    + `DELETE FROM entries WHERE ${UNTOUCHED_EN};\n`
    + `DELETE FROM concepts WHERE uuid LIKE ${q(like(MARK.concept))} AND NOT EXISTS (SELECT 1 FROM entries e WHERE e.concept_id = concepts.id);\n`
    + `DELETE FROM labels WHERE description = ${q(SOURCE_TAG)} AND NOT EXISTS (SELECT 1 FROM meaning_labels ml WHERE ml.label_id = labels.id);\n\n`
    + `INSERT INTO audit_logs (action, table_name, record_id, performed_by, old_value, new_value, created_at)\n`
    + `VALUES ('rollback_import_mara_new_words', 'entries', NULL, ${q(SOURCE_TAG)}, NULL, json_object('source', ${q(SOURCE_TAG)}), ${q(now)});\n`;
  return { files, relFiles, rollback };
}

// ── SQL: core words ─────────────────────────────────────────────────────────
// INDEXED BY, as in stage two: left alone the planner picks idx_entries_status for the Mara probe and scans ~100,000 rows per word.
const CORE_WORD_OK = `EXISTS (SELECT 1 FROM entries en WHERE en.id = v.enid AND en.concept_id = v.cid AND en.language_id = 1 AND en.headword = v.en AND en.status = 'pending')
  AND EXISTS (SELECT 1 FROM entries mr INDEXED BY idx_entries_concept_id WHERE mr.concept_id = v.cid AND mr.language_id = 2 AND mr.status = 'pending')`;

export function renderCoreSql(words, { now = new Date().toISOString(), chunkRows = 250 } = {}) {
  const meanings = [], links = [], trans = [], examples = [], rels = [], own = [];
  const labels = new Set();
  for (const w of words) {
    for (const m of w.meanings) {
      meanings.push(tuple(m.uuid, w.en_id, w.cid, w.en, m.pos, m.definition, m.grammar, m.order));
      for (const l of m.labels) { labels.add(l); links.push(tuple(m.uuid, l)); }
      m.translations.forEach((t, i) => trans.push(tuple(m.uuid, t, i === 0 ? 1 : 0, trans.length)));
      m.examples.forEach((e, i) => examples.push(tuple(m.uuid, i, e.sentence, e.translated)));
    }
    for (const r of w.relations) rels.push(tuple(w.cid, w.en_id, w.en, r.tid, r.tname, r.type));
    w.headwordParts.forEach((t, i) => own.push(tuple(w.en_id, w.cid, w.en, t, i === 0 ? 1 : 0, own.length)));
  }
  const stmts = [];
  if (labels.size) stmts.push(`INSERT OR IGNORE INTO labels (name, description) VALUES\n  ${[...labels].sort().map((l) => tuple(l, SOURCE_TAG)).join(',\n  ')};`);
  for (const rows of chunk(meanings, chunkRows)) {
    // A sense whose definition the maintainer already wrote (same words, any case) is not added a second time; the senses that are
    // added follow the maintainer's own, in source order.
    stmts.push(`WITH v(uuid, enid, cid, en, pos, def, grammar, ord) AS (VALUES\n  ${rows.join(',\n  ')}\n)
INSERT INTO meanings (uuid, entry_id, part_of_speech, definition, usage_note, grammar_note, display_order, created_at)
SELECT v.uuid, v.enid, v.pos, v.def, NULL, v.grammar,
       (SELECT COALESCE(MAX(x.display_order), -1) + 1 FROM meanings x WHERE x.entry_id = v.enid) + v.ord, ${q(now)} FROM v
WHERE ${CORE_WORD_OK}
  AND NOT EXISTS (SELECT 1 FROM meanings x WHERE x.entry_id = v.enid AND lower(x.definition) = lower(v.def))
  AND NOT EXISTS (SELECT 1 FROM meanings x WHERE x.uuid = v.uuid);`);
  }
  for (const rows of chunk(links, chunkRows)) {
    stmts.push(`WITH v(uuid, label) AS (VALUES\n  ${rows.join(',\n  ')}\n)
INSERT OR IGNORE INTO meaning_labels (meaning_id, label_id)
SELECT m.id, l.id FROM v JOIN meanings m ON m.uuid = v.uuid JOIN labels l ON l.name = v.label;`);
  }
  for (const rows of chunk(trans, chunkRows)) {
    stmts.push(`WITH v(uuid, tr, pref, n) AS (VALUES\n  ${rows.join(',\n  ')}\n)
INSERT INTO translations (meaning_id, language_id, translation, is_preferred, notes)
SELECT m.id, 2, v.tr, v.pref, ${q(CORE_TAG)} FROM v JOIN meanings m ON m.uuid = v.uuid
WHERE NOT EXISTS (SELECT 1 FROM translations t WHERE t.meaning_id = m.id AND t.language_id = 2 AND t.translation = v.tr)
ORDER BY v.n;`);
  }
  for (const rows of chunk(own, chunkRows)) {
    // The Mara word the maintainer wrote becomes the Mara word of each of the maintainer's own senses (one per comma-separated
    // alternative, the first preferred), so that every sense of the word shows one. Only senses that have no Mara word yet.
    stmts.push(`WITH v(enid, cid, en, tr, pref, n) AS (VALUES\n  ${rows.join(',\n  ')}\n)
INSERT INTO translations (meaning_id, language_id, translation, is_preferred, notes)
SELECT m.id, 2, v.tr, v.pref, ${q(CORE_TAG)} FROM v JOIN meanings m INDEXED BY idx_meanings_entry_id ON m.entry_id = v.enid
WHERE m.uuid NOT LIKE ${q(like(MARK.coreMeaning))}
  AND ${CORE_WORD_OK}
  AND NOT EXISTS (SELECT 1 FROM translations t WHERE t.meaning_id = m.id AND t.language_id = 2)
ORDER BY v.n;`);
  }
  for (const rows of chunk(examples, chunkRows)) {
    stmts.push(`WITH v(uuid, ord, sentence, translated) AS (VALUES\n  ${rows.join(',\n  ')}\n)
INSERT INTO examples (meaning_id, language_id, sentence, translated_sentence, source, display_order)
SELECT m.id, 1, v.sentence, v.translated, NULL, v.ord FROM v JOIN meanings m ON m.uuid = v.uuid
WHERE NOT EXISTS (SELECT 1 FROM examples x WHERE x.meaning_id = m.id AND x.display_order = v.ord);`);
  }
  for (const rows of chunk(rels, chunkRows)) {
    stmts.push(`WITH v(cid, enid, en, tid, tname, type) AS (VALUES\n  ${rows.join(',\n  ')}\n)
INSERT INTO relationships (source_entry_id, target_entry_id, relationship_type, display_order, note)
SELECT v.enid, v.tid, v.type, 0, ${q(CORE_TAG)} FROM v
WHERE ${CORE_WORD_OK}
  AND EXISTS (SELECT 1 FROM entries t WHERE t.id = v.tid AND t.language_id = 1 AND t.headword = v.tname)
  AND NOT EXISTS (SELECT 1 FROM relationships r WHERE r.source_entry_id = v.enid AND r.target_entry_id = v.tid AND r.relationship_type = v.type);`);
  }
  stmts.push(`INSERT INTO audit_logs (action, table_name, record_id, performed_by, old_value, new_value, created_at)
VALUES ('import_mara_core_words', 'entries', NULL, ${q(SOURCE_TAG)}, NULL, json_object('words', ${words.length}, 'meanings', ${meanings.length}, 'translations', ${trans.length}, 'headword_translations', ${own.length}, 'examples', ${examples.length}, 'relationships', ${rels.length}, 'source', ${q(SOURCE_TAG)},
  'core_meanings_total', (SELECT COUNT(*) FROM meanings WHERE uuid LIKE ${q(like(MARK.coreMeaning))})), ${q(now)});`);
  const sql = `-- core.sql: more senses, Mara words per sense, examples and similar/opposite words for ${words.length} hand-entered words.\n`
    + `-- The maintainer's own English entry, Mara word, senses and examples are never changed. Generated by scripts/import-mara-new-words.mjs. Safe to run twice.\n\n${stmts.join('\n\n')}\n`;
  const mine = `SELECT id FROM meanings WHERE uuid LIKE ${q(like(MARK.coreMeaning))}`;
  const rollback = `-- Removes what core.sql added: the senses with the import's uuid pattern (with their labels, Mara words and examples), the Mara words\n`
    + `-- copied from the headword onto the maintainer's senses, and the relationships tagged ${CORE_TAG}. The maintainer's own rows stay.\n`
    + `DELETE FROM meaning_labels WHERE meaning_id IN (${mine});\n`
    + `DELETE FROM examples WHERE meaning_id IN (${mine});\n`
    + `DELETE FROM translations WHERE notes = ${q(CORE_TAG)};\n`
    + `DELETE FROM relationships WHERE note = ${q(CORE_TAG)};\n`
    + `DELETE FROM meanings WHERE uuid LIKE ${q(like(MARK.coreMeaning))};\n\n`
    + `INSERT INTO audit_logs (action, table_name, record_id, performed_by, old_value, new_value, created_at)\n`
    + `VALUES ('rollback_import_mara_core_words', 'entries', NULL, ${q(SOURCE_TAG)}, NULL, json_object('source', ${q(SOURCE_TAG)}), ${q(now)});\n`;
  return { sql, rollback };
}

/**
 * Publishes the core words exactly like the dashboard's approve (updateConceptStatus): both entries of the concept get
 * status 'approved', updated_by / approved_by, updated_at / approved_at. `state` is the rows as they are in production now
 * (pull-core-state): the rollback puts every one of them back the way it was.
 */
export function renderCoreApprovalSql(words, state, { now = new Date().toISOString(), chunkRows = 250 } = {}) {
  const byId = new Map(state.map((s) => [s.id, s]));
  for (const w of words) for (const id of [w.en_id, w.mr_id]) if (!byId.has(id)) throw new Error(`core state is missing entry ${id} (${w.en}); run pull-core-state again`);
  const STAMP = `status = 'approved', updated_by = ${q(APPROVE_TAG)}, updated_at = ${q(now)}, approved_by = ${q(APPROVE_TAG)}, approved_at = ${q(now)}`;
  const stmts = [];
  const undo = [];
  const rows = words.map((w) => tuple(w.cid, w.en_id, w.mr_id, w.en, w.mr));
  for (const part of chunk(rows, chunkRows)) {
    const cte = `WITH v(cid, eid, mid, en, mr) AS (VALUES\n  ${part.join(',\n  ')}\n)`;
    const ENGLISH_OK = `EXISTS (SELECT 1 FROM entries en WHERE en.id = v.eid AND en.concept_id = v.cid AND en.language_id = 1 AND en.headword = v.en AND en.status = 'pending')`;
    const MARA_OK = `EXISTS (SELECT 1 FROM entries mr WHERE mr.id = v.mid AND mr.concept_id = v.cid AND mr.language_id = 2 AND mr.headword = v.mr AND mr.status = 'pending')`;
    stmts.push(`${cte}\nUPDATE entries SET ${STAMP}\nWHERE id IN (SELECT v.eid FROM v WHERE ${ENGLISH_OK} AND ${MARA_OK});`);
    stmts.push(`${cte}\nUPDATE entries SET ${STAMP}\nWHERE id IN (SELECT v.mid FROM v WHERE ${MARA_OK}\n  AND EXISTS (SELECT 1 FROM entries en WHERE en.id = v.eid AND en.concept_id = v.cid AND en.status = 'approved' AND en.approved_by = ${q(APPROVE_TAG)} AND en.updated_by = ${q(APPROVE_TAG)}));`);
  }
  for (const w of words) {
    for (const id of [w.en_id, w.mr_id]) {
      const s = byId.get(id);
      undo.push(`UPDATE entries SET status = ${q(s.status)}, updated_by = ${q(s.updated_by)}, updated_at = ${q(s.updated_at)}, approved_by = ${q(s.approved_by)}, approved_at = ${q(s.approved_at)} WHERE id = ${id} AND updated_by = ${q(APPROVE_TAG)} AND status = 'approved';`);
    }
  }
  stmts.push(`INSERT INTO audit_logs (action, table_name, record_id, performed_by, old_value, new_value, created_at)
VALUES ('bulk_approve_core_words', 'entries', NULL, ${q(APPROVE_TAG)}, NULL, json_object('words', ${words.length}, 'approved_total', (SELECT COUNT(*) FROM entries WHERE language_id = 1 AND status = 'approved' AND approved_by = ${q(APPROVE_TAG)})), ${q(now)});`);
  undo.push(`INSERT INTO audit_logs (action, table_name, record_id, performed_by, old_value, new_value, created_at)\nVALUES ('rollback_bulk_approve_core_words', 'entries', NULL, ${q(APPROVE_TAG)}, NULL, json_object('words', ${words.length}), ${q(now)});`);
  return {
    sql: `-- core-approve.sql: publishes ${words.length} hand-entered words (both entries of each concept), like the dashboard's approve does.\n-- Safe to run twice: every UPDATE is guarded.\n\n${stmts.join('\n\n')}\n`,
    rollback: `-- Puts the entries core-approve.sql published back exactly as they were (only those still stamped ${APPROVE_TAG}).\n\n${undo.join('\n')}\n`,
  };
}

// ── command line ────────────────────────────────────────────────────────────
/** The only query this script sends to production: the current state of the entries of the core words. Read-only. */
export const CORE_STATE_SQL = (cids) =>
  `SELECT id, concept_id, language_id, headword, status, version, updated_by, updated_at, approved_by, approved_at FROM entries WHERE concept_id IN (${cids.map(Number).join(',')}) ORDER BY id`;

function pullCoreState() {
  throw new Error('Remote operations are disabled in the private source review; supply an authorized offline input.');
}

export const csvCell = (v) => {
  let s = v == null ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const csv = (header, lines) => `﻿${header.join(',')}\n${lines.map((l) => l.map(csvCell).join(',')).join('\n')}${lines.length ? '\n' : ''}`;

function planNew(opts) {
  if (!opts.source || !existsSync(opts.source)) throw new Error(`--source file not found: ${opts.source}`);
  if (!opts.pairs || !existsSync(opts.pairs)) throw new Error(`--pairs file not found: ${opts.pairs}`);
  if (!opts['core-state'] || !existsSync(opts['core-state'])) throw new Error(`--core-state file not found: ${opts['core-state']} (run pull-core-state)`);
  const out = path.resolve(opts.out || DEFAULT_OUT);
  if (isProtectedOutput(out)) throw new Error(`refusing to write generated data inside ${out} (source or deployed folders)`);
  const now = opts.now || new Date().toISOString();

  const source = readSourceEntries(opts.source).map(parseRichEntry);
  const pairs = JSON.parse(readFileSync(opts.pairs, 'utf8'));
  const state = JSON.parse(readFileSync(opts['core-state'], 'utf8'));
  const core = buildCoreWords({ source, pairs });
  const fresh = buildNewWords({ source, pairs });
  const coreSql = renderCoreSql(core.words, { now });
  const coreApprove = renderCoreApprovalSql(core.words, state, { now });
  const wordsPerFile = Number(opts['words-per-file'] ?? 400);
  if (!Number.isInteger(wordsPerFile) || wordsPerFile < 1 || wordsPerFile > 2000) throw new Error('--words-per-file must be 1..2000');
  const newSql = renderNewWordsSql(fresh.words, { now, wordsPerFile });

  mkdirSync(out, { recursive: true });
  writeFileSync(path.join(out, 'core.sql'), coreSql.sql);
  writeFileSync(path.join(out, 'core-rollback.sql'), coreSql.rollback);
  writeFileSync(path.join(out, 'core-approve.sql'), coreApprove.sql);
  writeFileSync(path.join(out, 'core-approve.rollback.sql'), coreApprove.rollback);
  for (const f of [...newSql.files, ...newSql.relFiles]) writeFileSync(path.join(out, f.name), f.sql);
  writeFileSync(path.join(out, 'new-rollback.sql'), newSql.rollback);
  writeFileSync(path.join(out, 'new-words-review.csv'), csv(['english', 'mara_proposed', 'flags', 'senses', 'source_entry_id'],
    fresh.words.map((w) => [w.name, w.mara, w.flags.join(' '), w.meanings.length, w.sourceEntryId])));
  writeFileSync(path.join(out, 'new-words-skipped.csv'), csv(['english', 'reason', 'same_as'], fresh.skipped.map((s) => [s.name, s.reason, s.of ?? ''])));
  writeFileSync(path.join(out, 'core-words-review.csv'), csv(['concept_id', 'english', 'mara_kept', 'new_senses', 'headword_mara_words', 'excluded'],
    [...core.words.map((w) => [w.cid, w.en, w.mr, w.meanings.length, w.headwordParts.length, '']), ...core.excluded.map((e) => [e.cid, e.en, e.mara, 0, 0, 'yes'])]));
  writeFileSync(path.join(out, 'new-words-summary.json'), `${JSON.stringify({
    generated_at: now, source_file: path.basename(opts.source), tag: SOURCE_TAG, new_words: fresh.counts, core_words: core.counts, labels: fresh.labels,
    files: { core: 'core.sql', approve_core: 'core-approve.sql', new: newSql.files.map((f) => ({ name: f.name, words: f.words })), relations: newSql.relFiles.map((f) => ({ name: f.name, relations: f.relations })) },
  }, null, 2)}\n`);

  console.log(`plan written to ${out}`);
  console.log('core words (hand-entered):');
  for (const [k, v] of Object.entries(core.counts)) console.log(`  ${k.padEnd(34)} ${v}`);
  console.log('new words (source words that are not in the database):');
  for (const [k, v] of Object.entries(fresh.counts)) console.log(`  ${k.padEnd(34)} ${v}`);
  console.log(`  files: core.sql, core-approve.sql, ${newSql.files.map((f) => `${f.name} (${f.words})`).join(', ') || 'no new words'}, ${newSql.relFiles.map((f) => `${f.name} (${f.relations})`).join(', ') || 'no relations'}`);
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const opts = { _: [] };
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) { if (argv[i].startsWith('--')) opts[argv[i].slice(2)] = argv[++i]; else opts._.push(argv[i]); }
  try {
    if (opts._[0] === 'pull-core-state') pullCoreState(opts);
    else if (opts._[0] === 'plan-new') planNew(opts);
    else {
      console.error('usage:\n  node scripts/import-mara-new-words.mjs pull-core-state --pairs <pairs.json> --out <core-state.json>\n'
        + '  node scripts/import-mara-new-words.mjs plan-new --source <mara.sqlite> --pairs <pairs.json> --core-state <core-state.json> [--out <dir>] [--words-per-file 400]');
      process.exitCode = 2;
    }
  } catch (err) {
    console.error(`error: ${err.message}`);
    process.exitCode = 1;
  }
}

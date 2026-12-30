#!/usr/bin/env node
// Second stage of the Mara import. For the English words whose Mara word was added by
// scripts/import-mara-words.mjs, this adds what the source dictionary also knows about them:
//
//   definitions          -> meanings.definition (one meaning per sense that has an English definition)
//   part of speech       -> meanings.part_of_speech, normalised to the words the database already uses
//   inflections          -> meanings.grammar_note ("p & pp abandoned", "-ier, -iest", "transitive")
//   usage / subject tags -> labels + meaning_labels ("informal", "botany"); shown by /api/word
//   Mara words per sense -> translations (every alternative, the first one preferred)
//   example sentences    -> examples (English sentence, language_id 1, a Mara translation only when the source has one)
//   similar / opposite   -> relationships (synonym / antonym) between English words that exist in the database
//
//   node scripts/import-mara-extras.mjs plan-extras --source mara.sqlite --pairs pairs.json [--out dir]
//
// `pairs.json` comes from `import-mara-words.mjs pull-pairs` AFTER the first stage was applied: its
// `mr_imported` column marks the words that still carry the imported Mara word.
//
// Safety, like stage one: only English words that are still pending, still carry the UNTOUCHED imported
// Mara word, and have no meanings of their own are touched; every statement re-checks that itself, so a
// stale plan cannot overwrite an editor. Everything attaches to the pending English entry, so nothing is
// public until an editor approves the word. Imported meanings have a recognisable uuid (a version-5 uuid
// ending in -ec0de0xxxxxx, which no randomUUID() can produce) and imported relationships carry the tag in
// `note`, so extras-rollback.sql removes exactly those rows and never an editor's.
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { SOURCE_TAG, nfc, squeeze, normalizeHeadword, decodeXml, cleanGloss, readSourceEntries, isProtectedOutput, DEFAULT_OUT } from './import-mara-words.mjs';

/** LIKE pattern matching every uuid made by meaningUuid() and nothing randomUUID() can make (its 13th digit is 4). */
export const MEANING_UUID_LIKE = '________-____-5___-8___-ec0de0______';
export const STATEMENT_BYTES = 60_000;

// ── reading the source XML ──────────────────────────────────────────────────
const SENSE = /<s(?:\s[^>]*)?>([\s\S]*?)<\/s>/g;
const EXAMPLE = /<x(?:\s[^>]*)?>([\s\S]*?)<\/x>/g;
const GLOSS = (l) => new RegExp(`<g\\s+[^>]*\\bl="${l}"[^>]*>([\\s\\S]*?)<\\/g>`, 'g');
const FORM = (l) => new RegExp(`<f\\s+[^>]*\\bl="${l}"[^>]*>([\\s\\S]*?)<\\/f>`);
const TRANSLATION = /<a(?:\s[^>]*)?>([\s\S]*?)<\/a>/g;
// Private-use code points are glyphs of the source app's font and mean nothing elsewhere.
const text = (raw) => nfc(squeeze(decodeXml(raw.replace(/<[^>]*>/g, '')).replace(/[-]/g, '')));
// The source starts every example with a bullet (U+274D and similar).
const BULLET = /^[\s•■-◿☀-➿]+/;

/** Every sense of an entry: part of speech, English definition, Mara glosses, examples, Syn/Ant references. */
export function extractRichSenses(xml) {
  const senses = [];
  for (const m of String(xml).matchAll(SENSE)) {
    const body = m[1];
    const h = body.match(/<h\s+[^>]*\bvalue="([^"]*)"/);
    const examples = [];
    for (const x of body.matchAll(EXAMPLE)) {
      const found = x[1].match(FORM(0));
      const sentence = found ? text(found[1]).replace(BULLET, '') : '';
      if (!sentence) continue;
      let mara = null;
      for (const a of x[1].matchAll(TRANSLATION)) {
        const f = a[1].match(FORM(3));
        if (f && text(f[1])) mara = text(f[1]);
      }
      examples.push({ sentence, mara });
    }
    const rest = body.replace(EXAMPLE, '');
    const definition = [...rest.matchAll(GLOSS(0))].map((g) => text(g[1])).find(Boolean) || null;
    const mara = [...rest.matchAll(GLOSS(3))].map((g) => decodeXml(g[1].replace(/<[^>]*>/g, ''))).filter((t) => t.trim());
    const relations = [];
    for (const r of rest.matchAll(/<r\s+([^>]*?)\/?>/g)) {
      const type = r[1].match(/\btype="([^"]*)"/)?.[1];
      const ref = r[1].match(/\bref="E(\d+)"/)?.[1];
      if (ref && (type === 'Syn' || type === 'Ant')) relations.push({ type: type === 'Syn' ? 'synonym' : 'antonym', ref: Number(ref) });
    }
    senses.push({ pos: h ? squeeze(decodeXml(h[1])) : '', definition, mara, examples, relations });
  }
  return senses;
}

export const parseRichEntry = (row) => ({ id: row.id, name: normalizeHeadword(row.name), homonym: row.homonym_index, type: row.type, senses: extractRichSenses(row.xml) });

// ── part of speech and usage tags ───────────────────────────────────────────
const CODES = {
  n: 'noun', v: 'verb', vt: 'verb', vi: 'verb', adj: 'adjective', adv: 'adverb', prep: 'preposition', conj: 'conjunction',
  interj: 'interjection', pron: 'pronoun', pro: 'pronoun', det: 'determiner', suff: 'suffix', pref: 'prefix', abbr: 'abbreviation',
  idm: 'idiom', phrv: 'phrasal verb', 'comb form': 'combining form', contr: 'contraction',
  prefix: 'prefix', suffix: 'suffix', 'short form': 'abbreviation',
};
const LABELS = {
  infml: 'informal', fml: 'formal', derog: 'derogatory', sl: 'slang', slang: 'slang', techn: 'technical', arch: 'archaic',
  rhet: 'rhetorical', dated: 'dated', obs: 'obsolete', brit: 'British', poetry: 'poetry', joc: 'jocular', offens: 'offensive',
  saying: 'saying', med: 'medicine', bot: 'botany', fr: 'French', ornith: 'ornithology', anat: 'anatomy', gram: 'grammar',
  zool: 'zoology', law: 'law', lat: 'Latin', music: 'music', hind: 'Hinduism', naut: 'nautical', geom: 'geometry', chemistry: 'chemistry',
};
const code = (s) => s.toLowerCase().replace(/\.$/, '').trim();

/**
 * The source writes "v (p & pp abandoned)", "n (Bot.)", "adj (-ier, -iest)(infml", "prep & adv", ...
 * @returns {{pos: string, labels: string[], grammar: string|null}}
 */
export function parsePos(raw) {
  const s = squeeze(nfc(raw ?? '').replace(/[-]/g, '').replace(/[☀-➿️]/g, ' '));
  const cut = s.search(/[(\[]/);
  const base = squeeze(cut === -1 ? s : s.slice(0, cut));
  const rest = cut === -1 ? '' : s.slice(cut);
  const labels = [];
  const grammar = [];
  const addLabel = (l) => { if (!labels.includes(l)) labels.push(l); };

  let pos = 'other';
  const whole = code(base);
  const parts = whole.split(/\s*(?:&|,|\/|\bor\b|\band\b)\s*/).map(code).filter(Boolean);
  let first = null;
  if (CODES[whole]) { first = whole; }
  else if (parts.length > 1 && parts.every((c) => CODES[c] || LABELS[c])) {
    first = parts.find((c) => CODES[c]) || null;
    grammar.push(base);
    parts.filter((c) => !CODES[c] && LABELS[c]).forEach((c) => addLabel(LABELS[c]));
  } else if (LABELS[whole]) { addLabel(LABELS[whole]); }
  else if (base) {
    const [head, ...tail] = base.split(' ');
    if (CODES[code(head)]) {
      first = code(head);
      const extra = squeeze(tail.join(' '));
      if (extra && !/[က-႟]/.test(extra)) grammar.push(extra);
    }
  }
  if (first) pos = CODES[first];
  if (first === 'vt') grammar.unshift('transitive');
  if (first === 'vi') grammar.unshift('intransitive');

  const groups = [...rest.matchAll(/\(([^()]*)(?:\)|$)/g)].map((g) => squeeze(g[1])).filter(Boolean);
  if (!groups.length && rest.startsWith('[')) {
    const g = squeeze(rest.replace(/^\[/, '').replace(/\].*$/, ''));
    if (g) groups.push(g);
  }
  for (const raw of groups) {
    // "[bróke]" is a pronunciation respelling, not grammar (and the source font often damaged it)
    const g = squeeze(raw.replace(/\s*\[[^\]]*\]?/g, '').replace(/\s+,/g, ','));
    if (!g) continue;
    const tokens = g.toLowerCase().split(/[\s,;/]+/).map((t) => t.replace(/[^a-z]/g, '')).filter((t) => t && t !== 'or');
    if (tokens.length && tokens.every((t) => LABELS[t])) tokens.forEach((t) => addLabel(LABELS[t]));
    else grammar.push(g);
  }
  return { pos, labels, grammar: grammar.length ? grammar.join('; ') : null };
}

// ── planning ────────────────────────────────────────────────────────────────
function meaningUuid(cid, order) {
  const h = createHash('sha1').update(`${SOURCE_TAG}:meaning:${cid}:${order}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(12, 15)}-8${h.slice(15, 18)}-ec0de0${h.slice(18, 24)}`;
}
export const pushUnique = (arr, v) => { if (!arr.includes(v)) arr.push(v); };

/**
 * The meanings of one word from its source senses: a sense with an English definition becomes a meaning (the same part of speech
 * and definition are stored once and merged), with its Mara alternatives, labels and examples. `uuidFor(order)` makes the uuid of
 * a meaning; `counts` (optional) receives senses_without_definition / senses_without_definition_with_mara.
 */
export function meaningsFromSenses(senses, uuidFor, counts = {}) {
  const meanings = [];
  const seen = new Map();
  for (const sn of senses) {
    const alts = [];
    for (const raw of sn.mara) for (const a of cleanGloss(raw).alternatives) pushUnique(alts, a);
    if (!sn.definition) {
      counts.senses_without_definition = (counts.senses_without_definition || 0) + 1;
      if (alts.length) counts.senses_without_definition_with_mara = (counts.senses_without_definition_with_mara || 0) + 1;
      continue;
    }
    const info = parsePos(sn.pos);
    const key = `${info.pos}\u0000${sn.definition}`;
    const examples = sn.examples.map((x) => ({ sentence: x.sentence, translated: x.mara }));
    if (seen.has(key)) {                                   // an identical sense is stored once, its extras are merged in
      const m = seen.get(key);
      alts.forEach((a) => pushUnique(m.translations, a));
      for (const x of examples) if (!m.examples.some((e) => e.sentence === x.sentence)) m.examples.push(x);
      info.labels.forEach((l) => pushUnique(m.labels, l));
      continue;
    }
    const m = { uuid: uuidFor(meanings.length), order: meanings.length, pos: info.pos, definition: sn.definition, grammar: info.grammar,
      labels: [...info.labels], translations: alts, examples };
    seen.set(key, m);
    meanings.push(m);
  }
  return meanings;
}

/**
 * @param {{source: object[], pairs: object[]}} input source = parseRichEntry() results; pairs = pull-pairs rows
 */
export function buildExtras({ source, pairs }) {
  const byName = new Map();
  const nameOf = new Map();
  for (const e of source) {
    const n = squeeze(nfc(e.name));
    if (!byName.has(n)) byName.set(n, []);
    byName.get(n).push(e);
    nameOf.set(e.id, n);
  }
  for (const list of byName.values()) list.sort((a, b) => (a.homonym - b.homonym) || (a.id - b.id));
  const inDb = new Map(pairs.map((p) => [squeeze(nfc(p.en)), p]));

  const counts = {
    words_in_scope: 0, words_with_meanings: 0, words_without_definition: 0, meanings: 0, translations: 0, examples: 0, relations: 0,
    synonyms: 0, antonyms: 0, labels_used: 0, pos_other: 0, senses_without_definition: 0, senses_without_definition_with_mara: 0,
    relations_target_missing: 0, relations_self: 0, relations_not_in_database: 0,
  };
  const labelSet = new Set();
  const words = [];

  for (const p of [...pairs].sort((a, b) => a.cid - b.cid)) {
    if (!(p.mr_imported && p.en_status !== 'approved' && p.mr_status === 'pending')) continue;
    counts.words_in_scope++;
    const name = squeeze(nfc(p.en));
    const hits = byName.get(name);
    if (!hits) continue;
    const senses = hits.flatMap((e) => e.senses);

    const meanings = meaningsFromSenses(senses, (order) => meaningUuid(p.cid, order), counts);
    if (!meanings.length) { counts.words_without_definition++; continue; }

    const relations = [];
    for (const sn of senses) {
      for (const r of sn.relations) {
        const tname = nameOf.get(r.ref);
        if (tname === undefined) { counts.relations_target_missing++; continue; }
        if (tname === name) { counts.relations_self++; continue; }
        const target = inDb.get(tname);
        if (!target) { counts.relations_not_in_database++; continue; }
        if (target.cid === p.cid) { counts.relations_self++; continue; }
        if (!relations.some((x) => x.type === r.type && x.tid === target.en_id)) relations.push({ type: r.type, tid: target.en_id, tname: target.en });
      }
    }

    words.push({ cid: p.cid, en_id: p.en_id, en: p.en, meanings, relations });
    counts.words_with_meanings++;
    counts.meanings += meanings.length;
    for (const m of meanings) {
      counts.translations += m.translations.length;
      counts.examples += m.examples.length;
      if (m.pos === 'other') counts.pos_other++;
      m.labels.forEach((l) => labelSet.add(l));
    }
    counts.relations += relations.length;
    counts.synonyms += relations.filter((r) => r.type === 'synonym').length;
    counts.antonyms += relations.filter((r) => r.type === 'antonym').length;
  }
  counts.labels_used = labelSet.size;
  return { words, counts, labels: [...labelSet].sort() };
}

// ── SQL ─────────────────────────────────────────────────────────────────────
export const q = (v) => (v === null || v === undefined ? 'NULL' : typeof v === 'number' ? String(v) : `'${String(v).replace(/'/g, "''")}'`);
export const tuple = (...vals) => `(${vals.map(q).join(', ')})`;

/** Splits tuples into statements under the row and byte limits. */
export function chunk(tuples, chunkRows) {
  const out = [];
  let cur = [];
  let bytes = 0;
  for (const t of tuples) {
    const size = Buffer.byteLength(t) + 4;
    if (cur.length && (cur.length >= chunkRows || bytes + size > STATEMENT_BYTES)) { out.push(cur); cur = []; bytes = 0; }
    cur.push(t);
    bytes += size;
  }
  if (cur.length) out.push(cur);
  return out;
}

// INDEXED BY is essential: left alone, the planner picks idx_entries_status for the Mara probe (status = 'pending' looks
// selective but matches ~140,000 rows) and scans them for every word; idx_entries_concept_id finds the row in 2-3 reads.
const PENDING_WORD = (v) => `EXISTS (SELECT 1 FROM entries en WHERE en.id = v.${v.en} AND en.concept_id = v.cid AND en.language_id = 1 AND en.headword = v.${v.name} AND en.status <> 'approved')
  AND EXISTS (SELECT 1 FROM entries mr INDEXED BY idx_entries_concept_id WHERE mr.concept_id = v.cid AND mr.language_id = 2 AND mr.updated_by = ${q(SOURCE_TAG)} AND mr.status = 'pending')`;

export function renderExtrasSql(words, { now = new Date().toISOString(), wordsPerFile = 2000, chunkRows = 250 } = {}) {
  const files = [];
  for (let start = 0; start < words.length; start += wordsPerFile) {
    const part = words.slice(start, start + wordsPerFile);
    const name = `extras-${String(files.length + 1).padStart(3, '0')}.sql`;
    const meanings = [], links = [], trans = [], examples = [], rels = [];
    const labels = new Set();
    for (const w of part) {
      for (const m of w.meanings) {
        meanings.push(tuple(m.uuid, w.en_id, w.cid, w.en, m.pos, m.definition, m.grammar, m.order));
        for (const l of m.labels) { labels.add(l); links.push(tuple(m.uuid, l)); }
        m.translations.forEach((t, i) => trans.push(tuple(m.uuid, t, i === 0 ? 1 : 0, trans.length)));
        m.examples.forEach((e, i) => examples.push(tuple(m.uuid, i, e.sentence, e.translated)));
      }
      for (const r of w.relations) rels.push(tuple(w.cid, w.en_id, w.en, r.tid, r.tname, r.type));
    }
    const stmts = [];
    if (labels.size) stmts.push(`INSERT OR IGNORE INTO labels (name, description) VALUES\n  ${[...labels].sort().map((l) => tuple(l, SOURCE_TAG)).join(',\n  ')};`);
    for (const rows of chunk(meanings, chunkRows)) {
      stmts.push(`WITH v(uuid, enid, cid, en, pos, def, grammar, ord) AS (VALUES\n  ${rows.join(',\n  ')}\n)
INSERT INTO meanings (uuid, entry_id, part_of_speech, definition, usage_note, grammar_note, display_order, created_at)
SELECT v.uuid, v.enid, v.pos, v.def, NULL, v.grammar, v.ord, ${q(now)} FROM v
WHERE ${PENDING_WORD({ en: 'enid', name: 'en' })}
  AND NOT EXISTS (SELECT 1 FROM meanings x WHERE x.entry_id = v.enid AND x.uuid NOT LIKE ${q(MEANING_UUID_LIKE)})
  AND NOT EXISTS (SELECT 1 FROM meanings x WHERE x.uuid = v.uuid);`);
    }
    for (const rows of chunk(links, chunkRows)) {
      stmts.push(`WITH v(uuid, label) AS (VALUES\n  ${rows.join(',\n  ')}\n)
INSERT OR IGNORE INTO meaning_labels (meaning_id, label_id)
SELECT m.id, l.id FROM v JOIN meanings m ON m.uuid = v.uuid JOIN labels l ON l.name = v.label;`);
    }
    for (const rows of chunk(trans, chunkRows)) {
      stmts.push(`WITH v(uuid, tr, pref, n) AS (VALUES\n  ${rows.join(',\n  ')}\n)
INSERT INTO translations (meaning_id, language_id, translation, is_preferred)
SELECT m.id, 2, v.tr, v.pref FROM v JOIN meanings m ON m.uuid = v.uuid
WHERE NOT EXISTS (SELECT 1 FROM translations t WHERE t.meaning_id = m.id AND t.language_id = 2 AND t.translation = v.tr)
ORDER BY v.n;`);
    }
    for (const rows of chunk(examples, chunkRows)) {
      stmts.push(`WITH v(uuid, ord, sentence, translated) AS (VALUES\n  ${rows.join(',\n  ')}\n)
INSERT INTO examples (meaning_id, language_id, sentence, translated_sentence, source, display_order)
SELECT m.id, 1, v.sentence, v.translated, NULL, v.ord FROM v JOIN meanings m ON m.uuid = v.uuid
WHERE NOT EXISTS (SELECT 1 FROM examples x WHERE x.meaning_id = m.id AND x.display_order = v.ord);`);
    }
    for (const rows of chunk(rels, chunkRows)) {
      stmts.push(`WITH v(cid, sid, sname, tid, tname, type) AS (VALUES\n  ${rows.join(',\n  ')}\n)
INSERT INTO relationships (source_entry_id, target_entry_id, relationship_type, display_order, note)
SELECT v.sid, v.tid, v.type, 0, ${q(SOURCE_TAG)} FROM v
WHERE ${PENDING_WORD({ en: 'sid', name: 'sname' })}
  AND EXISTS (SELECT 1 FROM entries t WHERE t.id = v.tid AND t.language_id = 1 AND t.headword = v.tname)
  AND EXISTS (SELECT 1 FROM meanings m WHERE m.entry_id = v.sid AND m.uuid LIKE ${q(MEANING_UUID_LIKE)})
  AND NOT EXISTS (SELECT 1 FROM relationships r WHERE r.source_entry_id = v.sid AND r.target_entry_id = v.tid AND r.relationship_type = v.type);`);
    }
    stmts.push(`INSERT INTO audit_logs (action, table_name, record_id, performed_by, old_value, new_value, created_at)
VALUES ('import_mara_extras', 'entries', NULL, ${q(SOURCE_TAG)}, NULL, json_object('file', ${q(name)}, 'words', ${part.length}, 'meanings', ${meanings.length}, 'translations', ${trans.length}, 'examples', ${examples.length}, 'relationships', ${rels.length}, 'source', ${q(SOURCE_TAG)},
  'meanings_total', (SELECT COUNT(*) FROM meanings WHERE uuid LIKE ${q(MEANING_UUID_LIKE)}),
  'relationships_total', (SELECT COUNT(*) FROM relationships WHERE note = ${q(SOURCE_TAG)})), ${q(now)});`);
    const header = `-- ${name}: definitions, labels, Mara words per sense, examples, synonyms/antonyms for ${part.length} words (nothing becomes public).\n`
      + `-- Generated by scripts/import-mara-extras.mjs. Safe to run twice: every INSERT is guarded.\n`;
    files.push({ name, words: part.length, sql: `${header}\n${stmts.join('\n\n')}\n` });
  }
  const mine = `SELECT id FROM meanings WHERE uuid LIKE ${q(MEANING_UUID_LIKE)}`;
  const rollback = `-- Removes what extras-*.sql added: meanings with the import's uuid pattern (and their labels, Mara words per sense and\n`
    + `-- examples), the relationships tagged ${SOURCE_TAG}, and labels the import created that nothing uses any more.\n`
    + `-- Meanings, labels and relationships an editor created are never touched.\n`
    + `DELETE FROM meaning_labels WHERE meaning_id IN (${mine});\n`
    + `DELETE FROM examples WHERE meaning_id IN (${mine});\n`
    + `DELETE FROM translations WHERE meaning_id IN (${mine});\n`
    + `DELETE FROM relationships WHERE note = ${q(SOURCE_TAG)};\n`
    + `DELETE FROM meanings WHERE uuid LIKE ${q(MEANING_UUID_LIKE)};\n`
    + `DELETE FROM labels WHERE description = ${q(SOURCE_TAG)} AND NOT EXISTS (SELECT 1 FROM meaning_labels ml WHERE ml.label_id = labels.id);\n\n`
    + `INSERT INTO audit_logs (action, table_name, record_id, performed_by, old_value, new_value, created_at)\n`
    + `VALUES ('rollback_import_mara_extras', 'entries', NULL, ${q(SOURCE_TAG)}, NULL, json_object('source', ${q(SOURCE_TAG)}), ${q(now)});\n`;
  return { files, rollback };
}

// ── command line ────────────────────────────────────────────────────────────
function planExtras(opts) {
  if (!opts.source || !existsSync(opts.source)) throw new Error(`--source file not found: ${opts.source}`);
  if (!opts.pairs || !existsSync(opts.pairs)) throw new Error(`--pairs file not found: ${opts.pairs}`);
  const out = path.resolve(opts.out || DEFAULT_OUT);
  if (isProtectedOutput(out)) throw new Error(`refusing to write generated data inside ${out} (source or deployed folders)`);
  const now = opts.now || new Date().toISOString();

  const source = readSourceEntries(opts.source).map(parseRichEntry);
  const pairs = JSON.parse(readFileSync(opts.pairs, 'utf8'));
  const result = buildExtras({ source, pairs });
  const sql = renderExtrasSql(result.words, { now });

  mkdirSync(out, { recursive: true });
  for (const f of sql.files) writeFileSync(path.join(out, f.name), f.sql);
  writeFileSync(path.join(out, 'extras-rollback.sql'), sql.rollback);
  writeFileSync(path.join(out, 'extras-summary.json'), `${JSON.stringify({
    generated_at: now, source_file: path.basename(opts.source), tag: SOURCE_TAG, counts: result.counts, labels: result.labels,
    files: sql.files.map((f) => ({ name: f.name, words: f.words })),
  }, null, 2)}\n`);

  console.log(`extras plan written to ${out}`);
  for (const [k, v] of Object.entries(result.counts)) console.log(`  ${k.padEnd(36)} ${v}`);
  console.log(`  files: ${sql.files.map((f) => `${f.name} (${f.words} words)`).join(', ') || 'none'}`);
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const opts = { _: [] };
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) { if (argv[i].startsWith('--')) opts[argv[i].slice(2)] = argv[++i]; else opts._.push(argv[i]); }
  try {
    if (opts._[0] === 'plan-extras') planExtras(opts);
    else { console.error('usage: node scripts/import-mara-extras.mjs plan-extras --source <mara.sqlite> --pairs <pairs.json> [--out <dir>]'); process.exitCode = 2; }
  } catch (err) {
    console.error(`error: ${err.message}`);
    process.exitCode = 1;
  }
}

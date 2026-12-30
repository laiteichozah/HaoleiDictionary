#!/usr/bin/env node
// Imports community-contributed English–Mara dictionary entries from a supplied authorized SQLite source.
// Preserves existing entries, source attribution, and editorial review; see DATA-PROVENANCE.md for the original third-party source context.
//
//   node scripts/import-mara-words.mjs pull-pairs --out pairs.json
//       READ-ONLY. Lists concept id, English headword/status and the Mara sibling (if any) from
//       an authorized offline export (remote pull disabled). No admin, feedback or install data.
//
//   node scripts/import-mara-words.mjs plan --source mara.sqlite --pairs pairs.json [--out dir]
//                                           [--max-alternatives 3] [--now ISO]
//       Offline. Reads the source file read-only and writes, into --out (default
//       migrations/data/mara-import, which is git-ignored):
//         import-001.sql ...   guarded INSERTs (idempotent), a few thousand rows per file
//         rollback.sql         removes exactly the untouched imported rows
//         review.csv           every planned row, with quality flags, for the editors
//         skipped.csv          words that were NOT changed and why (existing Mara, public, ...)
//         not-in-database.csv  source words with Mara text that are not in the database (not added)
//         summary.json
//
// What it does, and does not do:
//   - Only English words that already exist in the database get a Mara word. Nothing is added to `concepts`.
//   - A Mara word is added only when the English entry is NOT public (status <> 'approved') and has NO
//     Mara entry. Existing Mara words are never overwritten; the source suggestion goes to skipped.csv.
//   - New Mara entries are status 'pending'. Public visibility is decided by the ENGLISH entry's
//     status, which is never touched, so nothing becomes public until an editor approves the word.
//   - Mara text is composed to NFC; accents are never folded.
//   - Every INSERT re-checks (inside the same statement) that the English headword is unchanged, still
//     not approved and still has no Mara sibling, so a stale plan cannot overwrite newer edits.
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const SOURCE_TAG = 'import:eng-mara-app-1.0.5';
export const MAX_HEADWORD = 120;          // the API refuses longer Mara words (src/openapi.mjs)
const STATEMENT_BYTES = 60_000;           // D1 limits a statement to 100 KB; stay well under
const WORKER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_OUT = path.join(WORKER_DIR, 'migrations', 'data', 'mara-import');

// ── text ────────────────────────────────────────────────────────────────────
export const nfc = (s) => String(s ?? '').normalize('NFC');
export const squeeze = (s) => s.replace(/\s+/g, ' ').trim();
/** Key for matching English headwords: NFC, whitespace, case. Accents are NEVER folded. */
export const matchKey = (s) => squeeze(nfc(s)).toLowerCase();
/**
 * A source headword the way the database spells it: NFC, single spaces and a STRAIGHT apostrophe. The source app writes
 * don’t / o’clock with a typographic apostrophe, the database (and anyone typing a search) uses '.
 */
export const normalizeHeadword = (s) => squeeze(nfc(s)).replace(/[‘’ʼ]/g, "'");

const ENTITY = /&(#x[0-9a-f]+|#\d+|lt|gt|quot|apos|amp);/gi;
export function decodeXml(s) {
  return s.replace(ENTITY, (_, e) => {
    const k = e.toLowerCase();
    if (k === 'lt') return '<'; if (k === 'gt') return '>'; if (k === 'quot') return '"';
    if (k === 'apos') return "'"; if (k === 'amp') return '&';
    const code = k[1] === 'x' ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10);
    return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
  });
}

// ── the source XML ──────────────────────────────────────────────────────────
// <e><l><f l="0"><t>headword</t></f></l><s><h value="n"/><g l="0">English</g><g l="3">Mara</g>
//      <g l="2">Burmese</g><x>example <a>translation</a></x></s>...</e>
// l=3 is Mara. Only <g> elements that are direct glosses of a sense count; examples are skipped.
const SENSE = /<s(?:\s[^>]*)?>([\s\S]*?)<\/s>/g;
const EXAMPLE = /<x(?:\s[^>]*)?>[\s\S]*?<\/x>/g;
const MARA_GLOSS = /<g\s+[^>]*\bl="3"[^>]*>([\s\S]*?)<\/g>/g;

export function extractSenses(xml) {
  const senses = [];
  for (const m of String(xml).matchAll(SENSE)) {
    const body = m[1].replace(EXAMPLE, '');
    const mara = [];
    for (const g of body.matchAll(MARA_GLOSS)) {
      const text = decodeXml(g[1].replace(/<[^>]*>/g, ''));
      if (text.trim()) mara.push(text);
    }
    senses.push({ mara });
  }
  return senses;
}

export const parseEntry = (row) => ({ id: row.id, name: normalizeHeadword(row.name), homonym: row.homonym_index, type: row.type, senses: extractSenses(row.xml) });

const MYANMAR = /[က-႟ꧠ-꧿ꩠ-ꩿ]/;
const NOTE_ONLY = /^\([^()]*\)$/;

/** One source gloss string -> clean alternatives (the source separates synonyms with ";"). */
export function cleanGloss(raw) {
  const text = nfc(raw).replace(/[  -   　]/g, ' ').replace(/[​-‍⁠﻿]/g, '');
  const alternatives = [];
  const dropped = [];
  for (const part of text.split(';')) {
    const a = squeeze(part);
    if (!a) continue;
    if (MYANMAR.test(a)) { dropped.push({ text: a, reason: 'myanmar_script' }); continue; }
    if (NOTE_ONLY.test(a)) { dropped.push({ text: a, reason: 'note_only' }); continue; }
    if (!alternatives.includes(a)) alternatives.push(a);
  }
  return { alternatives, dropped };
}

const senseAlternatives = (sense) => {
  const out = [];
  for (const raw of sense.mara) for (const a of cleanGloss(raw).alternatives) if (!out.includes(a)) out.push(a);
  return out;
};

/**
 * Chooses the Mara word for ONE English headword from the source entries that carry that name.
 * Policy: the first sense (of the first homonym) that has Mara text; its first `maxAlternatives`
 * alternatives, joined with ", " (the style already used in the database), within 120 characters.
 * One sense's glosses are synonyms of one meaning, so homonyms and senses are not mixed.
 * @returns {{text,alternatives,available,flags,sourceEntryId}|{skip:'no_mara_gloss'|'too_long'}}
 */
export function pickMaraWord(entries, { maxAlternatives = 3 } = {}) {
  const ordered = [...entries].sort((a, b) => (a.homonym - b.homonym) || (a.id - b.id));
  const bearing = ordered
    .map((entry) => ({ entry, senses: entry.senses.map(senseAlternatives).filter((alts) => alts.length) }))
    .filter((e) => e.senses.length);
  if (!bearing.length) return { skip: 'no_mara_gloss' };

  const { entry, senses } = bearing[0];
  const available = senses[0];
  let take = available.slice(0, Math.max(1, maxAlternatives));
  while (take.length > 1 && take.join(', ').length > MAX_HEADWORD) take.pop();
  const text = take.join(', ');
  if (text.length > MAX_HEADWORD) return { skip: 'too_long' };

  const flags = new Set();
  if (bearing.length > 1) flags.add('homonyms');
  if (senses.length > 1) flags.add('more_senses');
  if (take.length < available.length) flags.add('more_alternatives');
  if (text.split(' ').length >= 5 || take[0].length > 40) flags.add('descriptive');
  if ((text.match(/\(/g) || []).length !== (text.match(/\)/g) || []).length) flags.add('unbalanced_parens');
  if (/\d/.test(text)) flags.add('digits');
  return { text, alternatives: take, available, flags: [...flags].sort(), sourceEntryId: entry.id };
}

// ── planning ────────────────────────────────────────────────────────────────
const isMaraPresent = (p) => p.mr_id != null || Boolean(p.mr && String(p.mr).trim());
const codepointCompare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * @param {{source: object[], pairs: object[], maxAlternatives?: number}} input
 *   source = parseEntry() results; pairs = rows from PAIRS_SQL (one per English entry).
 */
export function buildPlan({ source, pairs, maxAlternatives = 3 }) {
  const exact = new Map();       // exact (NFC, spaces) name -> entries
  const folded = new Map();      // case-folded name -> entries
  for (const e of source) {
    const n = squeeze(nfc(e.name));
    if (!exact.has(n)) exact.set(n, []);
    exact.get(n).push(e);
    const k = matchKey(e.name);
    if (!folded.has(k)) folded.set(k, []);
    folded.get(k).push(e);
  }
  const counts = { total: 0, planned: 0, has_mara: 0, english_approved: 0, case_only_match: 0, no_mara_gloss: 0, too_long: 0, not_in_source: 0 };
  const rows = [];
  const skipped = [];
  const seenExact = new Set();
  const seenFolded = new Set();

  for (const p of [...pairs].sort((a, b) => a.cid - b.cid)) {
    counts.total++;
    const name = squeeze(nfc(p.en));
    seenExact.add(name);
    seenFolded.add(matchKey(p.en));
    const hits = exact.get(name);
    const pick = hits ? pickMaraWord(hits, { maxAlternatives }) : null;
    const base = { cid: p.cid, en: p.en };
    const suggestion = pick && !pick.skip ? { suggestion: pick.text, flags: pick.flags } : {};

    if (isMaraPresent(p)) { counts.has_mara++; skipped.push({ ...base, reason: 'has_mara', existing: p.mr ?? '', ...suggestion }); continue; }
    if (p.en_status === 'approved') { counts.english_approved++; skipped.push({ ...base, reason: 'english_approved', ...suggestion }); continue; }
    if (!hits) {
      const twins = (folded.get(matchKey(p.en)) || []).filter((e) => !pickMaraWord([e], { maxAlternatives }).skip);
      if (twins.length) {
        counts.case_only_match++;
        const t = pickMaraWord(twins, { maxAlternatives });
        skipped.push({ ...base, reason: 'case_only_match', sourceName: twins[0].name, suggestion: t.text, flags: t.flags });
      } else counts.not_in_source++;
      continue;
    }
    if (pick.skip) { counts[pick.skip]++; skipped.push({ ...base, reason: pick.skip }); continue; }
    counts.planned++;
    rows.push({ cid: p.cid, en: p.en, mara: pick.text, flags: pick.flags, alternatives: pick.alternatives, available: pick.available, sourceEntryId: pick.sourceEntryId });
  }

  const notInDatabase = [];
  for (const [name, entries] of exact) {
    if (seenExact.has(name) || seenFolded.has(matchKey(name))) continue;
    const pick = pickMaraWord(entries, { maxAlternatives });
    if (!pick.skip) notInDatabase.push({ name, mara: pick.text, flags: pick.flags, sourceEntryId: pick.sourceEntryId });
  }
  notInDatabase.sort((a, b) => codepointCompare(a.name, b.name));
  return { rows, skipped, notInDatabase, counts };
}

// ── SQL ─────────────────────────────────────────────────────────────────────
const q = (s) => `'${String(s).replace(/'/g, "''")}'`;

function uuidFor(cid) {
  const h = createHash('sha1').update(`${SOURCE_TAG}:${cid}`).digest();
  h[6] = (h[6] & 0x0f) | 0x50;
  h[8] = (h[8] & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString('hex');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`;
}

function insertStatement(rows, now) {
  const values = rows.map((r) => `  (${Number(r.cid)}, ${q(r.en)}, ${q(r.mara)}, ${q(uuidFor(r.cid))})`).join(',\n');
  return `WITH v(cid, en, hw, uuid) AS (VALUES
${values}
)
INSERT INTO entries (uuid, headword, language_id, status, version, updated_by, updated_at, created_at, concept_id)
SELECT v.uuid, v.hw, 2, 'pending', 1, ${q(SOURCE_TAG)}, ${q(now)}, ${q(now)}, v.cid
FROM v
WHERE EXISTS (SELECT 1 FROM entries en WHERE en.concept_id = v.cid AND en.language_id = 1 AND en.headword = v.en AND en.status <> 'approved')
  AND NOT EXISTS (SELECT 1 FROM entries mr WHERE mr.concept_id = v.cid AND mr.language_id = 2);`;
}

// `imported_total` is counted when the statement runs (not when the file was generated), so applying a
// file a second time visibly adds nothing: the total does not move.
const auditStatement = (action, payload, now, { withTotal = false } = {}) => {
  const json = Object.entries(payload).map(([k, v]) => `${q(k)}, ${typeof v === 'number' ? v : q(v)}`);
  if (withTotal) json.push(`'imported_total', (SELECT COUNT(*) FROM entries WHERE language_id = 2 AND updated_by = ${q(SOURCE_TAG)})`);
  return `INSERT INTO audit_logs (action, table_name, record_id, performed_by, old_value, new_value, created_at)
VALUES (${q(action)}, 'entries', NULL, ${q(SOURCE_TAG)}, NULL, json_object(${json.join(', ')}), ${q(now)});`;
};

/**
 * @returns {{files: {name, rows, sql}[], rollback: string}}
 */
export function renderSql(rows, { now = new Date().toISOString(), chunkRows = 250, rowsPerFile = 2000 } = {}) {
  const files = [];
  for (let start = 0; start < rows.length; start += rowsPerFile) {
    const part = rows.slice(start, start + rowsPerFile);
    const name = `import-${String(files.length + 1).padStart(3, '0')}.sql`;
    const statements = [];
    let batch = [];
    let bytes = 0;
    const flush = () => { if (batch.length) statements.push(insertStatement(batch, now)); batch = []; bytes = 0; };
    for (const r of part) {
      const size = Buffer.byteLength(r.en) + Buffer.byteLength(r.mara) + 80;
      if (batch.length && (batch.length >= chunkRows || bytes + size > STATEMENT_BYTES)) flush();
      batch.push(r);
      bytes += size;
    }
    flush();
    statements.push(auditStatement('import_mara_words', { file: name, rows: part.length, first_concept_id: part[0].cid, last_concept_id: part[part.length - 1].cid, source: SOURCE_TAG }, now, { withTotal: true }));
    const header = `-- ${name}: ${part.length} Mara words for existing English words (status 'pending'; nothing becomes public).\n`
      + `-- Generated by scripts/import-mara-words.mjs. Safe to run twice: every INSERT is guarded.\n`;
    files.push({ name, rows: part.length, sql: `${header}\n${statements.join('\n\n')}\n` });
  }
  const rollback = `-- Removes the Mara words added by import-*.sql that nobody has touched since:\n`
    + `-- still status 'pending', version 1 and updated_by ${SOURCE_TAG}. Edited or approved words stay.\n`
    + `DELETE FROM entries\n WHERE language_id = 2 AND updated_by = ${q(SOURCE_TAG)} AND status = 'pending' AND version = 1;\n\n`
    + `${auditStatement('rollback_import_mara_words', { source: SOURCE_TAG }, now)}\n`;
  return { files, rollback };
}

// ── files in, files out ─────────────────────────────────────────────────────
export function readSourceEntries(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare('SELECT id, name, homonym_index, type, xml FROM entries ORDER BY name, homonym_index, id').all()
      .map((r) => ({ ...r }));
  } finally { db.close(); }
}

/** The only query that touches production. One SELECT, keyset-paged, no admin/feedback/install tables. */
export const PAIRS_SQL = (afterCid, limit) =>
  `SELECT c.id AS cid, en.id AS en_id, en.headword AS en, en.status AS en_status, en.version AS en_version, `
  + `en.updated_at AS en_updated, mr.id AS mr_id, mr.headword AS mr, mr.status AS mr_status, mr.updated_at AS mr_updated, `
  + `CASE WHEN mr.updated_by = '${SOURCE_TAG}' THEN 1 ELSE 0 END AS mr_imported `
  + `FROM concepts c JOIN entries en INDEXED BY idx_entries_concept_id ON en.concept_id = c.id AND en.language_id = 1 `
  + `LEFT JOIN entries mr INDEXED BY idx_entries_concept_id ON mr.concept_id = c.id AND mr.language_id = 2 `
  + `WHERE c.id > ${Number(afterCid)} ORDER BY c.id LIMIT ${Number(limit)}`;

export function csvCell(v) {
  let s = v == null ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;                          // a spreadsheet must not run it as a formula
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
const csv = (header, lines) => `﻿${header.join(',')}\n${lines.map((l) => l.map(csvCell).join(',')).join('\n')}${lines.length ? '\n' : ''}`;

function pullPairs() {
  throw new Error('Remote operations are disabled in the private source review; supply an authorized offline input.');
}

const PROTECTED = ['src', 'test', 'scripts'].map((d) => path.join(WORKER_DIR, d))
  .concat(['dictionary', 'dashboard', 'functions'].map((d) => path.join(WORKER_DIR, '..', d)).map((p) => path.resolve(p)));
const inside = (child, parent) => { const r = path.relative(parent, child); return r === '' || (!r.startsWith('..') && !path.isAbsolute(r)); };
/** Generated data must never land in source or deployed folders. */
export const isProtectedOutput = (out) => PROTECTED.some((p) => inside(path.resolve(out), p));
export { DEFAULT_OUT };

function plan(opts) {
  const source = opts.source, pairsFile = opts.pairs;
  if (!source || !existsSync(source)) throw new Error(`--source file not found: ${source}`);
  if (!pairsFile || !existsSync(pairsFile)) throw new Error(`--pairs file not found: ${pairsFile}`);
  const out = path.resolve(opts.out || DEFAULT_OUT);
  if (isProtectedOutput(out)) throw new Error(`refusing to write generated data inside ${out} (source or deployed folders)`);
  const maxAlternatives = Number(opts['max-alternatives'] ?? 3);
  if (!Number.isInteger(maxAlternatives) || maxAlternatives < 1 || maxAlternatives > 10) throw new Error('--max-alternatives must be 1..10');
  const now = opts.now || new Date().toISOString();

  const sourceRows = readSourceEntries(source).map(parseEntry);
  const pairs = JSON.parse(readFileSync(pairsFile, 'utf8'));
  const result = buildPlan({ source: sourceRows, pairs, maxAlternatives });
  const sql = renderSql(result.rows, { now });

  mkdirSync(out, { recursive: true });
  for (const f of sql.files) writeFileSync(path.join(out, f.name), f.sql);
  writeFileSync(path.join(out, 'rollback.sql'), sql.rollback);
  writeFileSync(path.join(out, 'review.csv'), csv(
    ['concept_id', 'english', 'mara_proposed', 'other_alternatives_in_source', 'flags', 'source_entry_id'],
    result.rows.map((r) => [r.cid, r.en, r.mara, r.available.filter((a) => !r.alternatives.includes(a)).join(' | '), r.flags.join(' '), r.sourceEntryId])));
  writeFileSync(path.join(out, 'skipped.csv'), csv(
    ['concept_id', 'english', 'reason', 'existing_mara', 'source_suggestion', 'flags'],
    result.skipped.filter((s) => s.reason !== 'no_mara_gloss').map((s) => [s.cid, s.en, s.reason, s.existing ?? '', s.suggestion ?? '', (s.flags || []).join(' ')])));
  writeFileSync(path.join(out, 'not-in-database.csv'), csv(
    ['english', 'mara_proposed', 'flags', 'source_entry_id'],
    result.notInDatabase.map((n) => [n.name, n.mara, n.flags.join(' '), n.sourceEntryId])));

  const flagCounts = {};
  for (const r of result.rows) for (const f of r.flags) flagCounts[f] = (flagCounts[f] || 0) + 1;
  const summary = {
    generated_at: now, source_file: path.basename(source), tag: SOURCE_TAG, max_alternatives: maxAlternatives,
    counts: result.counts, not_in_database: result.notInDatabase.length, flag_counts: flagCounts,
    files: sql.files.map((f) => ({ name: f.name, rows: f.rows })),
  };
  writeFileSync(path.join(out, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`);

  console.log(`plan written to ${out}`);
  for (const [k, v] of Object.entries(result.counts)) console.log(`  ${k.padEnd(18)} ${v}`);
  console.log(`  ${'not_in_database'.padEnd(18)} ${result.notInDatabase.length}  (source words with Mara text that are not in the database; not added)`);
  console.log(`  files: ${sql.files.map((f) => `${f.name} (${f.rows})`).join(', ') || 'none'}`);
}

function parseArgs(argv) {
  const opts = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) opts[argv[i].slice(2)] = argv[++i];
    else opts._.push(argv[i]);
  }
  return opts;
}

const USAGE = `usage:
  node scripts/import-mara-words.mjs pull-pairs --out <pairs.json>
  node scripts/import-mara-words.mjs plan --source <mara.sqlite> --pairs <pairs.json> [--out <dir>] [--max-alternatives 3]`;

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const opts = parseArgs(process.argv.slice(2));
  try {
    const cmd = opts._[0];
    if (cmd === 'pull-pairs' && opts.out) pullPairs(opts.out);
    else if (cmd === 'plan') plan(opts);
    else { console.error(USAGE); process.exitCode = 2; }
  } catch (err) {
    console.error(`error: ${err.message}`);
    process.exitCode = 1;
  }
}

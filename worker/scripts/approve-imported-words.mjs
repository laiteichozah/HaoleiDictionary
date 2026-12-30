#!/usr/bin/env node
// Third step of the Mara import: publish the imported words.
//
//   node scripts/approve-imported-words.mjs plan-approve --pairs pairs.json [--out dir] [--words-per-file 1000] [--now ISO]
//
// `pairs.json` comes from `import-mara-words.mjs pull-pairs` (its `mr_imported` column marks the words that still
// carry the imported Mara word). For every such word whose English entry is still `pending`, this approves BOTH entries
// of the concept, which is exactly what the dashboard's approve does (updateConceptStatus in src/worker.js):
//   status = 'approved', updated_by / approved_by = <who>, updated_at / approved_at = <when>.
// `updated_at` matters: the Android app's sync feed (GET /api/updates) finds changes through it.
//
// The approver is the tag 'bulk-approve:eng-mara-app-1.0.5', not a person's email: it is an honest record that a script
// published these words on the maintainer's instruction, and it lets the rollback find exactly these rows. A word an editor
// changes afterwards gets that editor's email in updated_by, which makes the rollback leave it alone.
//
// Every statement re-checks, by primary key, that the English headword is unchanged and still pending and that the Mara entry
// is still the untouched import, so a stale plan cannot publish something an editor changed. The English half runs first, the
// Mara half only for concepts whose English entry carries this step's stamp, so an interrupted file is simply run again.
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { SOURCE_TAG, isProtectedOutput, DEFAULT_OUT } from './import-mara-words.mjs';

export const APPROVE_TAG = 'bulk-approve:eng-mara-app-1.0.5';
const STATEMENT_BYTES = 60_000;

export function buildApproval({ pairs }) {
  const words = [];
  const counts = { total: 0, words_in_scope: 0 };
  for (const p of [...pairs].sort((a, b) => a.cid - b.cid)) {
    counts.total++;
    if (p.mr_imported && p.en_status === 'pending' && p.mr_status === 'pending' && p.en_id && p.mr_id) {
      words.push({ cid: p.cid, eid: p.en_id, mid: p.mr_id, en: p.en });
      counts.words_in_scope++;
    }
  }
  return { words, counts };
}

const q = (v) => (v === null || v === undefined ? 'NULL' : typeof v === 'number' ? String(v) : `'${String(v).replace(/'/g, "''")}'`);
const tuple = (w) => `(${q(w.cid)}, ${q(w.eid)}, ${q(w.mid)}, ${q(w.en)})`;

function chunk(words, chunkRows) {
  const out = [];
  let cur = [];
  let bytes = 0;
  for (const w of words) {
    const size = Buffer.byteLength(w.en) + 40;
    if (cur.length && (cur.length >= chunkRows || bytes + size > STATEMENT_BYTES)) { out.push(cur); cur = []; bytes = 0; }
    cur.push(w);
    bytes += size;
  }
  if (cur.length) out.push(cur);
  return out;
}

const audit = (action, payload, now, withTotal) => {
  const json = Object.entries(payload).map(([k, v]) => `${q(k)}, ${q(v)}`);
  if (withTotal) json.push(`'approved_total', (SELECT COUNT(*) FROM entries WHERE language_id = 1 AND status = 'approved' AND approved_by = ${q(APPROVE_TAG)})`);
  return `INSERT INTO audit_logs (action, table_name, record_id, performed_by, old_value, new_value, created_at)
VALUES (${q(action)}, 'entries', NULL, ${q(APPROVE_TAG)}, NULL, json_object(${json.join(', ')}), ${q(now)});`;
};

export function renderApprovalSql(words, { now = new Date().toISOString(), wordsPerFile = 1000, chunkRows = 250 } = {}) {
  const STAMP = `status = 'approved', updated_by = ${q(APPROVE_TAG)}, updated_at = ${q(now)}, approved_by = ${q(APPROVE_TAG)}, approved_at = ${q(now)}`;
  const MARA_UNTOUCHED = `EXISTS (SELECT 1 FROM entries mr WHERE mr.id = v.mid AND mr.concept_id = v.cid AND mr.language_id = 2 AND mr.updated_by = ${q(SOURCE_TAG)} AND mr.status = 'pending')`;
  const files = [];
  for (let start = 0; start < words.length; start += wordsPerFile) {
    const part = words.slice(start, start + wordsPerFile);
    const name = `approve-${String(files.length + 1).padStart(3, '0')}.sql`;
    const stmts = [];
    const undo = [];
    for (const rows of chunk(part, chunkRows)) {
      const cte = `WITH v(cid, eid, mid, en) AS (VALUES\n  ${rows.map(tuple).join(',\n  ')}\n)`;
      stmts.push(`${cte}
UPDATE entries SET ${STAMP}
WHERE id IN (
  SELECT v.eid FROM v
  WHERE EXISTS (SELECT 1 FROM entries en WHERE en.id = v.eid AND en.concept_id = v.cid AND en.language_id = 1 AND en.headword = v.en AND en.status = 'pending')
    AND ${MARA_UNTOUCHED}
);`);
      stmts.push(`${cte}
UPDATE entries SET ${STAMP}
WHERE id IN (
  SELECT v.mid FROM v
  WHERE ${MARA_UNTOUCHED}
    AND EXISTS (SELECT 1 FROM entries en WHERE en.id = v.eid AND en.concept_id = v.cid AND en.status = 'approved' AND en.approved_by = ${q(APPROVE_TAG)} AND en.updated_by = ${q(APPROVE_TAG)})
);`);
      const ids = rows.flatMap((w) => [w.eid, w.mid]).join(', ');
      undo.push(`UPDATE entries SET status = 'pending', approved_by = NULL, approved_at = NULL, updated_by = CASE WHEN language_id = 2 THEN ${q(SOURCE_TAG)} ELSE NULL END, updated_at = ${q(now)}
WHERE id IN (${ids}) AND updated_by = ${q(APPROVE_TAG)} AND status = 'approved';`);
    }
    stmts.push(audit('bulk_approve_imported_words', { file: name, words: part.length, first_concept_id: part[0].cid, last_concept_id: part[part.length - 1].cid }, now, true));
    undo.push(audit('rollback_bulk_approve_imported_words', { file: name, words: part.length }, now, false));
    const header = `-- ${name}: approves ${part.length} imported words (both entries of each concept), like the dashboard's approve does.\n`
      + `-- Generated by scripts/approve-imported-words.mjs. Safe to run twice: every UPDATE is guarded.\n`;
    const rbHeader = `-- Un-approves what ${name} approved (only rows still stamped ${APPROVE_TAG}; edited words keep their editor).\n`;
    files.push({ name, words: part.length, sql: `${header}\n${stmts.join('\n\n')}\n`, rollbackName: name.replace('.sql', '.rollback.sql'), rollback: `${rbHeader}\n${undo.join('\n\n')}\n` });
  }
  return { files, rollback: files.map((f) => f.rollback).join('\n') };
}

function planApprove(opts) {
  if (!opts.pairs || !existsSync(opts.pairs)) throw new Error(`--pairs file not found: ${opts.pairs}`);
  const out = path.resolve(opts.out || DEFAULT_OUT);
  if (isProtectedOutput(out)) throw new Error(`refusing to write generated data inside ${out} (source or deployed folders)`);
  const now = opts.now || new Date().toISOString();
  const wordsPerFile = Number(opts['words-per-file'] ?? 1000);
  if (!Number.isInteger(wordsPerFile) || wordsPerFile < 1 || wordsPerFile > 5000) throw new Error('--words-per-file must be 1..5000');

  const plan = buildApproval({ pairs: JSON.parse(readFileSync(opts.pairs, 'utf8')) });
  const sql = renderApprovalSql(plan.words, { now, wordsPerFile });
  mkdirSync(out, { recursive: true });
  for (const f of sql.files) { writeFileSync(path.join(out, f.name), f.sql); writeFileSync(path.join(out, f.rollbackName), f.rollback); }
  writeFileSync(path.join(out, 'approve-summary.json'), `${JSON.stringify({ generated_at: now, approver: APPROVE_TAG, counts: plan.counts, files: sql.files.map((f) => ({ name: f.name, words: f.words })) }, null, 2)}\n`);
  console.log(`approval plan written to ${out}`);
  for (const [k, v] of Object.entries(plan.counts)) console.log(`  ${k.padEnd(16)} ${v}`);
  console.log(`  files: ${sql.files.length} (${wordsPerFile} words each at most), each with its own .rollback.sql`);
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const opts = { _: [] };
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) { if (argv[i].startsWith('--')) opts[argv[i].slice(2)] = argv[++i]; else opts._.push(argv[i]); }
  try {
    if (opts._[0] === 'plan-approve') planApprove(opts);
    else { console.error('usage: node scripts/approve-imported-words.mjs plan-approve --pairs <pairs.json> [--out <dir>] [--words-per-file 1000]'); process.exitCode = 2; }
  } catch (err) {
    console.error(`error: ${err.message}`);
    process.exitCode = 1;
  }
}

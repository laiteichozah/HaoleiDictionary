// F3 "Help translate" (issue #9; design: docs/F3-help-translate-design.md; tables: migration 021).
//
// App users are shown English words nobody has translated yet and type the Mara word. Nothing they send is ever published: when two
// different installs type the same first word, the proposal waits for an editor, who accepts (a PENDING Mara entry), rejects or holds.
// Publishing stays a separate, deliberate step (POST /api/admin/entries/{concept}/approve, entries.publish).
//
//   app      GET  /api/app/translate/tasks?count=1..10       words for this install, each with a signed task token
//            POST /api/app/translate/answers                 { task, action: "answer"|"skip", text?, consent_version } -> 202
//   admin    GET  /api/admin/translate/stats                 translate.review
//            GET  /api/admin/translate/queue?state=&page=&limit=
//            GET  /api/admin/translate/concepts/{id}
//            POST /api/admin/translate/proposals/{id}/accept   { text? }
//            POST /api/admin/translate/proposals/{id}/reject   { reason }
//            POST|DELETE /api/admin/translate/concepts/{id}/hold
//            POST /api/admin/translate/seed                  translate.manage: { after?, limit? } fills the queue, chunk by chunk
//
// Ships OFF: the app endpoints answer 503 feature_disabled until the Worker variable HELP_TRANSLATE_ENABLED is "1" (or "true").
// Privacy is the same as the other app endpoints: the install token and the IP are only ever stored as one-way fingerprints.
// Every count (support, answers, skips) is recomputed from the rows, never incremented, so a retried request cannot count twice.

import { apiError, jsonResponse, rateHeaders, tooMany } from './http.mjs';
import { readInstallId, readJsonObject, validationError, dbFailure, checkWriteLimits, RATE_MESSAGE, sha256Hex } from './app.mjs';
import { limiterKey } from './ratelimit.mjs';
import { screenConcepts } from './wotd-safety.mjs';
import {
  checkMaraText, checkEditorText, flagsFor, signTask, verifyTask,
  CONSENT_VERSION, AGREEMENT_THRESHOLD, SKIP_PARK, DEFAULT_MAX_AGREED_BACKLOG,
} from './translate-rules.mjs';

// The queue's fixed random order: multiplying by K modulo a prime is one-to-one, so every concept gets a distinct rank.
export const RANK_K = 2654435761;
export const RANK_P = 4294967311;
const DEFAULT_TASKS = 5;
const MAX_TASKS = 10;
const QUEUE_STATES = ['open', 'agreed', 'done', 'hold'];
const PROPOSAL_STATES = ['collecting', 'agreed', 'accepted', 'rejected', 'superseded'];
const noStore = { 'Cache-Control': 'no-store' };

export function translateEnabled(env) {
  return /^(1|true)$/i.test(String(env?.HELP_TRANSLATE_ENABLED ?? '').trim());
}

function maxBacklog(env) {
  const n = parseInt(env?.TRANSLATE_MAX_BACKLOG, 10);
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_MAX_AGREED_BACKLOG;
}

const disabled = (headers) => apiError('Help translate is not available right now.', 503, headers, { code: 'feature_disabled' });
const notConfigured = (headers) => apiError('Help translate is not configured on this server.', 503, headers, { code: 'not_configured' });
const parseFlags = (json) => { try { const v = JSON.parse(json || '[]'); return Array.isArray(v) ? v : []; } catch { return []; } };

// ── choosing words ──────────────────────────────────────────────────────────────

// One range scan of the queue index (state, answers, rank). The English word must still be pending and have no Mara word: an
// editor may have published or translated it since it was queued, and then it is simply skipped.
const PICK_SQL = (bucket, cmp) => `
  SELECT q.concept_id AS id FROM translate_queue q
  WHERE q.state = 'open' AND ${bucket} AND q.rank ${cmp} ?1
    AND NOT (q.skips >= ?4 AND q.answers = 0)
    AND q.concept_id NOT IN (SELECT value FROM json_each(?5))
    AND NOT EXISTS (SELECT 1 FROM translate_submissions s WHERE s.concept_id = q.concept_id AND s.install_hash = ?2)
    AND EXISTS (SELECT 1 FROM entries en WHERE en.concept_id = q.concept_id AND en.language_id = 1 AND en.status = 'pending')
    AND NOT EXISTS (SELECT 1 FROM entries mr WHERE mr.concept_id = q.concept_id AND mr.language_id = 2)
  ORDER BY q.rank LIMIT ?3`;

/**
 * Up to `count` concepts for this install: words that already have an answer first (a second answer is what makes them reviewable),
 * then fresh ones; each group scanned from a point that depends on the install and the day, wrapping round, so different installs
 * work on different words. Words the Word-of-the-Day lists reject are parked ('hold') for the editors and replaced.
 */
async function pickConcepts(db, installHash, count) {
  const day = new Date().toISOString().slice(0, 10);
  const start = parseInt((await sha256Hex(`${installHash}|${day}`)).slice(0, 12), 16) % RANK_P;
  const chosen = [];
  const seen = [];
  for (let round = 0; round < 3 && chosen.length < count; round++) {
    const batch = [];
    for (const bucket of ['q.answers >= 1', 'q.answers = 0']) {
      for (const cmp of ['>', '<=']) {
        if (batch.length >= count - chosen.length) break;
        const { results } = await db.prepare(PICK_SQL(bucket, cmp))
          .bind(start, installHash, count - chosen.length - batch.length, SKIP_PARK, JSON.stringify([...seen, ...batch])).all();
        batch.push(...results.map((r) => r.id));
      }
    }
    if (!batch.length) break;
    seen.push(...batch);
    const verdicts = await screenConcepts(db, batch);
    const unsuitable = batch.filter((id) => verdicts.get(id));
    if (unsuitable.length) {
      await db.prepare(`UPDATE translate_queue SET state = 'hold', updated_at = datetime('now')
        WHERE state = 'open' AND concept_id IN (SELECT value FROM json_each(?1))`).bind(JSON.stringify(unsuitable)).run();
    }
    chosen.push(...batch.filter((id) => !verdicts.get(id)));
  }
  return chosen.slice(0, count);
}

/** headword, first sense (part of speech, definition) and its first example, per concept. */
async function taskDetails(db, ids) {
  const { results } = await db.prepare(`
    SELECT en.concept_id AS id, en.headword, m.part_of_speech, m.definition,
      (SELECT x.sentence FROM examples x WHERE x.meaning_id = m.id ORDER BY x.display_order, x.id LIMIT 1) AS example
    FROM entries en
    LEFT JOIN meanings m ON m.id = (SELECT mm.id FROM meanings mm WHERE mm.entry_id = en.id ORDER BY mm.display_order, mm.id LIMIT 1)
    WHERE en.language_id = 1 AND en.concept_id IN (SELECT value FROM json_each(?1))`).bind(JSON.stringify(ids)).all();
  return new Map(results.map((r) => [r.id, r]));
}

// ── GET /api/app/translate/tasks ────────────────────────────────────────────────
export async function handleTranslateTasks(request, url, env, headers) {
  if (!translateEnabled(env)) return disabled(headers);
  const inst = readInstallId(request, headers);
  if (inst.response) return inst.response;

  let count = DEFAULT_TASKS;
  const raw = url.searchParams.get('count');
  if (raw !== null) {
    if (!/^\d{1,3}$/.test(raw) || Number(raw) < 1 || Number(raw) > MAX_TASKS) return validationError({ count: `must be a whole number from 1 to ${MAX_TASKS}` }, headers);
    count = Number(raw);
  }

  const limits = await checkWriteLimits(env, request, 'translateRead', inst.token);
  if (limits.blocked) return tooMany(RATE_MESSAGE, limits.blocked, headers, { code: 'rate_limited' });
  const out = (body) => jsonResponse(body, 200, { ...headers, ...noStore, ...rateHeaders(limits.rl) });

  try {
    const db = env.DB;
    const installHash = await sha256Hex(inst.token);
    const backlog = await db.prepare("SELECT COUNT(*) AS n FROM translate_proposals WHERE state = 'agreed'").first();
    if ((backlog?.n || 0) >= maxBacklog(env)) return out({ tasks: [], reason: 'review_backlog' });

    const ids = await pickConcepts(db, installHash, count);
    if (!ids.length) return out({ tasks: [], reason: 'none_left' });
    const details = await taskDetails(db, ids);
    const tasks = [];
    for (const id of ids) {
      const d = details.get(id);
      if (!d) continue;
      const task = await signTask(env, id, installHash);
      if (!task) return notConfigured(headers);
      tasks.push({ task, headword: d.headword, part_of_speech: d.part_of_speech ?? null, definition: d.definition ?? null, example: d.example ?? null });
    }
    return tasks.length ? out({ tasks }) : out({ tasks: [], reason: 'none_left' });
  } catch (err) {
    return dbFailure(err, headers);
  }
}

// ── POST /api/app/translate/answers ─────────────────────────────────────────────
export async function handleTranslateAnswer(request, env, headers) {
  if (!translateEnabled(env)) return disabled(headers);
  const inst = readInstallId(request, headers);
  if (inst.response) return inst.response;
  const parsed = await readJsonObject(request, headers);
  if (parsed.response) return parsed.response;
  const body = parsed.body;

  const fields = {};
  let details;
  const action = body.action;
  if (action !== 'answer' && action !== 'skip') fields.action = 'must be "answer" or "skip"';
  if (typeof body.task !== 'string' || !body.task) fields.task = 'is required: use the task token from GET /api/app/translate/tasks';
  let checked = null;
  if (action === 'answer') {
    if (body.consent_version !== CONSENT_VERSION) {
      fields.consent_version = (body.consent_version === undefined || body.consent_version === null || body.consent_version === '')
        ? 'is required: show the consent text first'
        : `must be "${CONSENT_VERSION}": show the current consent text`;
    }
    checked = checkMaraText(body.text);
    if (!checked.ok) {
      fields.text = checked.message;
      if (checked.invalid) details = { invalid_characters: checked.invalid };
    }
  }
  if (Object.keys(fields).length) return apiError('Validation failed', 400, headers, { code: 'validation_failed', fields, details });

  const limits = await checkWriteLimits(env, request, 'translate', inst.token);
  if (limits.blocked) return tooMany(RATE_MESSAGE, limits.blocked, headers, { code: 'rate_limited' });
  const withRate = { ...headers, ...noStore, ...rateHeaders(limits.rl) };
  // The same answer whatever happened next, so the app (and a person watching it) cannot learn what others typed.
  const received = () => jsonResponse({ status: 'received' }, 202, withRate);

  const installHash = await sha256Hex(inst.token);
  const conceptId = await verifyTask(env, body.task, installHash);
  if (conceptId === null) return apiError('This word is no longer available. Ask for new words.', 404, withRate, { code: 'unknown_task' });

  try {
    const db = env.DB;
    const word = await db.prepare(`
      SELECT q.state, en.headword FROM translate_queue q
      JOIN entries en ON en.concept_id = q.concept_id AND en.language_id = 1
      WHERE q.concept_id = ?1`).bind(conceptId).first();
    // A word that left the queue since its task was issued (accepted, held), or was never in it: received, and nothing is stored.
    if (!word || (word.state !== 'open' && word.state !== 'agreed')) return received();

    const already = await db.prepare('SELECT 1 AS x FROM translate_submissions WHERE concept_id = ?1 AND install_hash = ?2').bind(conceptId, installHash).first();
    if (already) return apiError('This word was already answered from this device.', 409, withRate, { code: 'already_answered' });

    const ip = request.headers.get('CF-Connecting-IP');
    const ipKey = await limiterKey(env, 'daily', ip ? `translate|${ip}` : null);
    const statements = [];
    if (action === 'answer') {
      statements.push(
        db.prepare('INSERT OR IGNORE INTO translate_proposals (concept_id, text_key, display_text, flags) VALUES (?1, ?2, ?3, ?4)')
          .bind(conceptId, checked.key, checked.text, JSON.stringify(flagsFor(checked, word.headword))),
        db.prepare(`INSERT OR IGNORE INTO translate_submissions (concept_id, install_hash, kind, text, proposal_id, ip_key, consent_version)
          SELECT ?1, ?2, 'answer', ?3, p.id, ?4, ?5 FROM translate_proposals p WHERE p.concept_id = ?1 AND p.text_key = ?6`)
          .bind(conceptId, installHash, checked.text, ipKey, CONSENT_VERSION, checked.key),
        db.prepare(`UPDATE translate_proposals SET support = (SELECT COUNT(*) FROM translate_submissions s WHERE s.proposal_id = translate_proposals.id)
          WHERE concept_id = ?1`).bind(conceptId),
        db.prepare(`UPDATE translate_proposals SET state = 'agreed', agreed_at = datetime('now')
          WHERE concept_id = ?1 AND state = 'collecting' AND support >= ?2`).bind(conceptId, AGREEMENT_THRESHOLD),
      );
    } else {
      statements.push(db.prepare(`INSERT OR IGNORE INTO translate_submissions (concept_id, install_hash, kind, ip_key) VALUES (?1, ?2, 'skip', ?3)`)
        .bind(conceptId, installHash, ipKey));
    }
    statements.push(
      db.prepare(`UPDATE translate_queue SET
          answers = (SELECT COUNT(*) FROM translate_submissions s WHERE s.concept_id = ?1 AND s.kind = 'answer'),
          skips   = (SELECT COUNT(*) FROM translate_submissions s WHERE s.concept_id = ?1 AND s.kind = 'skip'),
          state   = CASE WHEN state = 'open' AND EXISTS (SELECT 1 FROM translate_proposals p WHERE p.concept_id = ?1 AND p.state = 'agreed')
                         THEN 'agreed' ELSE state END,
          updated_at = datetime('now')
        WHERE concept_id = ?1`).bind(conceptId),
      // the network fingerprints are only needed for a day or two (same-network pairs); keep nothing longer
      db.prepare("UPDATE translate_submissions SET ip_key = NULL WHERE ip_key IS NOT NULL AND created_at < datetime('now', '-2 days')"),
    );
    await db.batch(statements);
    return received();
  } catch (err) {
    return dbFailure(err, headers);
  }
}

// ── the dashboard ───────────────────────────────────────────────────────────────

const PROPOSAL_COLUMNS = `
  p.id, p.concept_id, p.display_text AS text, p.text_key AS key, p.support, p.flags, p.state, p.agreed_at,
  EXISTS (SELECT 1 FROM translate_submissions a JOIN translate_submissions b
          ON b.proposal_id = a.proposal_id AND b.id > a.id AND b.ip_key = a.ip_key
          WHERE a.proposal_id = p.id AND a.ip_key IS NOT NULL) AS same_network`;

const proposalOut = (r) => ({ ...r, flags: parseFlags(r.flags), same_network: Boolean(r.same_network) });

async function readOptionalJson(request, headers) {
  const text = await request.text().catch(() => '');
  if (!text.trim()) return { body: {} };
  try {
    const body = JSON.parse(text);
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('not an object');
    return { body };
  } catch {
    return { response: apiError('Invalid JSON body', 400, headers, { code: 'invalid_json' }) };
  }
}

const notFound = (headers) => apiError('Not found', 404, headers, { code: 'not_found' });
const conflict = (message, headers) => apiError(message, 409, headers, { code: 'conflict' });
const denied = (headers) => jsonResponse({ error: 'Permission denied' }, 403, headers);

export async function handleAdminTranslate(request, url, env, { email, can }, headers) {
  const db = env.DB;
  const method = request.method;
  const path = url.pathname;
  const review = can('translate.review');
  try {
    if (path === '/api/admin/translate/stats' && method === 'GET') {
      if (!review) return denied(headers);
      return jsonResponse(await stats(db, env), 200, headers);
    }

    if (path === '/api/admin/translate/queue' && method === 'GET') {
      if (!review) return denied(headers);
      const state = url.searchParams.get('state') || 'agreed';
      const limitRaw = url.searchParams.get('limit') ?? '30';
      const pageRaw = url.searchParams.get('page') ?? '1';
      const fields = {};
      if (!PROPOSAL_STATES.includes(state)) fields.state = `must be one of ${PROPOSAL_STATES.join(', ')}`;
      if (!/^\d{1,3}$/.test(limitRaw) || +limitRaw < 1 || +limitRaw > 100) fields.limit = 'must be a whole number from 1 to 100';
      if (!/^\d{1,6}$/.test(pageRaw) || +pageRaw < 1) fields.page = 'must be a whole number from 1';
      if (Object.keys(fields).length) return validationError(fields, headers);
      const limit = +limitRaw, page = +pageRaw;
      const { results } = await db.prepare(`
        SELECT ${PROPOSAL_COLUMNS}, en.headword AS english_word, m.part_of_speech, m.definition
        FROM translate_proposals p
        JOIN entries en ON en.concept_id = p.concept_id AND en.language_id = 1
        LEFT JOIN meanings m ON m.id = (SELECT mm.id FROM meanings mm WHERE mm.entry_id = en.id ORDER BY mm.display_order, mm.id LIMIT 1)
        WHERE p.state = ?1
        ORDER BY COALESCE(p.agreed_at, p.created_at), p.id
        LIMIT ?2 OFFSET ?3`).bind(state, limit, (page - 1) * limit).all();
      const total = await db.prepare('SELECT COUNT(*) AS n FROM translate_proposals WHERE state = ?1').bind(state).first();
      return jsonResponse({ results: results.map(proposalOut), page, limit, total: total?.n || 0 }, 200, headers);
    }

    const conceptMatch = path.match(/^\/api\/admin\/translate\/concepts\/(\d{1,12})$/);
    if (conceptMatch && method === 'GET') {
      if (!review) return denied(headers);
      return await conceptDetail(db, Number(conceptMatch[1]), headers);
    }

    const acceptMatch = path.match(/^\/api\/admin\/translate\/proposals\/(\d{1,12})\/accept$/);
    if (acceptMatch && method === 'POST') {
      if (!review) return denied(headers);
      const { body, response } = await readOptionalJson(request, headers);
      if (response) return response;
      return await accept(db, Number(acceptMatch[1]), body, email, headers);
    }

    const rejectMatch = path.match(/^\/api\/admin\/translate\/proposals\/(\d{1,12})\/reject$/);
    if (rejectMatch && method === 'POST') {
      if (!review) return denied(headers);
      const { body, response } = await readOptionalJson(request, headers);
      if (response) return response;
      return await reject(db, Number(rejectMatch[1]), body, email, headers);
    }

    const holdMatch = path.match(/^\/api\/admin\/translate\/concepts\/(\d{1,12})\/hold$/);
    if (holdMatch && (method === 'POST' || method === 'DELETE')) {
      if (!review) return denied(headers);
      return await hold(db, Number(holdMatch[1]), method === 'POST', email, headers);
    }

    if (path === '/api/admin/translate/seed' && method === 'POST') {
      if (!can('translate.manage')) return denied(headers);
      const { body, response } = await readOptionalJson(request, headers);
      if (response) return response;
      return await seed(db, body, email, headers);
    }

    return notFound(headers);
  } catch (err) {
    return dbFailure(err, headers);
  }
}

async function stats(db, env) {
  const count = (rows, keys) => Object.fromEntries(keys.map((k) => [k, rows.find((r) => r.state === k)?.n || 0]));
  const { results: q } = await db.prepare('SELECT state, COUNT(*) AS n FROM translate_queue GROUP BY state').all();
  const { results: p } = await db.prepare('SELECT state, COUNT(*) AS n FROM translate_proposals GROUP BY state').all();
  const s = await db.prepare(`SELECT
      COALESCE(SUM(kind = 'answer'), 0) AS answers, COALESCE(SUM(kind = 'skip'), 0) AS skips, COUNT(DISTINCT install_hash) AS installs
    FROM translate_submissions`).first();
  const proposals = count(p, PROPOSAL_STATES);
  const reviewed = proposals.accepted + proposals.rejected;
  return {
    enabled: translateEnabled(env),
    queue: count(q, QUEUE_STATES),
    proposals,
    submissions: { answers: s.answers, skips: s.skips, installs: s.installs },
    backlog: proposals.agreed,
    max_backlog: maxBacklog(env),
    acceptance_rate: reviewed ? proposals.accepted / reviewed : null,
  };
}

async function conceptDetail(db, conceptId, headers) {
  const en = await db.prepare('SELECT id, headword, status FROM entries WHERE concept_id = ?1 AND language_id = 1').bind(conceptId).first();
  if (!en) return notFound(headers);
  const { results: meanings } = await db.prepare('SELECT id, part_of_speech, definition FROM meanings WHERE entry_id = ?1 ORDER BY display_order, id').bind(en.id).all();
  const { results: examples } = meanings.length ? await db.prepare(`
    SELECT meaning_id, sentence FROM examples WHERE meaning_id IN (SELECT value FROM json_each(?1)) ORDER BY display_order, id`)
    .bind(JSON.stringify(meanings.map((m) => m.id))).all() : { results: [] };
  const queue = await db.prepare('SELECT state, answers, skips FROM translate_queue WHERE concept_id = ?1').bind(conceptId).first();
  const { results: proposals } = await db.prepare(`SELECT ${PROPOSAL_COLUMNS} FROM translate_proposals p WHERE p.concept_id = ?1 ORDER BY p.id`).bind(conceptId).all();
  return jsonResponse({
    concept_id: conceptId,
    english: {
      headword: en.headword, status: en.status,
      meanings: meanings.map((m) => ({ part_of_speech: m.part_of_speech, definition: m.definition, examples: examples.filter((x) => x.meaning_id === m.id).map((x) => x.sentence) })),
    },
    queue: queue || null,
    proposals: proposals.map(({ concept_id, ...p }) => proposalOut(p)),
  }, 200, headers);
}

/**
 * One atomic batch. Every statement is guarded by the same preconditions (the word is still in play, the proposal still open, no Mara
 * word exists) and the later ones by the entry the first one created, so a second editor's accept, or one racing a manual edit,
 * changes nothing at all and is answered 409.
 */
async function accept(db, proposalId, body, email, headers) {
  const p = await db.prepare('SELECT * FROM translate_proposals WHERE id = ?1').bind(proposalId).first();
  if (!p) return notFound(headers);
  if (p.state !== 'collecting' && p.state !== 'agreed') return conflict('This proposal was already reviewed.', headers);
  let text = p.display_text;
  if (body.text !== undefined) {
    const checked = checkEditorText(body.text);
    if (!checked.ok) return validationError({ text: checked.message }, headers);
    text = checked.text;
  }
  const uuid = crypto.randomUUID();
  const now = new Date().toISOString();
  const created = 'EXISTS (SELECT 1 FROM entries WHERE uuid = ?1)';
  const results = await db.batch([
    db.prepare(`INSERT INTO entries (uuid, headword, language_id, status, version, updated_by, updated_at, created_at, concept_id)
      SELECT ?1, ?2, 2, 'pending', 1, ?3, ?4, ?4, ?5
      WHERE EXISTS (SELECT 1 FROM translate_queue WHERE concept_id = ?5 AND state IN ('open', 'agreed', 'hold'))
        AND EXISTS (SELECT 1 FROM translate_proposals WHERE id = ?6 AND concept_id = ?5 AND state IN ('collecting', 'agreed'))
        AND NOT EXISTS (SELECT 1 FROM entries WHERE concept_id = ?5 AND language_id = 2)`).bind(uuid, text, email, now, p.concept_id, proposalId),
    db.prepare(`INSERT INTO translations (meaning_id, language_id, translation, is_preferred, notes)
      SELECT m.id, 2, ?2, 1, ?4 FROM meanings m JOIN entries en ON en.id = m.entry_id
      WHERE en.concept_id = ?3 AND en.language_id = 1 AND ${created}
      ORDER BY m.display_order, m.id LIMIT 1`).bind(uuid, text, p.concept_id, `help-translate:${proposalId}`),
    db.prepare(`UPDATE translate_proposals SET state = 'accepted', display_text = ?2, reviewed_by = ?3, reviewed_at = ?4,
        merged_entry_id = (SELECT id FROM entries WHERE uuid = ?1)
      WHERE id = ?5 AND ${created}`).bind(uuid, text, email, now, proposalId),
    db.prepare(`UPDATE translate_proposals SET state = 'superseded', reviewed_by = ?2, reviewed_at = ?3
      WHERE concept_id = ?4 AND id <> ?5 AND state IN ('collecting', 'agreed') AND ${created}`).bind(uuid, email, now, p.concept_id, proposalId),
    db.prepare(`UPDATE translate_queue SET state = 'done', updated_at = datetime('now') WHERE concept_id = ?2 AND ${created}`).bind(uuid, p.concept_id),
    db.prepare(`INSERT INTO audit_logs (action, table_name, record_id, performed_by, old_value, new_value)
      SELECT 'accept_translation', 'translate_proposals', ?2, ?3, ?4, ?5 WHERE ${created}`)
      .bind(uuid, proposalId, email, JSON.stringify({ text: p.display_text, support: p.support, state: p.state }), JSON.stringify({ text, concept_id: p.concept_id, status: 'pending' })),
  ]);
  if (results[0].meta.changes !== 1) {
    return conflict('This word was translated or reviewed meanwhile. Reload it.', headers);
  }
  const entry = await db.prepare('SELECT id FROM entries WHERE uuid = ?1').bind(uuid).first();
  return jsonResponse({ success: true, entry_id: entry.id, concept_id: p.concept_id, status: 'pending', text }, 200, headers);
}

async function reject(db, proposalId, body, email, headers) {
  const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
  if (!reason) return validationError({ reason: 'is required: say why, for the other editors' }, headers);
  if (reason.length > 500) return validationError({ reason: 'at most 500 characters' }, headers);
  const p = await db.prepare('SELECT * FROM translate_proposals WHERE id = ?1').bind(proposalId).first();
  if (!p) return notFound(headers);
  if (p.state !== 'collecting' && p.state !== 'agreed') return conflict('This proposal was already reviewed.', headers);
  const now = new Date().toISOString();
  const results = await db.batch([
    db.prepare(`UPDATE translate_proposals SET state = 'rejected', reviewed_by = ?2, reviewed_at = ?3, review_note = ?4
      WHERE id = ?1 AND state IN ('collecting', 'agreed')`).bind(proposalId, email, now, reason),
    // back into circulation when nothing else for this word is waiting for review
    db.prepare(`UPDATE translate_queue SET state = 'open', updated_at = datetime('now')
      WHERE concept_id = ?1 AND state = 'agreed' AND NOT EXISTS (SELECT 1 FROM translate_proposals WHERE concept_id = ?1 AND state = 'agreed')`).bind(p.concept_id),
    db.prepare(`INSERT INTO audit_logs (action, table_name, record_id, performed_by, old_value, new_value)
      VALUES ('reject_translation', 'translate_proposals', ?1, ?2, ?3, ?4)`)
      .bind(proposalId, email, JSON.stringify({ text: p.display_text, state: p.state }), JSON.stringify({ state: 'rejected', reason })),
  ]);
  if (results[0].meta.changes !== 1) return conflict('This proposal was already reviewed.', headers);
  return jsonResponse({ success: true }, 200, headers);
}

async function hold(db, conceptId, holding, email, headers) {
  const q = await db.prepare('SELECT state FROM translate_queue WHERE concept_id = ?1').bind(conceptId).first();
  if (!q) return notFound(headers);
  if (q.state === 'done') return conflict('This word is already translated.', headers);
  if (!holding && q.state !== 'hold') return conflict('This word is not on hold.', headers);
  const next = holding ? "'hold'"
    : "CASE WHEN EXISTS (SELECT 1 FROM translate_proposals WHERE concept_id = ?1 AND state = 'agreed') THEN 'agreed' ELSE 'open' END";
  await db.batch([
    db.prepare(`UPDATE translate_queue SET state = ${next}, updated_at = datetime('now') WHERE concept_id = ?1`).bind(conceptId),
    db.prepare(`INSERT INTO audit_logs (action, table_name, record_id, performed_by, old_value, new_value)
      VALUES (?1, 'translate_queue', ?2, ?3, ?4, NULL)`).bind(holding ? 'hold_translation' : 'release_translation', conceptId, email, JSON.stringify({ state: q.state })),
  ]);
  const after = await db.prepare('SELECT state FROM translate_queue WHERE concept_id = ?1').bind(conceptId).first();
  return jsonResponse({ success: true, state: after.state }, 200, headers);
}

/**
 * Adds, in concept order from `after`, up to `limit` English words that are pending and have no Mara word at all. INSERT OR IGNORE,
 * so running it again changes nothing and answers already collected are kept. No word leaves the database: the dashboard calls this
 * chunk by chunk until `done`.
 */
async function seed(db, body, email, headers) {
  const after = body.after === undefined ? 0 : body.after;
  const limit = body.limit === undefined ? 2000 : body.limit;
  const fields = {};
  if (!Number.isInteger(after) || after < 0) fields.after = 'must be a whole number, 0 or more';
  if (!Number.isInteger(limit) || limit < 1 || limit > 5000) fields.limit = 'must be a whole number from 1 to 5000';
  if (Object.keys(fields).length) return validationError(fields, headers);

  const { results } = await db.prepare(`
    SELECT DISTINCT en.concept_id AS id FROM entries en
    WHERE en.language_id = 1 AND en.status = 'pending' AND en.concept_id > ?1
      AND NOT EXISTS (SELECT 1 FROM entries mr WHERE mr.concept_id = en.concept_id AND mr.language_id = 2)
    ORDER BY en.concept_id LIMIT ?2`).bind(after, limit + 1).all();
  const take = results.slice(0, limit).map((r) => r.id);
  let added = 0;
  if (take.length) {
    const r = await db.prepare(`INSERT OR IGNORE INTO translate_queue (concept_id, rank)
      SELECT value, (value * ${RANK_K}) % ${RANK_P} FROM json_each(?1)`).bind(JSON.stringify(take)).run();
    added = r.meta.changes;
    await db.prepare(`INSERT INTO audit_logs (action, table_name, record_id, performed_by, old_value, new_value)
      VALUES ('seed_translate_queue', 'translate_queue', NULL, ?1, NULL, ?2)`).bind(email, JSON.stringify({ after, limit, scanned: take.length, added })).run();
  }
  return jsonResponse({ added, scanned: take.length, next_after: take.length ? take[take.length - 1] : after, done: results.length <= limit }, 200, headers);
}

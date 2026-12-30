// Content endpoints for the app (F5 topics, F6 word of the day / recent / changelog). Read-only, public,
// approved entries only.
//
//   GET /api/categories?lang=en|mrh                  -> [{ id, name, slug, count }]
//   GET /api/categories/{id}/words?limit=&cursor=    -> { category, count, results, hasMore, next_cursor }
//   GET /api/word-of-the-day?date=YYYY-MM-DD         -> { date, ...row, meanings }
//   GET /api/recent?limit=                           -> { count, results }
//   GET /api/changelog?since=<ISO>                   -> { added, updated, removed, examples }
//
// Rows are the /api/updates row shape (see sync.mjs), optionally with include=meanings,categories.

import { apiError, jsonResponse } from './http.mjs';
import { dailyQuotaResponse } from './database-availability.mjs';
import { MAX_LIMIT, ROW_COLUMNS, ROW_JOINS, SQL as SYNC_SQL, loadCategoryIds, loadMeanings, parseInstant, query } from './sync.mjs';
import { screenConcepts } from './wotd-safety.mjs';

const DAY_MS = 86_400_000;
const INCLUDES = ['meanings', 'categories'];

const dbProblem = (err, headers) => dailyQuotaResponse(err, headers) || (/no such (table|column)/i.test(err.message)
  ? apiError('This feature is not available yet.', 503, headers, { code: 'migration_required' })
  : apiError('Database error', 500, headers, { code: 'database_error', details: err.message }));

const toB64Url = (s) => btoa(unescape(encodeURIComponent(s))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromB64Url = (s) => decodeURIComponent(escape(atob(s.replace(/-/g, '+').replace(/_/g, '/'))));

function parseInclude(params) {
  const asked = (params.get('include') || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  return { asked, include: INCLUDES.filter((x) => asked.includes(x)) };
}

/** Same row shape as /api/updates; `en_entry_id` and `sort_key` are internal. */
async function shapeRows(db, page, include) {
  const meanings = include.includes('meanings') ? await loadMeanings(db, page) : null;
  const categories = include.includes('categories') ? await loadCategoryIds(db, page) : null;
  return page.map(({ en_entry_id, sort_key, ...row }) => {
    if (meanings) row.meanings = meanings.get(en_entry_id) || [];
    if (categories) row.categories = categories.get(en_entry_id) || [];
    return row;
  });
}

// ── slugs ───────────────────────────────────────────────────────────────────────
/** URL-friendly, lower-case, Unicode letters and digits kept (Mara accents are never stripped). */
export function slugify(name) {
  return String(name).normalize('NFC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '');
}

/** id -> slug for ALL categories, so a slug never changes because another category gained or lost words. */
async function slugsById(db) {
  const { results } = await db.prepare('SELECT id, name FROM categories ORDER BY id').all();
  const taken = new Set();
  const slugs = new Map();
  for (const c of results) {
    let slug = slugify(c.name) || `category-${c.id}`;
    if (taken.has(slug)) slug = `${slug}-${c.id}`;                       // a colliding name: the later id gets its id appended
    taken.add(slug);
    slugs.set(c.id, slug);
  }
  return slugs;
}

// ── GET /api/categories ─────────────────────────────────────────────────────────
export async function handleCategories(url, db, corsHeaders) {
  const raw = (url.searchParams.get('lang') || '').trim().toLowerCase();
  const lang = raw || 'en';
  if (lang !== 'en' && lang !== 'mrh') {
    return apiError('Invalid lang', 400, corsHeaders, { code: 'validation_failed', fields: { lang: 'must be "en" or "mrh"' } });
  }
  try {
    // lang=mrh counts only concepts that already have a Mara word. Category names exist in English only.
    const maraJoin = lang === 'mrh' ? 'JOIN entries mr INDEXED BY idx_entries_concept_id ON mr.concept_id = e.concept_id AND mr.language_id = 2' : '';
    const counts = await query(db, `
      SELECT c.id, c.name, COUNT(DISTINCT e.concept_id) AS count
      FROM categories c
      JOIN entry_categories ec ON ec.category_id = c.id
      JOIN entries e ON e.id = ec.entry_id AND e.status = 'approved' AND e.language_id = 1
      ${maraJoin}
      GROUP BY c.id, c.name
      ORDER BY LOWER(c.name), c.id`, []);
    const slugs = await slugsById(db);
    return jsonResponse(counts.map((c) => ({ id: c.id, name: c.name, slug: slugs.get(c.id), count: c.count })),
      200, { ...corsHeaders, 'Cache-Control': 'public, max-age=300' });
  } catch (err) {
    return dbProblem(err, corsHeaders);
  }
}

// ── GET /api/categories/{id}/words ──────────────────────────────────────────────
const WORDS_SQL = `
  SELECT ${ROW_COLUMNS}, LOWER(e.headword) AS sort_key
  FROM entry_categories ec
  JOIN entries e ON e.id = ec.entry_id AND e.status = 'approved' AND e.language_id = 1
  ${ROW_JOINS}
  WHERE ec.category_id = ?1 AND (LOWER(e.headword), e.concept_id) > (?2, ?3)
  ORDER BY LOWER(e.headword), e.concept_id
  LIMIT ?4`;

export async function handleCategoryWords(url, db, corsHeaders, categoryId) {
  const p = url.searchParams;
  const limit = Math.min(MAX_LIMIT, Math.max(1, parseInt(p.get('limit') || '50', 10) || 50));
  const { asked, include } = parseInclude(p);

  let after = { key: '', id: 0 };
  const cursorRaw = (p.get('cursor') || '').trim();
  if (cursorRaw) {
    try {
      if (!/^[A-Za-z0-9_-]{4,400}$/.test(cursorRaw)) throw new Error('shape');
      const [key, id] = JSON.parse(fromB64Url(cursorRaw));
      if (typeof key !== 'string' || key.length > 200 || !Number.isInteger(id) || id < 0) throw new Error('values');
      after = { key, id };
    } catch {
      return apiError('Invalid cursor', 400, corsHeaders, { code: 'invalid_cursor', fields: { cursor: 'must be a next_cursor value returned by this endpoint' } });
    }
  }

  try {
    const category = await db.prepare('SELECT id, name FROM categories WHERE id = ?1').bind(categoryId).first();
    if (!category) return apiError('Category not found', 404, corsHeaders, { code: 'not_found' });

    const rows = await query(db, WORDS_SQL, [categoryId, after.key, after.id, limit + 1]);
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const results = await shapeRows(db, page, include);
    const last = page[page.length - 1];

    const total = await db.prepare(`
      SELECT COUNT(DISTINCT e.concept_id) AS n FROM entry_categories ec
      JOIN entries e ON e.id = ec.entry_id AND e.status = 'approved' AND e.language_id = 1
      WHERE ec.category_id = ?1`).bind(categoryId).first();
    const slugs = await slugsById(db);

    const body = {
      category: { id: category.id, name: category.name, slug: slugs.get(category.id), count: total ? total.n : 0 },
      count: results.length,
      results,
      hasMore,
      next_cursor: last ? toB64Url(JSON.stringify([last.sort_key, last.id])) : null,
    };
    if (asked.length) body.include = include;
    return jsonResponse(body, 200, { ...corsHeaders, 'Cache-Control': 'public, max-age=60' });
  } catch (err) {
    return dbProblem(err, corsHeaders);
  }
}

// ── GET /api/recent ─────────────────────────────────────────────────────────────
export async function handleRecent(url, db, corsHeaders) {
  const p = url.searchParams;
  const limit = Math.min(50, Math.max(1, parseInt(p.get('limit') || '20', 10) || 20));
  const { asked, include } = parseInclude(p);
  try {
    const rows = await query(db, `
      SELECT ${ROW_COLUMNS}
      FROM entries e INDEXED BY idx_entries_approved_updated
      ${ROW_JOINS}
      WHERE e.status = 'approved' AND e.language_id = 1
      ORDER BY e.updated_at DESC, e.concept_id DESC
      LIMIT ?1`, [limit]);
    const results = await shapeRows(db, rows, include);
    const body = { count: results.length, results };
    if (asked.length) body.include = include;
    return jsonResponse(body, 200, { ...corsHeaders, 'Cache-Control': 'public, max-age=60' });
  } catch (err) {
    return dbProblem(err, corsHeaders);
  }
}

// ── GET /api/changelog ──────────────────────────────────────────────────────────
// added   = approved entries first published at/after `since`
// updated = approved entries changed at/after `since` that were published before it
// removed = words un-published or archived at/after `since` that are not public now. This comes from the AUDIT TRAIL
//           (every un-publish/archive goes through the admin API and is logged with its time), NOT from entries.updated_at:
//           updated_at also moves when housekeeping touches a word that is not public (a migration deleting a duplicate
//           sense did that to 35 old un-published words), which is not a removal.
// (all inclusive, like /api/updates). approved_at may be a legacy 'YYYY-MM-DD HH:MM:SS' string, so it is normalised.
// audit_logs.created_at is SQLite CURRENT_TIMESTAMP: 'YYYY-MM-DD HH:MM:SS' in UTC.
const APPROVED_AT = "strftime('%Y-%m-%dT%H:%M:%fZ', e.approved_at)";

export async function handleChangelog(url, db, corsHeaders) {
  const raw = (url.searchParams.get('since') || '').trim();
  if (!raw) {
    return apiError('Missing required parameter: since (ISO 8601 timestamp)', 400, corsHeaders, { code: 'missing_since', fields: { since: 'required (ISO 8601 UTC timestamp)' } });
  }
  const since = parseInstant(raw);
  if (!since) {
    return apiError('Invalid since: expected an ISO 8601 timestamp', 400, corsHeaders, {
      code: 'invalid_since', fields: { since: 'must be an ISO 8601 timestamp, e.g. 2026-01-31T12:00:00.000Z' } });
  }
  try {
    const [counts] = await query(db, `
      SELECT COALESCE(SUM(CASE WHEN a >= ?1 THEN 1 ELSE 0 END), 0) AS added,
             COALESCE(SUM(CASE WHEN a >= ?1 THEN 0 ELSE 1 END), 0) AS updated
      FROM (SELECT ${APPROVED_AT} AS a FROM entries e INDEXED BY idx_entries_approved_updated
            WHERE e.status = 'approved' AND e.language_id = 1 AND e.updated_at >= ?1)`, [since]);
    const [gone] = await query(db, `
      SELECT COUNT(DISTINCT a.record_id) AS n FROM audit_logs a
      WHERE a.table_name = 'concepts' AND a.action IN ('unpublish_entry', 'archive_entry') AND a.created_at >= ?1
        AND NOT EXISTS (SELECT 1 FROM entries e INDEXED BY idx_entries_concept_id
                        WHERE e.concept_id = a.record_id AND e.language_id = 1 AND e.status = 'approved')`,
      [since.slice(0, 19).replace('T', ' ')]);
    const examples = await query(db, `
      SELECT e.headword AS word FROM entries e INDEXED BY idx_entries_approved_updated
      WHERE e.status = 'approved' AND e.language_id = 1 AND e.updated_at >= ?1 AND ${APPROVED_AT} >= ?1
      ORDER BY ${APPROVED_AT} DESC, e.concept_id DESC LIMIT 5`, [since]);
    return jsonResponse({
      added: counts ? counts.added : 0, updated: counts ? counts.updated : 0, removed: gone ? gone.n : 0,
      examples: examples.map((r) => r.word),
    }, 200, { ...corsHeaders, 'Cache-Control': 'public, max-age=60' });
  } catch (err) {
    return dbProblem(err, corsHeaders);
  }
}

// ── GET /api/word-of-the-day ────────────────────────────────────────────────────
// The first request for a UTC date picks and STORES the word, so every client sees the same one for that
// date and a day already served never changes. The pick:
//   * excludes the K words shown on the nearest other dates within 365 days, where K = min(365, approved - 1):
//     never a repeat within 365 days, and a small dictionary cycles through every word before repeating;
//   * prefers entries whose first sense has a definition AND an example, then a definition, then anything;
//   * among equals, orders by a hash of (date, concept id): deterministic, so concurrent first requests agree;
//   * never an offensive or distressing word (src/wotd-safety.mjs): the best PICK_CANDIDATES in that order are screened and the
//     first acceptable one is taken, so the choice is still the same for every concurrent request. A word that was stored
//     before it was found unsuitable (a label added later, a word added to the list) is replaced once, then stays stable.
const PICK_CANDIDATES = 60;
const PICK_SQL = `
  SELECT e.concept_id AS id
  FROM entries e INDEXED BY idx_entries_approved_concept
  LEFT JOIN meanings m ON m.entry_id = e.id AND m.display_order = 0
  WHERE e.status = 'approved' AND e.language_id = 1
    AND e.concept_id NOT IN (
      SELECT concept_id FROM word_of_the_day
      WHERE date <> ?1 AND ABS(julianday(date) - julianday(?1)) < 365
      ORDER BY ABS(julianday(date) - julianday(?1)), date
      LIMIT ?2)
  ORDER BY
    CASE WHEN m.definition IS NOT NULL AND TRIM(m.definition) <> ''
         THEN CASE WHEN EXISTS (SELECT 1 FROM examples x WHERE x.meaning_id = m.id AND TRIM(x.sentence) <> '') THEN 0 ELSE 1 END
         ELSE 2 END,
    ((e.concept_id * 2654435 + ?3) % 1000003),
    e.concept_id
  LIMIT ?4`;

/** 'YYYY-MM-DD' that is a real calendar date (rejects 2026-02-30 and 2026-13-01 without throwing). */
function isRealDate(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const t = Date.parse(`${s}T00:00:00Z`);
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === s;
}

async function ensureWordOfTheDay(db, date) {
  const stored = await db.prepare(`
    SELECT w.concept_id AS id FROM word_of_the_day w
    JOIN entries e ON e.concept_id = w.concept_id AND e.language_id = 1 AND e.status = 'approved'
    WHERE w.date = ?1`).bind(date).first();
  // A stored word stays, unless it is unsuitable by today's rules (see the top of this section).
  if (stored && !(await screenConcepts(db, [stored.id])).get(stored.id)) return stored.id;

  const [count] = await query(db, SYNC_SQL.approvedCount, []);
  if (!count || !count.n) return null;
  const k = Math.min(365, count.n - 1);
  const seed = Math.floor(Date.parse(`${date}T00:00:00Z`) / DAY_MS) * 7919;
  const candidates = (await query(db, PICK_SQL, [date, k, seed, PICK_CANDIDATES])).map((r) => r.id);
  const verdicts = await screenConcepts(db, candidates);
  const pick = candidates.find((id) => !verdicts.get(id));
  if (pick === undefined) return null;

  if (stored) {
    // Replace the unsuitable word, once: compare-and-swap, so simultaneous requests end up with the same replacement.
    await db.prepare('UPDATE word_of_the_day SET concept_id = ?2 WHERE date = ?1 AND concept_id = ?3').bind(date, pick, stored.id).run();
  } else {
    // First writer wins. A row whose word is no longer approved (un-published since) is replaced.
    await db.prepare(`
      INSERT INTO word_of_the_day (date, concept_id) VALUES (?1, ?2)
      ON CONFLICT(date) DO UPDATE SET concept_id = excluded.concept_id
      WHERE NOT EXISTS (SELECT 1 FROM entries e WHERE e.concept_id = word_of_the_day.concept_id AND e.language_id = 1 AND e.status = 'approved')`)
      .bind(date, pick).run();
  }
  const final = await db.prepare('SELECT concept_id AS id FROM word_of_the_day WHERE date = ?1').bind(date).first();
  return final ? final.id : null;
}

export async function handleWordOfTheDay(url, db, corsHeaders) {
  const today = new Date().toISOString().slice(0, 10);
  let date = today;
  if (url.searchParams.has('date')) {
    const raw = url.searchParams.get('date').trim();
    if (!isRealDate(raw)) {
      return apiError('Invalid date', 400, corsHeaders, { code: 'invalid_date', fields: { date: 'must be a real UTC date, YYYY-MM-DD' } });
    }
    const offsetDays = (Date.parse(`${raw}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / DAY_MS;
    if (Math.abs(offsetDays) > 1) {
      return apiError('Date out of range', 400, corsHeaders, { code: 'date_out_of_range', fields: { date: `must be today (UTC, ${today}) or one day either side` } });
    }
    date = raw;
  }
  try {
    const conceptId = await ensureWordOfTheDay(db, date);
    if (conceptId === null) return apiError('There is no suitable approved entry yet.', 404, corsHeaders, { code: 'no_entries' });
    const [row] = await query(db, `
      SELECT ${ROW_COLUMNS} FROM entries e INDEXED BY idx_entries_concept_id ${ROW_JOINS}
      WHERE e.concept_id = ?1 AND e.language_id = 1 LIMIT 1`, [conceptId]);
    const [entry] = await shapeRows(db, [row], ['meanings']);
    return jsonResponse({ date, ...entry }, 200, { ...corsHeaders, 'Cache-Control': 'public, max-age=3600' });
  } catch (err) {
    return dbProblem(err, corsHeaders);
  }
}

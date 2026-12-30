// Delta-sync feed for clients that keep a local copy of the dictionary
// (the Android app, the website's offline cache).
//
//   GET /api/updates   approved entries changed since a timestamp / cursor
//   GET /api/version   cheap "has anything changed?" probe
//
// The change clock is entries.updated_at of the ENGLISH entry (see migration 014: any
// write to a meaning, example, relationship, pronunciation, etymology, word form, media,
// category or label bumps it inside the same statement).
//
// Everything here is ADDITIVE over the original /api/updates contract used by
// dictionary/script.js: the default response keeps its keys and row shape.
import { jsonResponse, apiError } from './http.mjs';
import { dailyQuotaResponse } from './database-availability.mjs';

export const MAX_LIMIT = 200;
const MAX_REMOVED = 5000;
const SUPPORTED_INCLUDES = ['meanings', 'categories'];

// Pinned with INDEXED BY: without table statistics SQLite chooses idx_entries_language_id,
// which matches all 121k English rows. The indexes are the tiny partial ones created by
// migration 014; `query()` falls back to the un-pinned statement if they do not exist yet.
export const ROW_COLUMNS = `
  e.concept_id AS id, e.id AS en_entry_id, e.headword AS english_word,
  COALESCE(mr.headword, '') AS mara_word,
  m.part_of_speech AS part_of_speech, m.definition AS definition,
  ex.sentence AS example_sentence, e.updated_at AS updated_at`;
export const ROW_JOINS = `
  LEFT JOIN entries mr INDEXED BY idx_entries_concept_id ON mr.concept_id = e.concept_id AND mr.language_id = 2
  LEFT JOIN meanings m ON m.entry_id = e.id AND m.display_order = 0
  LEFT JOIN examples ex ON ex.meaning_id = m.id AND ex.display_order = 0`;

export const SQL = {
  approvedSince: `
    SELECT ${ROW_COLUMNS}
    FROM entries e INDEXED BY idx_entries_approved_updated
    ${ROW_JOINS}
    WHERE e.status = 'approved' AND e.language_id = 1 AND e.updated_at >= ?1
    ORDER BY e.updated_at ASC, e.concept_id ASC
    LIMIT ?2 OFFSET ?3`,
  approvedCursor: `
    SELECT ${ROW_COLUMNS}
    FROM entries e INDEXED BY idx_entries_approved_updated
    ${ROW_JOINS}
    WHERE e.status = 'approved' AND e.language_id = 1 AND (e.updated_at, e.concept_id) > (?1, ?2)
    ORDER BY e.updated_at ASC, e.concept_id ASC
    LIMIT ?3`,
  // Concepts that are not public now but were once (approved_at is never cleared).
  removed: `
    SELECT e.concept_id AS id
    FROM entries e INDEXED BY idx_entries_public_updated
    WHERE e.language_id = 1 AND e.approved_at IS NOT NULL AND e.status <> 'approved' AND e.updated_at >= ?1
    ORDER BY e.updated_at ASC, e.concept_id ASC
    LIMIT ?2`,
  maxPublic: `SELECT MAX(updated_at) AS m FROM entries INDEXED BY idx_entries_public_updated WHERE language_id = 1 AND approved_at IS NOT NULL`,
  maxApproved: `SELECT MAX(updated_at) AS m FROM entries INDEXED BY idx_entries_approved_updated WHERE status = 'approved' AND language_id = 1`,
  approvedCount: `SELECT COUNT(*) AS n FROM entries INDEXED BY idx_entries_approved_updated WHERE status = 'approved' AND language_id = 1`,
};

// ── helpers ─────────────────────────────────────────────────────────────────

export async function query(db, sql, binds, legacySql = sql.replace(/\s+INDEXED BY\s+\w+/gi, '')) {
  try {
    return (await db.prepare(sql).bind(...binds).all()).results;
  } catch (err) {
    if (/INDEXED BY|no such index|no query solution/i.test(err.message || '')) {
      return (await db.prepare(legacySql).bind(...binds).all()).results;
    }
    throw err;
  }
}

/** Accepts ISO-8601 (with or without zone; no zone means UTC), 'YYYY-MM-DD', and SQLite 'YYYY-MM-DD HH:MM:SS'. */
export function parseInstant(input) {
  let t = String(input || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(t)) t += 'T00:00:00.000Z';
  else if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d+)?$/.test(t)) t = `${t.replace(' ', 'T')}Z`;
  else if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(t)) t += 'Z';
  else if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/.test(t)) return null;
  const d = new Date(t);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

const toB64Url = (s) => btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromB64Url = (s) => atob(s.replace(/-/g, '+').replace(/_/g, '/'));

export function encodeCursor(updatedAt, id) {
  return toB64Url(JSON.stringify([updatedAt, id]));
}

export function decodeCursor(value) {
  try {
    if (!/^[A-Za-z0-9_-]{4,200}$/.test(value)) return null;
    const [updatedAt, id] = JSON.parse(fromB64Url(value));
    if (typeof updatedAt !== 'string' || updatedAt.length > 40 || !Number.isInteger(id) || id < 0) return null;
    return { updatedAt, id };
  } catch {
    return null;
  }
}

/** SQLite 'YYYY-MM-DD HH:MM:SS' -> ISO; ISO passes through. */
export function asIso(v) {
  if (!v) return null;
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(v)) return `${v.replace(' ', 'T')}.000Z`;
  return v;
}

export async function dataUpdatedAt(db) {
  const [a] = await query(db, SQL.maxPublic, []);
  const [b] = await query(db, SQL.maxApproved, []);
  const values = [a && a.m, b && b.m].filter(Boolean).map(asIso);
  return values.length ? values.reduce((x, y) => (x > y ? x : y)) : null;
}

async function resyncFloor(db) {
  try {
    const row = await db.prepare("SELECT value FROM meta WHERE key = 'resync_floor'").first();
    return row ? row.value : null;
  } catch {
    return null; // migration 014 not applied yet
  }
}

/** meanings (with ids), examples, synonyms and antonyms for a page of English entries. */
export async function loadMeanings(db, rows) {
  const byEntry = new Map(rows.map((r) => [r.en_entry_id, []]));
  if (!byEntry.size) return byEntry;

  const { results: meanings } = await db.prepare(`
    SELECT id, entry_id, part_of_speech, definition FROM meanings
    WHERE entry_id IN (SELECT value FROM json_each(?1))
    ORDER BY entry_id, display_order, id`).bind(JSON.stringify([...byEntry.keys()])).all();

  const examples = new Map();
  const translations = new Map();
  if (meanings.length) {
    const ids = JSON.stringify(meanings.map((m) => m.id));
    const { results } = await db.prepare(`
      SELECT meaning_id, sentence FROM examples
      WHERE meaning_id IN (SELECT value FROM json_each(?1))
      ORDER BY meaning_id, display_order, id`).bind(ids).all();
    for (const ex of results) {
      if (!examples.has(ex.meaning_id)) examples.set(ex.meaning_id, []);
      examples.get(ex.meaning_id).push(ex.sentence);
    }
    // The Mara words of each sense, the preferred one first. Always present on a meaning, [] when none.
    const { results: words } = await db.prepare(`
      SELECT meaning_id, translation FROM translations
      WHERE language_id = 2 AND meaning_id IN (SELECT value FROM json_each(?1))
      ORDER BY meaning_id, is_preferred DESC, id`).bind(ids).all();
    for (const t of words) {
      if (!translations.has(t.meaning_id)) translations.set(t.meaning_id, []);
      translations.get(t.meaning_id).push(t.translation);
    }
  }

  // Synonyms/antonyms live on the entry (not the sense); every sense carries the same lists,
  // exactly like /api/word does.
  const related = new Map();
  const { results: rels } = await db.prepare(`
    SELECT r.source_entry_id, r.relationship_type, e.headword
    FROM relationships r JOIN entries e ON e.id = r.target_entry_id
    WHERE r.source_entry_id IN (SELECT value FROM json_each(?1))
    ORDER BY r.source_entry_id, r.display_order, r.id`).bind(JSON.stringify([...byEntry.keys()])).all();
  for (const r of rels) {
    if (!related.has(r.source_entry_id)) related.set(r.source_entry_id, { synonym: [], antonym: [] });
    related.get(r.source_entry_id)[r.relationship_type]?.push(r.headword);
  }

  for (const m of meanings) {
    const rel = related.get(m.entry_id) || { synonym: [], antonym: [] };
    byEntry.get(m.entry_id).push({
      id: m.id,
      part_of_speech: m.part_of_speech,
      definition: m.definition,
      examples: examples.get(m.id) || [],
      translations: translations.get(m.id) || [],
      synonyms: rel.synonym,
      antonyms: rel.antonym,
    });
  }
  return byEntry;
}

/** category ids per English entry (only the ids: names come from GET /api/categories). */
export async function loadCategoryIds(db, rows) {
  const byEntry = new Map(rows.map((r) => [r.en_entry_id, []]));
  if (!byEntry.size) return byEntry;
  const { results } = await db.prepare(`
    SELECT entry_id, category_id FROM entry_categories
    WHERE entry_id IN (SELECT value FROM json_each(?1)) ORDER BY entry_id, category_id`).bind(JSON.stringify([...byEntry.keys()])).all();
  for (const r of results) byEntry.get(r.entry_id)?.push(r.category_id);
  return byEntry;
}

// ── GET /api/updates ────────────────────────────────────────────────────────
//
//   since=<ISO-8601>       INCLUSIVE (>=). Required unless `cursor` is given.
//   cursor=<opaque>        continue after the last row of the previous page (keyset paging)
//   limit=1..200           default 200
//   offset=<n>             legacy paging (ignored when `cursor` is used)
//   include=meanings,categories  add meanings[] (with ids) and/or categories:[ids]; unknown values are ignored
//                          and the honoured ones are echoed in `include`
//   include_removed=1      first page only: `removed` = concept ids that left the public set
//
// Response: { since, count, results, hasMore, next_cursor, data_updated_at, include?, removed? }
export async function handleUpdates(url, db, corsHeaders) {
  const p = url.searchParams;
  const sinceRaw = (p.get('since') || '').trim();
  const cursorRaw = (p.get('cursor') || '').trim();

  if (!sinceRaw && !cursorRaw) {
    return apiError('Missing required parameter: since (ISO 8601 timestamp)', 400, corsHeaders, {
      code: 'missing_since',
      fields: { since: 'required unless cursor is given (ISO 8601 UTC timestamp)' },
    });
  }

  let since = null;
  if (sinceRaw) {
    since = parseInstant(sinceRaw);
    if (!since && !cursorRaw) {
      return apiError('Invalid since: expected an ISO 8601 timestamp', 400, corsHeaders, {
        code: 'invalid_since',
        fields: { since: 'must be an ISO 8601 timestamp, e.g. 2026-01-31T12:00:00.000Z' },
      });
    }
  }
  let cursor = null;
  if (cursorRaw) {
    cursor = decodeCursor(cursorRaw);
    if (!cursor) {
      return apiError('Invalid cursor', 400, corsHeaders, {
        code: 'invalid_cursor',
        fields: { cursor: 'must be a next_cursor value returned by this endpoint' },
      });
    }
  }

  const limit = Math.min(MAX_LIMIT, Math.max(1, parseInt(p.get('limit') || String(MAX_LIMIT), 10) || MAX_LIMIT));
  const offset = cursor ? 0 : Math.max(0, parseInt(p.get('offset') || '0', 10) || 0);
  const asked = (p.get('include') || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  const include = SUPPORTED_INCLUDES.filter((x) => asked.includes(x));
  const includeRemoved = ['1', 'true', 'yes'].includes((p.get('include_removed') || '').toLowerCase());
  const firstPage = !cursor && offset === 0;

  try {
    // A physical delete of any concept (only done by the manual re-import script) invalidates
    // incremental sync for clients older than that instant. Only clients that rely on
    // removals are told; the website does not use include_removed and is unaffected.
    if (includeRemoved && since && !cursor) {
      const floor = await resyncFloor(db);
      if (floor && since < floor) {
        return apiError('The dictionary was rebuilt after this timestamp; download a fresh snapshot.', 410, corsHeaders, { code: 'resync_required' });
      }
    }

    const rows = cursor
      ? await query(db, SQL.approvedCursor, [cursor.updatedAt, cursor.id, limit + 1])
      : await query(db, SQL.approvedSince, [since, limit + 1, offset]);
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;

    const meanings = include.includes('meanings') ? await loadMeanings(db, page) : null;
    const categories = include.includes('categories') ? await loadCategoryIds(db, page) : null;
    const results = page.map(({ en_entry_id, ...row }) => {
      if (meanings) row.meanings = meanings.get(en_entry_id) || [];
      if (categories) row.categories = categories.get(en_entry_id) || [];
      return row;
    });

    const body = {
      since: sinceRaw || null,
      count: results.length,
      results,
      hasMore,
      next_cursor: page.length ? encodeCursor(page[page.length - 1].updated_at, page[page.length - 1].id) : null,
      data_updated_at: await dataUpdatedAt(db),
    };
    if (asked.length) body.include = include;

    if (includeRemoved && since && firstPage) {
      const gone = await query(db, SQL.removed, [since, MAX_REMOVED + 1]);
      if (gone.length > MAX_REMOVED) {
        return apiError('Too many removals since this timestamp; download a fresh snapshot.', 410, corsHeaders, { code: 'resync_required' });
      }
      body.removed = gone.map((r) => r.id);
    }

    return jsonResponse(body, 200, { ...corsHeaders, 'Cache-Control': 'no-store' });
  } catch (err) {
    return dailyQuotaResponse(err,corsHeaders) || apiError('Database error', 500, {...corsHeaders,'Cache-Control':'no-store'}, { code: 'database_error',details:err.message });
  }
}

// ── GET /api/version ────────────────────────────────────────────────────────
// The whole /api/* surface documented in API.md is version 1 (frozen: additive changes only).
export const API_VERSION = 1;

export async function handleVersion(db, corsHeaders, manifest = null) {
  try {
    // The snapshot count is exact for its own change-clock. Reuse it only if
    // the approved corpus clock still matches, so fresh edits remain visible.
    const clock = await dataUpdatedAt(db);
    const count = manifest && manifest.data_updated_at === clock
      ? manifest.entries : (await query(db, SQL.approvedCount, []))[0]?.n ?? 0;
    return jsonResponse(
      { api_version: API_VERSION, data_updated_at: clock, approved_entries: count },
      200,
      { ...corsHeaders, 'Cache-Control': 'public, max-age=60' },
    );
  } catch (err) {
    return dailyQuotaResponse(err,corsHeaders) || apiError('Database error', 500, {...corsHeaders,'Cache-Control':'no-store'}, { code: 'database_error',details:err.message });
  }
}

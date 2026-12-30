// Credits, Contributors and Partners: managed in the Developer Dashboard, stored in D1 (pictures in R2), served to the Android app and
// the website. See migration 020 and API.md ("Credits").
//
//   public   GET  /api/credits                    { updated_at, credits[], contributors[], partners[] }     visible entries only
//            GET  /api/credits/images/{id}?v=     the entry's logo / profile picture
//   admin    GET/POST /api/admin/credits          credits.manage (admin, manager)
//            PUT/DELETE /api/admin/credits/{id}
//            GET/PUT/DELETE /api/admin/credits/{id}/image
//            POST /api/admin/credits/reorder
//
// Everything a person types is stored and returned as TEXT: clients render it as text (the website escapes it, the app draws it), and
// link addresses must be https:// with no embedded login, so an entry can never smuggle in a script or a javascript: link.

import { apiError, jsonResponse } from './http.mjs';

export const CATEGORIES = ['credit', 'contributor', 'partner'];
const GROUP_KEY = { credit: 'credits', contributor: 'contributors', partner: 'partners' };
export const MAX_IMAGE_BYTES = 1_048_576;                       // 1 MB: the dashboard shrinks pictures before uploading
export const LIMITS = { name: 120, role: 160, label: 40, url: 300, links: 6 };
const EPOCH = '1970-01-01T00:00:00.000Z';
const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp'];

const dbProblem = (err, headers) => (/no such table/i.test(err.message)
  ? apiError('This feature is not available yet.', 503, headers, { code: 'migration_required' })
  : apiError('Database error', 500, headers, { code: 'database_error', details: err.message }));

const notFound = (headers) => apiError('Not found', 404, headers, { code: 'not_found' });
const validationFailed = (fields, headers) => apiError('Please correct the marked fields.', 400, headers, { code: 'validation_failed', fields });

// ── validation ─────────────────────────────────────────────────────────────────

/** Trims, and returns [] for anything that is not a list of links; throws nothing. Messages are keyed by field in `fields`. */
export function normalizeLinks(value, fields) {
  if (!Array.isArray(value)) { fields.links = 'Links must be a list.'; return null; }
  if (value.length > LIMITS.links) { fields.links = `At most ${LIMITS.links} links.`; return null; }
  const out = [];
  for (const item of value) {
    const raw = typeof item === 'string' ? { url: item } : item;
    if (!raw || typeof raw !== 'object') { fields.links = 'Each link needs an address.'; return null; }
    const text = String(raw.url ?? '').trim();
    if (!text || text.length > LIMITS.url) { fields.links = `Each link needs an address of at most ${LIMITS.url} characters.`; return null; }
    let parsed;
    try { parsed = new URL(text); } catch { fields.links = `"${text.slice(0, 40)}" is not a web address.`; return null; }
    if (parsed.protocol !== 'https:') { fields.links = 'Links must start with https://'; return null; }
    if (parsed.username || parsed.password) { fields.links = 'A link must not contain a login.'; return null; }
    const label = String(raw.label ?? '').trim() || parsed.hostname.replace(/^www\./, '');
    if (label.length > LIMITS.label) { fields.links = `A link label is at most ${LIMITS.label} characters.`; return null; }
    // keep the address the way it was typed ("https://developer.example.invalid", not "https://developer.example.invalid/") unless the parser had to repair it
    const href = (parsed.pathname === '/' && !parsed.search && !parsed.hash && !/\/$/.test(text)) ? parsed.href.replace(/\/$/, '') : parsed.href;
    out.push({ label, url: href });
  }
  return out;
}

/**
 * @param {object} body  what the dashboard sent
 * @param {boolean} partial  an update: only the keys that are present are checked and returned
 * @returns {{ values: object, fields: object }}
 */
export function validateCredit(body, { partial = false } = {}) {
  const fields = {};
  const values = {};
  const has = (k) => Object.prototype.hasOwnProperty.call(body, k);

  if (!partial || has('category')) {
    if (!CATEGORIES.includes(body.category)) fields.category = `Choose one of: ${CATEGORIES.join(', ')}.`;
    else values.category = body.category;
  }
  if (!partial || has('name')) {
    const name = String(body.name ?? '').trim();
    if (!name) fields.name = 'A name is required.';
    else if (name.length > LIMITS.name) fields.name = `At most ${LIMITS.name} characters.`;
    else values.name = name;
  }
  if (has('role')) {
    const role = String(body.role ?? '').trim();
    if (role.length > LIMITS.role) fields.role = `At most ${LIMITS.role} characters.`;
    else values.role = role || null;
  }
  if (has('links')) {
    const links = normalizeLinks(body.links, fields);
    if (links) values.links = links;
  }
  if (has('is_visible')) values.is_visible = body.is_visible === false || body.is_visible === 0 || body.is_visible === '0' ? 0 : 1;
  return { values, fields };
}

/** Recognises the three picture formats by their first bytes (never by the label the browser put on the upload). */
export function sniffImage(bytes) {
  const b = bytes;
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) return 'image/png';
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'image/webp';
  return null;
}

// ── shapes ─────────────────────────────────────────────────────────────────────
const parseLinks = (text) => { try { const v = JSON.parse(text || '[]'); return Array.isArray(v) ? v : []; } catch { return []; } };
const imagePath = (row) => (row.image_key ? `/api/credits/images/${row.id}?v=${row.image_version}` : null);

const publicItem = (row, origin) => ({
  id: row.id, name: row.name, role: row.role ?? null, links: parseLinks(row.links),
  image_url: row.image_key ? `${origin}${imagePath(row)}` : null,
});

const adminItem = (row) => ({
  id: row.id, category: row.category, name: row.name, role: row.role ?? null, links: parseLinks(row.links),
  is_visible: !!row.is_visible, display_order: row.display_order, image_path: imagePath(row), image_version: row.image_version,
  updated_at: row.updated_at, updated_by: row.updated_by ?? null,
});

// ── public ─────────────────────────────────────────────────────────────────────

export async function handleCredits(url, env, headers) {
  try {
    const { results } = await env.DB.prepare(
      'SELECT id, category, name, role, links, image_key, image_version FROM credits WHERE is_visible = 1 ORDER BY display_order ASC, id ASC'
    ).all();
    const clock = await env.DB.prepare("SELECT value FROM meta WHERE key = 'credits_version'").first();
    const groups = { credits: [], contributors: [], partners: [] };
    for (const row of results) groups[GROUP_KEY[row.category]].push(publicItem(row, url.origin));
    return jsonResponse({ updated_at: clock?.value ?? EPOCH, ...groups }, 200, { ...headers, 'Cache-Control': 'public, max-age=300' });
  } catch (err) {
    return dbProblem(err, headers);
  }
}

export async function handleCreditImage(url, env, headers, idText) {
  if (!/^\d{1,15}$/.test(idText)) return notFound(headers);
  try {
    const row = await env.DB.prepare('SELECT image_key, image_type, image_version FROM credits WHERE id = ?1 AND is_visible = 1').bind(Number(idText)).first();
    if (!row || !row.image_key) return notFound(headers);
    if (!env.SNAPSHOTS) return apiError('Pictures are not available.', 503, headers, { code: 'storage_unavailable' });
    const object = await env.SNAPSHOTS.get(row.image_key);
    if (!object) return notFound(headers);
    const current = url.searchParams.get('v') === String(row.image_version);
    return new Response(object.body, {
      status: 200,
      headers: {
        ...headers,
        'Content-Type': row.image_type,
        'X-Content-Type-Options': 'nosniff',
        // The address carries the version, so a picture at its CURRENT address never changes: cache it for a year.
        'Cache-Control': current ? 'public, max-age=31536000, immutable' : 'public, max-age=300',
      },
    });
  } catch (err) {
    return dbProblem(err, headers);
  }
}

// ── admin ──────────────────────────────────────────────────────────────────────

async function audit(db, action, id, email, oldValue, newValue) {
  await db.prepare('INSERT INTO audit_logs (action, table_name, record_id, performed_by, old_value, new_value) VALUES (?1, ?2, ?3, ?4, ?5, ?6)')
    .bind(action, 'credits', id ?? null, email, oldValue ? JSON.stringify(oldValue) : null, newValue ? JSON.stringify(newValue) : null).run();
}

const rowById = (db, id) => db.prepare('SELECT * FROM credits WHERE id = ?1').bind(id).first();
const nextOrder = async (db, category) => (await db.prepare('SELECT COALESCE(MAX(display_order), -1) + 1 AS n FROM credits WHERE category = ?1').bind(category).first()).n;

async function readJson(request, headers) {
  try {
    const body = await request.json();
    if (!body || typeof body !== 'object' || Array.isArray(body)) return { response: apiError('Invalid JSON body', 400, headers, { code: 'invalid_json' }) };
    return { body };
  } catch {
    return { response: apiError('Invalid JSON body', 400, headers, { code: 'invalid_json' }) };
  }
}

/**
 * Every /api/admin/credits route. The caller has already authenticated the session and checked the `credits.manage` permission.
 * @returns {Promise<Response>}
 */
export async function handleAdminCredits(request, url, env, { email }, headers) {
  const db = env.DB;
  const method = request.method;
  const path = url.pathname;
  try {
    if (path === '/api/admin/credits' && method === 'GET') {
      const { results } = await db.prepare('SELECT * FROM credits ORDER BY category, display_order ASC, id ASC').all();
      return jsonResponse({ results: results.map(adminItem) }, 200, headers);
    }

    if (path === '/api/admin/credits' && method === 'POST') {
      const { body, response } = await readJson(request, headers);
      if (response) return response;
      const { values, fields } = validateCredit(body);
      if (Object.keys(fields).length) return validationFailed(fields, headers);
      const order = await nextOrder(db, values.category);
      const result = await db.prepare(
        'INSERT INTO credits (category, name, role, links, is_visible, display_order, updated_by) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)'
      ).bind(values.category, values.name, values.role ?? null, JSON.stringify(values.links ?? []), values.is_visible ?? 1, order, email).run();
      const id = result.meta.last_row_id;
      const item = adminItem(await rowById(db, id));
      await audit(db, 'create_credit', id, email, null, { category: item.category, name: item.name });
      return jsonResponse({ success: true, id, item }, 201, headers);
    }

    if (path === '/api/admin/credits/reorder' && method === 'POST') {
      const { body, response } = await readJson(request, headers);
      if (response) return response;
      if (!CATEGORIES.includes(body.category)) return validationFailed({ category: `Choose one of: ${CATEGORIES.join(', ')}.` }, headers);
      const ids = body.ids;
      if (!Array.isArray(ids) || !ids.every((x) => Number.isInteger(x) && x > 0) || new Set(ids).size !== ids.length) {
        return validationFailed({ ids: 'ids must be a list of different entry ids.' }, headers);
      }
      const { results } = await db.prepare('SELECT id FROM credits WHERE category = ?1 ORDER BY display_order ASC, id ASC').bind(body.category).all();
      const inGroup = results.map((r) => r.id);
      if (!ids.every((x) => inGroup.includes(x))) return validationFailed({ ids: 'Every id must belong to this group.' }, headers);
      const order = [...ids, ...inGroup.filter((x) => !ids.includes(x))];
      await db.batch(order.map((id, position) => db.prepare('UPDATE credits SET display_order = ?1, updated_by = ?2 WHERE id = ?3 AND category = ?4').bind(position, email, id, body.category)));
      await audit(db, 'reorder_credits', null, email, null, { category: body.category, ids: order });
      return jsonResponse({ success: true }, 200, headers);
    }

    const m = /^\/api\/admin\/credits\/(\d{1,15})(\/image)?$/.exec(path);
    if (!m) return notFound(headers);
    const id = Number(m[1]);
    const existing = await rowById(db, id);
    if (!existing) return apiError('Entry not found', 404, headers, { code: 'not_found' });

    if (!m[2] && method === 'PUT') {
      const { body, response } = await readJson(request, headers);
      if (response) return response;
      const { values, fields } = validateCredit(body, { partial: true });
      if (Object.keys(fields).length) return validationFailed(fields, headers);
      const merged = {
        category: values.category ?? existing.category,
        name: values.name ?? existing.name,
        role: 'role' in values ? values.role : existing.role,
        links: 'links' in values ? JSON.stringify(values.links) : existing.links,
        is_visible: 'is_visible' in values ? values.is_visible : existing.is_visible,
        display_order: values.category && values.category !== existing.category ? await nextOrder(db, values.category) : existing.display_order,
      };
      await db.prepare(
        "UPDATE credits SET category = ?1, name = ?2, role = ?3, links = ?4, is_visible = ?5, display_order = ?6, updated_by = ?7, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?8"
      ).bind(merged.category, merged.name, merged.role ?? null, merged.links, merged.is_visible, merged.display_order, email, id).run();
      const item = adminItem(await rowById(db, id));
      await audit(db, 'update_credit', id, email, adminItem(existing), item);
      return jsonResponse({ success: true, item }, 200, headers);
    }

    if (!m[2] && method === 'DELETE') {
      await db.prepare('DELETE FROM credits WHERE id = ?1').bind(id).run();
      if (existing.image_key && env.SNAPSHOTS) { try { await env.SNAPSHOTS.delete(existing.image_key); } catch { /* an orphaned picture is harmless */ } }
      await audit(db, 'delete_credit', id, email, adminItem(existing), null);
      return jsonResponse({ success: true, deleted_id: id }, 200, headers);
    }

    if (m[2] && method === 'GET') {
      // The dashboard's preview: the picture of ANY entry (the public route refuses hidden ones), never cached by a shared cache.
      if (!existing.image_key) return notFound(headers);
      if (!env.SNAPSHOTS) return apiError('Pictures are not available.', 503, headers, { code: 'storage_unavailable' });
      const object = await env.SNAPSHOTS.get(existing.image_key);
      if (!object) return notFound(headers);
      return new Response(object.body, { status: 200, headers: { ...headers, 'Content-Type': existing.image_type, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, no-store' } });
    }

    if (m[2] && method === 'PUT') {
      if (!env.SNAPSHOTS) return apiError('Pictures cannot be stored right now.', 503, headers, { code: 'storage_unavailable' });
      const declared = (request.headers.get('Content-Type') || '').split(';')[0].trim().toLowerCase();
      if (!IMAGE_TYPES.includes(declared)) return apiError('Send a PNG, JPEG or WebP picture.', 415, headers, { code: 'unsupported_media_type' });
      const declaredSize = Number(request.headers.get('Content-Length'));
      if (declaredSize > MAX_IMAGE_BYTES) return apiError('The picture is larger than 1 MB.', 413, headers, { code: 'payload_too_large' });
      const bytes = new Uint8Array(await request.arrayBuffer());
      if (bytes.length === 0) return apiError('The picture is empty.', 400, headers, { code: 'empty_body' });
      if (bytes.length > MAX_IMAGE_BYTES) return apiError('The picture is larger than 1 MB.', 413, headers, { code: 'payload_too_large' });
      const actual = sniffImage(bytes);
      if (actual !== declared) return apiError('The file is not the kind of picture it says it is (PNG, JPEG or WebP).', 415, headers, { code: 'unsupported_media_type' });

      const version = existing.image_version + 1;
      const key = `credits/${id}/v${version}`;
      await env.SNAPSHOTS.put(key, bytes, { httpMetadata: { contentType: actual } });
      await db.prepare(
        "UPDATE credits SET image_key = ?1, image_type = ?2, image_version = ?3, updated_by = ?4, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?5"
      ).bind(key, actual, version, email, id).run();
      if (existing.image_key && existing.image_key !== key) { try { await env.SNAPSHOTS.delete(existing.image_key); } catch { /* ignore */ } }
      const item = adminItem(await rowById(db, id));
      await audit(db, 'credit_image', id, email, null, { version, type: actual, bytes: bytes.length });
      return jsonResponse({ success: true, item }, 200, headers);
    }

    if (m[2] && method === 'DELETE') {
      if (existing.image_key) {
        await db.prepare("UPDATE credits SET image_key = NULL, image_type = NULL, updated_by = ?1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?2").bind(email, id).run();
        if (env.SNAPSHOTS) { try { await env.SNAPSHOTS.delete(existing.image_key); } catch { /* ignore */ } }
        await audit(db, 'credit_image_removed', id, email, { version: existing.image_version }, null);
      }
      return jsonResponse({ success: true, item: adminItem(await rowById(db, id)) }, 200, headers);
    }

    return apiError('Method not allowed', 405, headers, { code: 'method_not_allowed' });
  } catch (err) {
    return dbProblem(err, headers);
  }
}

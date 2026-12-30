// Endpoints for the Android app (F2): feedback, suggestions and the status of a suggestion.
//
//   POST /api/app/feedback            { subject, message, email?, reply_requested?, app_version, os_version? }
//   POST /api/app/suggestions         { source_word, source_lang, suggested_definition, ... }
//   GET  /api/app/suggestions/{id}    -> { id, status, reviewed_at, public_note }   (submitting install only)
//
// Principles (from the project brief):
//   * NO accounts, NO Turnstile. Abuse is limited per IP AND per install token (X-Install-Id).
//   * The install token is a random value the app makes up. We never store it: only its SHA-256
//     (suggestions.install_hash) and keyed HMACs in the rate-limit counters (app_rate_limits).
//   * App feedback stores no IP address, country or user agent, and no automatic email is sent
//     (an unverified address could otherwise be used to spam someone).
//   * Nothing submitted here is ever published: it lands in the same moderation inboxes as the
//     website's submissions. `approved` only records that reviewers accepted the idea.
//   * Mara text is stored as Unicode NFC and never stripped (see validate.mjs).

import { apiError, jsonResponse, rateHeaders, tightest, tooMany } from './http.mjs';
import { limiterKey, rateLimit } from './ratelimit.mjs';
import { MAX_BODY_CHARS, validator } from './validate.mjs';

const HOUR = 3600_000;
const DAY = 24 * HOUR;

/** [max requests, window ms] per limiter. Tune here; keep API.md and openapi.mjs in step. */
export const APP_LIMITS = {
  feedback:   { ip: [10, HOUR], install: [5, DAY] },
  suggestion: { ip: [30, HOUR], install: [20, DAY] },
  read:       { ip: [300, HOUR] },
  // F3 Help translate (src/translate.mjs): answers and skips (issue #9), and the looser limit for asking for words
  translate:     { ip: [300, DAY], install: [50, DAY] },
  translateRead: { ip: [600, DAY], install: [100, DAY] },
};

const INSTALL_ID = /^[A-Za-z0-9_-]{22,64}$/;
export const sha256Hex = async (s) => Array.from(
  new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))), (b) => b.toString(16).padStart(2, '0')).join('');

function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export function readInstallId(request, headers) {
  const token = request.headers.get('X-Install-Id');
  if (!token) {
    return { response: apiError('The X-Install-Id header is required', 400, headers, { code: 'missing_install_id', fields: { 'X-Install-Id': 'is required' } }) };
  }
  if (!INSTALL_ID.test(token)) {
    return { response: apiError('The X-Install-Id header is invalid', 400, headers, { code: 'invalid_install_id', fields: { 'X-Install-Id': 'must be 22-64 characters: letters, digits, - and _' } }) };
  }
  return { token };
}

export async function readJsonObject(request, headers) {
  const declared = Number(request.headers.get('Content-Length'));
  const tooBig = () => apiError('Request body is too large', 413, headers, { code: 'payload_too_large' });
  if (Number.isFinite(declared) && declared > MAX_BODY_CHARS * 4) return { response: tooBig() };
  let text;
  try { text = await request.text(); } catch { return { response: apiError('Invalid JSON body', 400, headers, { code: 'invalid_json' }) }; }
  if (text.length > MAX_BODY_CHARS) return { response: tooBig() };
  let body;
  try { body = JSON.parse(text); } catch { return { response: apiError('Invalid JSON body', 400, headers, { code: 'invalid_json' }) }; }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { response: apiError('Invalid JSON body', 400, headers, { code: 'invalid_json', fields: { body: 'must be a JSON object' } }) };
  }
  return { body };
}

export const validationError = (fields, headers) => apiError('Validation failed', 400, headers, { code: 'validation_failed', fields });

export function dbFailure(err, headers) {
  if (/no such (column|table)/i.test(err.message)) {
    return apiError('This feature is not available yet.', 503, headers, { code: 'migration_required' });
  }
  return apiError('Database error', 500, headers, { code: 'database_error', details: err.message });
}

async function limit(env, name, scope, value, [max, windowMs]) {
  const key = await limiterKey(env, scope, value ? `${name}|${value}` : null);
  return rateLimit(env.DB, 'app_rate_limits', key, max, windowMs, 'key_hash');
}

/** Per-IP then per-install. Returns {blocked} (the limiter that tripped) or {rl} (the tightest, for headers). */
export async function checkWriteLimits(env, request, name, token) {
  const cfg = APP_LIMITS[name];
  const byIp = await limit(env, `${name}-ip`, 'daily', request.headers.get('CF-Connecting-IP'), cfg.ip);
  if (!byIp.ok) return { blocked: byIp };
  const byInstall = await limit(env, `${name}-install`, 'install', token, cfg.install);
  if (!byInstall.ok) return { blocked: byInstall };
  return { rl: tightest(byIp, byInstall) };
}

export const RATE_MESSAGE = 'Too many requests. Please try again later.';

// ── POST /api/app/feedback ─────────────────────────────────────────────────────
export async function handleAppFeedback(request, env, corsHeaders) {
  const inst = readInstallId(request, corsHeaders);
  if (inst.response) return inst.response;
  const parsed = await readJsonObject(request, corsHeaders);
  if (parsed.response) return parsed.response;

  const v = validator(parsed.body);
  const subject = v.text('subject', { required: true, max: 200 });
  const message = v.text('message', { required: true, max: 5000, multiline: true });
  const email = v.email('email');
  const replyRequested = v.bool('reply_requested');
  const appVersion = v.text('app_version', { required: true, max: 32, pattern: /^[0-9A-Za-z._+-]+$/, patternHint: 'may contain letters, digits and . _ + - only' });
  const osVersion = v.text('os_version', { max: 32, pattern: /^[0-9A-Za-z._+ -]+$/, patternHint: 'may contain letters, digits, spaces and . _ + - only' });
  if (replyRequested && !email && !('email' in v.fields)) v.fail('email', 'is required when reply_requested is true');
  if (!v.ok()) return validationError(v.fields, corsHeaders);

  const limits = await checkWriteLimits(env, request, 'feedback', inst.token);
  if (limits.blocked) return tooMany(RATE_MESSAGE, limits.blocked, corsHeaders, { code: 'rate_limited' });

  try {
    const result = await env.DB.prepare(`
      INSERT INTO feedback (subject, message, email, reply_requested, status, os, browser, app_version, source)
      VALUES (?1, ?2, ?3, ?4, 'unread', ?5, 'Haolei app', ?6, 'app')
    `).bind(subject, message, email, replyRequested ? 1 : 0, osVersion, appVersion).run();
    return jsonResponse({ success: true, id: result.meta.last_row_id }, 201, { ...corsHeaders, ...rateHeaders(limits.rl) });
  } catch (err) {
    return dbFailure(err, corsHeaders);
  }
}

// ── POST /api/app/suggestions ──────────────────────────────────────────────────
export async function handleAppSuggestionCreate(request, env, corsHeaders) {
  const inst = readInstallId(request, corsHeaders);
  if (inst.response) return inst.response;
  const parsed = await readJsonObject(request, corsHeaders);
  if (parsed.response) return parsed.response;

  const v = validator(parsed.body);
  const sourceWord = v.text('source_word', { required: true, max: 120 });
  const sourceLang = v.oneOf('source_lang', ['en', 'mrh']);
  const definition = v.text('suggested_definition', { required: true, max: 5000, multiline: true });
  const englishWord = v.text('english_word', { max: 120 });
  const maraWord = v.text('mara_word', { max: 120 });
  const example = v.text('suggested_example', { max: 1000, multiline: true });
  const notes = v.text('notes', { max: 2000, multiline: true });
  const name = v.text('submitter_name', { max: 80 });
  const creditOptIn = v.bool('credit_opt_in');
  const submitterEmail = v.email('submitter_email');
  if (name && !creditOptIn && !('credit_opt_in' in v.fields)) v.fail('credit_opt_in', 'must be true when submitter_name is given');
  if (!v.ok()) return validationError(v.fields, corsHeaders);

  const limits = await checkWriteLimits(env, request, 'suggestion', inst.token);
  if (limits.blocked) return tooMany(RATE_MESSAGE, limits.blocked, corsHeaders, { code: 'rate_limited' });

  try {
    const result = await env.DB.prepare(`
      INSERT INTO suggestions (source_word, source_lang, english_word, mara_word, suggested_definition,
        suggested_example, notes, submitter_name, submitter_email, source, install_hash, credit_opt_in)
      VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 'app', ?10, ?11)
    `).bind(sourceWord, sourceLang, englishWord, maraWord, definition, example, notes, name, submitterEmail,
      await sha256Hex(inst.token), name ? 1 : 0).run();
    return jsonResponse({ success: true, id: result.meta.last_row_id, status: 'new' }, 201, { ...corsHeaders, ...rateHeaders(limits.rl) });
  } catch (err) {
    return dbFailure(err, corsHeaders);
  }
}

// ── GET /api/app/suggestions/{id} ──────────────────────────────────────────────
export async function handleAppSuggestionStatus(request, env, corsHeaders, id) {
  const inst = readInstallId(request, corsHeaders);
  if (inst.response) return inst.response;

  const rl = await limit(env, 'read-ip', 'daily', request.headers.get('CF-Connecting-IP'), APP_LIMITS.read.ip);
  if (!rl.ok) return tooMany(RATE_MESSAGE, rl, corsHeaders, { code: 'rate_limited' });

  const notFound = () => apiError('Suggestion not found', 404, corsHeaders, { code: 'not_found' });
  try {
    const row = await env.DB.prepare(
      'SELECT id, status, reviewed_at, public_note, install_hash FROM suggestions WHERE id = ?1'
    ).bind(id).first();
    // Unknown id, someone else's suggestion and a website suggestion (no install) all look the same.
    if (!row || !row.install_hash || !timingSafeEqual(row.install_hash, await sha256Hex(inst.token))) return notFound();
    return jsonResponse(
      { id: row.id, status: row.status, reviewed_at: row.reviewed_at ?? null, public_note: row.public_note ?? null },
      200, { ...corsHeaders, 'Cache-Control': 'no-store', ...rateHeaders(rl) },
    );
  } catch (err) {
    return dbFailure(err, corsHeaders);
  }
}

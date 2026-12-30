import * as mfa from './totp.mjs';
import emailTemplates from './email-templates.json';
import { fillTemplate, renderEmailHtml, emailSignOff, buildEmailExtras } from './email-render.mjs';
import { jsonResponse, apiError, rateHeaders, tooMany } from './http.mjs';
import { dailyQuotaResponse, databaseReadError, attachQuotaTimezone } from './database-availability.mjs';
import { handleUpdates, handleVersion, parseInstant, query as pinnedQuery } from './sync.mjs';
import { edgeCached } from './edge-cache.mjs';
import { limiterKey, rateLimit as windowRateLimit } from './ratelimit.mjs';
import { handleAppFeedback, handleAppSuggestionCreate, handleAppSuggestionStatus } from './app.mjs';
import { runSnapshotTick, handleSnapshotInfo, handleSnapshotFile, staticManifest } from './snapshot.mjs';
import { handleCategories, handleCategoryWords, handleRecent, handleChangelog, handleWordOfTheDay } from './content.mjs';
import { handleCredits, handleCreditImage, handleAdminCredits } from './credits.mjs';
import { handleTranslateTasks, handleTranslateAnswer, handleAdminTranslate, translateEnabled } from './translate.mjs';
import { withPlatform } from './platform.mjs';
import { buildOpenApi } from './openapi.mjs';
import { validator } from './validate.mjs';
import { isBlockedMetaCrawler, blockedMetaResponse } from './meta-crawler-policy.mjs';
import { privateApiGate, handlePartnerKeys } from './private-api.mjs';
import { staticStats, staticSitemap } from './public-metadata.mjs';
import { indexedSuggest, indexedRelated, headwordIndexResponse, loadHeadwordIndex } from './headword-index.mjs';

/**
 * English ⇄ Mara Dictionary — Cloudflare Worker API
 * Editorial Workflow Edition
 *
 * Public Endpoints:
 *   GET /api/search?q=<query>&lang=en|mrh
 *   GET /api/suggest?q=<prefix>&lang=en|mrh
 *   GET /api/nearest?q=<query>&lang=en|mrh&limit=3
 *   GET /api/word?q=<word>&lang=en|mrh
 *   GET /api/browse?letter=<A-Z>&lang=en|mrh&page=1
 *   GET /api/stats
 *   GET /api/health[?deep=1]         — deep=1 also runs SELECT 1 -> { database: "ok" } (503 if down)
 *   GET /api/openapi.json            — OpenAPI 3.1 of every public endpoint (src/openapi.mjs; checked by npm test)
 *   GET /api/public-config
 *   GET /api/updates?since=<ISO8601>|cursor=<opaque>&limit=&offset=&include=meanings&include_removed=1
 *                                    (see src/sync.mjs; `since` is inclusive)
 *   GET /api/version                 — { api_version, data_updated_at, approved_entries }
 *   GET /api/categories?lang=        — [{ id, name, slug, count }] (approved entries only; src/content.mjs)
 *   GET /api/categories/{id}/words?limit=&cursor=&include=  — rows in the /api/updates shape, alphabetical
 *   GET /api/word-of-the-day?date=YYYY-MM-DD  — same word for every client; today +/- 1 day (UTC)
 *   GET /api/recent?limit=           — newest published/updated approved entries
 *   GET /api/changelog?since=<ISO>   — { added, updated, removed, examples }
 *   GET /api/snapshot                — latest dictionary snapshot { version, data_updated_at, entries, bytes, sha256, url }
 *   GET /api/snapshot/snapshot-vN.json.gz — the gzip file in R2 (src/snapshot.mjs; built by the scheduled() cron)
 *   GET /api/sitemap-words?lang=en|mrh&offset=0&limit=45000 — bulk headword listing for sitemap generation
 *   POST /api/suggestions
 *   POST /api/feedback
 *
 * App endpoints (Android app; no accounts, X-Install-Id + per-IP/per-install limits; src/app.mjs):
 *   POST /api/app/feedback           { subject, message, app_version, email?, reply_requested?, os_version? }
 *   POST /api/app/suggestions        { source_word, source_lang, suggested_definition, ... }
 *   GET  /api/app/suggestions/{id}   — { id, status, reviewed_at, public_note } (submitting install only)
 *
 * Every response carries X-Request-Id; /api/stats, /api/version, /api/browse and /api/openapi.json
 * support ETag/If-None-Match; every 429 carries Retry-After (src/platform.mjs, src/http.mjs).
 *
 * Auth Endpoints (public — session cookie issued on success):
 *   POST /api/auth/request-otp    { name, email, turnstile_token } — step 1: emails a 7-char code
 *   POST /api/auth/verify-otp     { email, otp } — step 2: confirms the code
 *   POST /api/auth/register       { email, username, password, confirm_password } — step 3: requires a
 *                                  verified OTP for `email` from the previous step -> status='pending'
 *   POST /api/auth/login          { email, password } -> Set-Cookie: admin_session
 *   POST /api/auth/logout
 *   POST /api/auth/set-password   { token, password } — bootstrap + admin-generated reset links
 *   POST /api/auth/forgot-password { email } — self-service reset link for an approved account
 *
 * Admin Endpoints (session cookie + status='approved' + RBAC permission):
 *   GET    /api/admin/entries?page=1&q=<filter>
 *   POST   /api/admin/entries
 *   PUT    /api/admin/entries/:id      { ..., submit_as_revision? } — content-only save; never
 *                                       changes status. submit_as_revision:true routes an
 *                                       entries.edit-capable role's change through the revision
 *                                       queue instead of saving directly (translators always do).
 *   POST   /api/admin/entries/:id/approve   — publish (status -> approved)
 *   POST   /api/admin/entries/:id/unpublish — pull back to pending (status -> pending)
 *   POST   /api/admin/entries/:id/archive
 *   POST   /api/admin/entries/:id/restore
 *   GET    /api/admin/entries/:id/meanings
 *   GET    /api/admin/revisions?status=pending
 *   GET    /api/admin/revisions/:id
 *   POST   /api/admin/revisions/:id/approve
 *   POST   /api/admin/revisions/:id/reject
 *   GET    /api/admin/suggestions
 *   PATCH  /api/admin/suggestions/:id
 *   DELETE /api/admin/suggestions/:id
 *   GET    /api/admin/feedback            (admin role only — Feedback Inbox)
 *   GET    /api/admin/feedback/:id
 *   PATCH  /api/admin/feedback/:id        { status }
 *   DELETE /api/admin/feedback/:id
 *   POST   /api/admin/feedback/:id/reply  { message }
 *   GET    /api/admin/users
 *   POST   /api/admin/users
 *   PUT    /api/admin/users/:id
 *   DELETE /api/admin/users/:id
 *   GET    /api/admin/audit-logs
 *   GET    /api/admin/me
 *   GET    /api/admin/languages
 *   GET    /api/admin/entries/:id/pronunciations
 *   POST   /api/admin/entries/:id/pronunciations
 *   PUT    /api/admin/pronunciations/:id
 *   DELETE /api/admin/pronunciations/:id
 *   GET    /api/admin/entries/:id/etymologies
 *   POST   /api/admin/entries/:id/etymologies
 *   PUT    /api/admin/etymologies/:id
 *   DELETE /api/admin/etymologies/:id
 *   GET    /api/admin/entries/:id/word-forms
 *   POST   /api/admin/entries/:id/word-forms
 *   PUT    /api/admin/word-forms/:id
 *   DELETE /api/admin/word-forms/:id
 *   GET    /api/admin/entries/:id/media
 *   POST   /api/admin/entries/:id/media
 *   PUT    /api/admin/media/:id
 *   DELETE /api/admin/media/:id
 *   GET    /api/admin/translate/stats | queue | concepts/:id   (translate.review) — Help translate (src/translate.mjs)
 *   POST   /api/admin/translate/proposals/:id/accept | reject; POST|DELETE /api/admin/translate/concepts/:id/hold
 *   POST   /api/admin/translate/seed        (translate.manage: admin, manager) — fills the Help translate queue
 *   GET    /api/admin/credits               (credits.manage: admin, manager) — Credits / Contributors / Partners
 *   POST   /api/admin/credits
 *   PUT    /api/admin/credits/:id
 *   DELETE /api/admin/credits/:id
 *   GET    /api/admin/credits/:id/image     — the picture (any entry, for the dashboard preview)
 *   PUT    /api/admin/credits/:id/image     — the picture as the request body (png / jpeg / webp, <= 1 MB)
 *   DELETE /api/admin/credits/:id/image
 *   POST   /api/admin/credits/reorder       { category, ids }
 *   GET    /api/admin/categories
 *   POST   /api/admin/categories
 *   DELETE /api/admin/categories/:id
 *   GET    /api/admin/entries/:id/categories
 *   POST   /api/admin/entries/:id/categories
 *   DELETE /api/admin/entries/:id/categories/:categoryId
 *   GET    /api/admin/labels
 *   POST   /api/admin/labels
 *   DELETE /api/admin/labels/:id
 *   GET    /api/admin/meanings/:id/labels
 *   POST   /api/admin/meanings/:id/labels
 *   DELETE /api/admin/meanings/:id/labels/:labelId
 *   GET    /api/admin/directory
 *   PUT    /api/admin/profile
 *   GET    /api/admin/users/:id/profile
 *   POST   /api/admin/users/:id/follow
 *   DELETE /api/admin/users/:id/follow
 *   POST   /api/admin/users/:id/approve   { role? }
 *   POST   /api/admin/users/:id/reject
 *   POST   /api/admin/users/:id/ban
 *   POST   /api/admin/users/:id/unban
 *   PUT    /api/admin/users/:id/role      { role }  (admin role assignable by admin only)
 *   POST   /api/admin/users/:id/password-link
 *
 * Secrets/vars required for admin lifecycle emails (Resend):
 *   RESEND_API_KEY    — wrangler secret put RESEND_API_KEY
 *   RESEND_FROM_EMAIL — optional plain var, e.g. "Haolei Dictionary Team <dic-noreply@project.example.invalid>"
 *                       (falls back to that same value if unset)
 * Email copy lives in src/email-templates.json — edit/translate freely, the
 * {{placeholder}} tokens are the only part the code depends on.
 */

export default {
  // Every response gets X-Request-Id, a one-line access log and (for cacheable reads) ETag/304:
  // see src/platform.mjs. The real router is handle() below.
  async fetch(request, env, ctx) {
    const response = await attachQuotaTimezone(await withPlatform(request, env, () => handle(request, env, ctx)), request);
    if (env.DICTIONARY_API_PRIVATE === '1' && request.headers.has('Authorization')) {
      const headers = new Headers(response.headers); headers.set('Cache-Control','private, no-store');
      return new Response(response.body,{status:response.status,headers});
    }
    return response;
  },

  // Cron Trigger (wrangler.toml [triggers]): builds the next dictionary snapshot when the data changed.
  // One small step per run so it fits the Workers Free limits; see src/snapshot.mjs. Never throws.
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runSnapshotTick(env));
  },
};

// Public reads with an origin-independent response. Keep the route's first value, defaults,
// and normalization, including the case of q (several responses echo it). Keys stay per hostname.
const EDGE_CACHE_PARAMS = {
  '/api/search': ['q', 'lang', 'limit', 'offset'],
  '/api/suggest': ['q', 'lang'],
  '/api/nearest': ['q', 'lang', 'limit'],
  '/api/word': ['q', 'lang'],
  '/api/browse': ['letter', 'lang', 'page', 'exclude'],
  '/api/stats': [],
  '/api/version': [],
  '/api/sitemap-words': ['lang', 'offset', 'limit'],
  '/api/word-of-the-day': ['date'],
  '/api/categories': ['lang'],
  '/api/recent': ['limit','include'],
  '/api/changelog': ['since'],
};
const PUBLIC_LIMITS = { '/api/search': [30, 200], '/api/nearest': [3, 10], '/api/sitemap-words': [45000, 45000], '/api/recent': [20,50] };
const CRAWLER_PATHS = Object.keys(EDGE_CACHE_PARAMS);
const CRAWLER_WINDOW = 60; // Keep in sync with the Wrangler rate-limit binding.

function publicCacheKey(url, params, epoch) {
  const key = new URL(url.pathname, url.origin);
  key.searchParams.set('__dictionary_cache', (epoch || '2') + (['/api/stats','/api/sitemap-words'].includes(url.pathname) ? '-metadata1' : ''));
  for (const name of params) {
    const value = url.searchParams.get(name);
    if (name === 'q') key.searchParams.set(name, (value || '').trim());
    else if (name === 'lang') key.searchParams.set(name, (url.pathname==='/api/categories' ? (value||'en').trim() : (value||'en')).toLowerCase());
    else if(name==='since') key.searchParams.set(name,parseInstant(value)||value||'');
    else if(name==='include') { const asked=(value||'').split(',').map(v=>v.trim().toLowerCase()).filter(Boolean); const include=['meanings','categories'].filter(v=>asked.includes(v)); key.searchParams.set(name,include.join(',')||(asked.length?'none':'')); }
    else if (name === 'offset' || name === 'limit' || name === 'page') {
      const [defaultLimit, maximum] = PUBLIC_LIMITS[url.pathname] || [];
      const defaultValue = name === 'offset' ? 0 : name === 'page' ? 1 : defaultLimit;
      const raw = parseInt(value || String(defaultValue), 10);
      const parsed = url.pathname==='/api/recent' && name==='limit' ? raw || defaultValue : raw;
      const clamped = Math.min(name === 'limit' ? maximum : Infinity,
        Math.max(name === 'offset' ? 0 : 1, parsed));
      key.searchParams.set(name, Number.isSafeInteger(clamped) ? String(clamped) : value);
    } else if (value) key.searchParams.set(name, value);
  }
  return key.href;
}

async function crawlerLimited(request, env) {
  if (env.DICTIONARY_CRAWLER_LIMIT === '0' || !env.DICTIONARY_CRAWLERS) return false;
  const agent = /\b(facebookexternalhit)\b/i.exec(request.headers.get('User-Agent') || '');
  if (!agent) return false;
  try {
    const { success } = await env.DICTIONARY_CRAWLERS.limit({ key: agent[1].toLowerCase() });
    return !success;
  } catch (_) {
    return false;
  }
}

async function handle(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname !== '/robots.txt' && isBlockedMetaCrawler(request)) return blockedMetaResponse();
    const accessDenied = await privateApiGate(request, env);
    if (accessDenied) return accessDenied;
    const corsHeaders = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, If-None-Match, X-Install-Id',
      'Access-Control-Expose-Headers': 'ETag, X-Request-Id, X-Edge-Cache, Retry-After, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset',
      'Access-Control-Max-Age': '86400',
    };

    const adminCorsHeaders = {
      'Access-Control-Allow-Origin': 'https://admindic.example.invalid',
      'Access-Control-Allow-Methods': 'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Allow-Credentials': 'true',
      'Access-Control-Max-Age': '86400',
    };

    if (request.method === 'OPTIONS') {
      const h = (url.pathname.startsWith('/api/admin/') || url.pathname.startsWith('/api/auth/')) ? adminCorsHeaders : corsHeaders;
      return new Response(null, { status: 204, headers: h });
    }

    if (url.pathname.startsWith('/api/auth/')) {
      try {
        return await handleAuth(request, url, env, ctx, adminCorsHeaders);
      } catch (err) {
        console.error('Top-level auth error:', err.message, err.stack);
        return new Response(JSON.stringify({ error: 'Internal server error', details: err.message }), {
          status: 500,
          headers: { 'Content-Type': 'application/json', ...adminCorsHeaders },
        });
      }
    }

    if (url.pathname.startsWith('/api/admin/')) {
      try {
        return await handleAdmin(request, url, env, ctx, adminCorsHeaders);
      } catch (err) {
        console.error('Top-level admin error:', err.message, err.stack);
        return new Response(JSON.stringify({ error: 'Internal server error', details: err.message }), {
          status: 500,
          headers: { 'Content-Type': 'application/json', ...adminCorsHeaders },
        });
      }
    }

    if (url.pathname === '/api/suggestions') {
      if (request.method !== 'POST') {
        return jsonResponse({ error: 'Method not allowed' }, 405, corsHeaders);
      }
      return await handleSuggestionSubmit(request, env, corsHeaders);
    }

    if (url.pathname === '/api/feedback') {
      if (request.method !== 'POST') {
        return jsonResponse({ error: 'Method not allowed' }, 405, corsHeaders);
      }
      return await handleFeedbackSubmit(request, env, ctx, corsHeaders);
    }

    // ── Android app endpoints (src/app.mjs): no accounts, X-Install-Id + per-IP/per-install limits ──
    const notAllowed = (allow) => apiError('Method not allowed', 405, { ...corsHeaders, Allow: allow }, { code: 'method_not_allowed' });
    if (url.pathname === '/api/app/feedback') {
      return request.method === 'POST' ? await handleAppFeedback(request, env, corsHeaders) : notAllowed('POST');
    }
    if (url.pathname === '/api/app/suggestions') {
      return request.method === 'POST' ? await handleAppSuggestionCreate(request, env, corsHeaders) : notAllowed('POST');
    }
    if (url.pathname.startsWith('/api/app/suggestions/')) {
      const id = url.pathname.slice('/api/app/suggestions/'.length);
      if (!/^\d{1,15}$/.test(id)) return jsonResponse({ error: 'Not found' }, 404, corsHeaders);
      return request.method === 'GET' ? await handleAppSuggestionStatus(request, env, corsHeaders, Number(id)) : notAllowed('GET');
    }
    // F3 Help translate (src/translate.mjs): off until HELP_TRANSLATE_ENABLED is "1"
    if (url.pathname === '/api/app/translate/tasks') {
      return request.method === 'GET' ? await handleTranslateTasks(request, url, env, corsHeaders) : notAllowed('GET');
    }
    if (url.pathname === '/api/app/translate/answers') {
      return request.method === 'POST' ? await handleTranslateAnswer(request, env, corsHeaders) : notAllowed('POST');
    }

    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return jsonResponse({ error: 'Method not allowed' }, 405, corsHeaders);
    }

    if (url.pathname === '/robots.txt') {
      const rules = ['User-agent: Meta-WebIndexer','User-agent: Meta-ExternalAgent','Disallow: /','','User-agent: *', ...CRAWLER_PATHS.map(path => `Disallow: ${path}`)].join('\n');
      return new Response(`${rules}\n`, { headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=3600' } });
    }

    if (env.DICTIONARY_API_PRIVATE === '1') {
      const p=url.searchParams;
      const q=(p.get('q')||'').trim();
      const offset=Number(p.get('offset')||0);
      const page=Number(p.get('page')||1);
      if (q.length>100 || !Number.isSafeInteger(offset) || offset<0 || !Number.isSafeInteger(page) || page<1)
        return apiError('Invalid request parameters',400,{...corsHeaders,'Cache-Control':'no-store'},{code:'invalid_request'});
      if ((url.pathname==='/api/search' && (offset>3000 || (!/[\p{L}\p{N}]/u.test(q) && q))) ||
          (url.pathname==='/api/browse' && (page>100 || (p.has('letter') && !(p.get('letter')||'').trim()) || (p.get('letter')||'').length>12 || (p.get('exclude')||'').length>60)) ||
          (url.pathname==='/api/updates' && offset>50000))
        return apiError('Request exceeds public API bounds',400,{...corsHeaders,'Cache-Control':'no-store'},{code:'invalid_request'});
    }
    const cacheParams = EDGE_CACHE_PARAMS[url.pathname];
    if (!cacheParams) return handlePublic(request, url, env, corsHeaders);

    const headers = { ...corsHeaders, 'X-Robots-Tag': 'noindex' };
    const read = async () => {
      if (await crawlerLimited(request, env)) {
        return tooMany('Too many crawler requests', null, { ...headers, 'Cache-Control': 'no-store' },
          { code: 'rate_limited', retryAfter: CRAWLER_WINDOW });
      }
      return handlePublic(request, url, env, headers);
    };
    // Use the same representation for GET and HEAD. The platform wrapper removes the HEAD body
    // after ETag processing so a HEAD cache fill also works for subsequent GET requests.
    const cacheRequest = env.DICTIONARY_API_PRIVATE === '1' || url.pathname === '/api/version' ? new Request(request.url) : request.method === 'HEAD' ? new Request(request.url, { headers: request.headers }) : request;
    return edgeCached(cacheRequest, ctx, read, { key: publicCacheKey(url, cacheParams, env.DICTIONARY_CACHE_EPOCH), report: true });
}

async function handlePublic(request, url, env, corsHeaders) {
    try {
      if (url.pathname === '/api/search')        return await handleSearch(url, env.DB, corsHeaders, env);
      if (url.pathname === '/api/suggest')        return await handleSuggest(url, env.DB, corsHeaders, env);
      if (url.pathname === '/api/headword-index' && env.DICTIONARY_API_PRIVATE === '1') return await headwordIndexResponse(env, corsHeaders);
      if (url.pathname === '/api/nearest')        return await handleNearest(url, env.DB, corsHeaders, env);
      if (url.pathname === '/api/word')           return await handleWord(url, env.DB, corsHeaders, env);
      if (url.pathname === '/api/browse')         return await handleBrowse(url, env.DB, corsHeaders);
      if (url.pathname === '/api/stats')          return env.DICTIONARY_API_PRIVATE === '1' || env.STATIC_SNAPSHOTS ? await staticStats(env, corsHeaders) : await handleStats(env.DB, corsHeaders);
      if (url.pathname === '/api/updates')        return await handleUpdates(url, env.DB, corsHeaders);
      if (url.pathname === '/api/version')        return await handleVersion(env.DB, corsHeaders, await staticManifest(env));
      if (url.pathname === '/api/categories')     return await handleCategories(url, env.DB, corsHeaders);
      if (url.pathname.startsWith('/api/categories/')) {
        const m = /^\/api\/categories\/(\d{1,15})\/words$/.exec(url.pathname);
        if (!m) return jsonResponse({ error: 'Not found' }, 404, corsHeaders);
        return await handleCategoryWords(url, env.DB, corsHeaders, Number(m[1]));
      }
      if (url.pathname === '/api/credits')        return await handleCredits(url, env, corsHeaders);
      if (url.pathname.startsWith('/api/credits/images/'))
        return await handleCreditImage(url, env, corsHeaders, url.pathname.slice('/api/credits/images/'.length));
      if (url.pathname === '/api/word-of-the-day') return await handleWordOfTheDay(url, env.DB, corsHeaders);
      if (url.pathname === '/api/recent')         return await handleRecent(url, env.DB, corsHeaders);
      if (url.pathname === '/api/changelog')      return await handleChangelog(url, env.DB, corsHeaders);
      if (url.pathname === '/api/snapshot')       return await handleSnapshotInfo(request, env, corsHeaders);
      if (url.pathname.startsWith('/api/snapshot/'))
        return await handleSnapshotFile(request, env, corsHeaders, url.pathname.slice('/api/snapshot/'.length));
      if (url.pathname === '/api/sitemap-words')  return env.DICTIONARY_API_PRIVATE === '1' || env.STATIC_SNAPSHOTS ? await staticSitemap(url, env, corsHeaders) : await handleSitemapWords(url, env.DB, corsHeaders);
      if (url.pathname === '/api/health') return await handleHealth(url, env.DB, corsHeaders);
      if (url.pathname === '/api/openapi.json')
        return jsonResponse(buildOpenApi(), 200, { ...corsHeaders, 'Cache-Control': 'public, max-age=300' });
      if (url.pathname === '/api/public-config')
        return jsonResponse({ turnstile_site_key: env.TURNSTILE_SITE_KEY || '', help_translate: translateEnabled(env) }, 200, { ...corsHeaders, 'Cache-Control': 'public, max-age=300' });

      if (url.pathname === '/' || url.pathname === '') {
        return new Response(`<!DOCTYPE html><html><head><title>Mara Dictionary API</title></head><body>
          <h1>Mara Dictionary API</h1><p>Endpoints:</p><ul>
          <li><a href="/api/health">/api/health</a></li>
          <li><a href="/api/search?q=water&lang=en">/api/search?q=water&lang=en</a></li>
          <li><a href="/api/search?q=ti&lang=mrh">/api/search?q=ti&lang=mrh</a></li>
          </ul></body></html>`, { status: 200, headers: { 'Content-Type': 'text/html', ...corsHeaders } });
      }

      return jsonResponse({ error: 'Not found' }, 404, corsHeaders);
    } catch (err) {
      console.error('Worker error:', err);
      return dailyQuotaResponse(err, corsHeaders) || apiError('Internal server error',500,{...corsHeaders,'Cache-Control':'no-store'},{code:'internal_error'});
    }
}

// Runs `sql`; when a column added by a newer migration does not exist yet ("no such column") runs
// `legacySql` instead, so deploying the Worker BEFORE the migration never breaks an admin screen.
async function allWithLegacyFallback(db, sql, legacySql, bindings) {
  try {
    return (await db.prepare(sql).bind(...bindings).all()).results;
  } catch (err) {
    if (!/no such column/i.test(err.message)) throw err;
    return (await db.prepare(legacySql).bind(...bindings).all()).results;
  }
}

// A suggestion row as the admin API and the audit log may see it: never the install hash.
function publicSuggestionRow(row) {
  if (!row) return row;
  const { install_hash, ...rest } = row;
  return rest;
}

// GET /api/health - liveness. `?deep=1` also proves the database answers (SELECT 1).
async function handleHealth(url, db, corsHeaders) {
  const timestamp = new Date().toISOString();
  if (url.searchParams.get('deep') !== '1') return jsonResponse({ status: 'ok', timestamp }, 200, corsHeaders);
  try {
    await db.prepare('SELECT 1 AS ok').first();
    return jsonResponse({ status: 'ok', timestamp, database: 'ok' }, 200, { ...corsHeaders, 'Cache-Control': 'no-store' });
  } catch (err) {
    console.error('[health] database check failed:', err && err.message);
    return dailyQuotaResponse(err, corsHeaders) || jsonResponse(
      { status: 'error', timestamp, database: 'error', error: 'Database unavailable', code: 'database_unavailable' },
      503, { ...corsHeaders, 'Cache-Control': 'no-store' });
  }
}

// ═══════════════════════════════════════════════════════════════
// PASSWORD HASHING (PBKDF2-SHA256 via Web Crypto — no external deps)
// ═══════════════════════════════════════════════════════════════

const PBKDF2_ITERATIONS = 100000;

function toBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}
function fromBase64(b64) {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
function toHex(bytes) {
  return Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join('');
}
async function sha256Hex(str) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
  return toHex(new Uint8Array(digest));
}
function generateToken() {
  return toBase64(crypto.getRandomValues(new Uint8Array(32))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// 7-character alphanumeric OTP (uppercase letters + digits), e.g. "K7MPQ45".
const OTP_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const OTP_LENGTH = 7;
function generateOtp() {
  const bytes = crypto.getRandomValues(new Uint8Array(OTP_LENGTH));
  let out = '';
  for (let i = 0; i < OTP_LENGTH; i++) out += OTP_ALPHABET[bytes[i] % OTP_ALPHABET.length];
  return out;
}

async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const keyMaterial = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
  const derived = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations: PBKDF2_ITERATIONS, hash: 'SHA-256' }, keyMaterial, 256
  );
  return `pbkdf2$${PBKDF2_ITERATIONS}$${toBase64(salt)}$${toBase64(new Uint8Array(derived))}`;
}

async function verifyPassword(password, stored) {
  if (!stored) return false;
  const parts = stored.split('$');
  if (parts.length !== 4 || parts[0] !== 'pbkdf2') return false;
  const iterations = parseInt(parts[1], 10);
  const salt = fromBase64(parts[2]);
  const expected = parts[3];
  const keyMaterial = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
  const derived = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt, iterations, hash: 'SHA-256' }, keyMaterial, 256);
  const actual = toBase64(new Uint8Array(derived));
  if (actual.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < actual.length; i++) diff |= actual.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

// ═══════════════════════════════════════════════════════════════
// PROFILE AVATARS — fixed set of 7 pregenerated presets; no arbitrary
// URLs are accepted, so profile pictures can't be used to hotlink or
// leak requests to third-party image hosts.
// ═══════════════════════════════════════════════════════════════

const AVATAR_PRESETS = [1, 2, 3, 4, 5, 6, 7].map(n => `/avatars/avatar-${n}.svg`);

// ═══════════════════════════════════════════════════════════════
// SESSIONS (cookie-based login — replaces Cloudflare Access)
// ═══════════════════════════════════════════════════════════════

const SESSION_COOKIE_NAME = 'admin_session';
const SESSION_DURATION_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const PASSWORD_TOKEN_DURATION_MS = 24 * 60 * 60 * 1000; // 24 hours

function parseCookies(request) {
  const header = request.headers.get('Cookie') || '';
  const out = {};
  header.split(';').forEach(part => {
    const idx = part.indexOf('=');
    if (idx === -1) return;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) { try { out[k] = decodeURIComponent(v); } catch (_) { /* malformed cookie ignored */ } }
  });
  return out;
}

function sessionCookieHeader(token) {
  return `${SESSION_COOKIE_NAME}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${Math.floor(SESSION_DURATION_MS / 1000)}`;
}
function clearSessionCookieHeader() {
  return `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
}

// Only coarse, finite labels are stored for new sessions. No IP or precise location.
function deviceLabels(ua) {
  const u = String(ua || '').slice(0, 255);
  const device = /iPad|Tablet|Android(?!.*Mobile)/i.test(u) ? 'Tablet'
    : /Mobile|iPhone|Android/i.test(u) ? 'Phone' : /Windows|Macintosh|Linux|CrOS/i.test(u) ? 'Computer' : 'Unknown device';
  const browser = /Edg(?:A|iOS)?\//i.test(u) ? 'Edge' : /OPR\/|Opera/i.test(u) ? 'Opera'
    : /Firefox\/|FxiOS\//i.test(u) ? 'Firefox' : /Chrome\/|CriOS\//i.test(u) ? 'Chrome'
    : /Safari\//i.test(u) ? 'Safari' : 'Unknown browser';
  return { device, browser };
}
function coarseCountry(request) {
  const c = request.cf?.country;
  return typeof c === 'string' && /^[A-Z]{2}$/.test(c) && c !== 'XX' && c !== 'T1' ? c : null;
}
async function createSession(db, userId, request, expectedPasswordHash, mfaVersion = null) {
  const token = generateToken();
  const tokenHash = await sha256Hex(token);
  const expiresAt = new Date(Date.now() + SESSION_DURATION_MS).toISOString();
  const {device,browser} = deviceLabels(request.headers.get('User-Agent'));
  const publicId = Array.from(crypto.getRandomValues(new Uint8Array(16)), b=>b.toString(16).padStart(2,'0')).join('');
  const created = await db.prepare(
    `INSERT INTO admin_sessions (token_hash, user_id, expires_at, public_id, device_label, browser_label, country_code)
     SELECT ?1, id, ?3, ?4, ?5, ?6, ?7 FROM admin_users WHERE id = ?2 AND status = 'approved' AND password_hash = ?8
       AND ((?9 IS NULL AND NOT EXISTS(SELECT 1 FROM admin_mfa WHERE user_id=admin_users.id))
         OR EXISTS(SELECT 1 FROM admin_mfa WHERE user_id=admin_users.id AND version=?9))`
  ).bind(tokenHash, userId, expiresAt, publicId, device, browser, coarseCountry(request), expectedPasswordHash, mfaVersion).run();
  return created.meta.changes ? token : null;
}

async function validateSession(db, token) {
  if (!token) return null;
  const tokenHash = await sha256Hex(token);
  const row = await db.prepare(`
    SELECT s.token_hash, s.public_id, u.id AS user_id, s.expires_at, s.last_seen_at, u.email, u.role, u.status,
           u.username, u.display_name, u.avatar_url
    FROM admin_sessions s JOIN admin_users u ON u.id = s.user_id
    WHERE s.token_hash = ?1
  `).bind(tokenHash).first();
  if (!row) return null;
  if (new Date(row.expires_at).getTime() < Date.now()) {
    await db.prepare('DELETE FROM admin_sessions WHERE token_hash = ?1').bind(tokenHash).run();
    return null;
  }
  try {
    // Throttle existing activity updates rather than add any polling/writes.
    const seen = Date.parse(String(row.last_seen_at || '').replace(' ', 'T') + (/Z|[+-]\d\d:\d\d$/.test(row.last_seen_at || '') ? '' : 'Z'));
    if (!Number.isFinite(seen) || Date.now() - seen >= 5*60_000) {
      await db.prepare('UPDATE admin_sessions SET last_seen_at = ?1 WHERE token_hash = ?2')
        .bind(new Date().toISOString(), tokenHash).run();
    }
  } catch (_) { /* non-critical */ }
  return row;
}

async function destroySession(db, token) {
  if (!token) return;
  await db.prepare('DELETE FROM admin_sessions WHERE token_hash = ?1').bind(await sha256Hex(token)).run();
}

// ═══════════════════════════════════════════════════════════════
// AUTHORIZATION MIDDLEWARE
// ═══════════════════════════════════════════════════════════════

async function authenticateAdmin(request, db) {
  const token = parseCookies(request)[SESSION_COOKIE_NAME];
  if (!token) {
    return { error: 'Authentication required. Please log in.', status: 401 };
  }

  const session = await validateSession(db, token);
  if (!session) {
    return { error: 'Session expired or invalid. Please log in again.', status: 401 };
  }
  if (session.status !== 'approved') {
    return {
      error: session.status === 'pending'
        ? 'Your account is pending approval.'
        : session.status === 'rejected'
          ? 'Your account request was rejected.'
          : 'Your account has been banned.',
      status: 403,
    };
  }

  return {
    email: session.email, role: session.role, userId: session.user_id, status: session.status,
    username: session.username, displayName: session.display_name, avatarUrl: session.avatar_url,
    sessionToken: token, sessionId: session.public_id,
  };
}

// ═══════════════════════════════════════════════════════════════
// RBAC — central permission map
// ═══════════════════════════════════════════════════════════════

// Note: 'feedback.manage' is intentionally granted only via admin's '*' —
// it must not be added to any other role's array below, since the Feedback
// Inbox is restricted to the highest admin role (Super Admin) only.
const PERMISSIONS = {
  admin: ['*'],
  manager: [
    'users.manage', 'entries.create', 'entries.edit', 'entries.archive', 'entries.publish', 'revisions.review',
    'audit.read', 'taxonomy.manage', 'enrichment.manage', 'suggestions.manage', 'credits.manage',
    'translate.review', 'translate.manage',
  ],
  editor: ['entries.create', 'entries.edit', 'entries.publish', 'enrichment.manage', 'suggestions.manage', 'translate.review'],
  reviewer: ['revisions.review', 'entries.archive', 'entries.publish', 'audit.read', 'suggestions.manage', 'translate.review'],
  translator: ['entries.create', 'entries.propose', 'enrichment.manage', 'suggestions.manage'],
  viewer: ['entries.read'],
};

function canManageRole(actor, target) {
  return actor === 'admin' || (actor === 'manager' && ['viewer','translator','reviewer','editor'].includes(target));
}
function can(role, action) {
  const perms = PERMISSIONS[role];
  if (!perms) return false;
  return perms.includes('*') || perms.includes(action);
}

// ═══════════════════════════════════════════════════════════════
// CONTRIBUTION BADGES — auto-awarded, shown on the profile page
// The catalog lives here (not in a DB table) so it's easy to add/tune
// badges by editing code; which badges a user has actually unlocked is
// persisted in admin_badges so the earned date stays fixed once won.
// `check` receives the same stats shape built in the profile handler.
// ═══════════════════════════════════════════════════════════════

const BADGE_DEFINITIONS = [
  { key: 'first_entry', name: 'First Entry', icon: '🌱', category: 'Entries',
    description: 'Created your first dictionary entry.', check: s => s.entries_created >= 1 },
  { key: 'contributor', name: 'Contributor', icon: '✍️', category: 'Entries',
    description: 'Created 10 dictionary entries.', check: s => s.entries_created >= 10 },
  { key: 'prolific_editor', name: 'Prolific Editor', icon: '📚', category: 'Entries',
    description: 'Created 50 dictionary entries.', check: s => s.entries_created >= 50 },
  { key: 'dictionary_champion', name: 'Dictionary Champion', icon: '🏆', category: 'Entries',
    description: 'Created 200 dictionary entries.', check: s => s.entries_created >= 200 },

  { key: 'first_approval', name: 'First Approval', icon: '✅', category: 'Reviewing',
    description: 'Approved your first revision.', check: s => s.revisions_approved >= 1 },
  { key: 'trusted_reviewer', name: 'Trusted Reviewer', icon: '🛡️', category: 'Reviewing',
    description: 'Approved 10 revisions.', check: s => s.revisions_approved >= 10 },
  { key: 'suggestion_handler', name: 'Suggestion Handler', icon: '💡', category: 'Reviewing',
    description: 'Handled 25 community suggestions.', check: s => s.suggestions_handled >= 25 },

  { key: 'helpful_hand', name: 'Helpful Hand', icon: '🤝', category: 'Feedback',
    description: 'Replied to 5 feedback messages.', check: s => s.feedback_replies_sent >= 5 },
  { key: 'community_voice', name: 'Community Voice', icon: '📣', category: 'Feedback',
    description: 'Replied to 25 feedback messages.', check: s => s.feedback_replies_sent >= 25 },

  { key: 'three_months_in', name: '3 Months In', icon: '⏳', category: 'Tenure',
    description: 'An approved admin for 90 days.', check: s => s.tenure_days >= 90 },
  { key: 'one_year_strong', name: '1 Year Strong', icon: '🎖️', category: 'Tenure',
    description: 'An approved admin for a full year.', check: s => s.tenure_days >= 365 },
];

// Awards any newly-eligible badges (idempotent — UNIQUE(user_id, badge_key)
// backed by INSERT OR IGNORE) and returns every badge the user has earned,
// oldest first.
async function evaluateAndAwardBadges(db, targetId, stats) {
  const eligible = BADGE_DEFINITIONS.filter(b => b.check(stats));
  for (const badge of eligible) {
    await db.prepare('INSERT OR IGNORE INTO admin_badges (user_id, badge_key) VALUES (?1, ?2)')
      .bind(targetId, badge.key).run();
  }

  const { results } = await db.prepare(
    'SELECT badge_key, earned_at FROM admin_badges WHERE user_id = ?1 ORDER BY earned_at ASC'
  ).bind(targetId).all();

  return results
    .map(row => {
      const def = BADGE_DEFINITIONS.find(b => b.key === row.badge_key);
      return def ? { ...def, check: undefined, earned_at: row.earned_at } : null;
    })
    .filter(Boolean);
}

// ═══════════════════════════════════════════════════════════════
// PUBLIC AUTH ENDPOINTS — register, login, logout, set-password
// ═══════════════════════════════════════════════════════════════

async function createPasswordToken(db, userId) {
  const token = generateToken();
  const tokenHash = await sha256Hex(token);
  const expiresAt = new Date(Date.now() + PASSWORD_TOKEN_DURATION_MS).toISOString();
  await db.prepare(
    'INSERT INTO admin_password_tokens (token_hash, user_id, expires_at) VALUES (?1, ?2, ?3)'
  ).bind(tokenHash, userId, expiresAt).run();
  return token;
}

// Rate limiting lives in src/ratelimit.mjs. `key` is ALWAYS the keyed hash from
// limiterKey(env, scope, rawValue) - raw IPs/emails are never written to the database.
// `column` is 'ip_hash' for every table except otp_email_rate_limits ('email').
// The wrappers return the window state {ok, limit, remaining, reset}; answer a refusal with tooMany(...).
function checkLoginRateLimit(db, key) {
  return windowRateLimit(db, 'admin_login_rate_limits', key, 20, 3600_000);
}

function checkGenericRateLimit(db, table, key, maxPerWindow, windowMs, column = 'ip_hash') {
  return windowRateLimit(db, table, key, maxPerWindow, windowMs, column);
}

async function handleAuth(request, url, env, ctx, corsHeaders) {
  const db = env.DB;
  const method = request.method;

  try {
    if (url.pathname === '/api/auth/request-otp' && method === 'POST') {
      return await handleRequestOtp(request, db, env, ctx, corsHeaders);
    }
    if (url.pathname === '/api/auth/verify-otp' && method === 'POST') {
      return await handleVerifyOtp(request, db, corsHeaders);
    }
    if (url.pathname === '/api/auth/register' && method === 'POST') {
      return await handleRegister(request, db, env, ctx, corsHeaders);
    }
    if (url.pathname === '/api/auth/login' && method === 'POST') {
      return await handleLogin(request, db, corsHeaders, env);
    }
    if (url.pathname === '/api/auth/mfa' && method === 'POST') {
      try{return await completeMfaLogin(request, db, corsHeaders, env);}
      catch{return jsonResponse({error:'Verification unavailable'},503,mfaNoStore(corsHeaders));}
    }
    if (url.pathname === '/api/auth/logout' && method === 'POST') {
      return await handleLogout(request, db, corsHeaders);
    }
    if (url.pathname === '/api/auth/set-password' && method === 'POST') {
      return await handleSetPassword(request, db, corsHeaders);
    }
    if (url.pathname === '/api/auth/forgot-password' && method === 'POST') {
      return await handleForgotPassword(request, db, env, ctx, corsHeaders);
    }
    return jsonResponse({ error: 'Not found' }, 404, corsHeaders);
  } catch (err) {
    console.error('Auth handler error:', err.message, err.stack);
    return jsonResponse({ error: 'Internal server error', details: err.message }, 500, corsHeaders);
  }
}

const OTP_DURATION_MS = 10 * 60 * 1000; // 10 minutes
const OTP_MAX_ATTEMPTS = 5;

// POST /api/auth/request-otp { name, email, turnstile_token }
// Step 1 of registration: proves the email is real/reachable before any
// admin_users row is created — sends a 7-char alphanumeric code by email.
async function handleRequestOtp(request, db, env, ctx, corsHeaders) {
  let body;
  try { body = await request.json(); } catch { return jsonResponse({ error: 'Invalid JSON body' }, 400, corsHeaders); }

  const emailAddr = String(body.email || '').trim().toLowerCase();
  const name = String(body.name || '').trim();
  const turnstileToken = String(body.turnstile_token || '').trim();

  if (!emailAddr || !/^\S+@\S+\.\S+$/.test(emailAddr))
    return jsonResponse({ error: 'Valid email is required' }, 400, corsHeaders);
  if (!name) return jsonResponse({ error: 'Name is required' }, 400, corsHeaders);
  if (!turnstileToken) return jsonResponse({ error: 'Missing Turnstile token' }, 400, corsHeaders);

  const turnstileSecret = env.TURNSTILE_SECRET;
  if (!turnstileSecret) return jsonResponse({ error: 'Registration is not available right now' }, 503, corsHeaders);

  const clientIp = request.headers.get('CF-Connecting-IP') || undefined;
  const turnstileCheck = await verifyTurnstile(turnstileToken, turnstileSecret, clientIp);
  if (!turnstileCheck.success)
    return jsonResponse({ error: 'Verification failed. Please try again.' }, 400, corsHeaders);

  const ipLimit = await checkGenericRateLimit(db, 'otp_request_rate_limits', await limiterKey(env, 'daily', clientIp), 5, 15 * 60_000);
  if (!ipLimit.ok) return tooMany('Too many requests. Please try again later.', ipLimit, corsHeaders);

  // Separate cap: at most 7 registration OTP requests per email per day,
  // regardless of IP — stops a single inbox from being spammed with codes.
  const emailLimit = await checkGenericRateLimit(db, 'otp_email_rate_limits', await limiterKey(env, 'stable', emailAddr), 7, 24 * 3600_000, 'email');
  if (!emailLimit.ok) return tooMany('Too many verification code requests for this email today. Please try again tomorrow.', emailLimit, corsHeaders);

  try {
    const existing = await db.prepare('SELECT id FROM admin_users WHERE LOWER(email) = ?1').bind(emailAddr).first();
    if (existing) return jsonResponse({ error: 'An account with this email already exists' }, 409, corsHeaders);

    const otp = generateOtp();
    const otpHash = await sha256Hex(otp);
    const expiresAt = new Date(Date.now() + OTP_DURATION_MS).toISOString();

    // Only one active code per email at a time.
    await db.batch([
      db.prepare('DELETE FROM registration_otps WHERE email = ?1 AND consumed_at IS NULL').bind(emailAddr),
      db.prepare(`INSERT INTO registration_otps (email, name, otp_hash, expires_at) VALUES (?1, ?2, ?3, ?4)`).bind(emailAddr, name, otpHash, expiresAt),
    ]);

    ctx.waitUntil(sendTemplateEmail(env, 'otp_verification', 'user', emailAddr, { name, otp, expires_in: '10 minutes' }));

    return jsonResponse({ success: true, message: 'Verification code sent. Please check your email.' }, 200, corsHeaders);
  } catch (err) {
    return jsonResponse({ error: 'Database error' }, 500, corsHeaders);
  }
}

// POST /api/auth/verify-otp { email, otp } — step 2 of registration.
async function handleVerifyOtp(request, db, corsHeaders) {
  let body;
  try { body = await request.json(); } catch { return jsonResponse({ error: 'Invalid JSON body' }, 400, corsHeaders); }

  const emailAddr = String(body.email || '').trim().toLowerCase();
  const otp = String(body.otp || '').trim().toUpperCase();
  if (!emailAddr || !otp) return jsonResponse({ error: 'Email and code are required' }, 400, corsHeaders);

  try {
    const row = await db.prepare(
      'SELECT * FROM registration_otps WHERE email = ?1 AND consumed_at IS NULL ORDER BY created_at DESC LIMIT 1'
    ).bind(emailAddr).first();

    if (!row) return jsonResponse({ error: 'No verification code found for this email. Please request a new one.' }, 400, corsHeaders);
    if (new Date(row.expires_at).getTime() < Date.now())
      return jsonResponse({ error: 'This code has expired. Please request a new one.' }, 400, corsHeaders);
    if (row.attempts >= OTP_MAX_ATTEMPTS)
      // Not a time window: Retry-After is when this code expires (a new code can be requested sooner).
      return tooMany('Too many incorrect attempts. Please request a new code.', null, corsHeaders,
        { retryAfter: (new Date(row.expires_at).getTime() - Date.now()) / 1000 });

    if (row.verified_at) return jsonResponse({ error: 'Code already verified. Request a new code if needed.' }, 400, corsHeaders);

    const otpHash = await sha256Hex(otp);
    if (otpHash !== row.otp_hash) {
      await db.prepare('UPDATE registration_otps SET attempts = attempts + 1 WHERE id = ?1 AND verified_at IS NULL AND consumed_at IS NULL').bind(row.id).run();
      const remaining = OTP_MAX_ATTEMPTS - (row.attempts + 1);
      return jsonResponse({ error: `Incorrect code. ${Math.max(remaining, 0)} attempt(s) remaining.` }, 400, corsHeaders);
    }

    const proof = generateToken();
    const now = new Date().toISOString();
    const result = await db.prepare('UPDATE registration_otps SET verified_at = ?1, proof_hash = ?2 WHERE id = ?3 AND verified_at IS NULL AND consumed_at IS NULL AND expires_at > ?1 AND attempts < ?4')
      .bind(now, await sha256Hex(proof), row.id, OTP_MAX_ATTEMPTS).run();
    if (!result.meta.changes) return jsonResponse({ error: 'Verification expired or already used. Request a new code.' }, 400, corsHeaders);
    return jsonResponse({ success: true, registration_proof: proof }, 200, { ...corsHeaders, 'Cache-Control': 'no-store' });
  } catch (err) {
    return jsonResponse({ error: 'Database error' }, 500, corsHeaders);
  }
}

// POST /api/auth/register { email, username, password, confirm_password }
// Step 3: completes registration using a previously-verified OTP for `email`.
async function handleRegister(request, db, env, ctx, corsHeaders) {
  let body;
  try { body = await request.json(); } catch { return jsonResponse({ error: 'Invalid JSON body' }, 400, corsHeaders); }

  const emailAddr = String(body.email || '').trim().toLowerCase();
  const username = String(body.username || '').trim();
  const password = String(body.password || '');
  const confirmPassword = String(body.confirm_password || '');
  const proof = String(body.registration_proof || '');
  if (!proof || proof.length > 128) return jsonResponse({ error: 'Please verify your email first.' }, 400, corsHeaders);

  if (!emailAddr || !/^\S+@\S+\.\S+$/.test(emailAddr))
    return jsonResponse({ error: 'Valid email is required' }, 400, corsHeaders);
  if (!username || !/^[a-zA-Z0-9_.-]{3,30}$/.test(username))
    return jsonResponse({ error: 'Username must be 3-30 characters (letters, numbers, _ . -)' }, 400, corsHeaders);
  if (password.length < 10) return jsonResponse({ error: 'Password must be at least 10 characters' }, 400, corsHeaders);
  if (password !== confirmPassword) return jsonResponse({ error: 'Passwords do not match' }, 400, corsHeaders);

  try {
    const proofHash = await sha256Hex(proof);
    const otpRow = await db.prepare(
      'SELECT id, name, expires_at FROM registration_otps WHERE email = ?1 AND proof_hash = ?2 AND consumed_at IS NULL AND verified_at IS NOT NULL ORDER BY created_at DESC LIMIT 1'
    ).bind(emailAddr, proofHash).first();
    if (!otpRow) return jsonResponse({ error: 'Please verify your email first.' }, 400, corsHeaders);
    if (new Date(otpRow.expires_at).getTime() < Date.now())
      return jsonResponse({ error: 'Your verification has expired. Please start again.' }, 400, corsHeaders);

    const existing = await db.prepare('SELECT id FROM admin_users WHERE LOWER(email) = ?1').bind(emailAddr).first();
    if (existing) return jsonResponse({ error: 'An account with this email already exists' }, 409, corsHeaders);

    const passwordHash = await hashPassword(password);
    const now = new Date().toISOString();
    const [created] = await db.batch([
      db.prepare(`INSERT INTO admin_users (email, role, status, password_hash, password_set_at, display_name, username)
        SELECT email, 'viewer', 'pending', ?1, ?2, name, ?3 FROM registration_otps
        WHERE id = ?4 AND email = ?5 AND proof_hash = ?6 AND consumed_at IS NULL AND verified_at IS NOT NULL AND expires_at > ?2`)
        .bind(passwordHash, now, username, otpRow.id, emailAddr, proofHash),
      db.prepare(`UPDATE registration_otps SET consumed_at = ?1, proof_hash = NULL WHERE id = ?2
        AND EXISTS(SELECT 1 FROM admin_users WHERE email = ?3 AND password_hash = ?4)`)
        .bind(now, otpRow.id, emailAddr, passwordHash),
    ]);
    if (!created.meta.changes) return jsonResponse({ error: 'Verification expired or already used.' }, 400, corsHeaders);

    ctx.waitUntil(notifyAdminEvent(env, db, 'registered', { targetEmail: emailAddr, targetName: otpRow.name }));

    return jsonResponse({
      success: true,
      message: 'Registration submitted. An administrator will review your request.',
    }, 201, corsHeaders);
  } catch (err) {
    if (err.message.includes('UNIQUE') && err.message.includes('username'))
      return jsonResponse({ error: 'Username already taken' }, 409, corsHeaders);
    if (err.message.includes('UNIQUE'))
      return jsonResponse({ error: 'An account with this email already exists' }, 409, corsHeaders);
    return jsonResponse({ error: 'Database error' }, 500, corsHeaders);
  }
}

// POST /api/auth/forgot-password { email } — self-service reset request for
// an already-approved account. Always returns a generic success message
// regardless of whether the email exists, to avoid account enumeration.
async function handleForgotPassword(request, db, env, ctx, corsHeaders) {
  let body;
  try { body = await request.json(); } catch { return jsonResponse({ error: 'Invalid JSON body' }, 400, corsHeaders); }

  const emailAddr = String(body.email || '').trim().toLowerCase();
  if (!emailAddr || !/^\S+@\S+\.\S+$/.test(emailAddr))
    return jsonResponse({ error: 'Valid email is required' }, 400, corsHeaders);

  const clientIp = request.headers.get('CF-Connecting-IP') || null;
  const resetLimit = await checkGenericRateLimit(db, 'forgot_password_rate_limits', await limiterKey(env, 'daily', clientIp), 5, 60 * 60_000);
  if (!resetLimit.ok) return tooMany('Too many requests. Please try again later.', resetLimit, corsHeaders);

  const genericResponse = { success: true, message: 'If that email is registered, a password reset link has been sent.' };

  try {
    const user = await db.prepare(
      "SELECT id, email, username, display_name FROM admin_users WHERE LOWER(email) = ?1 AND status = 'approved'"
    ).bind(emailAddr).first();

    if (user) {
      const token = await createPasswordToken(db, user.id);
      const resetLink = `${(emailTemplates.brand && emailTemplates.brand.dashboard_url) || ''}/?set-password=${token}`;
      ctx.waitUntil(sendTemplateEmail(env, 'password_reset', 'user', user.email, {
        name: user.display_name || user.username || user.email,
        reset_link: resetLink,
        expires_in: '24 hours',
      }));
    }

    return jsonResponse(genericResponse, 200, corsHeaders);
  } catch (err) {
    // Still return the generic response — never leak DB errors that could
    // hint at whether the email exists.
    console.error('[forgot-password] error:', err.message);
    return jsonResponse(genericResponse, 200, corsHeaders);
  }
}

const mfaNoStore = headers => ({...headers,'Cache-Control':'private, no-store'});
const genericMfaFailure = headers => jsonResponse({error:'Verification failed. Try again or sign in again.'},400,mfaNoStore(headers));
async function mfaLimit(db,env,userId) {
  // Atomic per-account cap, fail closed; one indexed row per enrolled/attempting user.
  try {
    const window=Math.floor(Date.now()/3600_000);
    const result=await db.prepare(`INSERT INTO admin_mfa_limits(user_id,window_start,count) VALUES(?1,?2,1)
      ON CONFLICT(user_id) DO UPDATE SET window_start=excluded.window_start,
        count=CASE WHEN window_start<>excluded.window_start THEN 1 ELSE count+1 END
      WHERE window_start<>excluded.window_start OR count<10`).bind(userId,window).run();
    return {ok:!!result.meta.changes,limit:10,remaining:null,reset:Math.ceil((3600_000-Date.now()%3600_000)/1000)};
  }catch{return {ok:false,limit:10,remaining:0,reset:60};}
}
async function completeMfaLogin(request,db,headers,env){
 let body;try{body=await request.json();}catch{return genericMfaFailure(headers);}
 const challenge=String(body.challenge||'');
 if(!/^[a-f0-9]{64}$/.test(challenge))return genericMfaFailure(headers);
 if(!await mfa.configured(env))return jsonResponse({error:'Verification unavailable'},503,mfaNoStore(headers));
 const hash=await mfa.sha(challenge),now=new Date().toISOString();
 const row=await db.prepare(`SELECT c.*,u.password_hash,u.role,m.secret_cipher,m.last_step FROM admin_mfa_challenges c
   JOIN admin_users u ON u.id=c.user_id JOIN admin_mfa m ON m.user_id=c.user_id AND m.version=c.version
   WHERE c.challenge_hash=?1 AND c.consumed_at IS NULL AND c.expires_at>?2 AND c.attempts<5 AND u.status='approved'`).bind(hash,now).first();
 if(!row)return genericMfaFailure(headers);
 const limit=await mfaLimit(db,env,row.user_id);if(!limit.ok)return tooMany('Too many attempts. Try later.',limit,mfaNoStore(headers));
 const attempt=await db.prepare('UPDATE admin_mfa_challenges SET attempts=attempts+1 WHERE challenge_hash=?1 AND consumed_at IS NULL AND expires_at>?2 AND attempts<5').bind(hash,now).run();
 if(!attempt.meta.changes)return genericMfaFailure(headers);
 const factor=await mfa.consumeFactor(db,env,row,body.code);if(!factor)return genericMfaFailure(headers);
 const used=await db.prepare('UPDATE admin_mfa_challenges SET consumed_at=?1 WHERE challenge_hash=?2 AND consumed_at IS NULL AND expires_at>?1').bind(new Date().toISOString(),hash).run();
 if(!used.meta.changes)return genericMfaFailure(headers);
 const token=await createSession(db,row.user_id,request,row.password_hash,row.version);
 if(!token)return genericMfaFailure(headers);
 if(factor==='recovery')await db.prepare('DELETE FROM admin_sessions WHERE user_id=?1 AND token_hash<>?2').bind(row.user_id,await sha256Hex(token)).run();
 return jsonResponse({success:true,role:row.role},200,{...mfaNoStore(headers),'Set-Cookie':sessionCookieHeader(token)});
}
async function handleLogin(request, db, corsHeaders, env) {
  let body;
  try { body = await request.json(); } catch { return jsonResponse({ error: 'Invalid JSON body' }, 400, corsHeaders); }

  const emailAddr = String(body.email || '').trim().toLowerCase();
  const password = String(body.password || '');
  if (!emailAddr || !password) return jsonResponse({ error: 'Email and password are required' }, 400, corsHeaders);

  const clientIp = request.headers.get('CF-Connecting-IP') || null;
  const loginLimit = await checkLoginRateLimit(db, await limiterKey(env, 'daily', clientIp));
  if (!loginLimit.ok) return tooMany('Too many login attempts. Please try again later.', loginLimit, corsHeaders);

  try {
    const user = await db.prepare(
      'SELECT id, email, role, status, password_hash FROM admin_users WHERE LOWER(email) = ?1'
    ).bind(emailAddr).first();

    const validPassword = (user && user.password_hash) ? await verifyPassword(password, user.password_hash) : false;
    if (!user || !validPassword) {
      return jsonResponse({ error: 'Invalid email or password' }, 401, corsHeaders);
    }

    if (user.status !== 'approved') {
      const messages = {
        pending: 'Your account is pending approval. An administrator will review your request.',
        rejected: 'Your account request was rejected.',
        banned: 'Your account has been banned.',
      };
      return jsonResponse({ error: messages[user.status] || 'Access denied', account_status: user.status }, 403, corsHeaders);
    }

    const enrolled = await db.prepare('SELECT version FROM admin_mfa WHERE user_id=?1').bind(user.id).first();
    if(enrolled){
      if(!await mfa.configured(env))return jsonResponse({error:'Verification unavailable'},503,mfaNoStore(corsHeaders));
      const challenge=mfa.randomToken(),hash=await mfa.sha(challenge),now=new Date().toISOString();
      const expires=new Date(Date.now()+5*60_000).toISOString();
      await db.batch([
        db.prepare('DELETE FROM admin_mfa_challenges WHERE user_id=?1').bind(user.id),
        db.prepare(`INSERT INTO admin_mfa_challenges(challenge_hash,user_id,version,expires_at)
          SELECT ?1,u.id,m.version,?2 FROM admin_users u JOIN admin_mfa m ON m.user_id=u.id
          WHERE u.id=?3 AND u.status='approved' AND u.password_hash=?4 AND m.version=?5`).bind(hash,expires,user.id,user.password_hash,enrolled.version)
      ]);
      return jsonResponse({mfa_required:true,challenge,expires_at:expires},200,mfaNoStore(corsHeaders));
    }
    const token = await createSession(db, user.id, request, user.password_hash);
    if (!token) return jsonResponse({error:'Account changed. Please log in again.'},401,corsHeaders);
    return new Response(JSON.stringify({ success: true, role: user.role }), {
      status: 200,
      headers: { 'Content-Type': 'application/json', 'Set-Cookie': sessionCookieHeader(token), ...corsHeaders },
    });
  } catch (err) {
    return jsonResponse({ error: 'Database error' }, 500, corsHeaders);
  }
}

async function handleLogout(request, db, corsHeaders) {
  const token = parseCookies(request)[SESSION_COOKIE_NAME];
  if (token) await destroySession(db, token);
  return new Response(JSON.stringify({ success: true }), {
    status: 200,
    headers: { 'Content-Type': 'application/json', 'Set-Cookie': clearSessionCookieHeader(), ...corsHeaders },
  });
}

async function handleSetPassword(request, db, corsHeaders) {
  let body;
  try { body = await request.json(); } catch { return jsonResponse({ error: 'Invalid JSON body' }, 400, corsHeaders); }

  const token = String(body.token || '').trim();
  const password = String(body.password || '');
  if (!token) return jsonResponse({ error: 'Missing token' }, 400, corsHeaders);
  if (password.length < 10) return jsonResponse({ error: 'Password must be at least 10 characters' }, 400, corsHeaders);

  try {
    const tokenHash = await sha256Hex(token);
    const row = await db.prepare('SELECT * FROM admin_password_tokens WHERE token_hash = ?1').bind(tokenHash).first();

    if (!row) return jsonResponse({ error: 'Invalid or expired link' }, 400, corsHeaders);
    if (row.used_at) return jsonResponse({ error: 'This link has already been used' }, 400, corsHeaders);
    if (new Date(row.expires_at).getTime() < Date.now()) return jsonResponse({ error: 'This link has expired' }, 400, corsHeaders);

    const passwordHash = await hashPassword(password);
    const now = new Date().toISOString();
    // A single guarded statement and migration 091 trigger consume all tokens and
    // revoke sessions atomically; concurrent reset requests cannot reuse the token.
    const changed = await db.prepare(`UPDATE admin_users SET password_hash = ?1, password_set_at = ?2 WHERE id = ?3 AND status = 'approved'
        AND EXISTS(SELECT 1 FROM admin_password_tokens WHERE token_hash = ?4 AND user_id = ?3 AND used_at IS NULL AND expires_at > ?2)`)
        .bind(passwordHash, now, row.user_id, tokenHash).run();
    if (!changed.meta.changes) return jsonResponse({ error: 'Invalid or expired link' }, 400, corsHeaders);

    return jsonResponse({ success: true, message: 'Password set. You can now log in.' }, 200, corsHeaders);
  } catch (err) {
    return jsonResponse({ error: 'Database error' }, 500, corsHeaders);
  }
}

// ═══════════════════════════════════════════════════════════════
// AUDIT LOG
// ═══════════════════════════════════════════════════════════════

function safeUserAudit(value) {
  if (typeof value === 'string') { try { value = JSON.parse(value); } catch (_) { return null; } }
  if (!value || typeof value !== 'object') return null;
  const result = {};
  for (const key of ['id','role','status']) if (Object.hasOwn(value,key)) result[key] = value[key];
  return result;
}
async function insertAuditLog(db, { action, table_name, record_id, performed_by, old_value, new_value }) {
  if (table_name === 'admin_users') { old_value = safeUserAudit(old_value); new_value = safeUserAudit(new_value); }
  await db.prepare(`
    INSERT INTO audit_logs (action, table_name, record_id, performed_by, old_value, new_value)
    VALUES (?1, ?2, ?3, ?4, ?5, ?6)
  `).bind(
    action,
    table_name,
    record_id || null,
    performed_by,
    old_value ? JSON.stringify(old_value) : null,
    new_value ? JSON.stringify(new_value) : null,
  ).run();
}

// ═══════════════════════════════════════════════════════════════
// ADMIN LIFECYCLE EMAIL NOTIFICATIONS (via Resend — see email-templates.json)
// Sent best-effort: a Resend outage or missing API key must never break the
// admin action itself, so every call site wraps this in ctx.waitUntil() and
// every failure here is caught and only logged.
// ═══════════════════════════════════════════════════════════════

async function sendResendEmail(env, { to, subject, text, extras }) {
  if (!to) return;
  const apiKey = env.RESEND_API_KEY;
  const from = env.RESEND_FROM_EMAIL || 'Haolei Dictionary Team <dic-noreply@project.example.invalid>';
  if (!apiKey) {
    console.warn('[email] RESEND_API_KEY not set — skipping email to', to);
    return;
  }
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from, to, subject, text, html: renderEmailHtml(text, emailTemplates.brand, extras) }),
    });
    if (!res.ok) console.error('[email] Resend error', res.status, await res.text().catch(() => ''));
  } catch (err) {
    console.error('[email] send failed:', err.message);
  }
}

// Like sendResendEmail, but reports success/failure to the caller instead of
// swallowing errors — used by the Feedback Inbox reply flow, which must only
// mark a feedback item "Replied" once the email has actually gone out.
// `signedBy` (the replying admin's display name) is appended to the shared
// sign-off so manual replies are attributed, same shell as automated mail.
async function sendReplyEmail(env, { to, subject, text, signedBy }) {
  if (!to) return { success: false, error: 'Missing recipient' };
  const apiKey = env.RESEND_API_KEY;
  const from = env.RESEND_FROM_EMAIL || 'Haolei Dictionary Team <dic-noreply@project.example.invalid>';
  if (!apiKey) return { success: false, error: 'Email service is not configured' };
  const signedText = `${text}\n\n— ${emailSignOff(signedBy, emailTemplates.brand)}`;
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from, to, subject, text: signedText, html: renderEmailHtml(signedText, emailTemplates.brand) }),
    });
    if (!res.ok) {
      const details = await res.text().catch(() => '');
      console.error('[email] Resend reply error', res.status, details);
      return { success: false, error: 'Email service rejected the message' };
    }
    return { success: true };
  } catch (err) {
    console.error('[email] reply send failed:', err.message);
    return { success: false, error: 'Failed to reach email service' };
  }
}

// Renders and sends one templated notification. `eventKey` is one of
// 'registered' | 'role_modified' | 'banned' | 'deleted'; `audience` is
// 'user' (the affected account) or 'admin' (a heads-up copy).
async function sendTemplateEmail(env, eventKey, audience, to, vars) {
  const tpl = emailTemplates[eventKey] && emailTemplates[eventKey][audience];
  if (!tpl || !to) return;
  const mergedVars = { ...emailTemplates.brand, ...vars };
  const subject = fillTemplate(tpl.subject, mergedVars);
  const extras = buildEmailExtras(tpl, mergedVars);
  // The CTA button covers the HTML case; plain-text-only clients still need
  // the raw URL spelled out somewhere, so it's appended here rather than
  // baked into the template body (renderEmailHtml hides the duplicate URL
  // from the HTML view once a matching CTA is present).
  const ctaLine = extras.cta ? `\n\n${extras.cta.text}: ${extras.cta.url}` : '';
  const text = `${fillTemplate(tpl.body, mergedVars)}${ctaLine}\n\n— ${emailSignOff(undefined, emailTemplates.brand)}`;
  await sendResendEmail(env, { to, subject, text, extras });
}

// Notifies the affected admin (if they have an email/name) plus every other
// approved admin/manager (excluding whoever performed the action, if any).
async function notifyAdminEvent(env, db, eventKey, { targetEmail, targetName, excludeEmail, ...vars }) {
  const tasks = [];
  if (targetEmail) {
    tasks.push(sendTemplateEmail(env, eventKey, 'user', targetEmail, { name: targetName || targetEmail, email: targetEmail, ...vars }));
  }
  try {
    const { results } = await db.prepare(
      `SELECT email FROM admin_users WHERE role IN ('admin','manager') AND status = 'approved' AND LOWER(email) != ?1 AND LOWER(email) != ?2`
    ).bind((excludeEmail || '').toLowerCase(), (targetEmail || '').toLowerCase()).all();
    for (const row of results) {
      tasks.push(sendTemplateEmail(env, eventKey, 'admin', row.email, { name: targetName || targetEmail, email: targetEmail, ...vars }));
    }
  } catch (err) {
    console.error('[email] failed to load admin recipient list:', err.message);
  }
  await Promise.all(tasks);
}

// ═══════════════════════════════════════════════════════════════
// LEXICA SCHEMA HELPERS
// concept_id is the stable "old dictionary row" identity: it links the
// English entry, the (optional) Mara entry, and their shared meanings.
// ═══════════════════════════════════════════════════════════════

async function fetchDictRow(db, conceptId) {
  return db.prepare(`${DICT_CTE} SELECT * FROM dict WHERE id = ?1`).bind(conceptId).first();
}

async function findEnglishEntryId(db, conceptId) {
  const row = await db.prepare(
    `SELECT id FROM entries WHERE concept_id = ?1 AND language_id = 1`
  ).bind(conceptId).first();
  return row?.id || null;
}

async function resolveEntryIdByHeadword(db, headword) {
  const row = await db.prepare(
    `SELECT id FROM entries WHERE language_id = 1 AND headword = ?1 COLLATE NOCASE LIMIT 1`
  ).bind(String(headword).trim()).first();
  return row?.id || null;
}

async function resolveOrCreateLabelId(db, name) {
  const trimmed = String(name || '').trim();
  if (!trimmed) return null;
  const existing = await db.prepare('SELECT id FROM labels WHERE name = ?1').bind(trimmed).first();
  if (existing) return existing.id;
  const result = await db.prepare('INSERT INTO labels (name) VALUES (?1)').bind(trimmed).run();
  return result.meta.last_row_id;
}

// Creates/updates just the display_order=0 meaning (the legacy "flat column"
// slot), leaving any other senses on the entry untouched. Used when an admin
// edit supplies only top-level part_of_speech/definition/example (no meanings[]).
async function upsertPrimaryMeaning(db, enEntryId, part_of_speech, definition, example_sentence, extra = {}) {
  const { usage_note = null, grammar_note = null, translated_example = null, example_source = null } = extra;
  const existing = await db.prepare(
    `SELECT id FROM meanings WHERE entry_id = ?1 AND display_order = 0`
  ).bind(enEntryId).first();

  if (!definition) {
    if (existing) await db.prepare('DELETE FROM meanings WHERE id = ?1').bind(existing.id).run();
    return;
  }

  let meaningId;
  if (existing) {
    meaningId = existing.id;
    await db.prepare(`
      UPDATE meanings SET part_of_speech = ?1, definition = ?2, usage_note = ?3, grammar_note = ?4, updated_at = ?5
      WHERE id = ?6
    `).bind(part_of_speech, definition, usage_note, grammar_note, new Date().toISOString(), meaningId).run();
    await db.prepare('DELETE FROM examples WHERE meaning_id = ?1').bind(meaningId).run();
  } else {
    meaningId = (await db.prepare(`
      INSERT INTO meanings (uuid, entry_id, part_of_speech, definition, usage_note, grammar_note, display_order, created_at)
      VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0, ?7)
    `).bind(crypto.randomUUID(), enEntryId, part_of_speech, definition, usage_note, grammar_note, new Date().toISOString()).run()).meta.last_row_id;
  }

  if (example_sentence) {
    await db.prepare(`
      INSERT INTO examples (meaning_id, language_id, sentence, translated_sentence, source, display_order)
      VALUES (?1, 2, ?2, ?3, ?4, 0)
    `).bind(meaningId, example_sentence, translated_example, example_source).run();
  }
}

// Updates status (+ optional approval stamp) on both language entries under a
// concept together, so the English and Mara sides never fall out of sync —
// mirroring the old schema where status lived once on the single flat row.
async function updateConceptStatus(db, conceptId, { status, email, now, stampApproval }) {
  const approvalCols = stampApproval
    ? `, approved_by = ?4, approved_at = ?5`
    : '';
  const sql = `UPDATE entries SET status = ?1, updated_by = ?2, updated_at = ?3${approvalCols} WHERE concept_id = ?${stampApproval ? 6 : 4}`;
  const binds = stampApproval ? [status, email, now, email, now, conceptId] : [status, email, now, conceptId];
  await db.prepare(sql).bind(...binds).run();
}

// Full replace: wipes all of an entry's meanings (+ their examples, cascaded)
// and synonym/antonym relationships, then rebuilds from `meaningsList`
// (the admin editor's shape: {part_of_speech, definition, usage_note, grammar_note,
// example, translated_example, example_source, synonyms[], antonyms[], labels[]}).
// `labels` is resolved the same way as synonyms/antonyms — by name, every save —
// rather than preserved by id, since meanings are wiped and recreated wholesale
// below and meaning_labels has no FK back to a stable meaning identity.
async function replaceMeanings(db, enEntryId, meaningsList) {
  const { results: oldMeanings } = await db.prepare('SELECT id FROM meanings WHERE entry_id = ?1').bind(enEntryId).all();
  if (oldMeanings.length) {
    const placeholders = oldMeanings.map((_, i) => `?${i + 1}`).join(',');
    await db.prepare(`DELETE FROM meaning_labels WHERE meaning_id IN (${placeholders})`).bind(...oldMeanings.map(m => m.id)).run();
  }
  await db.prepare('DELETE FROM meanings WHERE entry_id = ?1').bind(enEntryId).run();
  await db.prepare('DELETE FROM relationships WHERE source_entry_id = ?1').bind(enEntryId).run();

  const now = new Date().toISOString();
  // `order` counts only the senses actually stored, so the first kept sense is always
  // display_order 0 (the "primary" sense the flat dictionary row is built from), and an
  // identical sense (same part of speech + definition) is stored once, never twice.
  const seenSenses = new Set();
  let order = 0;
  for (let i = 0; i < meaningsList.length; i++) {
    const m = meaningsList[i];
    if (!m.definition?.trim()) continue;
    const senseKey = `${(m.part_of_speech || '').trim().toLowerCase()}\u0000${m.definition.trim()}`;
    if (seenSenses.has(senseKey)) continue;
    seenSenses.add(senseKey);

    const meaningId = (await db.prepare(`
      INSERT INTO meanings (uuid, entry_id, part_of_speech, definition, usage_note, grammar_note, display_order, created_at)
      VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
    `).bind(
      crypto.randomUUID(), enEntryId, m.part_of_speech?.trim() || null, m.definition.trim(),
      m.usage_note?.trim() || null, m.grammar_note?.trim() || null, order++, now
    ).run()).meta.last_row_id;

    if (m.example?.trim()) {
      await db.prepare(`
        INSERT INTO examples (meaning_id, language_id, sentence, translated_sentence, source, display_order)
        VALUES (?1, 2, ?2, ?3, ?4, 0)
      `).bind(meaningId, m.example.trim(), m.translated_example?.trim() || null, m.example_source?.trim() || null).run();
    }

    if (Array.isArray(m.labels)) {
      for (const labelName of m.labels) {
        const labelId = await resolveOrCreateLabelId(db, labelName);
        if (labelId) {
          await db.prepare('INSERT OR IGNORE INTO meaning_labels (meaning_id, label_id) VALUES (?1, ?2)')
            .bind(meaningId, labelId).run();
        }
      }
    }

    for (const [field, relType] of [['synonyms', 'synonym'], ['antonyms', 'antonym']]) {
      if (!Array.isArray(m[field])) continue;
      for (const word of m[field]) {
        const targetId = await resolveEntryIdByHeadword(db, word);
        if (targetId) {
          await db.prepare(
            `INSERT INTO relationships (source_entry_id, target_entry_id, relationship_type) VALUES (?1, ?2, ?3)`
          ).bind(enEntryId, targetId, relType).run();
        }
      }
    }
  }
}

// ═══════════════════════════════════════════════════════════════
// ENRICHMENT: generic CRUD for simple entry-scoped child tables
// (pronunciations, etymologies, word_forms, media) — each has its own
// auto-increment id + an entry_id FK, and a small fixed set of columns
// edited as a whole row. See CHILD_TABLES in handleAdmin for per-table config.
// ═══════════════════════════════════════════════════════════════

function normalizeChildValue(col, v) {
  if (col === 'is_default') return v ? 1 : 0;
  if (col === 'display_order') { const n = parseInt(v, 10); return Number.isFinite(n) ? n : 0; }
  if (typeof v === 'string') return v.trim() || null;
  return v ?? null;
}

async function listEntryChildren(db, cfg, enEntryId) {
  const { table, columns, orderBy } = cfg;
  const { results } = await db.prepare(
    `SELECT id, ${columns.join(', ')} FROM ${table} WHERE entry_id = ?1 ORDER BY ${orderBy}`
  ).bind(enEntryId).all();
  return results;
}

async function createEntryChild(db, cfg, enEntryId, body) {
  const { table, columns } = cfg;
  const values = columns.map(c => normalizeChildValue(c, body[c]));
  const placeholders = columns.map((_, i) => `?${i + 2}`).join(', ');
  const result = await db.prepare(
    `INSERT INTO ${table} (entry_id, ${columns.join(', ')}) VALUES (?1, ${placeholders})`
  ).bind(enEntryId, ...values).run();
  return result.meta.last_row_id;
}

async function updateEntryChild(db, cfg, id, body) {
  const { table, columns } = cfg;
  const values = columns.map(c => normalizeChildValue(c, body[c]));
  const setClause = columns.map((c, i) => `${c} = ?${i + 1}`).join(', ');
  await db.prepare(
    `UPDATE ${table} SET ${setClause} WHERE id = ?${columns.length + 1}`
  ).bind(...values, id).run();
}

// ═══════════════════════════════════════════════════════════════
// PUBLIC HANDLERS (all filter status = 'approved')
// ═══════════════════════════════════════════════════════════════

// Reconstructs the legacy flat "dictionary row" shape from the normalized
// Lexica tables. `e_en` is always the English-language entry for the concept;
// `e_mrh` is its Mara sibling (may not exist); the "primary" meaning/example
// (display_order = 0) supplies the legacy part_of_speech/definition/example_sentence
// columns, matching the fields the old flat `dictionary` table used to carry directly.
// The unary `+` in front of e_mrh.language_id is deliberate and must stay: it stops SQLite from using idx_entries_language_id for this
// join. D1 keeps no table statistics, so the planner cannot tell idx_entries_concept_id (1-2 rows per key) from idx_entries_language_id
// (~19,000 Mara rows per key), picks the latter, and then walks every Mara entry once per dictionary row it returns: one search for
// "water" (9 hits) read ~1,000,000 rows instead of ~1,700. The `+` leaves the concept_id index as the only choice and, unlike INDEXED BY,
// cannot fail if an index is renamed. website-cost.test.mjs fails if it is removed.
const DICT_CTE = `
  WITH dict AS (
    SELECT
      c.id AS id,
      e_en.id AS en_entry_id,
      e_mrh.id AS mrh_entry_id,
      e_en.headword AS english_word,
      COALESCE(e_mrh.headword, '') AS mara_word,
      m.part_of_speech AS part_of_speech,
      m.definition AS definition,
      ex.sentence AS example_sentence,
      e_en.status AS status,
      e_en.version AS version,
      e_en.approved_by AS approved_by,
      e_en.approved_at AS approved_at,
      e_en.updated_by AS updated_by,
      e_en.updated_at AS updated_at,
      e_en.created_at AS created_at
    FROM concepts c
    JOIN entries e_en ON e_en.concept_id = c.id AND e_en.language_id = 1
    LEFT JOIN entries e_mrh ON e_mrh.concept_id = c.id AND +e_mrh.language_id = 2
    LEFT JOIN meanings m ON m.entry_id = e_en.id AND m.display_order = 0
    LEFT JOIN examples ex ON ex.meaning_id = m.id AND ex.display_order = 0
  )
`;

// Rank candidate entry pairs before joining meanings and examples. Each candidate yields at least one
// result after the LEFT JOINs, so the first offset + limit candidates are sufficient even for legacy
// entries with multiple primary senses or examples. The outer LIMIT/OFFSET still counts result rows.
function searchSql(lang, fts, index = '', includeEmptyMara = false, literal = false) {
  const english = lang === 'en';
  const headword = includeEmptyMara ? "COALESCE(e_mrh.headword, '')" : 's.headword';
  const enId = english || includeEmptyMara ? 's.id' : 'e_en.id';
  const maraId = english ? 'NULL' : includeEmptyMara ? 'e_mrh.id' : 's.id';
  const englishWord = english || includeEmptyMara ? 's.headword' : 'e_en.headword';
  const source = fts ? 'entries_fts CROSS JOIN entries s ON s.id = entries_fts.rowid' : `entries s ${index}`;
  const sibling = english ? '' : includeEmptyMara
    ? 'LEFT JOIN entries e_mrh ON e_mrh.concept_id = s.concept_id AND +e_mrh.language_id = 2'
    : `CROSS JOIN entries e_en INDEXED BY idx_entries_concept_id ON e_en.concept_id = s.concept_id
        AND e_en.language_id = 1 AND e_en.status = 'approved'`;
  const status = english || includeEmptyMara ? "AND s.status = 'approved'" : '';
  const ranking = fts
    ? `(${headword} = ?5 COLLATE NOCASE) AS exact, (${headword} LIKE ?6 ESCAPE '!') AS prefix,`
    : '';
  const order = fts ? 'exact DESC, prefix DESC, match_word COLLATE NOCASE, match_word' : 'match_word';
  const condition = fts ? 'entries_fts MATCH ?1' : `${headword} LIKE ?1 COLLATE NOCASE${literal ? " ESCAPE '!'":''}`;

  return `
    WITH candidates AS MATERIALIZED (
      SELECT ${enId} AS en_id, ${maraId} AS mrh_id, ${englishWord} AS english_word,
             ${headword} AS match_word, ${ranking} c.id AS id
      FROM ${source}
      CROSS JOIN concepts c ON c.id = s.concept_id
      ${sibling}
      WHERE ${condition} AND s.language_id = ?2 ${status}
      ORDER BY ${order}, en_id, mrh_id
      LIMIT (?3 + ?4)
    )
    SELECT candidates.id, candidates.english_word,
           ${english ? "COALESCE(e_mrh.headword, '')" : 'candidates.match_word'} AS mara_word,
           m.part_of_speech, m.definition, ex.sentence AS example_sentence
    FROM candidates
    ${english ? 'LEFT JOIN entries e_mrh ON e_mrh.concept_id = candidates.id AND +e_mrh.language_id = 2' : ''}
    LEFT JOIN meanings m ON m.entry_id = candidates.en_id AND m.display_order = 0
    LEFT JOIN examples ex ON ex.meaning_id = m.id AND ex.display_order = 0
    ORDER BY ${order}, candidates.en_id, ${english ? 'e_mrh.id' : 'candidates.mrh_id'}, m.id, ex.id
    LIMIT ?3 OFFSET ?4`;
}

async function handleSearch(url, db, corsHeaders, env) {
  const query  = (url.searchParams.get('q') || '').trim();
  const lang   = (url.searchParams.get('lang') || 'en').toLowerCase();
  const limit  = Math.min(200, Math.max(1, parseInt(url.searchParams.get('limit') || '30', 10)));
  const offset = Math.max(0, parseInt(url.searchParams.get('offset') || '0', 10));

  if (!query)             return jsonResponse({ error: 'Missing search query. Use ?q=word' }, 400, corsHeaders);
  if (query.length > 100) return jsonResponse({ error: 'Query too long (max 100 characters)' }, 400, corsHeaders);
  if (lang !== 'en' && lang !== 'mrh')
    return jsonResponse({ error: 'Invalid lang parameter. Use "en" or "mrh".' }, 400, corsHeaders);

  const langId = lang === 'en' ? 1 : 2;
  const reply = (results) => jsonResponse({ query, lang, count: results.length, results }, 200, {
    ...corsHeaders, 'Cache-Control': results.length ? 'public, max-age=300, s-maxage=900' : 'public, max-age=60, s-maxage=120',
  });
  const terms = query.replace(/["^*()[\]{}:!]/g, ' ').trim().split(/\s+/).filter(Boolean);
  if (!terms.length) return reply([]);
  const ftsQuery = terms.map(t => env?.DICTIONARY_API_PRIVATE === '1' ? `headword:"${t.replace(/"/g,'""')}"*` : `headword:${t}*`).join(' ');

  try {
    if(env?.DICTIONARY_API_PRIVATE==='1' && terms.some(t=>/[^\p{L}\p{N}\p{M}]/u.test(t))) throw new Error('fts5: syntax error');
    const { results } = await db.prepare(searchSql(lang, true))
      .bind(ftsQuery, langId, limit, offset, query, `${query.replace(/[!%_]/g, '!$&')}%`).all();
    return reply(results);
  } catch (ftsErr) {
    // Punctuation in a legacy search can be FTS syntax (e.g. a hyphen). A D1 outage or exhausted
    // quota is different: retrying it with LIKE doubles the failed work and can mask the outage.
    if (!/fts5: (?:syntax error|no such column)|database disk image is malformed|malformed MATCH|unterminated string|no such table: (?:main\.)?entries_fts|no such column: [^\s:.]+(?=[:\s]|$)/i.test(ftsErr.message)) {
      return databaseReadError(ftsErr, corsHeaders);
    }
    const literal = env?.DICTIONARY_API_PRIVATE === '1';
    const pattern = `${literal ? query.replace(/[!%_]/g,'!$&') : query}%`;
    try {
      // LIKE uses the original wildcard semantics. Only a pattern made entirely of '%' can
      // also match an English entry without a Mara sibling (the legacy flat row uses '').
      const includeEmptyMara = !literal && lang === 'mrh' && /^%+$/.test(query);
      const wildcardFirst = !literal && /^[%_]/.test(query);
      const maraIndex = wildcardFirst ? 'idx_entries_language_id' : 'idx_entries_headword';
      const index = lang === 'en' || includeEmptyMara ? 'idx_entries_approved_headword' : maraIndex;
      const legacyIndex = wildcardFirst ? 'idx_entries_status' : 'idx_entries_headword';
      const sql = searchSql(lang, false, `INDEXED BY ${index}`, includeEmptyMara,literal);
      const results = await pinnedQuery(db, sql, [pattern, includeEmptyMara ? 1 : langId, limit, offset],
        sql.replace('idx_entries_approved_headword', legacyIndex));
      return reply(results);
    } catch (err) {
      return databaseReadError(err, corsHeaders);
    }
  }
}

// Migration 022 may be absent. Keep the older NOCASE headword seek in that case,
// rather than letting SQLite choose the status or language index and read a whole language.
function approvedHeadwordQuery(db, sql, binds) {
  return pinnedQuery(db, sql, binds, sql.replace('idx_entries_approved_headword', 'idx_entries_headword'));
}

async function handleSuggest(url, db, corsHeaders, env) {
  const query = (url.searchParams.get('q') || '').trim();
  const lang  = (url.searchParams.get('lang') || 'en').toLowerCase();

  if (!query) return jsonResponse({ suggestions: [] }, 200, { ...corsHeaders, 'Cache-Control': 'public, max-age=60, s-maxage=120' });
  if (lang !== 'en' && lang !== 'mrh') return jsonResponse({ suggestions: [] }, 200, { ...corsHeaders, 'Cache-Control': 'public, max-age=60, s-maxage=120' });

  const langId = lang === 'en' ? 1 : 2;

  try {
    // A prefix match as a RANGE on the approved-headword index (migration 022): only the few public words that begin with the text are
    // read. (LIKE could not use an index here; the status index it fell back to holds every approved word of both languages.)
    const indexed = await indexedSuggest(env, lang, query);
    if (indexed === null && env?.DICTIONARY_API_PRIVATE === '1') return jsonResponse({error:'Headword index temporarily unavailable',code:'headword_index_unavailable'},503,{...corsHeaders,'Cache-Control':'no-store','Retry-After':'3600'});
    const results = indexed !== null ? indexed.map(word=>({word})) : await approvedHeadwordQuery(db, `
      SELECT DISTINCT headword AS word
      FROM entries INDEXED BY idx_entries_approved_headword
      WHERE language_id = ?1
        AND headword >= ?2 COLLATE NOCASE AND headword < ?3 COLLATE NOCASE
        AND status = 'approved'
      ORDER BY LENGTH(headword) ASC, headword ASC
      LIMIT 8
    `, [langId, query, `${query}\u{10FFFF}`]);

    return jsonResponse(
      { suggestions: results.map(r => r.word) },
      200,
      { ...corsHeaders, 'Cache-Control': results.length ? 'public, max-age=60, s-maxage=300' : 'public, max-age=60, s-maxage=120' }
    );
  } catch (err) {
    return dailyQuotaResponse(err, corsHeaders) || jsonResponse({ suggestions: [], error: err.message }, 200, corsHeaders);
  }
}

// Standard edit-distance (Levenshtein), case-insensitive callers pass lowercased strings.
function levenshtein(a, b) {
  const al = a.length, bl = b.length;
  if (al === 0) return bl;
  if (bl === 0) return al;
  let prev = new Array(bl + 1);
  let curr = new Array(bl + 1);
  for (let j = 0; j <= bl; j++) prev[j] = j;
  for (let i = 1; i <= al; i++) {
    curr[0] = i;
    for (let j = 1; j <= bl; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    [prev, curr] = [curr, prev];
  }
  return prev[bl];
}

// The public Mara headwords, per database handle, for ten minutes (a new word reaches "did you mean" within that time).
const MARA_POOL_MS = 10 * 60 * 1000;
const maraPools = new WeakMap();
async function maraHeadwords(db) {
  const hit = maraPools.get(db);
  if (hit && Date.now() - hit.at < MARA_POOL_MS) return hit.rows;
  const rows = await pinnedQuery(db,
    `SELECT DISTINCT headword FROM entries INDEXED BY idx_entries_approved_headword WHERE language_id = 2 AND status = 'approved'`, []);
  maraPools.set(db, { at: Date.now(), rows });
  return rows;
}

// "Did you mean...?" — fuzzy nearest-headword lookup for when a search comes up empty.
// Candidate pool is bounded (same first letter, or nearby length as a typo fallback)
// so Levenshtein only ever runs over a few thousand short strings per request.
async function handleNearest(url, db, corsHeaders, env) {
  const query = (url.searchParams.get('q') || '').trim();
  const lang  = (url.searchParams.get('lang') || 'en').toLowerCase();
  const limit = Math.min(10, Math.max(1, parseInt(url.searchParams.get('limit') || '3', 10)));

  if (!query) return jsonResponse({ query, lang, nearest: [] }, 200, corsHeaders);
  if (lang !== 'en' && lang !== 'mrh') return jsonResponse({ error: 'Invalid lang' }, 400, corsHeaders);
  if (query.length > 100) return jsonResponse({ error: 'Query too long (max 100 characters)' }, 400, corsHeaders);

  const langId = lang === 'en' ? 1 : 2;
  const lowerQ = query.toLowerCase();

  try {
    let candidates;
    if (env?.DICTIONARY_API_PRIVATE === '1' || env?.STATIC_SNAPSHOTS) {
      const index = await loadHeadwordIndex(env);
      if (!index) return jsonResponse({ error: 'Headword index temporarily unavailable',code:'headword_index_unavailable' }, 503, {...corsHeaders, 'Cache-Control': 'no-store', 'Retry-After': '3600'});
      let pool = index[lang];
      if (langId === 1) {
        const first = Array.from(lowerQ)[0];
        const same = pool.filter(item => item.key.startsWith(first)).slice(0,3000);
        pool = same.length >= 20 ? same : pool.filter(item => Math.abs(Array.from(item.word).length - Array.from(query).length) <= 2).slice(0,3000);
      }
      const distanceLimit = Math.max(3, Math.ceil(lowerQ.length / 2));
      candidates = pool.filter(item => Math.abs(item.word.toLowerCase().length-lowerQ.length)<=distanceLimit).map(item => ({headword:item.word}));
    } else if (langId === 2) {
      // The public Mara headwords (about 19,000 since the Mara import), kept in memory for ten minutes: every call used to read them all.
      candidates = await maraHeadwords(db);
    } else {
      // The public English words that begin with the same letter, as a range on the approved-headword index (migration 022).
      const first = Array.from(lowerQ)[0];
      candidates = await approvedHeadwordQuery(db, `
        SELECT DISTINCT headword FROM entries INDEXED BY idx_entries_approved_headword
        WHERE language_id = 1 AND headword >= ?1 COLLATE NOCASE AND headword < ?2 COLLATE NOCASE AND status = 'approved'
        LIMIT 3000
      `, [first, `${first}\u{10FFFF}`]);

      if (candidates.length < 20) {
        // First letter may itself be the typo — fall back to a length-proximity pool.
        candidates = await pinnedQuery(db, `
          SELECT DISTINCT headword FROM entries INDEXED BY idx_entries_approved_headword
          WHERE language_id = 1 AND status = 'approved' AND ABS(LENGTH(headword) - LENGTH(?1)) <= 2
          LIMIT 3000
        `, [query]);
      }
    }

    const maxDistance = Math.max(3, Math.ceil(lowerQ.length / 2));
    const nearest = candidates
      .map(r => ({ word: r.headword, distance: levenshtein(lowerQ, r.headword.toLowerCase()) }))
      .filter(r => r.distance > 0 && r.distance <= maxDistance)
      // Tie-break alphabetically so results are deterministic rather than
      // depending on arbitrary row order when multiple words are equidistant.
      .sort((a, b) => a.distance - b.distance || a.word.localeCompare(b.word))
      .slice(0, limit)
      .map(r => r.word);

    return jsonResponse(
      { query, lang, nearest },
      200,
      { ...corsHeaders, 'Cache-Control': nearest.length ? 'public, max-age=60, s-maxage=300' : 'public, max-age=60, s-maxage=120' }
    );
  } catch (err) {
    return dailyQuotaResponse(err, corsHeaders) || jsonResponse({ query, lang, nearest: [] }, 200, corsHeaders);
  }
}

// D1 supports 100 bound parameters per statement. Ordinary lookups use indexed IN lists;
// unusually large homograph groups can use a single JSON parameter without truncating results.
function wordIdList(ids) {
  return ids.length <= 100 ? { sql: ids.map(() => '?').join(','), values: ids }
    : { sql: 'SELECT value FROM json_each(?)', values: [JSON.stringify(ids)] };
}

async function handleWord(url, db, corsHeaders, env) {
  const query = (url.searchParams.get('q') || '').trim();
  const lang  = (url.searchParams.get('lang') || 'en').toLowerCase();

  if (!query) return jsonResponse({ error: 'Missing word query' }, 400, corsHeaders);
  if (lang !== 'en' && lang !== 'mrh') return jsonResponse({ error: 'Invalid lang' }, 400, corsHeaders);

  const langId = lang === 'en' ? 1 : 2;
  const entryIdCol = lang === 'en' ? 'en_entry_id' : 'mrh_entry_id';
  const lowerQ = query.toLowerCase();

  try {
    // The headword match is `headword = ?1 COLLATE NOCASE` so it can use idx_entries_headword (a NOCASE index); `LOWER(headword) = ?1`
    // read every English entry (~121,000 rows) on every lookup. Two further pins keep it that way on D1, which keeps no table statistics:
    // `+s.language_id` stops the planner preferring idx_entries_language_id (every English entry, ~600,000 steps per word page), and
    // CROSS JOIN fixes the order so the one or two matching entries are found first and the dictionary row is then fetched by key
    // (~100 steps) instead of walking every approved row and testing it against the list.
    const { results } = await db.prepare(`
      ${DICT_CTE}
      SELECT d.id AS id, d.en_entry_id AS en_entry_id, d.english_word AS english_word, d.mara_word AS mara_word,
             d.part_of_speech AS part_of_speech, d.definition AS definition, d.example_sentence AS example_sentence
      FROM entries s CROSS JOIN dict d ON d.${entryIdCol} = s.id
      WHERE s.headword = ?1 COLLATE NOCASE AND +s.language_id = ?2
        AND d.status = 'approved'
      ORDER BY
        CASE d.part_of_speech
          WHEN 'noun' THEN 0 WHEN 'verb' THEN 1 WHEN 'adjective' THEN 2
          WHEN 'adverb' THEN 3 WHEN 'phrase' THEN 4 WHEN 'interjection' THEN 5
          WHEN 'number' THEN 6 WHEN 'particle' THEN 7 ELSE 8
        END
    `).bind(lowerQ, langId).all();

    let complete = true;
    if (results.length) {
      const enEntryIds = [...new Set(results.map(r => r.en_entry_id))];
      const entryIds = wordIdList(enEntryIds);
      const { results: meanings } = await db.prepare(`
        SELECT id, entry_id, part_of_speech, definition, usage_note, grammar_note, display_order
        FROM meanings
        WHERE entry_id IN (${entryIds.sql})
        ORDER BY entry_id, display_order ASC, id ASC
      `).bind(...entryIds.values).all();

      const meaningIds = meanings.map(m => m.id);
      let examplesByMeaning = new Map();
      let translationsByMeaning = new Map();
      let relBySourceEntry = new Map();
      let labelsByMeaning = new Map();
      if (meaningIds.length) {
        const senseIds = wordIdList(meaningIds);
        // Public shape stays array-of-strings (dictionary/script.js reads m.examples[0]
        // as a plain sentence) — translated_sentence/source are admin-only for now.
        const { results: exampleRows } = await db.prepare(`
          SELECT meaning_id, sentence FROM examples
          WHERE meaning_id IN (${senseIds.sql}) ORDER BY meaning_id, display_order ASC, id ASC
        `).bind(...senseIds.values).all();
        exampleRows.forEach(ex => {
          if (!examplesByMeaning.has(ex.meaning_id)) examplesByMeaning.set(ex.meaning_id, []);
          examplesByMeaning.get(ex.meaning_id).push(ex.sentence);
        });

        // The Mara words of each sense (language 2), the preferred one first. Always present on a meaning, [] when none.
        const { results: translationRows } = await db.prepare(`
          SELECT meaning_id, translation FROM translations
          WHERE language_id = 2 AND meaning_id IN (${senseIds.sql}) ORDER BY meaning_id, is_preferred DESC, id ASC
        `).bind(...senseIds.values).all();
        translationRows.forEach(t => {
          if (!translationsByMeaning.has(t.meaning_id)) translationsByMeaning.set(t.meaning_id, []);
          translationsByMeaning.get(t.meaning_id).push(t.translation);
        });

        const { results: relRows } = await db.prepare(`
          SELECT r.source_entry_id, r.relationship_type, e.headword
          FROM relationships r JOIN entries e ON e.id = r.target_entry_id
          WHERE r.source_entry_id IN (${entryIds.sql})
        `).bind(...entryIds.values).all();
        relRows.forEach(r => {
          if (!relBySourceEntry.has(r.source_entry_id)) relBySourceEntry.set(r.source_entry_id, { synonym: [], antonym: [] });
          relBySourceEntry.get(r.source_entry_id)[r.relationship_type]?.push(r.headword);
        });

        // Register/dialect labels per meaning — schema-enrichment, best-effort.
        try {
          const { results: labelRows } = await db.prepare(`
            SELECT ml.meaning_id, l.name FROM meaning_labels ml JOIN labels l ON l.id = ml.label_id
            WHERE ml.meaning_id IN (${senseIds.sql})
          `).bind(...senseIds.values).all();
          labelRows.forEach(l => {
            if (!labelsByMeaning.has(l.meaning_id)) labelsByMeaning.set(l.meaning_id, []);
            labelsByMeaning.get(l.meaning_id).push(l.name);
          });
        } catch (enrichErr) {
          complete = false;
          console.error('labels enrichment error:', enrichErr.message);
        }
      }

      const meaningsMap = new Map();
      meanings.forEach(m => {
        if (!meaningsMap.has(m.entry_id)) meaningsMap.set(m.entry_id, []);
        const rel = relBySourceEntry.get(m.entry_id) || { synonym: [], antonym: [] };
        meaningsMap.get(m.entry_id).push({
          part_of_speech: m.part_of_speech, definition: m.definition,
          examples: examplesByMeaning.get(m.id) || [], translations: translationsByMeaning.get(m.id) || [],
          synonyms: rel.synonym, antonyms: rel.antonym,
          labels: labelsByMeaning.get(m.id) || [],
        });
      });

      // Pronunciation / etymology / word forms / categories — schema-enrichment,
      // best-effort: these tables may be empty for most entries today, so a
      // failure here must not break the core translation/definition response.
      let pronByEntry = new Map(), etymByEntry = new Map(), formsByEntry = new Map(), catsByEntry = new Map();
      try {
        const { results: pronRows } = await db.prepare(`
          SELECT entry_id, ipa, audio_url, accent FROM pronunciations
          WHERE entry_id IN (${entryIds.sql}) ORDER BY entry_id, is_default DESC, id ASC
        `).bind(...entryIds.values).all();
        pronRows.forEach(p => { if (!pronByEntry.has(p.entry_id)) pronByEntry.set(p.entry_id, { ipa: p.ipa, audio_url: p.audio_url, accent: p.accent }); });

        const { results: etymRows } = await db.prepare(`
          SELECT entry_id, origin_language, origin_word, description FROM etymologies
          WHERE entry_id IN (${entryIds.sql})
        `).bind(...entryIds.values).all();
        etymRows.forEach(e => { if (!etymByEntry.has(e.entry_id)) etymByEntry.set(e.entry_id, { origin_language: e.origin_language, origin_word: e.origin_word, description: e.description }); });

        const { results: formRows } = await db.prepare(`
          SELECT entry_id, form, form_type FROM word_forms
          WHERE entry_id IN (${entryIds.sql}) ORDER BY entry_id, display_order ASC, id ASC
        `).bind(...entryIds.values).all();
        formRows.forEach(f => {
          if (!formsByEntry.has(f.entry_id)) formsByEntry.set(f.entry_id, []);
          formsByEntry.get(f.entry_id).push({ form: f.form, form_type: f.form_type });
        });

        const { results: catRows } = await db.prepare(`
          SELECT ec.entry_id, c.name FROM entry_categories ec JOIN categories c ON c.id = ec.category_id
          WHERE ec.entry_id IN (${entryIds.sql})
        `).bind(...entryIds.values).all();
        catRows.forEach(c => {
          if (!catsByEntry.has(c.entry_id)) catsByEntry.set(c.entry_id, []);
          catsByEntry.get(c.entry_id).push(c.name);
        });
      } catch (enrichErr) {
        complete = false;
        console.error('word enrichment error:', enrichErr.message);
      }

      results.forEach(r => {
        r.meanings = meaningsMap.get(r.en_entry_id) || [];
        const pron = pronByEntry.get(r.en_entry_id);
        if (pron && pron.ipa) r.pronunciation = pron;
        const etym = etymByEntry.get(r.en_entry_id);
        if (etym && (etym.origin_language || etym.origin_word || etym.description)) r.etymology = etym;
        const forms = formsByEntry.get(r.en_entry_id);
        if (forms && forms.length) r.word_forms = forms;
        const cats = catsByEntry.get(r.en_entry_id);
        if (cats && cats.length) r.categories = cats;
        delete r.en_entry_id;
      });
    }

    const prefix = lowerQ.length >= 3 ? lowerQ.substring(0, 3) : lowerQ;
    // As a RANGE on the approved-headword index (migration 022). `LOWER(headword) LIKE ...` used no index at all: it read every approved
    // word of both languages for every word page, which is what a crawler walking the sitemap multiplies by 38,000 pages.
    const indexed = await indexedRelated(env, lang, lowerQ);
    const relatedUnavailable = indexed === null && env?.DICTIONARY_API_PRIVATE === '1';
    const related = indexed !== null ? indexed.map(word=>({word})) : env?.DICTIONARY_API_PRIVATE === '1' ? [] : await approvedHeadwordQuery(db, `
      SELECT DISTINCT headword AS word
      FROM entries INDEXED BY idx_entries_approved_headword
      WHERE language_id = ?1
        AND headword >= ?2 COLLATE NOCASE AND headword < ?3 COLLATE NOCASE
        AND headword != ?4 COLLATE NOCASE
        AND status = 'approved'
      ORDER BY headword ASC
      LIMIT 10
    `, [langId, prefix, `${prefix}\u{10FFFF}`, lowerQ]);

    const cacheControl = results.length && !relatedUnavailable ? 'public, max-age=60, s-maxage=900' : 'public, max-age=60, s-maxage=120';
    return jsonResponse(
      { query, lang, count: results.length, results, related: related.map(r => r.word) },
      200,
      { ...corsHeaders, 'Cache-Control': complete ? cacheControl : 'no-store' }
    );
  } catch (err) {
    return databaseReadError(err, corsHeaders);
  }
}

async function handleBrowse(url, db, corsHeaders) {
  const letter = (url.searchParams.get('letter') || 'a').trim().toLowerCase();
  const lang   = (url.searchParams.get('lang') || 'en').toLowerCase();
  const page   = Math.max(1, parseInt(url.searchParams.get('page') || '1', 10));
  const perPage = 30;
  const offset  = (page - 1) * perPage;

  if (lang !== 'en' && lang !== 'mrh')
    return jsonResponse({ error: 'Invalid lang' }, 400, corsHeaders);

  const langId = lang === 'en' ? 1 : 2;

  // Optional excluded prefixes — lets alphabets where one unit is itself a
  // prefix of another (Mara "a" vs "aw", "n" vs "ng") carve the longer
  // unit's words back out of the shorter unit's bucket.
  const excludePrefixes = (url.searchParams.get('exclude') || '')
    .split(',').map(s => s.trim().toLowerCase()).filter(Boolean).slice(0, 5);
  const excludeBinds = excludePrefixes.map(p => `${p}%`);
  const countExcludeClause = excludePrefixes.map((_, i) => `AND LOWER(headword) NOT LIKE ?${i + 3}`).join(' ');
  const resultsExcludeClause = excludePrefixes.map((_, i) => `AND LOWER(e.headword) NOT LIKE ?${i + 3}`).join(' ');

  // Every headword that begins with `letter`, in any letter case, as one RANGE on the NOCASE headword index (a word and its
  // capitalised twin are neighbours: "gab", "gabby", "Gabon"). LOWER(headword) LIKE ... could not use an index, so every page
  // read the whole table, and the case-sensitive ORDER BY put every capitalised word before the first lower-case one.
  const lowerBound = letter;
  const upperBound = `${letter}\u{10FFFF}`;
  const upperIdx = excludePrefixes.length + 3;

  try {
    const [countResult] = await approvedHeadwordQuery(db, `
      SELECT COUNT(DISTINCT headword) AS total
      FROM entries INDEXED BY idx_entries_approved_headword
      WHERE headword >= ?1 COLLATE NOCASE AND headword < ?${upperIdx} COLLATE NOCASE
        AND language_id = ?2
        ${countExcludeClause}
        AND status = 'approved'
    `, [lowerBound, langId, ...excludeBinds, upperBound]);
    const total = countResult?.total || 0;

    const limitIdx = upperIdx + 1;
    const results = await approvedHeadwordQuery(db, `
      SELECT DISTINCT e.headword AS word, m.part_of_speech AS part_of_speech
      FROM entries e INDEXED BY idx_entries_approved_headword
      JOIN entries e_en INDEXED BY idx_entries_concept_id ON e_en.concept_id = e.concept_id AND e_en.language_id = 1
      LEFT JOIN meanings m ON m.entry_id = e_en.id AND m.display_order = 0
      WHERE e.headword >= ?1 COLLATE NOCASE AND e.headword < ?${upperIdx} COLLATE NOCASE
        AND e.language_id = ?2
        ${resultsExcludeClause}
        AND e.status = 'approved'
      ORDER BY e.headword COLLATE NOCASE ASC, e.headword ASC
      LIMIT ?${limitIdx} OFFSET ?${limitIdx + 1}
    `, [lowerBound, langId, ...excludeBinds, upperBound, perPage, offset]);

    return jsonResponse(
      { letter, lang, page, perPage, total, totalPages: Math.ceil(total / perPage), words: results },
      200,
      { ...corsHeaders, 'Cache-Control': 'public, max-age=600' }
    );
  } catch (err) {
    return databaseReadError(err, corsHeaders);
  }
}

// GET /api/sitemap-words?lang=en|mrh&offset=0&limit=45000 — flat, unpaginated-
// by-letter listing of every approved headword in a language, for sitemap
// generation (Pages Functions can't query D1 directly, so this is the bulk
// read path they call instead of paging through /api/browse per letter).
async function handleSitemapWords(url, db, corsHeaders) {
  const lang = (url.searchParams.get('lang') || 'en').toLowerCase();
  const offset = Math.max(0, parseInt(url.searchParams.get('offset') || '0', 10));
  const limit = Math.min(45000, Math.max(1, parseInt(url.searchParams.get('limit') || '45000', 10)));

  if (lang !== 'en' && lang !== 'mrh')
    return jsonResponse({ error: 'Invalid lang' }, 400, corsHeaders);
  const langId = lang === 'en' ? 1 : 2;

  try {
    // Count through the approved index and stream just the required groups in the same
    // LOWER(headword) order when migration 023 exists. The index is optional for correctness.
    const { total } = await db.prepare(`
      SELECT COUNT(DISTINCT LOWER(headword)) AS total FROM entries
      WHERE language_id = ?1 AND status = 'approved'
    `).bind(langId).first();
    const words = offset >= total ? [] : await pinnedQuery(db, `
      SELECT headword AS word, MAX(COALESCE(updated_at, created_at)) AS lastmod
      FROM entries INDEXED BY idx_entries_sitemap_headword
      WHERE language_id = ?1 AND status = 'approved'
      GROUP BY LOWER(headword)
      ORDER BY LOWER(headword) ASC
      LIMIT ?2 OFFSET ?3
    `, [langId, limit, offset]);

    return jsonResponse(
      { lang, offset, limit, total, words },
      200,
      { ...corsHeaders, 'Cache-Control': 'public, max-age=3600' }
    );
  } catch (err) {
    return databaseReadError(err, corsHeaders);
  }
}

async function handleStats(db, corsHeaders) {
  try {
    const stats = await db.prepare(`
      ${DICT_CTE}
      SELECT
        COUNT(*) AS total_entries,
        COUNT(DISTINCT english_word) AS unique_english,
        COUNT(DISTINCT CASE WHEN mara_word != '' THEN mara_word END) AS unique_mara,
        COUNT(DISTINCT part_of_speech) AS pos_count,
        COUNT(CASE WHEN definition IS NOT NULL AND definition != '' THEN 1 END) AS with_definition,
        COUNT(CASE WHEN example_sentence IS NOT NULL AND example_sentence != '' THEN 1 END) AS with_example
      FROM dict
      WHERE status = 'approved'
    `).first();

    const { results: posBreakdown } = await db.prepare(`
      ${DICT_CTE}
      SELECT part_of_speech, COUNT(*) AS count
      FROM dict
      WHERE part_of_speech IS NOT NULL AND status = 'approved'
      GROUP BY part_of_speech
      ORDER BY count DESC
    `).all();

    return jsonResponse(
      { ...stats, parts_of_speech: posBreakdown, last_updated: new Date().toISOString() },
      200,
      { ...corsHeaders, 'Cache-Control': 'public, max-age=3600' }
    );
  } catch (err) {
    return databaseReadError(err, corsHeaders);
  }
}

// GET /api/updates and GET /api/version live in src/sync.mjs.

// ═══════════════════════════════════════════════════════════════
// SUGGESTION SUBMIT (public)
// ═══════════════════════════════════════════════════════════════

async function handleSuggestionSubmit(request, env, corsHeaders) {
  const db = env.DB;
  let body;
  try { body = await request.json(); } catch { return jsonResponse({ error: 'Invalid JSON body' }, 400, corsHeaders); }

  const source_word = String(body.source_word || '').trim();
  const source_lang = String(body.source_lang || '').trim().toLowerCase();
  const english_word = String(body.english_word || '').trim() || null;
  const mara_word = String(body.mara_word || '').trim() || null;
  const suggested_definition = String(body.suggested_definition || '').trim();
  const suggested_example = String(body.suggested_example || '').trim() || null;
  const notes = String(body.notes || '').trim() || null;
  const submitter_name = String(body.submitter_name || '').trim() || null;
  const submitter_email = String(body.submitter_email || '').trim() || null;
  const turnstile_token = String(body.turnstile_token || '').trim();

  if (!source_word || !suggested_definition)
    return jsonResponse({ error: 'source_word and suggested_definition are required' }, 400, corsHeaders);
  if (!turnstile_token)
    return jsonResponse({ error: 'Missing Turnstile token' }, 400, corsHeaders);
  if (source_lang !== 'en' && source_lang !== 'mrh')
    return jsonResponse({ error: 'Invalid source_lang. Use "en" or "mrh".' }, 400, corsHeaders);
  if (source_word.length > 120 || suggested_definition.length > 5000)
    return jsonResponse({ error: 'Input too long' }, 400, corsHeaders);
  if (submitter_email && !/^\S+@\S+\.\S+$/.test(submitter_email))
    return jsonResponse({ error: 'Invalid email format' }, 400, corsHeaders);

  const turnstileSecret = env.TURNSTILE_SECRET;
  if (!turnstileSecret)
    return jsonResponse({ error: 'Turnstile is not configured on server' }, 500, corsHeaders);

  const clientIp = request.headers.get('CF-Connecting-IP') || undefined;
  const turnstileCheck = await verifyTurnstile(turnstile_token, turnstileSecret, clientIp);
  if (!turnstileCheck.success)
    return jsonResponse({ error: 'Turnstile verification failed', details: turnstileCheck['error-codes'] || [] }, 400, corsHeaders);

  const rl = await checkRateLimit(db, await limiterKey(env, 'daily', clientIp));
  if (!rl.ok)
    return tooMany('Rate limit exceeded. Please try again later.', rl, corsHeaders);

  try {
    const result = await db.prepare(`
      INSERT INTO suggestions (source_word, source_lang, english_word, mara_word,
        suggested_definition, suggested_example, notes, submitter_name, submitter_email)
      VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
    `).bind(source_word, source_lang, english_word, mara_word,
      suggested_definition, suggested_example, notes, submitter_name, submitter_email).run();

    return jsonResponse({ success: true, id: result.meta.last_row_id, message: 'Suggestion submitted successfully' }, 201, { ...corsHeaders, ...rateHeaders(rl) });
  } catch (err) {
    return jsonResponse({ error: 'Database error', details: err.message }, 500, corsHeaders);
  }
}

// POST /api/suggestions: 5 per hour per (hashed) IP. See src/ratelimit.mjs.
function checkRateLimit(db, key) {
  return windowRateLimit(db, 'suggestion_rate_limits', key, 5, 3600_000);
}

async function verifyTurnstile(token, secret, remoteip) {
  try {
    const form = new URLSearchParams();
    form.set('secret', secret);
    form.set('response', token);
    if (remoteip) form.set('remoteip', remoteip);
    const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
    });
    if (!res.ok) return { success: false, 'error-codes': ['turnstile-siteverify-http-error'] };
    return await res.json();
  } catch {
    return { success: false, 'error-codes': ['turnstile-siteverify-network-error'] };
  }
}

// ═══════════════════════════════════════════════════════════════
// FEEDBACK — public submission
// ═══════════════════════════════════════════════════════════════

// Minimal regex-based User-Agent parser (no external dependency, matching
// this codebase's "no libraries" convention) — good enough for the admin
// Feedback Inbox's informational OS/Browser/Device columns, not intended to
// be exhaustive.
function parseUserAgent(ua) {
  const s = String(ua || '');
  let os = 'Unknown';
  if (/Windows/i.test(s)) os = 'Windows';
  else if (/Mac OS X|Macintosh/i.test(s)) os = 'macOS';
  else if (/Android/i.test(s)) os = 'Android';
  else if (/iPhone|iPad|iPod/i.test(s)) os = 'iOS';
  else if (/CrOS/i.test(s)) os = 'ChromeOS';
  else if (/Linux/i.test(s)) os = 'Linux';

  let browser = 'Unknown';
  if (/Edg\//i.test(s)) browser = 'Edge';
  else if (/OPR\/|Opera/i.test(s)) browser = 'Opera';
  else if (/Chrome\//i.test(s) && !/Chromium/i.test(s)) browser = 'Chrome';
  else if (/CriOS\//i.test(s)) browser = 'Chrome';
  else if (/FxiOS\//i.test(s)) browser = 'Firefox';
  else if (/Firefox\//i.test(s)) browser = 'Firefox';
  else if (/Safari\//i.test(s) && /Version\//i.test(s)) browser = 'Safari';

  let device_type = 'Desktop';
  if (/iPad|Tablet|Android(?!.*Mobile)/i.test(s)) device_type = 'Tablet';
  else if (/Mobi|iPhone|iPod|Android.*Mobile/i.test(s)) device_type = 'Mobile';

  return { os, browser, device_type };
}

async function handleFeedbackSubmit(request, env, ctx, corsHeaders) {
  const db = env.DB;
  let body;
  try { body = await request.json(); } catch { return jsonResponse({ error: 'Invalid JSON body' }, 400, corsHeaders); }

  const subject = String(body.subject || '').trim();
  const message = String(body.message || '').trim();
  const email = String(body.email || '').trim() || null;
  const reply_requested = !!body.reply_requested;
  const app_version = String(body.app_version || '').trim() || null;
  const turnstile_token = String(body.turnstile_token || '').trim();

  if (!subject || !message)
    return jsonResponse({ error: 'subject and message are required' }, 400, corsHeaders);
  if (subject.length > 200 || message.length > 5000)
    return jsonResponse({ error: 'Input too long' }, 400, corsHeaders);
  if (reply_requested && !email)
    return jsonResponse({ error: 'Email address is required to receive a reply' }, 400, corsHeaders);
  if (email && !/^\S+@\S+\.\S+$/.test(email))
    return jsonResponse({ error: 'Invalid email format' }, 400, corsHeaders);
  if (!turnstile_token)
    return jsonResponse({ error: 'Missing Turnstile token' }, 400, corsHeaders);

  const turnstileSecret = env.TURNSTILE_SECRET;
  if (!turnstileSecret)
    return jsonResponse({ error: 'Turnstile is not configured on server' }, 500, corsHeaders);

  const clientIp = request.headers.get('CF-Connecting-IP') || undefined;
  const turnstileCheck = await verifyTurnstile(turnstile_token, turnstileSecret, clientIp);
  if (!turnstileCheck.success)
    return jsonResponse({ error: 'Turnstile verification failed', details: turnstileCheck['error-codes'] || [] }, 400, corsHeaders);

  const rl = await checkGenericRateLimit(db, 'feedback_rate_limits', await limiterKey(env, 'daily', clientIp), 5, 3600_000);
  if (!rl.ok)
    return tooMany('Rate limit exceeded. Please try again later.', rl, corsHeaders);

  const country = (request.cf && request.cf.country) || null;
  const userAgent = request.headers.get('User-Agent') || null;
  const { os, browser, device_type } = parseUserAgent(userAgent);

  try {
    const result = await db.prepare(`
      INSERT INTO feedback (subject, message, email, reply_requested, status,
        country, ip_address, os, browser, device_type, user_agent, app_version)
      VALUES (?1, ?2, ?3, ?4, 'unread', ?5, ?6, ?7, ?8, ?9, ?10, ?11)
    `).bind(subject, message, email, reply_requested ? 1 : 0,
      country, clientIp || null, os, browser, device_type, userAgent, app_version).run();

    if (email) {
      ctx.waitUntil(sendTemplateEmail(env, 'feedback_received', 'user', email, { subject }));
    }

    return jsonResponse({ success: true, id: result.meta.last_row_id, message: 'Feedback submitted successfully' }, 201, { ...corsHeaders, ...rateHeaders(rl) });
  } catch (err) {
    return jsonResponse({ error: 'Database error', details: err.message }, 500, corsHeaders);
  }
}

// ═══════════════════════════════════════════════════════════════
// ADMIN HANDLER
// ═══════════════════════════════════════════════════════════════

const adminStatsCache = new WeakMap();
async function handleMfaSettings(request,url,env,auth,headers){
 const db=env.DB,id=auth.userId,base='/api/admin/me/mfa',h=mfaNoStore(headers);
 const active=await db.prepare('SELECT * FROM admin_mfa WHERE user_id=?1').bind(id).first();
 if(url.pathname===base && request.method==='GET'){
   const count=active?await db.prepare('SELECT count(*) AS n FROM admin_mfa_recovery WHERE user_id=?1').bind(id).first():null;
   return jsonResponse({enabled:!!active,available:await mfa.configured(env),recovery_codes_remaining:count?.n||0},200,h);
 }
 if(request.method!=='POST'||![base+'/setup',base+'/enable',base+'/disable',base+'/recovery'].includes(url.pathname))
   return jsonResponse({error:'Not found'},404,h);
 if(!await mfa.configured(env))return jsonResponse({error:'Verification unavailable'},503,h);
 let body;try{body=await request.json();}catch{return genericMfaFailure(h);}
 const limit=await mfaLimit(db,env,id);if(!limit.ok)return tooMany('Too many attempts. Try later.',limit,h);
 const user=await db.prepare("SELECT password_hash FROM admin_users WHERE id=?1 AND status='approved'").bind(id).first();
 if(!user?.password_hash||!await verifyPassword(String(body.password||''),user.password_hash))return genericMfaFailure(h);
 const currentHash=await sha256Hex(auth.sessionToken);
 const authGuard=`EXISTS(SELECT 1 FROM admin_users u JOIN admin_sessions s ON s.user_id=u.id
   WHERE u.id=?1 AND u.status='approved' AND u.password_hash=?2 AND s.token_hash=?3 AND s.expires_at>?4)`;
 const now=new Date().toISOString();
 if(url.pathname===base+'/setup'&&!active){
   const secret=mfa.makeSecret(),setup=mfa.randomToken(),cipher=await mfa.encryptSecret(env,id,secret);
   const result=await db.prepare(`INSERT INTO admin_mfa_pending(user_id,secret_cipher,setup_hash,expires_at,attempts)
      SELECT ?1,?5,?6,?7,0 WHERE ${authGuard} AND NOT EXISTS(SELECT 1 FROM admin_mfa WHERE user_id=?1)
      ON CONFLICT(user_id) DO UPDATE SET secret_cipher=excluded.secret_cipher,setup_hash=excluded.setup_hash,expires_at=excluded.expires_at,attempts=0`)
      .bind(id,user.password_hash,currentHash,now,cipher,await mfa.sha(setup),new Date(Date.now()+10*60_000).toISOString()).run();
   if(!result.meta.changes)return genericMfaFailure(h);
   return jsonResponse({setup,manual_key:mfa.base32(secret),period:30,digits:6,algorithm:'SHA1',issuer:'Haolei'},200,h);
 }
 if(url.pathname===base+'/enable'&&!active){
   const setup=String(body.setup||'');if(!/^[a-f0-9]{64}$/.test(setup))return genericMfaFailure(h);
   const setupHash=await mfa.sha(setup);
   const pending=await db.prepare('SELECT * FROM admin_mfa_pending WHERE user_id=?1 AND setup_hash=?2 AND expires_at>?3 AND attempts<5').bind(id,setupHash,now).first();
   if(!pending)return genericMfaFailure(h);
   const attempt=await db.prepare('UPDATE admin_mfa_pending SET attempts=attempts+1 WHERE user_id=?1 AND setup_hash=?2 AND expires_at>?3 AND attempts<5').bind(id,setupHash,now).run();
   if(!attempt.meta.changes)return genericMfaFailure(h);
   let step;try{step=await mfa.acceptedStep(await mfa.decryptSecret(env,id,pending.secret_cipher),String(body.code||'').trim());}catch{return genericMfaFailure(h);}
   if(step===null)return genericMfaFailure(h);
   const version=mfa.randomToken(),codes=mfa.recoveryCodes();
   const statements=[db.prepare(`INSERT INTO admin_mfa(user_id,secret_cipher,version,enabled_at,last_step)
     SELECT user_id,secret_cipher,?5,?4,?6 FROM admin_mfa_pending WHERE user_id=?1 AND setup_hash=?7 AND expires_at>?4 AND ${authGuard}`)
     .bind(id,user.password_hash,currentHash,now,version,step,setupHash)];
   for(const code of codes) statements.push(db.prepare('INSERT INTO admin_mfa_recovery(user_id,code_hash) SELECT ?1,?2 WHERE EXISTS(SELECT 1 FROM admin_mfa WHERE user_id=?1 AND version=?3)').bind(id,await mfa.recoveryHash(code),version));
   statements.push(db.prepare('DELETE FROM admin_mfa_pending WHERE user_id=?1 AND setup_hash=?2 AND EXISTS(SELECT 1 FROM admin_mfa WHERE user_id=?1 AND version=?3)').bind(id,setupHash,version));
   statements.push(db.prepare('DELETE FROM admin_sessions WHERE user_id=?1 AND token_hash<>?2 AND EXISTS(SELECT 1 FROM admin_mfa WHERE user_id=?1 AND version=?3)').bind(id,currentHash,version));
   const [result]=await db.batch(statements);
   if(!result.meta.changes)return genericMfaFailure(h);
   return jsonResponse({enabled:true,recovery_codes:codes},200,h);
 }
 if(!active||![base+'/disable',base+'/recovery'].includes(url.pathname))return genericMfaFailure(h);
 if(!await mfa.consumeFactor(db,env,active,body.code))return genericMfaFailure(h);
 // Both mutation paths bind the operation to the still-approved, password-verified current session.
 if(url.pathname===base+'/disable'){
   const statements=[
     db.prepare(`DELETE FROM admin_mfa WHERE user_id=?1 AND version=?5 AND ${authGuard}`).bind(id,user.password_hash,currentHash,now,active.version),
     db.prepare('DELETE FROM admin_mfa_recovery WHERE user_id=?1 AND NOT EXISTS(SELECT 1 FROM admin_mfa WHERE user_id=?1)').bind(id),
     db.prepare('DELETE FROM admin_mfa_challenges WHERE user_id=?1 AND NOT EXISTS(SELECT 1 FROM admin_mfa WHERE user_id=?1)').bind(id),
     db.prepare('DELETE FROM admin_sessions WHERE user_id=?1 AND token_hash<>?2 AND NOT EXISTS(SELECT 1 FROM admin_mfa WHERE user_id=?1)').bind(id,currentHash)
   ];
   const [result]=await db.batch(statements);if(!result.meta.changes)return genericMfaFailure(h);
   return jsonResponse({enabled:false},200,h);
 }
 const codes=mfa.recoveryCodes(),nextVersion=mfa.randomToken();
 const statements=[db.prepare(`UPDATE admin_mfa SET version=?5 WHERE user_id=?1 AND version=?6 AND ${authGuard}`).bind(id,user.password_hash,currentHash,now,nextVersion,active.version),
 db.prepare('DELETE FROM admin_mfa_recovery WHERE user_id=?1 AND EXISTS(SELECT 1 FROM admin_mfa WHERE user_id=?1 AND version=?2)').bind(id,nextVersion)];
 for(const code of codes)statements.push(db.prepare('INSERT INTO admin_mfa_recovery(user_id,code_hash) SELECT ?1,?2 WHERE EXISTS(SELECT 1 FROM admin_mfa WHERE user_id=?1 AND version=?3)').bind(id,await mfa.recoveryHash(code),nextVersion));
 statements.push(db.prepare('DELETE FROM admin_mfa_challenges WHERE user_id=?1 AND EXISTS(SELECT 1 FROM admin_mfa WHERE user_id=?1 AND version=?2)').bind(id,nextVersion));
 statements.push(db.prepare('DELETE FROM admin_sessions WHERE user_id=?1 AND token_hash<>?2 AND EXISTS(SELECT 1 FROM admin_mfa WHERE user_id=?1 AND version=?3)').bind(id,currentHash,nextVersion));
 const [result]=await db.batch(statements);if(!result.meta.changes)return genericMfaFailure(h);
 return jsonResponse({enabled:true,recovery_codes:codes},200,h);
}

async function handleAdmin(request, url, env, ctx, corsHeaders) {
  const db = env.DB;
  const method = request.method;

  try {
  // ── Authenticate & Authorize ──
  const auth = await authenticateAdmin(request, db);
  if (auth.error) {
    return jsonResponse({ error: auth.error }, auth.status, corsHeaders);
  }

  const { email, role, userId, displayName } = auth;
  if (url.pathname === '/api/admin/me/mfa' || url.pathname.startsWith('/api/admin/me/mfa/')){
    try{return await handleMfaSettings(request,url,env,auth,corsHeaders);}
    catch{return jsonResponse({error:'Verification unavailable'},503,mfaNoStore(corsHeaders));}
  }

  if (url.pathname === '/api/admin/api-keys' || url.pathname.startsWith('/api/admin/api-keys/')) return handlePartnerKeys(request,url,env,auth,corsHeaders);

  // ── GET /api/admin/me ──
  // Own account only. Opaque public IDs cannot authenticate requests.
  const sessionPath = '/api/admin/me/sessions';
  const sessionHeaders = {...corsHeaders,'Cache-Control':'private, no-store'};
  if (url.pathname === sessionPath && method === 'GET') {
    const {results} = await db.prepare(`SELECT public_id, device_label, browser_label, country_code, user_agent, created_at,last_seen_at,expires_at
      FROM admin_sessions WHERE user_id=?1 AND expires_at>?2 AND public_id IS NOT NULL
      ORDER BY (public_id=?3) DESC, last_seen_at DESC LIMIT 51`)
      .bind(userId,new Date().toISOString(),auth.sessionId).all();
    return jsonResponse({results:results.slice(0,50).map(r=>{
      const labels=deviceLabels(r.user_agent);
      return {id:r.public_id,device:r.device_label||labels.device,browser:r.browser_label||labels.browser,
        country:r.country_code||null,created_at:r.created_at,last_seen_at:r.last_seen_at,
        expires_at:r.expires_at,current:r.public_id===auth.sessionId};
    }),truncated:results.length>50},200,sessionHeaders);
  }
  if (url.pathname === sessionPath+'/others' && method === 'DELETE') {
    if (!auth.sessionId) return jsonResponse({error:'Current session unavailable'},409,sessionHeaders);
    const result = await db.prepare('DELETE FROM admin_sessions WHERE user_id=?1 AND public_id<>?2')
      .bind(userId,auth.sessionId).run();
    return jsonResponse({success:true,revoked:result.meta.changes},200,sessionHeaders);
  }
  const deviceMatch=url.pathname.match(/^\/api\/admin\/me\/sessions\/([a-f0-9]{32})$/);
  if (deviceMatch && method === 'DELETE') {
    const id=deviceMatch[1];
    const result=await db.prepare('DELETE FROM admin_sessions WHERE user_id=?1 AND public_id=?2')
      .bind(userId,id).run();
    if (!result.meta.changes) return jsonResponse({error:'Session not found'},404,sessionHeaders);
    const current=id===auth.sessionId;
    return jsonResponse({success:true,current},200,current?{...sessionHeaders,'Set-Cookie':clearSessionCookieHeader()}:sessionHeaders);
  }
  if (url.pathname.startsWith(sessionPath+'/') || url.pathname === sessionPath)
    return jsonResponse({error:'Invalid session operation'},404,sessionHeaders);

  if (url.pathname === '/api/admin/me' && method === 'GET') {
    return jsonResponse({
      id: userId, email, role,
      username: auth.username, display_name: auth.displayName, avatar_url: auth.avatarUrl,
    }, 200, corsHeaders);
  }

  // ═════════════════════════════════════════════
  // ADMIN PROFILES + FOLLOW GRAPH
  // Any authenticated admin can view any profile and follow/unfollow;
  // only the profile owner can edit their own bio.
  // ═════════════════════════════════════════════

  // GET /api/admin/directory — minimal public roster (Contributors list on
  // the About page, and the Developers tab directory), open to all admins.
  if (url.pathname === '/api/admin/directory' && method === 'GET') {
    try {
      const { results } = await db.prepare(`
        SELECT id, username, display_name, avatar_url, role
        FROM admin_users WHERE status = 'approved' ORDER BY COALESCE(display_name, username, email) ASC
      `).all();
      return jsonResponse({ results }, 200, corsHeaders);
    } catch (err) {
      return jsonResponse({ error: 'Database error', details: err.message }, 500, corsHeaders);
    }
  }

  // PUT /api/admin/profile — edit your own bio. Login email/role/status
  // stay managed separately via /api/admin/users (users.manage permission only).
  if (url.pathname === '/api/admin/profile' && method === 'PUT') {
    let body;
    try { body = await request.json(); } catch { return jsonResponse({ error: 'Invalid JSON body' }, 400, corsHeaders); }

    // `v === null` clears the field; `undefined` (key omitted) leaves it unchanged.
    const normalize = v => (v === undefined) ? undefined : (v === null ? null : (String(v).trim() || null));

    const username = normalize(body.username);
    if (username && !/^[a-zA-Z0-9_.-]{3,30}$/.test(username)) {
      return jsonResponse({ error: 'Username must be 3-30 characters (letters, numbers, _ . -)' }, 400, corsHeaders);
    }
    const display_name = normalize(body.display_name);
    const avatar_url = normalize(body.avatar_url);
    if (avatar_url && !AVATAR_PRESETS.includes(avatar_url)) {
      return jsonResponse({ error: 'Invalid avatar. Choose one of the provided profile pictures.' }, 400, corsHeaders);
    }
    const bio = normalize(body.bio);

    try {
      const existing = await db.prepare('SELECT * FROM admin_users WHERE id = ?1').bind(userId).first();
      const next = {
        username: username !== undefined ? username : existing.username,
        display_name: display_name !== undefined ? display_name : existing.display_name,
        avatar_url: avatar_url !== undefined ? avatar_url : existing.avatar_url,
        bio: bio !== undefined ? bio : existing.bio,
      };
      await db.prepare(`
        UPDATE admin_users SET username = ?1, display_name = ?2, avatar_url = ?3, bio = ?4 WHERE id = ?5
      `).bind(next.username, next.display_name, next.avatar_url, next.bio, userId).run();

      await insertAuditLog(db, {
        action: 'update_profile', table_name: 'admin_users', record_id: userId,
        performed_by: email, old_value: existing, new_value: next,
      });

      const updated = await db.prepare(
        'SELECT id, email, role, username, display_name, avatar_url, bio FROM admin_users WHERE id = ?1'
      ).bind(userId).first();
      return jsonResponse({ success: true, profile: updated }, 200, corsHeaders);
    } catch (err) {
      if (err.message.includes('UNIQUE')) return jsonResponse({ error: 'Username already taken' }, 409, corsHeaders);
      return jsonResponse({ error: 'Database error', details: err.message }, 500, corsHeaders);
    }
  }

  // GET /api/admin/users/:id/profile — view any admin's profile, with
  // contribution stats and follow state relative to the caller. The raw
  // login email is only shown to the profile owner or someone with users.manage.
  const profileMatch = url.pathname.match(/^\/api\/admin\/users\/(\d+)\/profile$/);
  if (profileMatch && method === 'GET') {
    const targetId = parseInt(profileMatch[1], 10);
    try {
      const target = await db.prepare(
        'SELECT id, email, role, status, created_at, approved_at, username, display_name, avatar_url, bio FROM admin_users WHERE id = ?1'
      ).bind(targetId).first();
      if (!target) return jsonResponse({ error: 'Admin not found' }, 404, corsHeaders);

      const stats = await db.prepare(`
        SELECT
          COUNT(*) AS total_actions,
          SUM(CASE WHEN action = 'create_entry' THEN 1 ELSE 0 END) AS entries_created,
          SUM(CASE WHEN action = 'update_entry' THEN 1 ELSE 0 END) AS entries_updated,
          SUM(CASE WHEN action = 'archive_entry' THEN 1 ELSE 0 END) AS entries_archived,
          SUM(CASE WHEN action = 'approve_revision' THEN 1 ELSE 0 END) AS revisions_approved,
          SUM(CASE WHEN action = 'reject_revision' THEN 1 ELSE 0 END) AS revisions_rejected,
          SUM(CASE WHEN action IN ('update_suggestion', 'delete_suggestion') THEN 1 ELSE 0 END) AS suggestions_handled
        FROM audit_logs WHERE performed_by = ?1
      `).bind(target.email).first();

      const [followersRow, followingRow, isFollowingRow, feedbackReplyRow] = await Promise.all([
        db.prepare('SELECT COUNT(*) AS c FROM admin_follows WHERE followed_id = ?1').bind(targetId).first(),
        db.prepare('SELECT COUNT(*) AS c FROM admin_follows WHERE follower_id = ?1').bind(targetId).first(),
        db.prepare('SELECT 1 FROM admin_follows WHERE follower_id = ?1 AND followed_id = ?2').bind(userId, targetId).first(),
        db.prepare('SELECT COUNT(*) AS c FROM feedback_replies WHERE sent_by = ?1').bind(target.email).first(),
      ]);

      const feedback_replies_sent = feedbackReplyRow?.c || 0;
      const tenure_days = target.approved_at
        ? Math.floor((Date.now() - new Date(target.approved_at).getTime()) / 86_400_000)
        : 0;

      const badges = await evaluateAndAwardBadges(db, targetId, {
        entries_created: stats.entries_created || 0,
        entries_updated: stats.entries_updated || 0,
        entries_archived: stats.entries_archived || 0,
        revisions_approved: stats.revisions_approved || 0,
        suggestions_handled: stats.suggestions_handled || 0,
        feedback_replies_sent,
        tenure_days,
      });

      const isSelf = targetId === userId;
      const canSeeEmail = isSelf || can(role, 'users.manage');

      return jsonResponse({
        id: target.id,
        email: canSeeEmail ? target.email : undefined,
        role: target.role,
        status: target.status,
        created_at: target.created_at,
        username: target.username,
        display_name: target.display_name,
        avatar_url: target.avatar_url,
        bio: target.bio,
        stats: { ...stats, feedback_replies_sent },
        badges,
        followers_count: followersRow?.c || 0,
        following_count: followingRow?.c || 0,
        is_following: !!isFollowingRow,
        is_self: isSelf,
      }, 200, corsHeaders);
    } catch (err) {
      return jsonResponse({ error: 'Database error', details: err.message }, 500, corsHeaders);
    }
  }

  // POST/DELETE /api/admin/users/:id/follow
  const followMatch = url.pathname.match(/^\/api\/admin\/users\/(\d+)\/follow$/);
  if (followMatch && method === 'POST') {
    const targetId = parseInt(followMatch[1], 10);
    if (targetId === userId) return jsonResponse({ error: 'You cannot follow yourself' }, 400, corsHeaders);
    try {
      const target = await db.prepare('SELECT id FROM admin_users WHERE id = ?1').bind(targetId).first();
      if (!target) return jsonResponse({ error: 'Admin not found' }, 404, corsHeaders);
      await db.prepare('INSERT OR IGNORE INTO admin_follows (follower_id, followed_id) VALUES (?1, ?2)')
        .bind(userId, targetId).run();
      return jsonResponse({ success: true, following: true }, 200, corsHeaders);
    } catch (err) {
      return jsonResponse({ error: 'Database error', details: err.message }, 500, corsHeaders);
    }
  }

  if (followMatch && method === 'DELETE') {
    const targetId = parseInt(followMatch[1], 10);
    try {
      await db.prepare('DELETE FROM admin_follows WHERE follower_id = ?1 AND followed_id = ?2')
        .bind(userId, targetId).run();
      return jsonResponse({ success: true, following: false }, 200, corsHeaders);
    } catch (err) {
      return jsonResponse({ error: 'Database error', details: err.message }, 500, corsHeaders);
    }
  }

  // ── GET /api/admin/audit-logs ──
  if (url.pathname === '/api/admin/audit-logs' && method === 'GET') {
    if (!can(role, 'audit.read')) {
      return jsonResponse({ error: 'Permission denied' }, 403, corsHeaders);
    }
    const page = Math.max(1, parseInt(url.searchParams.get('page') || '1', 10));
    const perPage = Math.min(100, Math.max(1, parseInt(url.searchParams.get('per_page') || '50', 10)));
    const offset = (page - 1) * perPage;

    try {
      const countResult = await db.prepare('SELECT COUNT(*) AS total FROM audit_logs').first();
      const total = countResult?.total || 0;
      const { results } = await db.prepare(`
        SELECT * FROM audit_logs ORDER BY id DESC LIMIT ?1 OFFSET ?2
      `).bind(perPage, offset).all();
      return jsonResponse({ page, perPage, total, totalPages: Math.ceil(total / perPage), results: results.map(r => r.table_name === 'admin_users' ? {...r, old_value: JSON.stringify(safeUserAudit(r.old_value)), new_value: JSON.stringify(safeUserAudit(r.new_value))} : r) }, 200, corsHeaders);
    } catch (err) {
      return jsonResponse({ error: 'Database error', details: err.message }, 500, corsHeaders);
    }
  }

  // ═════════════════════════════════════════════
  // USER MANAGEMENT + APPROVAL WORKFLOW (users.manage permission only)
  // ═════════════════════════════════════════════

  const VALID_ROLES = ['viewer', 'translator', 'reviewer', 'editor', 'manager', 'admin'];
  const VALID_STATUSES = ['pending', 'approved', 'rejected', 'banned'];

  if (url.pathname === '/api/admin/users' && method === 'GET') {
    if (!can(role, 'users.manage')) {
      return jsonResponse({ error: 'Permission denied' }, 403, corsHeaders);
    }
    const statusFilter = (url.searchParams.get('status') || '').trim().toLowerCase();
    try {
      const whereClause = VALID_STATUSES.includes(statusFilter) ? 'WHERE status = ?1' : '';
      const bindings = VALID_STATUSES.includes(statusFilter) ? [statusFilter] : [];
      const { results } = await db.prepare(`
        SELECT id, email, role, status, created_at, username, display_name, avatar_url,
               (password_hash IS NOT NULL) AS has_password
        FROM admin_users ${whereClause} ORDER BY id ASC
      `).bind(...bindings).all();
      return jsonResponse({ results }, 200, corsHeaders);
    } catch (err) {
      return err.message?.includes('last_approved_admin') ? jsonResponse({error:'At least one approved Super Admin is required'},409,corsHeaders) : jsonResponse({ error: 'Database error' }, 500, corsHeaders);
    }
  }

  // Direct-invite: a manager/admin creates an already-approved account and
  // gets back a one-time password-set link to hand to the new user.
  if (url.pathname === '/api/admin/users' && method === 'POST') {
    if (!can(role, 'users.manage')) {
      return jsonResponse({ error: 'Permission denied' }, 403, corsHeaders);
    }
    let body;
    try { body = await request.json(); } catch { return jsonResponse({ error: 'Invalid JSON body' }, 400, corsHeaders); }

    const newEmail = String(body.email || '').trim().toLowerCase();
    const newRole = String(body.role || '').trim();
    const name = String(body.name || '').trim() || null;
    if (!newEmail || !/^\S+@\S+\.\S+$/.test(newEmail))
      return jsonResponse({ error: 'Valid email is required' }, 400, corsHeaders);
    if (!VALID_ROLES.includes(newRole))
      return jsonResponse({ error: 'Invalid role' }, 400, corsHeaders);
    if (!canManageRole(role, newRole))
      return jsonResponse({ error: 'Only an admin can assign the admin role' }, 403, corsHeaders);

    try {
      const result = await db.prepare(
        `INSERT INTO admin_users (email, role, status, display_name)
        SELECT ?1,?2,?3,?4 WHERE EXISTS(SELECT 1 FROM admin_users WHERE id=?5 AND role=?6 AND status='approved')`
      ).bind(newEmail, newRole, 'approved', name, userId, role).run();
      if (!result.meta.changes) return jsonResponse({error:'Account changed. Retry.'},409,corsHeaders);
      const newUserId = result.meta.last_row_id;

      const passwordToken = await createPasswordToken(db, newUserId);

      await insertAuditLog(db, {
        action: 'create_user', table_name: 'admin_users', record_id: newUserId,
        performed_by: email, old_value: null, new_value: { email: newEmail, role: newRole, status: 'approved' },
      });

      const created = await db.prepare(
        'SELECT id, email, role, status, created_at FROM admin_users WHERE id = ?1'
      ).bind(newUserId).first();
      return jsonResponse({ success: true, user: created, password_token: passwordToken }, 201, corsHeaders);
    } catch (err) {
      if (err.message.includes('UNIQUE'))
        return jsonResponse({ error: 'Email already exists' }, 409, corsHeaders);
      return err.message?.includes('last_approved_admin') ? jsonResponse({error:'At least one approved Super Admin is required'},409,corsHeaders) : jsonResponse({ error: 'Database error' }, 500, corsHeaders);
    }
  }

  const userPutMatch = url.pathname.match(/^\/api\/admin\/users\/(\d+)$/);
  if (userPutMatch && method === 'PUT') {
    if (!can(role, 'users.manage')) {
      return jsonResponse({ error: 'Permission denied' }, 403, corsHeaders);
    }
    const targetUserId = parseInt(userPutMatch[1], 10);
    let body;
    try { body = await request.json(); } catch { return jsonResponse({ error: 'Invalid JSON body' }, 400, corsHeaders); }

    try {
      const existing = await db.prepare('SELECT * FROM admin_users WHERE id = ?1').bind(targetUserId).first();
      if (!existing) return jsonResponse({ error: 'User not found' }, 404, corsHeaders);
      if (!canManageRole(role, existing.role) || targetUserId === userId)
        return jsonResponse({ error: 'Cannot manage this account' }, 403, corsHeaders);

      const newRole = body.role !== undefined ? String(body.role).trim() : existing.role;
      const newStatus = body.status !== undefined ? String(body.status).trim() : existing.status;

      if (!VALID_ROLES.includes(newRole))
        return jsonResponse({ error: 'Invalid role' }, 400, corsHeaders);
      if (!VALID_STATUSES.includes(newStatus))
        return jsonResponse({ error: 'Invalid status' }, 400, corsHeaders);
      if (!canManageRole(role, newRole))
        return jsonResponse({ error: 'Only an admin can assign the admin role' }, 403, corsHeaders);

      const changed = await db.prepare(`UPDATE admin_users SET role = ?1, status = ?2 WHERE id = ?3 AND role = ?4 AND status = ?5
        AND EXISTS(SELECT 1 FROM admin_users WHERE id = ?6 AND role = ?7 AND status = 'approved')`)
        .bind(newRole, newStatus, targetUserId, existing.role, existing.status, userId, role).run();
      if (!changed.meta.changes) return jsonResponse({error:'Account changed. Retry.'},409,corsHeaders);

      await insertAuditLog(db, {
        action: 'update_user', table_name: 'admin_users', record_id: targetUserId,
        performed_by: email, old_value: existing,
        new_value: { ...existing, role: newRole, status: newStatus },
      });

      if (newRole !== existing.role) {
        ctx.waitUntil(notifyAdminEvent(env, db, 'role_modified', {
          targetEmail: existing.email, targetName: existing.display_name || existing.username, excludeEmail: email,
          old_role: existing.role, new_role: newRole, performed_by: email,
        }));
      }
      if (newStatus === 'banned' && existing.status !== 'banned') {
        ctx.waitUntil(notifyAdminEvent(env, db, 'banned', {
          targetEmail: existing.email, targetName: existing.display_name || existing.username, excludeEmail: email,
          performed_by: email,
        }));
      }

      const updated = await db.prepare(
        'SELECT id, email, role, status, created_at FROM admin_users WHERE id = ?1'
      ).bind(targetUserId).first();
      return jsonResponse({ success: true, user: updated }, 200, corsHeaders);
    } catch (err) {
      return err.message?.includes('last_approved_admin') ? jsonResponse({error:'At least one approved Super Admin is required'},409,corsHeaders) : jsonResponse({ error: 'Database error' }, 500, corsHeaders);
    }
  }

  const userDeleteMatch = url.pathname.match(/^\/api\/admin\/users\/(\d+)$/);
  if (userDeleteMatch && method === 'DELETE') {
    if (!can(role, 'users.manage')) {
      return jsonResponse({ error: 'Permission denied' }, 403, corsHeaders);
    }
    const targetUserId = parseInt(userDeleteMatch[1], 10);
    let body = {};
    try { body = await request.json(); } catch { /* ok */ }

    const reason = String(body.reason || '').trim();
    if (!reason)
      return jsonResponse({ error: 'Deletion reason is required' }, 400, corsHeaders);

    try {
      const existing = await db.prepare('SELECT * FROM admin_users WHERE id = ?1').bind(targetUserId).first();
      if (!existing) return jsonResponse({ error: 'User not found' }, 404, corsHeaders);
      if (!canManageRole(role, existing.role) || targetUserId === userId)
        return jsonResponse({ error: 'Cannot manage this account' }, 403, corsHeaders);
      if (existing.email === email)
        return jsonResponse({ error: 'Cannot delete your own account' }, 400, corsHeaders);

      const changed = await db.prepare(`DELETE FROM admin_users WHERE id = ?1 AND role = ?2 AND status = ?3
        AND EXISTS(SELECT 1 FROM admin_users WHERE id = ?4 AND role = ?5 AND status = 'approved')`)
        .bind(targetUserId, existing.role, existing.status, userId, role).run();
      if (!changed.meta.changes) return jsonResponse({error:'Account changed. Retry.'},409,corsHeaders);

      await insertAuditLog(db, {
        action: 'delete_user', table_name: 'admin_users', record_id: targetUserId,
        performed_by: email, old_value: existing, new_value: { reason },
      });

      // The admin_users row is gone, but existing.email is still a real
      // inbox — notify the deleted person plus a heads-up copy to other admins.
      ctx.waitUntil(notifyAdminEvent(env, db, 'deleted', {
        targetEmail: existing.email, targetName: existing.display_name || existing.username, excludeEmail: email,
        performed_by: email, reason,
      }));

      return jsonResponse({ success: true, deleted_id: targetUserId }, 200, corsHeaders);
    } catch (err) {
      return err.message?.includes('last_approved_admin') ? jsonResponse({error:'At least one approved Super Admin is required'},409,corsHeaders) : jsonResponse({ error: 'Database error' }, 500, corsHeaders);
    }
  }

  // POST /api/admin/users/:id/approve  { role? } — approves a pending
  // registration, optionally assigning a role in the same step.
  const approveUserMatch = url.pathname.match(/^\/api\/admin\/users\/(\d+)\/approve$/);
  if (approveUserMatch && method === 'POST') {
    if (!can(role, 'users.manage')) {
      return jsonResponse({ error: 'Permission denied' }, 403, corsHeaders);
    }
    const targetUserId = parseInt(approveUserMatch[1], 10);
    let body = {};
    try { body = await request.json(); } catch { /* role is optional */ }

    try {
      const existing = await db.prepare('SELECT * FROM admin_users WHERE id = ?1').bind(targetUserId).first();
      if (!existing) return jsonResponse({ error: 'User not found' }, 404, corsHeaders);
      if (!canManageRole(role, existing.role) || targetUserId === userId)
        return jsonResponse({ error: 'Cannot manage this account' }, 403, corsHeaders);

      let newRole = existing.role;
      if (body.role !== undefined) {
        newRole = String(body.role).trim();
        if (!VALID_ROLES.includes(newRole)) return jsonResponse({ error: 'Invalid role' }, 400, corsHeaders);
        if (!canManageRole(role, newRole))
          return jsonResponse({ error: 'Only an admin can assign the admin role' }, 403, corsHeaders);
      }

      const changed = await db.prepare(`
        UPDATE admin_users SET status = ?1, role = ?2, approved_at = COALESCE(approved_at, datetime('now')) WHERE id = ?3 AND role = ?4 AND status = ?5
        AND EXISTS(SELECT 1 FROM admin_users WHERE id = ?6 AND role = ?7 AND status = 'approved')
      `).bind('approved', newRole, targetUserId, existing.role, existing.status, userId, role).run();
      if (!changed.meta.changes) return jsonResponse({error:'Account changed. Retry.'},409,corsHeaders);

      await insertAuditLog(db, {
        action: 'approve_user', table_name: 'admin_users', record_id: targetUserId,
        performed_by: email, old_value: existing, new_value: { status: 'approved', role: newRole },
      });

      if (existing.status !== 'approved') {
        ctx.waitUntil(notifyAdminEvent(env, db, 'approved', {
          targetEmail: existing.email, targetName: existing.display_name || existing.username, excludeEmail: email,
          role: newRole, performed_by: email,
        }));
      }

      const updated = await db.prepare(
        'SELECT id, email, role, status, created_at, display_name FROM admin_users WHERE id = ?1'
      ).bind(targetUserId).first();
      return jsonResponse({ success: true, user: updated }, 200, corsHeaders);
    } catch (err) {
      return err.message?.includes('last_approved_admin') ? jsonResponse({error:'At least one approved Super Admin is required'},409,corsHeaders) : jsonResponse({ error: 'Database error' }, 500, corsHeaders);
    }
  }

  // POST /api/admin/users/:id/reject | /ban | /unban
  const statusActionMatch = url.pathname.match(/^\/api\/admin\/users\/(\d+)\/(reject|ban|unban)$/);
  if (statusActionMatch && method === 'POST') {
    if (!can(role, 'users.manage')) {
      return jsonResponse({ error: 'Permission denied' }, 403, corsHeaders);
    }
    const targetUserId = parseInt(statusActionMatch[1], 10);
    const action = statusActionMatch[2];
    const newStatus = action === 'unban' ? 'approved' : (action === 'ban' ? 'banned' : 'rejected');
    if (targetUserId === userId)
      return jsonResponse({ error: 'You cannot change your own account status' }, 400, corsHeaders);

    try {
      const existing = await db.prepare('SELECT * FROM admin_users WHERE id = ?1').bind(targetUserId).first();
      if (!existing) return jsonResponse({ error: 'User not found' }, 404, corsHeaders);
      if (!canManageRole(role, existing.role) || targetUserId === userId)
        return jsonResponse({ error: 'Cannot manage this account' }, 403, corsHeaders);

      const changed = await db.prepare(`UPDATE admin_users SET status = ?1,
        approved_at = CASE WHEN ?1 = 'approved' THEN COALESCE(approved_at, datetime('now')) ELSE approved_at END
        WHERE id = ?2 AND role = ?3 AND status = ?4
        AND EXISTS(SELECT 1 FROM admin_users WHERE id = ?5 AND role = ?6 AND status = 'approved')`)
        .bind(newStatus, targetUserId, existing.role, existing.status, userId, role).run();
      if (!changed.meta.changes) return jsonResponse({error:'Account changed. Retry.'},409,corsHeaders);

      await insertAuditLog(db, {
        action: `${action}_user`, table_name: 'admin_users', record_id: targetUserId,
        performed_by: email, old_value: existing, new_value: { status: newStatus },
      });

      if (action === 'ban') {
        ctx.waitUntil(notifyAdminEvent(env, db, 'banned', {
          targetEmail: existing.email, targetName: existing.display_name || existing.username, excludeEmail: email,
          performed_by: email,
        }));
      }

      const updated = await db.prepare(
        'SELECT id, email, role, status, created_at, display_name FROM admin_users WHERE id = ?1'
      ).bind(targetUserId).first();
      return jsonResponse({ success: true, user: updated }, 200, corsHeaders);
    } catch (err) {
      return err.message?.includes('last_approved_admin') ? jsonResponse({error:'At least one approved Super Admin is required'},409,corsHeaders) : jsonResponse({ error: 'Database error' }, 500, corsHeaders);
    }
  }

  // PUT /api/admin/users/:id/role  { role }
  const roleAssignMatch = url.pathname.match(/^\/api\/admin\/users\/(\d+)\/role$/);
  if (roleAssignMatch && method === 'PUT') {
    if (!can(role, 'users.manage')) {
      return jsonResponse({ error: 'Permission denied' }, 403, corsHeaders);
    }
    const targetUserId = parseInt(roleAssignMatch[1], 10);
    let body;
    try { body = await request.json(); } catch { return jsonResponse({ error: 'Invalid JSON body' }, 400, corsHeaders); }
    const newRole = String(body.role || '').trim();
    if (!VALID_ROLES.includes(newRole)) return jsonResponse({ error: 'Invalid role' }, 400, corsHeaders);
    if (!canManageRole(role, newRole))
      return jsonResponse({ error: 'Only an admin can assign the admin role' }, 403, corsHeaders);

    try {
      const existing = await db.prepare('SELECT * FROM admin_users WHERE id = ?1').bind(targetUserId).first();
      if (!existing) return jsonResponse({ error: 'User not found' }, 404, corsHeaders);
      if (!canManageRole(role, existing.role) || targetUserId === userId)
        return jsonResponse({ error: 'Cannot manage this account' }, 403, corsHeaders);

      const changed = await db.prepare(`UPDATE admin_users SET role = ?1 WHERE id = ?2 AND role = ?3 AND status = ?4
        AND EXISTS(SELECT 1 FROM admin_users WHERE id = ?5 AND role = ?6 AND status = 'approved')`)
        .bind(newRole, targetUserId, existing.role, existing.status, userId, role).run();
      if (!changed.meta.changes) return jsonResponse({error:'Account changed. Retry.'},409,corsHeaders);
      await insertAuditLog(db, {
        action: 'update_user_role', table_name: 'admin_users', record_id: targetUserId,
        performed_by: email, old_value: existing, new_value: { role: newRole },
      });

      if (newRole !== existing.role) {
        ctx.waitUntil(notifyAdminEvent(env, db, 'role_modified', {
          targetEmail: existing.email, targetName: existing.display_name || existing.username, excludeEmail: email,
          old_role: existing.role, new_role: newRole, performed_by: email,
        }));
      }

      const updated = await db.prepare(
        'SELECT id, email, role, status, created_at, display_name FROM admin_users WHERE id = ?1'
      ).bind(targetUserId).first();
      return jsonResponse({ success: true, user: updated }, 200, corsHeaders);
    } catch (err) {
      return err.message?.includes('last_approved_admin') ? jsonResponse({error:'At least one approved Super Admin is required'},409,corsHeaders) : jsonResponse({ error: 'Database error' }, 500, corsHeaders);
    }
  }

  // POST /api/admin/users/:id/password-link — generates a one-time
  // password-set/reset link (no email sending in this project, so the
  // link/token is returned to the requesting manager/admin to share).
  const pwLinkMatch = url.pathname.match(/^\/api\/admin\/users\/(\d+)\/password-link$/);
  if (pwLinkMatch && method === 'POST') {
    if (!can(role, 'users.manage')) {
      return jsonResponse({ error: 'Permission denied' }, 403, corsHeaders);
    }
    const targetUserId = parseInt(pwLinkMatch[1], 10);
    try {
      const target = await db.prepare('SELECT id, role FROM admin_users WHERE id = ?1').bind(targetUserId).first();
      if (!target) return jsonResponse({ error: 'User not found' }, 404, corsHeaders);
      if (!canManageRole(role, target.role) || targetUserId === userId)
        return jsonResponse({ error: 'Cannot manage this account' }, 403, corsHeaders);

      const token = generateToken();
      const created = await db.prepare(`INSERT INTO admin_password_tokens(token_hash,user_id,expires_at)
        SELECT ?1,id,?2 FROM admin_users WHERE id = ?3 AND role = ?4 AND status = 'approved'
        AND EXISTS(SELECT 1 FROM admin_users WHERE id = ?5 AND role = ?6 AND status = 'approved')`)
        .bind(await sha256Hex(token),new Date(Date.now()+PASSWORD_TOKEN_DURATION_MS).toISOString(),targetUserId,target.role,userId,role).run();
      if (!created.meta.changes) return jsonResponse({error:'Account changed or unavailable. Retry.'},409,corsHeaders);
      await insertAuditLog(db, {
        action: 'generate_password_link', table_name: 'admin_users', record_id: targetUserId,
        performed_by: email, old_value: null, new_value: null,
      });
      return jsonResponse({ success: true, token }, 200, corsHeaders);
    } catch (err) {
      return err.message?.includes('last_approved_admin') ? jsonResponse({error:'At least one approved Super Admin is required'},409,corsHeaders) : jsonResponse({ error: 'Database error' }, 500, corsHeaders);
    }
  }

  // ═════════════════════════════════════════════
  // REVISIONS
  // ═════════════════════════════════════════════

  if (url.pathname === '/api/admin/revisions' && method === 'GET') {
    const status = (url.searchParams.get('status') || '').trim().toLowerCase();
    const page = Math.max(1, parseInt(url.searchParams.get('page') || '1', 10));
    const perPage = Math.min(100, Math.max(1, parseInt(url.searchParams.get('per_page') || '50', 10)));
    const offset = (page - 1) * perPage;

    try {
      let whereClause = '';
      const bindings = [];
      if (status && ['pending', 'approved', 'rejected'].includes(status)) {
        bindings.push(status);
        whereClause = 'WHERE r.status = ?1';
      }

      const countResult = await db.prepare(
        `SELECT COUNT(*) AS total FROM word_revisions r ${whereClause}`
      ).bind(...bindings).first();
      const total = countResult?.total || 0;

      const paginationBindings = [...bindings, perPage, offset];
      const limitIndex = bindings.length + 1;
      const { results } = await db.prepare(`
        ${DICT_CTE}
        SELECT r.*, dict.english_word, dict.mara_word, dict.version AS current_version
        FROM word_revisions r
        LEFT JOIN dict ON dict.id = r.word_id
        ${whereClause}
        ORDER BY r.id DESC
        LIMIT ?${limitIndex} OFFSET ?${limitIndex + 1}
      `).bind(...paginationBindings).all();

      return jsonResponse({ page, perPage, total, totalPages: Math.ceil(total / perPage), results }, 200, corsHeaders);
    } catch (err) {
      return jsonResponse({ error: 'Database error', details: err.message }, 500, corsHeaders);
    }
  }

  const revGetMatch = url.pathname.match(/^\/api\/admin\/revisions\/(\d+)$/);
  if (revGetMatch && method === 'GET') {
    const revId = parseInt(revGetMatch[1], 10);
    try {
      const revision = await db.prepare(`
        ${DICT_CTE}
        SELECT r.*, dict.english_word, dict.mara_word, dict.part_of_speech, dict.definition, dict.example_sentence,
               dict.version AS current_version, dict.status AS word_status
        FROM word_revisions r
        LEFT JOIN dict ON dict.id = r.word_id
        WHERE r.id = ?1
      `).bind(revId).first();
      if (!revision) return jsonResponse({ error: 'Revision not found' }, 404, corsHeaders);
      return jsonResponse({ revision }, 200, corsHeaders);
    } catch (err) {
      return jsonResponse({ error: 'Database error', details: err.message }, 500, corsHeaders);
    }
  }

  const revApproveMatch = url.pathname.match(/^\/api\/admin\/revisions\/(\d+)\/approve$/);
  if (revApproveMatch && method === 'POST') {
    if (!can(role, 'revisions.review')) {
      return jsonResponse({ error: 'Permission denied' }, 403, corsHeaders);
    }
    const revId = parseInt(revApproveMatch[1], 10);

    try {
      const revision = await db.prepare('SELECT * FROM word_revisions WHERE id = ?1').bind(revId).first();
      if (!revision) return jsonResponse({ error: 'Revision not found' }, 404, corsHeaders);
      if (revision.status !== 'pending')
        return jsonResponse({ error: `Revision is already ${revision.status}` }, 400, corsHeaders);

      const conceptId = revision.word_id;
      const oldWord = await fetchDictRow(db, conceptId);
      if (!oldWord) return jsonResponse({ error: 'Associated word not found' }, 404, corsHeaders);

      const newVersion = (oldWord.version || 1) + 1;
      const now = new Date().toISOString();

      const newEnglish = revision.proposed_english_word || oldWord.english_word;
      const newMara = revision.proposed_mara_word || oldWord.mara_word;
      const newDef = revision.proposed_definition !== null ? revision.proposed_definition : oldWord.definition;
      const newExample = revision.proposed_example !== null ? revision.proposed_example : oldWord.example_sentence;
      const newPos = revision.proposed_part_of_speech !== null ? revision.proposed_part_of_speech : oldWord.part_of_speech;

      await db.prepare(`
        UPDATE entries SET headword = ?1, status = 'approved', version = ?2,
          approved_by = ?3, approved_at = ?4, updated_by = ?3, updated_at = ?4
        WHERE concept_id = ?5 AND language_id = 1
      `).bind(newEnglish, newVersion, email, now, conceptId).run();

      const newMaraTrimmed = (newMara || '').trim();
      if (oldWord.mrh_entry_id) {
        if (newMaraTrimmed) {
          await db.prepare(`
            UPDATE entries SET headword = ?1, status = 'approved', version = ?2,
              approved_by = ?3, approved_at = ?4, updated_by = ?3, updated_at = ?4
            WHERE id = ?5
          `).bind(newMaraTrimmed, newVersion, email, now, oldWord.mrh_entry_id).run();
        } else {
          await db.prepare('DELETE FROM entries WHERE id = ?1').bind(oldWord.mrh_entry_id).run();
        }
      } else if (newMaraTrimmed) {
        await db.prepare(`
          INSERT INTO entries (uuid, headword, language_id, status, version, approved_by, approved_at, updated_by, updated_at, created_at, concept_id)
          VALUES (?1, ?2, 2, 'approved', ?3, ?4, ?5, ?4, ?5, ?5, ?6)
        `).bind(crypto.randomUUID(), newMaraTrimmed, newVersion, email, now, conceptId).run();
      }

      if (revision.proposed_meanings) {
        try {
          const meaningsList = JSON.parse(revision.proposed_meanings);
          if (Array.isArray(meaningsList)) await replaceMeanings(db, oldWord.en_entry_id, meaningsList);
        } catch { /* invalid JSON — skip */ }
      } else {
        await upsertPrimaryMeaning(db, oldWord.en_entry_id, newPos, newDef, newExample);
      }

      await db.prepare(`
        UPDATE word_revisions SET status = 'approved', reviewed_by = ?1, reviewed_at = ?2 WHERE id = ?3
      `).bind(email, now, revId).run();

      const newWord = await fetchDictRow(db, conceptId);
      await insertAuditLog(db, {
        action: 'approve_revision', table_name: 'concepts', record_id: conceptId,
        performed_by: email, old_value: oldWord, new_value: newWord,
      });

      return jsonResponse({ success: true, entry: newWord }, 200, corsHeaders);
    } catch (err) {
      return jsonResponse({ error: 'Database error', details: err.message }, 500, corsHeaders);
    }
  }

  const revRejectMatch = url.pathname.match(/^\/api\/admin\/revisions\/(\d+)\/reject$/);
  if (revRejectMatch && method === 'POST') {
    if (!can(role, 'revisions.review')) {
      return jsonResponse({ error: 'Permission denied' }, 403, corsHeaders);
    }
    const revId = parseInt(revRejectMatch[1], 10);
    let body = {};
    try { body = await request.json(); } catch { /* ok */ }

    try {
      const revision = await db.prepare('SELECT * FROM word_revisions WHERE id = ?1').bind(revId).first();
      if (!revision) return jsonResponse({ error: 'Revision not found' }, 404, corsHeaders);
      if (revision.status !== 'pending')
        return jsonResponse({ error: `Revision is already ${revision.status}` }, 400, corsHeaders);

      const now = new Date().toISOString();
      const reviewNote = String(body.note || body.reason || '').trim() || null;

      await db.prepare(`
        UPDATE word_revisions SET status = 'rejected', reviewed_by = ?1, reviewed_at = ?2, review_note = ?3 WHERE id = ?4
      `).bind(email, now, reviewNote, revId).run();

      await insertAuditLog(db, {
        action: 'reject_revision', table_name: 'word_revisions', record_id: revId,
        performed_by: email, old_value: revision,
        new_value: { ...revision, status: 'rejected', reviewed_by: email, reviewed_at: now, review_note: reviewNote },
      });

      return jsonResponse({ success: true, revision_id: revId, status: 'rejected' }, 200, corsHeaders);
    } catch (err) {
      return jsonResponse({ error: 'Database error', details: err.message }, 500, corsHeaders);
    }
  }

  // ═════════════════════════════════════════════
  // SUGGESTIONS (existing, preserved)
  // ═════════════════════════════════════════════

  if (url.pathname === '/api/admin/suggestions' && method === 'GET') {
    const page    = Math.max(1, parseInt(url.searchParams.get('page') || '1', 10));
    const perPage = Math.min(100, Math.max(1, parseInt(url.searchParams.get('per_page') || '50', 10)));
    const offset  = (page - 1) * perPage;
    const q       = (url.searchParams.get('q') || '').trim();
    const status  = (url.searchParams.get('status') || '').trim().toLowerCase();

    try {
      const whereParts = [];
      const bindings = [];
      if (q) {
        bindings.push(`%${q.toLowerCase()}%`);
        const idx = bindings.length;
        whereParts.push(`(LOWER(source_word) LIKE ?${idx} OR LOWER(suggested_definition) LIKE ?${idx})`);
      }
      if (status) {
        bindings.push(status);
        whereParts.push(`LOWER(status) = ?${bindings.length}`);
      }
      const whereClause = whereParts.length ? `WHERE ${whereParts.join(' AND ')}` : '';

      const countResult = await db.prepare(`SELECT COUNT(*) AS total FROM suggestions ${whereClause}`)
        .bind(...bindings).first();
      const total = countResult?.total || 0;

      const paginationBindings = [...bindings, perPage, offset];
      const limitIndex = bindings.length + 1;
      // install_hash is deliberately never selected: it must not reach the admin UI.
      const cols = `id, source_word, source_lang, english_word, mara_word,
               suggested_definition, suggested_example, notes,
               submitter_name, submitter_email, status, created_at`;
      const tail = `FROM suggestions ${whereClause} ORDER BY id DESC LIMIT ?${limitIndex} OFFSET ?${limitIndex + 1}`;
      const results = await allWithLegacyFallback(db,
        `SELECT ${cols}, source, public_note, reviewed_at, credit_opt_in ${tail}`,   // columns from migration 015
        `SELECT ${cols} ${tail}`,
        paginationBindings);

      return jsonResponse({ page, perPage, total, totalPages: Math.ceil(total / perPage), results }, 200, corsHeaders);
    } catch (err) {
      return jsonResponse({ error: 'Database error', details: err.message }, 500, corsHeaders);
    }
  }

  const meaningsGetMatch = url.pathname.match(/^\/api\/admin\/entries\/(\d+)\/meanings$/);
  if (meaningsGetMatch && method === 'GET') {
    const conceptId = parseInt(meaningsGetMatch[1], 10);
    try {
      const enEntry = await db.prepare(
        `SELECT id FROM entries WHERE concept_id = ?1 AND language_id = 1`
      ).bind(conceptId).first();
      if (!enEntry) return jsonResponse({ results: [] }, 200, corsHeaders);

      const { results: meanings } = await db.prepare(`
        SELECT id, part_of_speech, definition, usage_note, grammar_note, display_order AS "order"
        FROM meanings WHERE entry_id = ?1 ORDER BY display_order ASC, id ASC
      `).bind(enEntry.id).all();

      const meaningIds = meanings.map(m => m.id);
      const examplesByMeaning = new Map();
      if (meaningIds.length) {
        const placeholders = meaningIds.map((_, i) => `?${i + 1}`).join(',');
        const { results: exampleRows } = await db.prepare(`
          SELECT meaning_id, sentence, translated_sentence, source FROM examples
          WHERE meaning_id IN (${placeholders}) ORDER BY meaning_id, display_order ASC, id ASC
        `).bind(...meaningIds).all();
        exampleRows.forEach(ex => {
          if (!examplesByMeaning.has(ex.meaning_id)) examplesByMeaning.set(ex.meaning_id, []);
          examplesByMeaning.get(ex.meaning_id).push({
            sentence: ex.sentence, translated_sentence: ex.translated_sentence, source: ex.source,
          });
        });
      }

      const { results: relRows } = await db.prepare(`
        SELECT r.relationship_type, e.headword
        FROM relationships r JOIN entries e ON e.id = r.target_entry_id
        WHERE r.source_entry_id = ?1
      `).bind(enEntry.id).all();
      const synonyms = relRows.filter(r => r.relationship_type === 'synonym').map(r => r.headword);
      const antonyms = relRows.filter(r => r.relationship_type === 'antonym').map(r => r.headword);

      const labelsByMeaning = new Map();
      if (meaningIds.length) {
        const placeholders = meaningIds.map((_, i) => `?${i + 1}`).join(',');
        const { results: labelRows } = await db.prepare(`
          SELECT ml.meaning_id, l.name FROM meaning_labels ml JOIN labels l ON l.id = ml.label_id
          WHERE ml.meaning_id IN (${placeholders})
        `).bind(...meaningIds).all();
        labelRows.forEach(l => {
          if (!labelsByMeaning.has(l.meaning_id)) labelsByMeaning.set(l.meaning_id, []);
          labelsByMeaning.get(l.meaning_id).push(l.name);
        });
      }

      const results = meanings.map(m => ({
        id: m.id, part_of_speech: m.part_of_speech, definition: m.definition,
        usage_note: m.usage_note, grammar_note: m.grammar_note, order: m.order,
        examples: JSON.stringify(examplesByMeaning.get(m.id) || []),
        synonyms: synonyms.length ? JSON.stringify(synonyms) : null,
        antonyms: antonyms.length ? JSON.stringify(antonyms) : null,
        labels: (labelsByMeaning.get(m.id) || []).length ? JSON.stringify(labelsByMeaning.get(m.id)) : null,
      }));
      return jsonResponse({ results }, 200, corsHeaders);
    } catch (err) {
      return jsonResponse({ error: 'Database error', details: err.message }, 500, corsHeaders);
    }
  }

  // GET /api/admin/stats — full stats including pending
  if (url.pathname === '/api/admin/stats' && method === 'GET') {
    try {
      const hit = adminStatsCache.get(db);
      if (env.DICTIONARY_API_PRIVATE === '1' && hit && Date.now()-hit.at<120000) return jsonResponse(await hit.promise,200,{...corsHeaders,'Cache-Control':'private, no-store'});
      const pending = db.prepare(`
        ${DICT_CTE}
        SELECT
          COUNT(*) AS total_entries,
          COUNT(DISTINCT english_word) AS unique_english,
          COUNT(DISTINCT CASE WHEN mara_word != '' THEN mara_word END) AS unique_mara,
          SUM(CASE WHEN status = 'approved' THEN 1 ELSE 0 END) AS approved,
          SUM(CASE WHEN status = 'pending'  THEN 1 ELSE 0 END) AS pending,
          SUM(CASE WHEN status = 'archived' THEN 1 ELSE 0 END) AS archived,
          COUNT(CASE WHEN definition IS NOT NULL AND definition != '' THEN 1 END) AS with_definition,
          COUNT(CASE WHEN definition IS NULL OR definition = '' THEN 1 END) AS missing_definition,
          COUNT(CASE WHEN example_sentence IS NOT NULL AND example_sentence != '' THEN 1 END) AS with_example
        FROM dict
      `).first().then(row=>({...row,as_of:new Date().toISOString()}));
      if(env.DICTIONARY_API_PRIVATE === '1') adminStatsCache.set(db,{at:Date.now(),promise:pending});
      return jsonResponse(await pending, 200, {...corsHeaders,'Cache-Control':'private, no-store'});
    } catch (err) {
      adminStatsCache.delete(db);
      return jsonResponse({ error: err.message }, 500, corsHeaders);
    }
  }

  // ═════════════════════════════════════════════
  // ENTRIES CRUD (with editorial workflow)
  // ═════════════════════════════════════════════

  if (url.pathname === '/api/admin/entries' && method === 'GET') {
    const page    = Math.max(1, parseInt(url.searchParams.get('page') || '1', 10));
    const perPage = Math.min(100, Math.max(1, parseInt(url.searchParams.get('per_page') || '50', 10)));
    const offset  = (page - 1) * perPage;
    const q       = (url.searchParams.get('q') || '').trim();
    const lang    = (url.searchParams.get('lang') || '').toLowerCase();
    const statusFilter = (url.searchParams.get('status') || '').trim().toLowerCase();

    try {
      const whereParts = [];
      let bindings = [];

      if (q) {
        const terms = q.replace(/["^*()[\]{}:!]/g, ' ').trim().split(/\s+/).filter(Boolean);
        if (terms.length) {
          const entryIdCol = lang === 'mrh' ? 'mrh_entry_id' : 'en_entry_id';
          const langId = lang === 'mrh' ? 2 : 1;
          const ftsQuery = terms.map(t => `headword:${t}*`).join(' ');
          bindings.push(ftsQuery, langId);
          whereParts.push(`${entryIdCol} IN (SELECT e.id FROM entries_fts f JOIN entries e ON e.id = f.rowid WHERE entries_fts MATCH ?${bindings.length - 1} AND e.language_id = ?${bindings.length})`);
        }
      }

      if (statusFilter === 'pending') {
        // 'pending' tab covers all non-approved, non-archived statuses
        whereParts.push(`status IN ('pending', 'new', 'rejected')`);
      } else if (statusFilter === 'missing_definition') {
        // Data-completeness view: entries with no primary meaning at all
        // (the vast majority of the bulk-imported lexicon today).
        whereParts.push(`(definition IS NULL OR definition = '')`);
      } else if (statusFilter && ['approved', 'archived'].includes(statusFilter)) {
        bindings.push(statusFilter);
        whereParts.push(`status = ?${bindings.length}`);
      }

      const whereClause = whereParts.length ? `WHERE ${whereParts.join(' AND ')}` : '';

      const countResult = await db.prepare(
        `${DICT_CTE} SELECT COUNT(*) AS total FROM dict ${whereClause}`
      ).bind(...bindings).first();
      const total = countResult?.total || 0;

      const paginationBindings = [...bindings, perPage, offset];
      const limitIndex = bindings.length + 1;
      const { results } = await db.prepare(`
        ${DICT_CTE}
        SELECT id, english_word, mara_word, part_of_speech, definition, example_sentence,
               status, version, approved_by, approved_at, updated_by, updated_at, created_at
        FROM dict ${whereClause}
        ORDER BY english_word ASC
        LIMIT ?${limitIndex} OFFSET ?${limitIndex + 1}
      `).bind(...paginationBindings).all();

      return jsonResponse({ page, perPage, total, totalPages: Math.ceil(total / perPage), results }, 200, corsHeaders);
    } catch (err) {
      return jsonResponse({ error: 'Database error', details: err.message }, 500, corsHeaders);
    }
  }

  if (url.pathname === '/api/admin/entries' && method === 'POST') {
    if (!can(role, 'entries.create')) {
      return jsonResponse({ error: 'Permission denied' }, 403, corsHeaders);
    }
    let body;
    try { body = await request.json(); } catch { return jsonResponse({ error: 'Invalid JSON body' }, 400, corsHeaders); }

    const { english_word, mara_word } = body;
    if (!english_word || !mara_word)
      return jsonResponse({ error: 'english_word and mara_word are required' }, 400, corsHeaders);

    const meaningsList = Array.isArray(body.meanings) && body.meanings.length > 0 ? body.meanings : null;
    const first = meaningsList ? null : body; // meaningsList already carries its own part_of_speech/definition/example
    const now = new Date().toISOString();

    try {
      const conceptId = (await db.prepare(
        'INSERT INTO concepts (uuid, created_at) VALUES (?1, ?2)'
      ).bind(crypto.randomUUID(), now).run()).meta.last_row_id;

      const enEntryId = (await db.prepare(`
        INSERT INTO entries (uuid, headword, language_id, status, version, approved_by, approved_at, updated_by, updated_at, created_at, concept_id)
        VALUES (?1, ?2, 1, 'approved', 1, ?3, ?4, ?3, ?4, ?4, ?5)
      `).bind(crypto.randomUUID(), english_word.trim(), email, now, conceptId).run()).meta.last_row_id;

      await db.prepare(`
        INSERT INTO entries (uuid, headword, language_id, status, version, approved_by, approved_at, updated_by, updated_at, created_at, concept_id)
        VALUES (?1, ?2, 2, 'approved', 1, ?3, ?4, ?3, ?4, ?4, ?5)
      `).bind(crypto.randomUUID(), mara_word.trim(), email, now, conceptId).run();

      if (meaningsList) {
        await replaceMeanings(db, enEntryId, meaningsList);
      } else {
        await upsertPrimaryMeaning(
          db, enEntryId,
          first.part_of_speech?.trim() || null,
          first.definition?.trim() || null,
          (first.example || first.example_sentence || '').trim() || null,
        );
      }

      const created = await fetchDictRow(db, conceptId);

      await insertAuditLog(db, {
        action: 'create_entry', table_name: 'concepts', record_id: conceptId,
        performed_by: email, old_value: null, new_value: created,
      });

      return jsonResponse({ success: true, entry: created }, 201, corsHeaders);
    } catch (err) {
      return jsonResponse({ error: 'Database error', details: err.message }, 500, corsHeaders);
    }
  }

  const putMatch = url.pathname.match(/^\/api\/admin\/entries\/(\d+)$/);
  if (putMatch && method === 'PUT') {
    if (!can(role, 'entries.edit') && !can(role, 'entries.propose')) {
      return jsonResponse({ error: 'Permission denied' }, 403, corsHeaders);
    }
    const conceptId = parseInt(putMatch[1], 10);
    let body;
    try { body = await request.json(); } catch { return jsonResponse({ error: 'Invalid JSON body' }, 400, corsHeaders); }

    const { english_word, mara_word } = body;
    if (!english_word || !mara_word)
      return jsonResponse({ error: 'english_word and mara_word are required' }, 400, corsHeaders);

    try {
      const existing = await fetchDictRow(db, conceptId);
      if (!existing) return jsonResponse({ error: 'Entry not found' }, 404, corsHeaders);

      const meaningsList = Array.isArray(body.meanings) && body.meanings.length > 0 ? body.meanings : null;
      const first = meaningsList ? null : body;
      const part_of_speech   = first ? (first.part_of_speech?.trim() || null) : null;
      const definition       = first ? (first.definition?.trim() || null) : null;
      const example_sentence = first ? ((first.example || first.example_sentence || '').trim() || null) : null;

      // No direct-edit permission (e.g. translator), or the editor explicitly chose to
      // route this change through review instead of saving it immediately: create a
      // revision rather than touching the entry.
      const wantsRevision = body.submit_as_revision === true;
      if (!can(role, 'entries.edit') || wantsRevision) {
        const result = await db.prepare(`
          INSERT INTO word_revisions
            (word_id, proposed_english_word, proposed_mara_word, proposed_definition,
             proposed_example, proposed_part_of_speech, proposed_meanings, created_by)
          VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
        `).bind(
          conceptId,
          english_word.trim(),
          mara_word.trim(),
          meaningsList ? null : definition,
          meaningsList ? null : example_sentence,
          meaningsList ? null : part_of_speech,
          meaningsList ? JSON.stringify(meaningsList) : null,
          email,
        ).run();

        await insertAuditLog(db, {
          action: 'create_revision', table_name: 'word_revisions', record_id: result.meta.last_row_id,
          performed_by: email, old_value: existing,
          new_value: { proposed_english_word: english_word, proposed_mara_word: mara_word, proposed_definition: definition },
        });

        return jsonResponse({
          success: true,
          revision: true,
          revision_id: result.meta.last_row_id,
          message: 'Revision created. Awaiting senior reviewer approval.',
        }, 202, corsHeaders);
      }

      // Senior reviewer / super admin: direct update with version increment.
      // This only saves content — it must not change the entry's publish status
      // (pending/approved/archived); use the dedicated approve/unpublish actions
      // for that instead, so "Save Changes" never silently re-publishes an entry
      // that was intentionally pulled back to pending.
      const newVersion = (existing.version || 1) + 1;
      const now = new Date().toISOString();

      await db.prepare(`
        UPDATE entries SET headword = ?1, version = ?2, updated_by = ?3, updated_at = ?4
        WHERE concept_id = ?5 AND language_id = 1
      `).bind(english_word.trim(), newVersion, email, now, conceptId).run();

      const maraTrimmed = mara_word.trim();
      if (existing.mrh_entry_id) {
        if (maraTrimmed) {
          await db.prepare(`
            UPDATE entries SET headword = ?1, version = ?2, updated_by = ?3, updated_at = ?4
            WHERE id = ?5
          `).bind(maraTrimmed, newVersion, email, now, existing.mrh_entry_id).run();
        } else {
          await db.prepare('DELETE FROM entries WHERE id = ?1').bind(existing.mrh_entry_id).run();
        }
      } else if (maraTrimmed) {
        await db.prepare(`
          INSERT INTO entries (uuid, headword, language_id, status, version, updated_by, updated_at, created_at, concept_id)
          VALUES (?1, ?2, 2, ?3, ?4, ?5, ?6, ?6, ?7)
        `).bind(crypto.randomUUID(), maraTrimmed, existing.status || 'approved', newVersion, email, now, conceptId).run();
      }

      const enEntryId = existing.en_entry_id;
      if (meaningsList) {
        await replaceMeanings(db, enEntryId, meaningsList);
      } else {
        await upsertPrimaryMeaning(db, enEntryId, part_of_speech, definition, example_sentence);
      }

      const updated = await fetchDictRow(db, conceptId);

      await insertAuditLog(db, {
        action: 'update_entry', table_name: 'concepts', record_id: conceptId,
        performed_by: email, old_value: existing, new_value: updated,
      });

      return jsonResponse({ success: true, entry: updated }, 200, corsHeaders);
    } catch (err) {
      return jsonResponse({ error: 'Database error', details: err.message }, 500, corsHeaders);
    }
  }

  // POST /api/admin/entries/:id/unpublish — roll back approved entry to pending
  const unpublishEntryMatch = url.pathname.match(/^\/api\/admin\/entries\/(\d+)\/unpublish$/);
  if (unpublishEntryMatch && method === 'POST') {
    if (!can(role, 'entries.publish')) return jsonResponse({ error: 'Permission denied' }, 403, corsHeaders);
    const conceptId = parseInt(unpublishEntryMatch[1], 10);
    try {
      const existing = await fetchDictRow(db, conceptId);
      if (!existing) return jsonResponse({ error: 'Entry not found' }, 404, corsHeaders);
      if (existing.status !== 'approved')
        return jsonResponse({ error: 'Entry is not currently approved' }, 400, corsHeaders);

      const now = new Date().toISOString();
      await updateConceptStatus(db, conceptId, { status: 'pending', email, now, stampApproval: false });

      const updated = await fetchDictRow(db, conceptId);
      await insertAuditLog(db, {
        action: 'unpublish_entry', table_name: 'concepts', record_id: conceptId,
        performed_by: email, old_value: existing, new_value: updated,
      });
      return jsonResponse({ success: true, entry: updated }, 200, corsHeaders);
    } catch (err) {
      return jsonResponse({ error: 'Database error', details: err.message }, 500, corsHeaders);
    }
  }

  // POST /api/admin/entries/:id/approve — set status to approved (publish)
  const approveEntryMatch = url.pathname.match(/^\/api\/admin\/entries\/(\d+)\/approve$/);
  if (approveEntryMatch && method === 'POST') {
    if (!can(role, 'entries.publish')) return jsonResponse({ error: 'Permission denied' }, 403, corsHeaders);
    const conceptId = parseInt(approveEntryMatch[1], 10);
    try {
      const existing = await fetchDictRow(db, conceptId);
      if (!existing) return jsonResponse({ error: 'Entry not found' }, 404, corsHeaders);
      if (existing.status === 'approved')
        return jsonResponse({ error: 'Entry is already approved' }, 400, corsHeaders);

      const now = new Date().toISOString();
      await updateConceptStatus(db, conceptId, { status: 'approved', email, now, stampApproval: true });

      const updated = await fetchDictRow(db, conceptId);
      await insertAuditLog(db, {
        action: 'approve_entry', table_name: 'concepts', record_id: conceptId,
        performed_by: email, old_value: existing, new_value: updated,
      });
      return jsonResponse({ success: true, entry: updated }, 200, corsHeaders);
    } catch (err) {
      return jsonResponse({ error: 'Database error', details: err.message }, 500, corsHeaders);
    }
  }

  // POST /api/admin/entries/:id/archive — soft delete
  const archiveMatch = url.pathname.match(/^\/api\/admin\/entries\/(\d+)\/archive$/);
  if (archiveMatch && method === 'POST') {
    if (!can(role, 'entries.archive')) {
      return jsonResponse({ error: 'Permission denied' }, 403, corsHeaders);
    }
    const conceptId = parseInt(archiveMatch[1], 10);
    let body = {};
    try { body = await request.json(); } catch { /* ok */ }

    const reason = String(body.reason || '').trim();
    if (!reason)
      return jsonResponse({ error: 'Archive reason is required' }, 400, corsHeaders);

    try {
      const existing = await fetchDictRow(db, conceptId);
      if (!existing) return jsonResponse({ error: 'Entry not found' }, 404, corsHeaders);
      if (existing.status === 'archived')
        return jsonResponse({ error: 'Entry is already archived' }, 400, corsHeaders);

      const now = new Date().toISOString();
      await updateConceptStatus(db, conceptId, { status: 'archived', email, now, stampApproval: false });

      const updated = await fetchDictRow(db, conceptId);

      await insertAuditLog(db, {
        action: 'archive_entry', table_name: 'concepts', record_id: conceptId,
        performed_by: email, old_value: existing,
        new_value: { ...updated, archive_reason: reason },
      });

      return jsonResponse({ success: true, entry: updated }, 200, corsHeaders);
    } catch (err) {
      return jsonResponse({ error: 'Database error', details: err.message }, 500, corsHeaders);
    }
  }

  // POST /api/admin/entries/:id/restore
  const restoreMatch = url.pathname.match(/^\/api\/admin\/entries\/(\d+)\/restore$/);
  if (restoreMatch && method === 'POST') {
    if (!can(role, 'entries.archive')) {
      return jsonResponse({ error: 'Permission denied' }, 403, corsHeaders);
    }
    const conceptId = parseInt(restoreMatch[1], 10);

    try {
      const existing = await fetchDictRow(db, conceptId);
      if (!existing) return jsonResponse({ error: 'Entry not found' }, 404, corsHeaders);
      if (existing.status !== 'archived')
        return jsonResponse({ error: 'Entry is not archived' }, 400, corsHeaders);

      const now = new Date().toISOString();
      await updateConceptStatus(db, conceptId, { status: 'approved', email, now, stampApproval: false });

      const updated = await fetchDictRow(db, conceptId);

      await insertAuditLog(db, {
        action: 'restore_entry', table_name: 'concepts', record_id: conceptId,
        performed_by: email, old_value: existing, new_value: updated,
      });

      return jsonResponse({ success: true, entry: updated }, 200, corsHeaders);
    } catch (err) {
      return jsonResponse({ error: 'Database error', details: err.message }, 500, corsHeaders);
    }
  }

  // DELETE /api/admin/entries/:id — BLOCKED (no hard deletes)
  const deleteMatch = url.pathname.match(/^\/api\/admin\/entries\/(\d+)$/);
  if (deleteMatch && method === 'DELETE') {
    return jsonResponse({
      error: 'Hard deletes are not allowed. Use POST /api/admin/entries/:id/archive instead.',
    }, 403, corsHeaders);
  }

  // PATCH /api/admin/suggestions/:id
  const suggPatchMatch = url.pathname.match(/^\/api\/admin\/suggestions\/(\d+)$/);
  if (suggPatchMatch && method === 'PATCH') {
    if (!can(role, 'suggestions.manage')) return jsonResponse({ error: 'Permission denied' }, 403, corsHeaders);
    const id = parseInt(suggPatchMatch[1], 10);
    let body;
    try { body = await request.json(); } catch { return jsonResponse({ error: 'Invalid JSON body' }, 400, corsHeaders); }

    try {
      const existing = await db.prepare('SELECT * FROM suggestions WHERE id = ?1').bind(id).first();
      if (!existing) return jsonResponse({ error: 'Suggestion not found' }, 404, corsHeaders);

      const VALID_STATUSES = ['new', 'pending', 'approved', 'rejected'];
      const status = body.status !== undefined ? String(body.status).trim().toLowerCase() : existing.status;
      if (!VALID_STATUSES.includes(status))
        return jsonResponse({ error: `Invalid status. Must be one of: ${VALID_STATUSES.join(', ')}` }, 400, corsHeaders);

      const source_word          = body.source_word !== undefined          ? String(body.source_word).trim()               : existing.source_word;
      const source_lang          = body.source_lang !== undefined          ? String(body.source_lang).trim().toLowerCase() : existing.source_lang;
      const suggested_definition = body.suggested_definition !== undefined ? String(body.suggested_definition).trim()      : existing.suggested_definition;
      const notes                = body.notes !== undefined                ? (String(body.notes).trim() || null)            : existing.notes;
      const submitter_name       = body.submitter_name !== undefined       ? (String(body.submitter_name).trim() || null)   : existing.submitter_name;
      const submitter_email      = body.submitter_email !== undefined      ? (String(body.submitter_email).trim() || null)  : existing.submitter_email;

      if (!source_word || !suggested_definition)
        return jsonResponse({ error: 'source_word and suggested_definition are required' }, 400, corsHeaders);
      if (source_lang !== 'en' && source_lang !== 'mrh')
        return jsonResponse({ error: 'Invalid source_lang. Use "en" or "mrh".' }, 400, corsHeaders);

      // F2: an optional short note written for the submitting app install, and when the decision
      // was made. The columns come from migration 015; until it is applied the old UPDATE is used.
      const has015 = 'reviewed_at' in existing;
      let public_note = has015 ? existing.public_note : null;
      if (body.public_note !== undefined) {
        const v = validator({ public_note: body.public_note });
        const note = v.text('public_note', { max: 280 });          // NFC, single line, no control characters; '' or null clears it
        if (!v.ok()) return apiError('Invalid public_note', 400, corsHeaders, { code: 'validation_failed', fields: v.fields });
        if (!has015) return apiError('Migration 015 has not been applied yet', 503, corsHeaders, { code: 'migration_required' });
        public_note = note;
      }
      // Accepting/declining stamps reviewed_at; moving back to new/pending clears it. This records the
      // decision only: nothing is published (words still go through the edit-and-publish workflow).
      const reviewed_at = status === existing.status
        ? (has015 ? existing.reviewed_at : null)
        : (status === 'approved' || status === 'rejected' ? new Date().toISOString() : null);

      if (has015) {
        await db.prepare(`
          UPDATE suggestions
          SET source_word = ?1, source_lang = ?2, suggested_definition = ?3,
              notes = ?4, submitter_name = ?5, submitter_email = ?6, status = ?7,
              public_note = ?8, reviewed_at = ?9
          WHERE id = ?10
        `).bind(source_word, source_lang, suggested_definition, notes, submitter_name, submitter_email, status, public_note, reviewed_at, id).run();
      } else {
        await db.prepare(`
          UPDATE suggestions
          SET source_word = ?1, source_lang = ?2, suggested_definition = ?3,
              notes = ?4, submitter_name = ?5, submitter_email = ?6, status = ?7
          WHERE id = ?8
        `).bind(source_word, source_lang, suggested_definition, notes, submitter_name, submitter_email, status, id).run();
      }

      const updated = publicSuggestionRow(await db.prepare('SELECT * FROM suggestions WHERE id = ?1').bind(id).first());

      await insertAuditLog(db, {
        action: 'update_suggestion', table_name: 'suggestions', record_id: id,
        performed_by: email, old_value: publicSuggestionRow(existing), new_value: updated,
      });

      return jsonResponse({ success: true, suggestion: updated }, 200, corsHeaders);
    } catch (err) {
      return jsonResponse({ error: 'Database error', details: err.message }, 500, corsHeaders);
    }
  }

  // DELETE /api/admin/suggestions/:id
  const suggDeleteMatch = url.pathname.match(/^\/api\/admin\/suggestions\/(\d+)$/);
  if (suggDeleteMatch && method === 'DELETE') {
    if (!can(role, 'suggestions.manage')) return jsonResponse({ error: 'Permission denied' }, 403, corsHeaders);
    const id = parseInt(suggDeleteMatch[1], 10);
    try {
      const existing = await db.prepare('SELECT * FROM suggestions WHERE id = ?1').bind(id).first();
      if (!existing) return jsonResponse({ error: 'Suggestion not found' }, 404, corsHeaders);

      await db.prepare('DELETE FROM suggestions WHERE id = ?1').bind(id).run();

      await insertAuditLog(db, {
        action: 'delete_suggestion', table_name: 'suggestions', record_id: id,
        performed_by: email, old_value: publicSuggestionRow(existing), new_value: null,
      });

      return jsonResponse({ success: true, deleted_id: id }, 200, corsHeaders);
    } catch (err) {
      return jsonResponse({ error: 'Database error', details: err.message }, 500, corsHeaders);
    }
  }

  // ═════════════════════════════════════════════
  // FEEDBACK INBOX (admin role only — Super Admin)
  // ═════════════════════════════════════════════

  // GET /api/admin/feedback
  if (url.pathname === '/api/admin/feedback' && method === 'GET') {
    if (!can(role, 'feedback.manage')) return jsonResponse({ error: 'Permission denied' }, 403, corsHeaders);

    const page    = Math.max(1, parseInt(url.searchParams.get('page') || '1', 10));
    const perPage = Math.min(100, Math.max(1, parseInt(url.searchParams.get('per_page') || '50', 10)));
    const offset  = (page - 1) * perPage;
    const q       = (url.searchParams.get('q') || '').trim();
    const status  = (url.searchParams.get('status') || '').trim().toLowerCase();
    const sort    = (url.searchParams.get('sort') || 'created_at_desc').trim().toLowerCase();

    const VALID_SORTS = {
      created_at_desc: 'created_at DESC',
      created_at_asc:  'created_at ASC',
      status:          'status ASC, created_at DESC',
    };
    const orderBy = VALID_SORTS[sort] || VALID_SORTS.created_at_desc;

    try {
      const whereParts = [];
      const bindings = [];
      if (q) {
        bindings.push(`%${q.toLowerCase()}%`);
        const idx = bindings.length;
        whereParts.push(`(LOWER(subject) LIKE ?${idx} OR LOWER(message) LIKE ?${idx} OR LOWER(email) LIKE ?${idx})`);
      }
      if (status) {
        bindings.push(status);
        whereParts.push(`LOWER(status) = ?${bindings.length}`);
      }
      const whereClause = whereParts.length ? `WHERE ${whereParts.join(' AND ')}` : '';

      const countResult = await db.prepare(`SELECT COUNT(*) AS total FROM feedback ${whereClause}`)
        .bind(...bindings).first();
      const total = countResult?.total || 0;

      const paginationBindings = [...bindings, perPage, offset];
      const limitIndex = bindings.length + 1;
      const tail = `FROM feedback ${whereClause} ORDER BY ${orderBy} LIMIT ?${limitIndex} OFFSET ?${limitIndex + 1}`;
      const results = await allWithLegacyFallback(db,
        `SELECT id, subject, email, country, status, source, created_at ${tail}`,   // `source` needs migration 015
        `SELECT id, subject, email, country, status, created_at ${tail}`,
        paginationBindings);

      return jsonResponse({ page, perPage, total, totalPages: Math.ceil(total / perPage), results }, 200, corsHeaders);
    } catch (err) {
      return jsonResponse({ error: 'Database error', details: err.message }, 500, corsHeaders);
    }
  }

  // GET /api/admin/feedback/:id
  const feedbackGetMatch = url.pathname.match(/^\/api\/admin\/feedback\/(\d+)$/);
  if (feedbackGetMatch && method === 'GET') {
    if (!can(role, 'feedback.manage')) return jsonResponse({ error: 'Permission denied' }, 403, corsHeaders);
    const id = parseInt(feedbackGetMatch[1], 10);
    try {
      const item = await db.prepare('SELECT * FROM feedback WHERE id = ?1').bind(id).first();
      if (!item) return jsonResponse({ error: 'Feedback not found' }, 404, corsHeaders);

      const { results: replies } = await db.prepare(
        'SELECT id, reply_body, sent_by, sent_at FROM feedback_replies WHERE feedback_id = ?1 ORDER BY sent_at ASC'
      ).bind(id).all();

      return jsonResponse({ feedback: item, replies }, 200, corsHeaders);
    } catch (err) {
      return jsonResponse({ error: 'Database error', details: err.message }, 500, corsHeaders);
    }
  }

  // PATCH /api/admin/feedback/:id  { status }
  const feedbackPatchMatch = url.pathname.match(/^\/api\/admin\/feedback\/(\d+)$/);
  if (feedbackPatchMatch && method === 'PATCH') {
    if (!can(role, 'feedback.manage')) return jsonResponse({ error: 'Permission denied' }, 403, corsHeaders);
    const id = parseInt(feedbackPatchMatch[1], 10);
    let body;
    try { body = await request.json(); } catch { return jsonResponse({ error: 'Invalid JSON body' }, 400, corsHeaders); }

    const VALID_STATUSES = ['unread', 'read', 'replied', 'archived'];
    const status = String(body.status || '').trim().toLowerCase();
    if (!VALID_STATUSES.includes(status))
      return jsonResponse({ error: `Invalid status. Must be one of: ${VALID_STATUSES.join(', ')}` }, 400, corsHeaders);

    try {
      const existing = await db.prepare('SELECT * FROM feedback WHERE id = ?1').bind(id).first();
      if (!existing) return jsonResponse({ error: 'Feedback not found' }, 404, corsHeaders);

      await db.prepare(`UPDATE feedback SET status = ?1, updated_at = datetime('now') WHERE id = ?2`)
        .bind(status, id).run();

      const updated = await db.prepare('SELECT * FROM feedback WHERE id = ?1').bind(id).first();

      await insertAuditLog(db, {
        action: 'update_feedback_status', table_name: 'feedback', record_id: id,
        performed_by: email, old_value: { status: existing.status }, new_value: { status: updated.status },
      });

      return jsonResponse({ success: true, feedback: updated }, 200, corsHeaders);
    } catch (err) {
      return jsonResponse({ error: 'Database error', details: err.message }, 500, corsHeaders);
    }
  }

  // DELETE /api/admin/feedback/:id
  const feedbackDeleteMatch = url.pathname.match(/^\/api\/admin\/feedback\/(\d+)$/);
  if (feedbackDeleteMatch && method === 'DELETE') {
    if (!can(role, 'feedback.manage')) return jsonResponse({ error: 'Permission denied' }, 403, corsHeaders);
    const id = parseInt(feedbackDeleteMatch[1], 10);
    try {
      const existing = await db.prepare('SELECT * FROM feedback WHERE id = ?1').bind(id).first();
      if (!existing) return jsonResponse({ error: 'Feedback not found' }, 404, corsHeaders);

      await db.prepare('DELETE FROM feedback_replies WHERE feedback_id = ?1').bind(id).run();
      await db.prepare('DELETE FROM feedback WHERE id = ?1').bind(id).run();

      await insertAuditLog(db, {
        action: 'delete_feedback', table_name: 'feedback', record_id: id,
        performed_by: email, old_value: existing, new_value: null,
      });

      return jsonResponse({ success: true, deleted_id: id }, 200, corsHeaders);
    } catch (err) {
      return jsonResponse({ error: 'Database error', details: err.message }, 500, corsHeaders);
    }
  }

  // POST /api/admin/feedback/:id/reply  { message }
  const feedbackReplyMatch = url.pathname.match(/^\/api\/admin\/feedback\/(\d+)\/reply$/);
  if (feedbackReplyMatch && method === 'POST') {
    if (!can(role, 'feedback.manage')) return jsonResponse({ error: 'Permission denied' }, 403, corsHeaders);
    const id = parseInt(feedbackReplyMatch[1], 10);
    let body;
    try { body = await request.json(); } catch { return jsonResponse({ error: 'Invalid JSON body' }, 400, corsHeaders); }

    const replyMessage = String(body.message || '').trim();
    if (!replyMessage) return jsonResponse({ error: 'Reply message is required' }, 400, corsHeaders);
    if (replyMessage.length > 10000) return jsonResponse({ error: 'Reply is too long' }, 400, corsHeaders);

    try {
      const existing = await db.prepare('SELECT * FROM feedback WHERE id = ?1').bind(id).first();
      if (!existing) return jsonResponse({ error: 'Feedback not found' }, 404, corsHeaders);
      if (!existing.email) return jsonResponse({ error: 'This feedback has no email address to reply to' }, 400, corsHeaders);

      const replySubject = `Re: ${existing.subject}`;
      const sendResult = await sendReplyEmail(env, { to: existing.email, subject: replySubject, text: replyMessage, signedBy: displayName || email });
      if (!sendResult.success) {
        return jsonResponse({ error: sendResult.error || 'Failed to send reply email' }, 502, corsHeaders);
      }

      const insertResult = await db.prepare(`
        INSERT INTO feedback_replies (feedback_id, reply_body, sent_by) VALUES (?1, ?2, ?3)
      `).bind(id, replyMessage, email).run();

      await db.prepare(`UPDATE feedback SET status = 'replied', updated_at = datetime('now') WHERE id = ?1`)
        .bind(id).run();

      const updated = await db.prepare('SELECT * FROM feedback WHERE id = ?1').bind(id).first();
      const reply = await db.prepare('SELECT id, reply_body, sent_by, sent_at FROM feedback_replies WHERE id = ?1')
        .bind(insertResult.meta.last_row_id).first();

      await insertAuditLog(db, {
        action: 'feedback_reply', table_name: 'feedback', record_id: id,
        performed_by: email, old_value: null, new_value: { subject: replySubject, to: existing.email },
      });

      return jsonResponse({ success: true, feedback: updated, reply }, 200, corsHeaders);
    } catch (err) {
      return jsonResponse({ error: 'Database error', details: err.message }, 500, corsHeaders);
    }
  }

  // ═════════════════════════════════════════════
  // LANGUAGES (read-only reference data)
  // ═════════════════════════════════════════════

  if (url.pathname === '/api/admin/languages' && method === 'GET') {
    try {
      const { results } = await db.prepare(
        'SELECT id, code, iso639_3, name, native_name, script, direction, is_active FROM languages ORDER BY id ASC'
      ).all();
      return jsonResponse({ results }, 200, corsHeaders);
    } catch (err) {
      return jsonResponse({ error: 'Database error', details: err.message }, 500, corsHeaders);
    }
  }

  // ═════════════════════════════════════════════
  // ENRICHMENT: PRONUNCIATIONS / ETYMOLOGIES / WORD FORMS / MEDIA
  // Each is a simple child list scoped to an entry's English-language row.
  // :id in /api/admin/entries/:id/... is the concept id (same convention
  // as /meanings, /archive, /restore).
  // ═════════════════════════════════════════════

  const CHILD_TABLES = [
    {
      table: 'pronunciations', segment: 'pronunciations', label: 'Pronunciation',
      columns: ['accent', 'ipa', 'speaker', 'audio_url', 'is_default'], orderBy: 'is_default DESC, id ASC',
      validate: b => (!b.ipa?.trim() && !b.audio_url?.trim()) ? 'ipa or audio_url is required' : null,
    },
    {
      table: 'etymologies', segment: 'etymologies', label: 'Etymology entry',
      columns: ['origin_language', 'origin_word', 'description'], orderBy: 'id ASC',
      validate: b => (!b.origin_language?.trim() && !b.origin_word?.trim() && !b.description?.trim()) ? 'At least one field is required' : null,
    },
    {
      table: 'word_forms', segment: 'word-forms', label: 'Word form',
      columns: ['form', 'form_type', 'display_order'], orderBy: 'display_order ASC, id ASC',
      validate: b => !b.form?.trim() ? 'form is required' : (!b.form_type?.trim() ? 'form_type is required' : null),
    },
    {
      table: 'media', segment: 'media', label: 'Media item',
      columns: ['media_type', 'url', 'caption', 'license', 'copyright', 'display_order'], orderBy: 'display_order ASC, id ASC',
      validate: b => !b.media_type?.trim() ? 'media_type is required' : (!b.url?.trim() ? 'url is required' : null),
    },
  ];

  for (const cfg of CHILD_TABLES) {
    const listMatch = url.pathname.match(new RegExp(`^/api/admin/entries/(\\d+)/${cfg.segment}$`));
    if (listMatch && method === 'GET') {
      const enEntryId = await findEnglishEntryId(db, parseInt(listMatch[1], 10));
      if (!enEntryId) return jsonResponse({ results: [] }, 200, corsHeaders);
      try {
        const results = await listEntryChildren(db, cfg, enEntryId);
        return jsonResponse({ results }, 200, corsHeaders);
      } catch (err) {
        return jsonResponse({ error: 'Database error', details: err.message }, 500, corsHeaders);
      }
    }

    if (listMatch && method === 'POST') {
      if (!can(role, 'enrichment.manage')) return jsonResponse({ error: 'Permission denied' }, 403, corsHeaders);
      const enEntryId = await findEnglishEntryId(db, parseInt(listMatch[1], 10));
      if (!enEntryId) return jsonResponse({ error: 'Entry not found' }, 404, corsHeaders);
      let body;
      try { body = await request.json(); } catch { return jsonResponse({ error: 'Invalid JSON body' }, 400, corsHeaders); }
      const validationError = cfg.validate(body);
      if (validationError) return jsonResponse({ error: validationError }, 400, corsHeaders);
      try {
        const id = await createEntryChild(db, cfg, enEntryId, body);
        await insertAuditLog(db, {
          action: `create_${cfg.table}`, table_name: cfg.table, record_id: id,
          performed_by: email, old_value: null, new_value: body,
        });
        return jsonResponse({ success: true, id }, 201, corsHeaders);
      } catch (err) {
        return jsonResponse({ error: 'Database error', details: err.message }, 500, corsHeaders);
      }
    }

    const itemMatch = url.pathname.match(new RegExp(`^/api/admin/${cfg.segment}/(\\d+)$`));
    if (itemMatch && method === 'PUT') {
      if (!can(role, 'enrichment.manage')) return jsonResponse({ error: 'Permission denied' }, 403, corsHeaders);
      const id = parseInt(itemMatch[1], 10);
      let body;
      try { body = await request.json(); } catch { return jsonResponse({ error: 'Invalid JSON body' }, 400, corsHeaders); }
      const validationError = cfg.validate(body);
      if (validationError) return jsonResponse({ error: validationError }, 400, corsHeaders);
      try {
        const existing = await db.prepare(`SELECT * FROM ${cfg.table} WHERE id = ?1`).bind(id).first();
        if (!existing) return jsonResponse({ error: `${cfg.label} not found` }, 404, corsHeaders);
        await updateEntryChild(db, cfg, id, body);
        await insertAuditLog(db, {
          action: `update_${cfg.table}`, table_name: cfg.table, record_id: id,
          performed_by: email, old_value: existing, new_value: body,
        });
        return jsonResponse({ success: true }, 200, corsHeaders);
      } catch (err) {
        return jsonResponse({ error: 'Database error', details: err.message }, 500, corsHeaders);
      }
    }

    if (itemMatch && method === 'DELETE') {
      if (!can(role, 'enrichment.manage')) return jsonResponse({ error: 'Permission denied' }, 403, corsHeaders);
      const id = parseInt(itemMatch[1], 10);
      try {
        const existing = await db.prepare(`SELECT * FROM ${cfg.table} WHERE id = ?1`).bind(id).first();
        if (!existing) return jsonResponse({ error: `${cfg.label} not found` }, 404, corsHeaders);
        await db.prepare(`DELETE FROM ${cfg.table} WHERE id = ?1`).bind(id).run();
        await insertAuditLog(db, {
          action: `delete_${cfg.table}`, table_name: cfg.table, record_id: id,
          performed_by: email, old_value: existing, new_value: null,
        });
        return jsonResponse({ success: true, deleted_id: id }, 200, corsHeaders);
      } catch (err) {
        return jsonResponse({ error: 'Database error', details: err.message }, 500, corsHeaders);
      }
    }
  }

  // ═════════════════════════════════════════════
  // CREDITS, CONTRIBUTORS, PARTNERS (names, links and logos shown on the About screens; src/credits.mjs)
  // ═════════════════════════════════════════════
  // HELP TRANSLATE (F3): review app users' Mara words; nothing is published from here (src/translate.mjs)
  if (url.pathname.startsWith('/api/admin/translate/')) {
    if (!can(role, 'translate.review') && !can(role, 'translate.manage')) return jsonResponse({ error: 'Permission denied' }, 403, corsHeaders);
    return await handleAdminTranslate(request, url, env, { email, role, can: (action) => can(role, action) }, corsHeaders);
  }

  if (url.pathname === '/api/admin/credits' || url.pathname.startsWith('/api/admin/credits/')) {
    if (!can(role, 'credits.manage')) return jsonResponse({ error: 'Permission denied' }, 403, corsHeaders);
    return await handleAdminCredits(request, url, env, { email, role }, corsHeaders);
  }

  // ═════════════════════════════════════════════
  // CATEGORIES (global taxonomy) + entry assignment
  // ═════════════════════════════════════════════

  if (url.pathname === '/api/admin/categories' && method === 'GET') {
    try {
      const { results } = await db.prepare('SELECT id, name, description FROM categories ORDER BY name ASC').all();
      return jsonResponse({ results }, 200, corsHeaders);
    } catch (err) {
      return jsonResponse({ error: 'Database error', details: err.message }, 500, corsHeaders);
    }
  }

  if (url.pathname === '/api/admin/categories' && method === 'POST') {
    if (!can(role, 'taxonomy.manage'))
      return jsonResponse({ error: 'Permission denied' }, 403, corsHeaders);
    let body;
    try { body = await request.json(); } catch { return jsonResponse({ error: 'Invalid JSON body' }, 400, corsHeaders); }
    const name = String(body.name || '').trim();
    if (!name) return jsonResponse({ error: 'name is required' }, 400, corsHeaders);
    try {
      const result = await db.prepare('INSERT INTO categories (name, description) VALUES (?1, ?2)')
        .bind(name, body.description?.trim() || null).run();
      await insertAuditLog(db, {
        action: 'create_category', table_name: 'categories', record_id: result.meta.last_row_id,
        performed_by: email, old_value: null, new_value: { name },
      });
      return jsonResponse({ success: true, id: result.meta.last_row_id, name }, 201, corsHeaders);
    } catch (err) {
      if (err.message.includes('UNIQUE')) return jsonResponse({ error: 'Category already exists' }, 409, corsHeaders);
      return jsonResponse({ error: 'Database error', details: err.message }, 500, corsHeaders);
    }
  }

  const catDeleteMatch = url.pathname.match(/^\/api\/admin\/categories\/(\d+)$/);
  if (catDeleteMatch && method === 'DELETE') {
    if (!can(role, 'taxonomy.manage'))
      return jsonResponse({ error: 'Permission denied' }, 403, corsHeaders);
    const id = parseInt(catDeleteMatch[1], 10);
    try {
      const existing = await db.prepare('SELECT * FROM categories WHERE id = ?1').bind(id).first();
      if (!existing) return jsonResponse({ error: 'Category not found' }, 404, corsHeaders);
      await db.prepare('DELETE FROM entry_categories WHERE category_id = ?1').bind(id).run();
      await db.prepare('DELETE FROM categories WHERE id = ?1').bind(id).run();
      await insertAuditLog(db, {
        action: 'delete_category', table_name: 'categories', record_id: id,
        performed_by: email, old_value: existing, new_value: null,
      });
      return jsonResponse({ success: true, deleted_id: id }, 200, corsHeaders);
    } catch (err) {
      return jsonResponse({ error: 'Database error', details: err.message }, 500, corsHeaders);
    }
  }

  const entryCatListMatch = url.pathname.match(/^\/api\/admin\/entries\/(\d+)\/categories$/);
  if (entryCatListMatch && method === 'GET') {
    const enEntryId = await findEnglishEntryId(db, parseInt(entryCatListMatch[1], 10));
    if (!enEntryId) return jsonResponse({ results: [] }, 200, corsHeaders);
    try {
      const { results } = await db.prepare(`
        SELECT c.id, c.name FROM entry_categories ec JOIN categories c ON c.id = ec.category_id
        WHERE ec.entry_id = ?1 ORDER BY c.name ASC
      `).bind(enEntryId).all();
      return jsonResponse({ results }, 200, corsHeaders);
    } catch (err) {
      return jsonResponse({ error: 'Database error', details: err.message }, 500, corsHeaders);
    }
  }

  if (entryCatListMatch && method === 'POST') {
    if (!can(role, 'enrichment.manage')) return jsonResponse({ error: 'Permission denied' }, 403, corsHeaders);
    const enEntryId = await findEnglishEntryId(db, parseInt(entryCatListMatch[1], 10));
    if (!enEntryId) return jsonResponse({ error: 'Entry not found' }, 404, corsHeaders);
    let body;
    try { body = await request.json(); } catch { return jsonResponse({ error: 'Invalid JSON body' }, 400, corsHeaders); }
    const categoryId = parseInt(body.category_id, 10);
    if (!categoryId) return jsonResponse({ error: 'category_id is required' }, 400, corsHeaders);
    try {
      await db.prepare('INSERT OR IGNORE INTO entry_categories (entry_id, category_id) VALUES (?1, ?2)')
        .bind(enEntryId, categoryId).run();
      await insertAuditLog(db, {
        action: 'assign_category', table_name: 'entry_categories', record_id: enEntryId,
        performed_by: email, old_value: null, new_value: { category_id: categoryId },
      });
      return jsonResponse({ success: true }, 200, corsHeaders);
    } catch (err) {
      return jsonResponse({ error: 'Database error', details: err.message }, 500, corsHeaders);
    }
  }

  const entryCatDeleteMatch = url.pathname.match(/^\/api\/admin\/entries\/(\d+)\/categories\/(\d+)$/);
  if (entryCatDeleteMatch && method === 'DELETE') {
    if (!can(role, 'enrichment.manage')) return jsonResponse({ error: 'Permission denied' }, 403, corsHeaders);
    const enEntryId = await findEnglishEntryId(db, parseInt(entryCatDeleteMatch[1], 10));
    const categoryId = parseInt(entryCatDeleteMatch[2], 10);
    if (!enEntryId) return jsonResponse({ error: 'Entry not found' }, 404, corsHeaders);
    try {
      await db.prepare('DELETE FROM entry_categories WHERE entry_id = ?1 AND category_id = ?2')
        .bind(enEntryId, categoryId).run();
      await insertAuditLog(db, {
        action: 'unassign_category', table_name: 'entry_categories', record_id: enEntryId,
        performed_by: email, old_value: { category_id: categoryId }, new_value: null,
      });
      return jsonResponse({ success: true }, 200, corsHeaders);
    } catch (err) {
      return jsonResponse({ error: 'Database error', details: err.message }, 500, corsHeaders);
    }
  }

  // ═════════════════════════════════════════════
  // LABELS (global taxonomy) + meaning assignment
  // ═════════════════════════════════════════════

  if (url.pathname === '/api/admin/labels' && method === 'GET') {
    try {
      const { results } = await db.prepare('SELECT id, name, description FROM labels ORDER BY name ASC').all();
      return jsonResponse({ results }, 200, corsHeaders);
    } catch (err) {
      return jsonResponse({ error: 'Database error', details: err.message }, 500, corsHeaders);
    }
  }

  if (url.pathname === '/api/admin/labels' && method === 'POST') {
    if (!can(role, 'taxonomy.manage'))
      return jsonResponse({ error: 'Permission denied' }, 403, corsHeaders);
    let body;
    try { body = await request.json(); } catch { return jsonResponse({ error: 'Invalid JSON body' }, 400, corsHeaders); }
    const name = String(body.name || '').trim();
    if (!name) return jsonResponse({ error: 'name is required' }, 400, corsHeaders);
    try {
      const result = await db.prepare('INSERT INTO labels (name, description) VALUES (?1, ?2)')
        .bind(name, body.description?.trim() || null).run();
      await insertAuditLog(db, {
        action: 'create_label', table_name: 'labels', record_id: result.meta.last_row_id,
        performed_by: email, old_value: null, new_value: { name },
      });
      return jsonResponse({ success: true, id: result.meta.last_row_id, name }, 201, corsHeaders);
    } catch (err) {
      if (err.message.includes('UNIQUE')) return jsonResponse({ error: 'Label already exists' }, 409, corsHeaders);
      return jsonResponse({ error: 'Database error', details: err.message }, 500, corsHeaders);
    }
  }

  const labelDeleteMatch = url.pathname.match(/^\/api\/admin\/labels\/(\d+)$/);
  if (labelDeleteMatch && method === 'DELETE') {
    if (!can(role, 'taxonomy.manage'))
      return jsonResponse({ error: 'Permission denied' }, 403, corsHeaders);
    const id = parseInt(labelDeleteMatch[1], 10);
    try {
      const existing = await db.prepare('SELECT * FROM labels WHERE id = ?1').bind(id).first();
      if (!existing) return jsonResponse({ error: 'Label not found' }, 404, corsHeaders);
      await db.prepare('DELETE FROM meaning_labels WHERE label_id = ?1').bind(id).run();
      await db.prepare('DELETE FROM labels WHERE id = ?1').bind(id).run();
      await insertAuditLog(db, {
        action: 'delete_label', table_name: 'labels', record_id: id,
        performed_by: email, old_value: existing, new_value: null,
      });
      return jsonResponse({ success: true, deleted_id: id }, 200, corsHeaders);
    } catch (err) {
      return jsonResponse({ error: 'Database error', details: err.message }, 500, corsHeaders);
    }
  }

  const meaningLabelListMatch = url.pathname.match(/^\/api\/admin\/meanings\/(\d+)\/labels$/);
  if (meaningLabelListMatch && method === 'GET') {
    const meaningId = parseInt(meaningLabelListMatch[1], 10);
    try {
      const { results } = await db.prepare(`
        SELECT l.id, l.name FROM meaning_labels ml JOIN labels l ON l.id = ml.label_id
        WHERE ml.meaning_id = ?1 ORDER BY l.name ASC
      `).bind(meaningId).all();
      return jsonResponse({ results }, 200, corsHeaders);
    } catch (err) {
      return jsonResponse({ error: 'Database error', details: err.message }, 500, corsHeaders);
    }
  }

  if (meaningLabelListMatch && method === 'POST') {
    if (!can(role, 'enrichment.manage')) return jsonResponse({ error: 'Permission denied' }, 403, corsHeaders);
    const meaningId = parseInt(meaningLabelListMatch[1], 10);
    let body;
    try { body = await request.json(); } catch { return jsonResponse({ error: 'Invalid JSON body' }, 400, corsHeaders); }
    const labelId = parseInt(body.label_id, 10);
    if (!labelId) return jsonResponse({ error: 'label_id is required' }, 400, corsHeaders);
    try {
      await db.prepare('INSERT OR IGNORE INTO meaning_labels (meaning_id, label_id) VALUES (?1, ?2)')
        .bind(meaningId, labelId).run();
      await insertAuditLog(db, {
        action: 'assign_label', table_name: 'meaning_labels', record_id: meaningId,
        performed_by: email, old_value: null, new_value: { label_id: labelId },
      });
      return jsonResponse({ success: true }, 200, corsHeaders);
    } catch (err) {
      return jsonResponse({ error: 'Database error', details: err.message }, 500, corsHeaders);
    }
  }

  const meaningLabelDeleteMatch = url.pathname.match(/^\/api\/admin\/meanings\/(\d+)\/labels\/(\d+)$/);
  if (meaningLabelDeleteMatch && method === 'DELETE') {
    if (!can(role, 'enrichment.manage')) return jsonResponse({ error: 'Permission denied' }, 403, corsHeaders);
    const meaningId = parseInt(meaningLabelDeleteMatch[1], 10);
    const labelId = parseInt(meaningLabelDeleteMatch[2], 10);
    try {
      await db.prepare('DELETE FROM meaning_labels WHERE meaning_id = ?1 AND label_id = ?2')
        .bind(meaningId, labelId).run();
      await insertAuditLog(db, {
        action: 'unassign_label', table_name: 'meaning_labels', record_id: meaningId,
        performed_by: email, old_value: { label_id: labelId }, new_value: null,
      });
      return jsonResponse({ success: true }, 200, corsHeaders);
    } catch (err) {
      return jsonResponse({ error: 'Database error', details: err.message }, 500, corsHeaders);
    }
  }

  return jsonResponse({ error: 'Admin route not found' }, 404, corsHeaders);
  } catch (err) {
    console.error('Unhandled admin error:', err);
    return jsonResponse({ error: 'Internal server error', details: err.message }, 500, corsHeaders);
  }
}

// ═══════════════════════════════════════════════════════════════
// UTILITY
// ═══════════════════════════════════════════════════════════════

// jsonResponse() lives in src/http.mjs (imported at the top of this file).
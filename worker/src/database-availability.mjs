// Cloudflare's documented daily D1 FREE-tier row limit is account-wide and
// resets at 00:00 UTC: https://developers.cloudflare.com/changelog/post/2026-09-01-d1-free-tier-limit-enforcement/
// Do not infer it from an arbitrary 500/503, "busy", a rate limit, or a query error.
import { jsonResponse } from './http.mjs';

const DAILY_LIMIT = /\baccount has exceeded D1['’]s free tier daily row (?:read|write) limit\b/i;

export function isDailyD1QuotaError(error) {
  const seen = new Set();
  for (let value = error; value != null && !seen.has(value) && seen.size < 8; value = value?.cause) {
    seen.add(value);
    const message = typeof value === 'string' ? value : value?.message;
    if (typeof message === 'string' && DAILY_LIMIT.test(message)) return true;
  }
  return false;
}

export function dailyQuotaResponse(error, headers = {}, now = Date.now()) {
  if (!isDailyD1QuotaError(error)) return null;
  const date = new Date(now);
  date.setUTCHours(24, 0, 0, 0);
  const retry = Math.max(1, Math.ceil((date.getTime() - now) / 1000));
  return jsonResponse({
    error: 'The dictionary has reached its daily database usage limit.',
    code: 'd1_daily_quota_exceeded',
    reset_at: date.toISOString(),
  }, 503, { ...headers, 'Cache-Control': 'no-store', 'Retry-After': String(retry) });
}

export function databaseReadError(error, headers = {}) {
  return dailyQuotaResponse(error, headers) || jsonResponse(
    { error: 'Database error', details: error?.message },
    500, { ...headers, 'Cache-Control': 'no-store' });
}

// Direct API callers receive the trusted visitor timezone in quota JSON.
// The web gateway instead uses the original Pages visitor request.
export function validVisitorZone(value) {
  if (typeof value !== 'string' || value.length > 100 ||
      !/^(?:UTC|GMT|[A-Za-z_][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)+)$/.test(value)) return null;
  try { new Intl.DateTimeFormat('en-US', { timeZone: value }); return value; }
  catch (_) { return null; }
}

export async function attachQuotaTimezone(response, request) {
  const zone = validVisitorZone(request.cf?.timezone);
  if (!zone || response.status !== 503 || request.method === 'HEAD') return response;
  const body = await response.clone().json().catch(() => null);
  if (body?.code !== 'd1_daily_quota_exceeded') return response;
  const headers = new Headers(response.headers);
  headers.delete('Content-Length');
  return new Response(JSON.stringify({ ...body, timezone: zone }), { status: 503, headers });
}

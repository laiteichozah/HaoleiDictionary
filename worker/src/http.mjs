// Small response helpers shared by worker.js and the feature modules.

export function jsonResponse(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...extraHeaders },
  });
}

/**
 * Error body for NEW endpoints. Always contains `error` (human readable, same as every
 * existing endpoint); adds `code` (machine readable, stable) and, for validation
 * failures, `fields` ({ fieldName: "reason" }) so clients never have to parse messages.
 */
export function apiError(message, status, headers = {}, { code, fields, details } = {}) {
  const body = { error: message };
  if (code) body.code = code;
  if (fields) body.fields = fields;
  if (details) body.details = details;
  return jsonResponse(body, status, headers);
}

/** RateLimit-Limit / -Remaining / -Reset (seconds) for a rateLimit() result; {} when nothing was counted. */
export function rateHeaders(rl) {
  if (!rl || rl.remaining === null || rl.remaining === undefined) return {};
  const h = { 'RateLimit-Limit': String(rl.limit), 'RateLimit-Remaining': String(rl.remaining) };
  if (rl.reset !== null && rl.reset !== undefined) h['RateLimit-Reset'] = String(rl.reset);
  return h;
}

/** The most constraining of several rateLimit() results (fewest requests remaining), or null. */
export function tightest(...results) {
  const counted = results.filter((r) => r && r.remaining !== null && r.remaining !== undefined);
  return counted.length ? counted.reduce((a, b) => (b.remaining < a.remaining ? b : a)) : null;
}

/**
 * THE way to answer 429. Always sends Retry-After (whole seconds, >= 1) plus the RateLimit-* headers,
 * so no limiter can forget them (a test fails if a bare 429 appears anywhere in src/).
 *
 * @param {string} message
 * @param {object|null} rl  result of rateLimit() for the limiter that tripped
 * @param {object} headers  CORS headers etc.
 * @param {{code?: string, retryAfter?: number, body?: object}} [opts]  `retryAfter` (seconds) overrides
 *   rl.reset for limits that are not a time window (e.g. a one-time code's attempt budget)
 */
export function tooMany(message, rl, headers = {}, { code, retryAfter } = {}) {
  const seconds = Math.max(1, Math.ceil(retryAfter ?? rl?.reset ?? 60));
  const body = { error: message };
  if (code) body.code = code;
  return jsonResponse(body, 429, { ...headers, ...rateHeaders(rl), 'Retry-After': String(seconds) });
}

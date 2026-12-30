// D1-backed sliding-window rate limiter.
//
// PRIVACY: the key columns (historically named `ip_hash`, and `email` for the OTP
// limiter) used to hold the RAW client IP / email. They now hold a keyed HMAC-SHA256:
//   * IPs are salted with the current UTC date ('daily'), so a stored value cannot be
//     linked to the same visitor on another day and cannot be reversed without the
//     secret even though the IPv4 space is tiny;
//   * emails use a stable key ('stable') because their window is 24 h.
// Every check also deletes counters older than 48 h, so nothing lingers.
//
// The HMAC secret is the Worker secret RATE_LIMIT_SALT (recommended:
//   npx wrangler secret put RATE_LIMIT_SALT). If it is not set we derive a key from
// TURNSTILE_SECRET, which production already has. With neither, we cannot hash safely,
// so limiting is skipped (it already fails open on database errors) and a warning is logged.

const PURGE_AFTER_MS = 48 * 3600_000;
const encoder = new TextEncoder();
let warnedNoSecret = false;

function secretFor(env) {
  if (env && env.RATE_LIMIT_SALT) return `ratelimit:v1:${env.RATE_LIMIT_SALT}`;
  if (env && env.TURNSTILE_SECRET) return `ratelimit:v1:derived:${env.TURNSTILE_SECRET}`;
  return null;
}

function hex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * @param {object} env
 * @param {'daily'|'stable'|'install'} scope  'daily' = salted with the UTC date (IPs); 'stable' = same
 *   key every day, case-insensitive (emails); 'install' = same key every day, case-SENSITIVE (the app's
 *   random per-install token)
 * @param {string|null|undefined} value  raw IP / email / token (callers may prefix a limiter name)
 * @returns {Promise<string|null>} 32 hex chars, or null when there is nothing to key on
 */
export async function limiterKey(env, scope, value) {
  if (!value) return null;
  const secret = secretFor(env);
  if (!secret) {
    if (!warnedNoSecret) {
      warnedNoSecret = true;
      console.warn('[ratelimit] RATE_LIMIT_SALT/TURNSTILE_SECRET not set - rate limiting disabled');
    }
    return null;
  }
  const day = new Date().toISOString().slice(0, 10);
  const material = scope === 'daily' ? `${day}|${value}`
    : scope === 'install' ? `install|${value}`
    : String(value).toLowerCase();
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(material));
  return hex(new Uint8Array(sig)).slice(0, 32);
}

const sqlTime = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
const parseSqlTime = (s) => Date.parse(`${String(s).replace(' ', 'T')}Z`);

/**
 * Counts one hit for `key` in `table` and reports the state of the window, so callers can send
 * Retry-After / RateLimit-* headers (see tooMany / rateHeaders in http.mjs).
 *
 * @returns {Promise<{ok: boolean, limit: number, remaining: number|null, reset: number|null}>}
 *   `remaining`/`reset` (seconds until the window ends) are null when nothing was counted: no
 *   key, or the database failed (the limiter fails open).
 * `table`/`column` are code constants, never user input.
 */
export async function rateLimit(db, table, key, maxPerWindow, windowMs, column = 'ip_hash') {
  const uncounted = { ok: true, limit: maxPerWindow, remaining: null, reset: null };
  if (!key) return uncounted;
  try {
    const now = Date.now();
    await db.prepare(`DELETE FROM ${table} WHERE window_start < ?1`).bind(sqlTime(now - PURGE_AFTER_MS)).run();

    const record = await db.prepare(`SELECT count, window_start FROM ${table} WHERE ${column} = ?1`).bind(key).first();
    if (!record || record.window_start < sqlTime(now - windowMs)) {
      await db.prepare(`INSERT OR REPLACE INTO ${table} (${column}, count, window_start) VALUES (?1, 1, ?2)`)
        .bind(key, sqlTime(now)).run();
      return { ok: true, limit: maxPerWindow, remaining: maxPerWindow - 1, reset: Math.ceil(windowMs / 1000) };
    }
    const reset = Math.max(1, Math.ceil((parseSqlTime(record.window_start) + windowMs - now) / 1000));
    if (record.count >= maxPerWindow) return { ok: false, limit: maxPerWindow, remaining: 0, reset };
    await db.prepare(`UPDATE ${table} SET count = count + 1 WHERE ${column} = ?1`).bind(key).run();
    return { ok: true, limit: maxPerWindow, remaining: Math.max(0, maxPerWindow - record.count - 1), reset };
  } catch {
    return uncounted;
  }
}

/** Boolean form of rateLimit(): false when the limit is exceeded. */
export async function checkRateLimit(db, table, key, maxPerWindow, windowMs, column = 'ip_hash') {
  return (await rateLimit(db, table, key, maxPerWindow, windowMs, column)).ok;
}

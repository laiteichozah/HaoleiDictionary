// F3 "Help translate": the rules that do not need a database. See docs/F3-help-translate-design.md.
//
//   * which Mara text an app user may submit (the allowed letters), and how it is normalised for agreement;
//   * the flags an editor sees next to a proposal;
//   * the signed task token: an answer can only be sent for a word that was handed to that install.
//
// Everything here is pure (the token functions need only WebCrypto), so test/translate-rules.test.mjs can pin it word by word.

export const MAX_TEXT = 120;                    // the longest Mara word the API accepts anywhere (the import uses the same)
export const MAX_ALTERNATIVES = 5;              // "kal, cha, ..." : the first word is the answer, the rest are alternatives
export const CONSENT_VERSION = 'v1';            // the version of the consent text the app showed; bump it when that text changes
export const AGREEMENT_THRESHOLD = 2;           // distinct installs that must type the same first word
export const SKIP_PARK = 5;                     // a word this many people skipped (and nobody answered) is left to the editors
export const DEFAULT_MAX_AGREED_BACKLOG = 500;  // stop handing out words while this many agreed proposals wait for review
export const TASK_TTL_SECONDS = 24 * 3600;

/**
 * The Mara letters an app user may type (issue #9, with a native speaker still to confirm: D4 of the design). Some are two
 * characters long and are only valid as that letter, so a lone "w", "c" or "g" is rejected.
 *
 * Confirmed by a native speaker (2026-11-25): the special letters are â, aw, ch and ng. There is NO "âw": a w is only ever the
 * second half of "aw". (None of the 4,481 Mara headwords that contain a w in the dictionary has "âw".)
 * To change the alphabet, edit these two lines and nothing else: the validator, the error messages and the tests follow.
 */
export const DIGRAPHS = ['aw', 'ch', 'ng'];
export const SINGLES = 'abdefhiklmnoprstuvyzâô';
export const SEPARATORS = " -',()";   // brackets: a note in ( ) is part of the word, as in the dictionary's own Mara words

const esc = (s) => s.replace(/[\\^$.*+?()[\]{}|/-]/g, '\\$&');
const LETTER = `${DIGRAPHS.join('|')}|[${SINGLES}]`;
const ALLOWED_TOKEN = new RegExp(`${LETTER}|[${esc(SEPARATORS)}]`, 'gu');
const HAS_LETTER = new RegExp(`(?:${LETTER})`, 'u');

const collapse = (s) => s.replace(/\s+/g, ' ').trim();

/** NFC, trimmed, runs of white space collapsed to one space. The text as the person typed it, otherwise unchanged. */
export function cleanText(raw) {
  return collapse(String(raw ?? '').normalize('NFC'));
}

/** What two answers are compared on: lower case, spaces around commas gone, the first comma-separated word, stray edge marks trimmed. */
export function agreementKey(text) {
  const first = topLevelParts(cleanText(text).toLowerCase())[0];
  return collapse(first).replace(/^[\s\-']+|[\s\-']+$/g, '');
}

/** The comma-separated alternatives, trimmed, empty ones dropped. A comma inside brackets belongs to the word: "kal (cha, ti), ng" is two. */
export function alternativesOf(text) {
  return topLevelParts(cleanText(text)).map((s) => s.trim()).filter(Boolean);
}

/** Splits at the commas that are not inside brackets. */
function topLevelParts(text) {
  const parts = [];
  let depth = 0;
  let current = '';
  for (const ch of text) {
    if (ch === '(') depth += 1;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    if (ch === ',' && depth === 0) { parts.push(current); current = ''; } else current += ch;
  }
  parts.push(current);
  return parts;
}

/** Every ( has its ) and none comes first. */
function bracketsClosed(text) {
  let depth = 0;
  for (const ch of text) {
    if (ch === '(') depth += 1;
    else if (ch === ')' && --depth < 0) return false;
  }
  return depth === 0;
}

/**
 * Checks a Mara answer from an app user.
 * @returns {{ok: true, text: string, key: string, list: boolean} | {ok: false, reason: string, message: string, invalid?: string[]}}
 */
export function checkMaraText(raw) {
  if (typeof raw !== 'string') return { ok: false, reason: 'required', message: 'Type the Mara word.' };
  const text = cleanText(raw);
  if (!text) return { ok: false, reason: 'required', message: 'Type the Mara word.' };
  if ([...text].length > MAX_TEXT) return { ok: false, reason: 'too_long', message: `At most ${MAX_TEXT} characters.` };

  const lower = text.toLowerCase();
  const leftover = lower.replace(ALLOWED_TOKEN, '');
  if (leftover) {
    const invalid = [...new Set([...leftover])];
    return { ok: false, reason: 'characters', invalid, message: `These characters are not used in Mara spelling: ${invalid.map((c) => `"${c}"`).join(' ')}` };
  }
  if (!bracketsClosed(text)) return { ok: false, reason: 'brackets', message: 'Every bracket ( needs a ) to close it.' };
  const key = agreementKey(text);
  if (!key || !HAS_LETTER.test(key)) return { ok: false, reason: 'no_word', message: 'Start with the Mara word itself.' };
  const alternatives = alternativesOf(text);
  if (alternatives.length > MAX_ALTERNATIVES) return { ok: false, reason: 'too_many', message: `At most ${MAX_ALTERNATIVES} words separated by commas.` };
  if (alternatives.some((a) => !HAS_LETTER.test(a.toLowerCase()))) return { ok: false, reason: 'no_word', message: 'Each word between commas needs letters.' };
  return { ok: true, text, key, list: alternatives.length > 1 };
}

/** The flags shown to the editor next to a proposal. They never block an answer. */
export function flagsFor({ key, list }, englishHeadword) {
  const flags = [];
  if (agreementKey(String(englishHeadword ?? '')) === key) flags.push('same_as_english');
  if (list) flags.push('list');
  return flags;
}

/** What an editor may type when correcting a word: trusted, so no alphabet check, only sanity. */
export function checkEditorText(raw) {
  const text = cleanText(raw);
  if (!text) return { ok: false, message: 'The Mara word is required.' };
  if ([...text].length > MAX_TEXT) return { ok: false, message: `At most ${MAX_TEXT} characters.` };
  return { ok: true, text, key: agreementKey(text) };
}

// ── signed task tokens ──────────────────────────────────────────────────────────

const encoder = new TextEncoder();

/** The signing secret: TRANSLATE_TASK_SECRET (recommended), else derived from the rate-limit salt / Turnstile secret, else null. */
export function taskSecret(env) {
  if (env && env.TRANSLATE_TASK_SECRET) return `translate:v1:${env.TRANSLATE_TASK_SECRET}`;
  if (env && env.RATE_LIMIT_SALT) return `translate:v1:derived:${env.RATE_LIMIT_SALT}`;
  if (env && env.TURNSTILE_SECRET) return `translate:v1:derived:${env.TURNSTILE_SECRET}`;
  return null;
}

function base64url(bytes) {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function signature(env, conceptId, expires, installHash) {
  const secret = taskSecret(env);
  if (!secret) return null;
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(`${conceptId}|${expires}|${installHash}`)));
  return base64url(mac.slice(0, 16));
}

function sameString(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** "<concept>.<expiry>.<signature>", bound to ONE install: another install's token is useless to anyone else. Null without a secret. */
export async function signTask(env, conceptId, installHash, now = Date.now()) {
  const expires = Math.floor(now / 1000) + TASK_TTL_SECONDS;
  const sig = await signature(env, conceptId, expires, installHash);
  return sig ? `${conceptId}.${expires}.${sig}` : null;
}

/** The concept id a valid, unexpired token was issued for to THIS install, or null for anything else (forged, expired, someone else's). */
export async function verifyTask(env, token, installHash, now = Date.now()) {
  const m = /^(\d{1,12})\.(\d{1,12})\.([A-Za-z0-9_-]{16,32})$/.exec(String(token ?? ''));
  if (!m) return null;
  const [, conceptId, expires, sig] = m;
  if (Number(expires) * 1000 < now) return null;
  const expected = await signature(env, conceptId, expires, installHash);
  return expected && sameString(sig, expected) ? Number(conceptId) : null;
}

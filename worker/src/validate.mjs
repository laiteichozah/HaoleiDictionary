// Input validation for the app-facing (/api/app/*) endpoints.
//
// Rules, from the project principles:
//   * types are STRICT - a number is not a string, "true" is not a boolean (no coercion);
//   * every length is capped (counted in characters, i.e. Unicode code points);
//   * no control characters, no bidirectional-override characters, no lone surrogates;
//     newlines/tabs only where a field is declared multiline;
//   * text is stored as Unicode NFC and is NEVER stripped or folded: Mara needs a-circumflex
//     and o-circumflex to survive exactly (a decomposed "a" + U+0302 is composed to U+00E2).

// C0/C1 controls, bidi embeddings/overrides/isolates, BOM. (\t \n \r are checked separately.)
const BAD_SINGLE_LINE = /[\u0000-\u001F\u007F-\u009F‪-‮⁦-⁩﻿]/;
const BAD_MULTI_LINE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F‪-‮⁦-⁩﻿]/;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const EMAIL = /^\S+@\S+\.\S+$/;

export const MAX_BODY_CHARS = 20_000;

/** Length in characters (code points), so an emoji or a combining sequence is not double counted. */
const charLength = (s) => Array.from(s).length;

/**
 * Collects every problem instead of stopping at the first, so the app can mark all bad fields at once.
 * Usage:  const v = validator(body);  const subject = v.text('subject', {required: true, max: 200});
 *         if (!v.ok()) return validationError(v.fields, headers);
 */
export function validator(body) {
  const fields = {};
  const fail = (name, reason) => { if (!(name in fields)) fields[name] = reason; };

  /** @returns {string|null} cleaned text, or null when absent/blank (and not required) */
  function text(name, { required = false, max, multiline = false, pattern, patternHint } = {}) {
    const raw = body[name];
    if (raw === undefined || raw === null) { if (required) fail(name, 'is required'); return null; }
    if (typeof raw !== 'string') { fail(name, 'must be a string'); return null; }
    if (LONE_SURROGATE.test(raw)) { fail(name, 'contains invalid characters'); return null; }
    if ((multiline ? BAD_MULTI_LINE : BAD_SINGLE_LINE).test(raw)) {
      fail(name, multiline ? 'contains control characters' : 'must be a single line without control characters');
      return null;
    }
    const value = raw.normalize('NFC').trim();
    if (!value) { if (required) fail(name, 'is required'); return null; }
    if (max && charLength(value) > max) { fail(name, `must be at most ${max} characters`); return null; }
    if (pattern && !pattern.test(value)) { fail(name, patternHint || 'has an invalid format'); return null; }
    return value;
  }

  function email(name) {
    const value = text(name, { max: 254 });
    if (value !== null && !EMAIL.test(value)) { fail(name, 'must be a valid email address'); return null; }
    return value;
  }

  /** @returns {boolean} false when absent */
  function bool(name) {
    const raw = body[name];
    if (raw === undefined || raw === null) return false;
    if (typeof raw !== 'boolean') { fail(name, 'must be true or false'); return false; }
    return raw;
  }

  function oneOf(name, allowed, { required = true } = {}) {
    const raw = body[name];
    if (raw === undefined || raw === null || raw === '') { if (required) fail(name, 'is required'); return null; }
    if (typeof raw !== 'string') { fail(name, 'must be a string'); return null; }
    const value = raw.trim().toLowerCase();
    if (!allowed.includes(value)) { fail(name, `must be one of: ${allowed.join(', ')}`); return null; }
    return value;
  }

  return { fields, fail, text, email, bool, oneOf, ok: () => Object.keys(fields).length === 0 };
}

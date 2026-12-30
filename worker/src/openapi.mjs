// OpenAPI 3.1 description of the PUBLIC API, served at GET /api/openapi.json.
//
// Scope: every endpoint a client (the Android app, the website) may call. Staff-only surfaces
// (/api/auth/*, /api/admin/*) are intentionally not listed.
//
// This document is CHECKED AGAINST THE CODE by test/platform.test.mjs:
//   * every public route literal found in src/ must be a path here;
//   * every operation is called with its `example` inputs and the real response (status AND body)
//     must validate against the schema below, with undocumented fields counted as failures.
// So adding or changing an endpoint without updating this file fails `npm test`.

import { API_VERSION } from './sync.mjs';

export const BASE_URL = 'https://api.example.invalid';

// ── small builders ─────────────────────────────────────────────────────────────
const ref = (name) => ({ $ref: `#/components/schemas/${name}` });
const resp = (name) => ({ $ref: `#/components/responses/${name}` });
const hdr = (name) => ({ $ref: `#/components/headers/${name}` });
const jsonBody = (schema) => ({ 'application/json': { schema } });
const str = (extra = {}) => ({ type: 'string', ...extra });
const nstr = (extra = {}) => ({ type: ['string', 'null'], ...extra });
const int = (extra = {}) => ({ type: 'integer', ...extra });
const arr = (items, extra = {}) => ({ type: 'array', items, ...extra });
const obj = (properties, required = Object.keys(properties)) => ({ type: 'object', properties, required });

const LANG = { name: 'lang', in: 'query', description: 'Language of the query: `en` = English → Mara, `mrh` = Mara → English.', schema: { type: 'string', enum: ['en', 'mrh'], default: 'en' }, example: 'en' };
const query = (name, description, schema, example, required = false) => ({ name, in: 'query', required, description, schema, example });
const INSTALL = [{ InstallId: [] }];

const ok = (description, schema, { etag = false } = {}) => ({
  description,
  headers: { 'X-Request-Id': hdr('XRequestId'), ...(etag ? { ETag: hdr('ETag') } : {}) },
  content: jsonBody(schema),
});
const notModified = { description: 'Not modified: your cached copy (matching `If-None-Match`) is current. No body.', headers: { ETag: hdr('ETag'), 'X-Request-Id': hdr('XRequestId') } };
const etagParam = { name: 'If-None-Match', in: 'header', description: 'ETag from a previous response. When it still matches, the server answers `304` with no body.', schema: str() };

// ── schemas ────────────────────────────────────────────────────────────────────
const schemas = {
  Error: {
    type: 'object', required: ['error'], additionalProperties: true,
    description: 'Every error body. `error` is for humans; `code` (newer endpoints) is stable and machine readable; `fields` names the invalid inputs.',
    properties: {
      error: str(), code: str(),
      fields: { type: 'object', additionalProperties: str(), description: 'input name → reason; header names for header inputs (e.g. `X-Install-Id`)' },
      details: { description: 'Internal detail on 5xx responses (string), Turnstile error codes (array), or `{ invalid_characters: [...] }` when a Help translate answer uses letters the Mara alphabet does not have.' },
    },
  },
  TranslateTask: obj({
    task: str({ description: 'Opaque, signed token for this word and THIS install, valid 24 hours. Send it back with the answer.' }),
    headword: str({ description: 'The English word to translate.' }),
    part_of_speech: nstr(), definition: nstr(), example: nstr({ description: 'An example sentence of the first sense, or null.' }),
  }),
  TranslateTasks: {
    type: 'object', required: ['tasks'], additionalProperties: false,
    properties: {
      tasks: arr(ref('TranslateTask'), { maxItems: 10 }),
      reason: str({ enum: ['none_left', 'review_backlog'], description: 'Only when `tasks` is empty: nothing left to translate, or the editors are behind and no new words are handed out for now.' }),
    },
  },
  TranslateAnswer: {
    type: 'object', required: ['task', 'action'],
    properties: {
      task: str({ description: 'The `task` token from `GET /api/app/translate/tasks`.' }),
      action: str({ enum: ['answer', 'skip'], description: '`skip` = "I do not know this one": needs no text and no consent.' }),
      text: str({ maxLength: 120, description: 'Required for `answer`. Mara letters only (a aw â b ch d e f h i k l m n ng o ô p r s t u v y z), space, hyphen, apostrophe and brackets ( ) (every bracket closed; a note in brackets is part of the word, and a comma inside brackets does not separate); commas outside brackets separate up to 5 alternatives, the FIRST is the answer.' }),
      consent_version: str({ const: 'v1', description: 'Required for `answer`: the version of the consent text the app showed and the person accepted.' }),
    },
  },
  Entry: {
    type: 'object', required: ['id', 'english_word', 'mara_word', 'part_of_speech', 'definition', 'example_sentence'],
    description: 'A dictionary entry as the primary sense. `id` is the concept id, stable across languages.',
    properties: { id: int(), english_word: str(), mara_word: nstr(), part_of_speech: nstr(), definition: nstr(), example_sentence: nstr() },
  },
  Meaning: {
    type: 'object', required: ['part_of_speech', 'definition', 'examples', 'translations', 'synonyms', 'antonyms', 'labels'],
    properties: {
      part_of_speech: nstr(), definition: nstr(), examples: arr(str()),
      translations: arr(str(), { description: 'The Mara words of THIS sense, the preferred one first. Empty when the sense has none; the entry-level `mara_word` is the first sense\'s summary.' }),
      synonyms: arr(str(), { description: 'Entry-level: repeated on every sense of the entry.' }), antonyms: arr(str()), labels: arr(str()),
    },
  },
  WordResult: {
    type: 'object',
    required: ['id', 'english_word', 'mara_word', 'part_of_speech', 'definition', 'example_sentence', 'meanings'],
    properties: {
      id: int(), english_word: str(), mara_word: nstr(), part_of_speech: nstr(), definition: nstr(), example_sentence: nstr(),
      meanings: arr(ref('Meaning')),
      pronunciation: obj({ ipa: nstr(), audio_url: nstr(), accent: nstr() }),
      etymology: obj({ origin_language: nstr(), origin_word: nstr(), description: nstr() }),
      word_forms: arr(obj({ form: str(), form_type: str() })),
      categories: arr(str()),
    },
  },
  UpdateMeaning: {
    type: 'object', required: ['id', 'part_of_speech', 'definition', 'examples', 'translations', 'synonyms', 'antonyms'],
    properties: {
      id: int({ description: 'meanings.id, stable; lets the app address one sense.' }), part_of_speech: nstr(), definition: nstr(), examples: arr(str()),
      translations: arr(str(), { description: 'The Mara words of THIS sense, the preferred one first. Empty when the sense has none. Older apps ignore this field.' }),
      synonyms: arr(str()), antonyms: arr(str()),
    },
  },
  UpdateRow: {
    type: 'object', required: ['id', 'english_word', 'mara_word', 'part_of_speech', 'definition', 'example_sentence', 'updated_at'],
    properties: {
      id: int(), english_word: str(), mara_word: nstr(), part_of_speech: nstr(), definition: nstr(), example_sentence: nstr(),
      updated_at: str({ description: 'The change clock, ISO-8601 UTC (rows written before migration 014a may still be `YYYY-MM-DD HH:MM:SS`, also UTC).' }),
      meanings: arr(ref('UpdateMeaning'), { description: 'Present when `include=meanings`.' }),
      categories: arr(int(), { description: 'Category ids (names: GET /api/categories). Present when `include=categories`.' }),
    },
  },
  UpdatesPage: {
    type: 'object', required: ['since', 'count', 'results', 'hasMore', 'next_cursor', 'data_updated_at'],
    properties: {
      since: nstr(), count: int({ description: 'Rows in THIS page.' }), results: arr(ref('UpdateRow')),
      hasMore: { type: 'boolean', description: 'Exact: true only when at least one more row exists.' },
      next_cursor: nstr({ description: 'Pass back as `cursor`. Null when the page is empty.' }),
      data_updated_at: nstr({ description: 'Newest change to anything that is or ever was public.' }),
      include: arr(str()),
      removed: arr(int(), { description: 'Concept ids that were public and no longer are. Only on the first page of an `include_removed=1` request.' }),
    },
  },
  Category: obj({ id: int(), name: str(), slug: str(), count: int({ description: 'Approved entries in this category.' }) }),
  CreditLink: obj({ label: str({ description: 'What the link is called, e.g. "Facebook" or the site name.' }), url: str({ description: 'An https:// address.' }) }),
  CreditItem: obj({
    id: int(), name: str(), role: nstr({ description: 'A short line under the name ("Lead developer", "Dictionary data"), or null.' }),
    links: arr(ref('CreditLink'), { description: 'Profile or website links, at most 6; may be empty.' }),
    image_url: nstr({ description: 'Absolute address of the logo or profile picture (png, jpeg or webp), or null. It carries a version (`?v=`): a new picture has a new address.' }),
  }),
  Credits: obj({
    updated_at: str({ description: 'When any credit was last added, changed or removed. Compare it with the one you cached.' }),
    credits: arr(ref('CreditItem'), { description: 'People and organisations credited for the work.' }),
    contributors: arr(ref('CreditItem')),
    partners: arr(ref('CreditItem')),
  }),
  CategoryWords: {
    type: 'object', required: ['category', 'count', 'results', 'hasMore', 'next_cursor'],
    properties: {
      category: ref('Category'), count: int({ description: 'Rows in THIS page.' }), results: arr(ref('UpdateRow')),
      hasMore: { type: 'boolean' }, next_cursor: nstr(), include: arr(str()),
    },
  },
  WordOfTheDay: {
    type: 'object', required: ['date', 'id', 'english_word', 'mara_word', 'part_of_speech', 'definition', 'example_sentence', 'updated_at', 'meanings'],
    description: 'An /api/updates row with `meanings[]` (with ids) and the UTC `date` it is the word of.',
    properties: {
      date: str({ pattern: '^\\d{4}-\\d{2}-\\d{2}$' }), id: int(), english_word: str(), mara_word: nstr(), part_of_speech: nstr(), definition: nstr(),
      example_sentence: nstr(), updated_at: str(), meanings: arr(ref('UpdateMeaning')),
    },
  },
  RecentList: {
    type: 'object', required: ['count', 'results'],
    properties: { count: int(), results: arr(ref('UpdateRow')), include: arr(str()) },
  },
  Changelog: obj({ added: int(), updated: int(), removed: int(), examples: arr(str(), { maxItems: 5 }) }),
  Version: obj({ api_version: int({ const: API_VERSION }), data_updated_at: nstr(), approved_entries: int() }),
  Stats: obj({
    total_entries: int(), unique_english: int(), unique_mara: int(), pos_count: int(), with_definition: int(), with_example: int(),
    parts_of_speech: arr(obj({ part_of_speech: str(), count: int() })),
    last_updated: str({ description: 'Timestamp of the approved statistics snapshot.' }),
  }),
  Health: {
    type: 'object', required: ['status', 'timestamp'],
    properties: { status: str({ enum: ['ok', 'error'] }), timestamp: str(), database: str({ enum: ['ok', 'error'], description: 'Only with `deep=1`.' }), error: str(), code: str() },
  },
  Snapshot: obj({
    version: int({ description: 'Increases by one whenever a new snapshot is published.' }),
    data_updated_at: nstr({ description: 'The change clock when the build started. Continue with GET /api/updates?since=<this value>.' }),
    entries: int(), bytes: int({ description: 'Size of the .gz file.' }),
    sha256: str({ pattern: '^[0-9a-f]{64}$', description: 'SHA-256 of the .gz file as stored; verify it after downloading.' }),
    url: str({ description: 'Absolute URL of the file.' }),
  }),
  SnapshotEntry: {
    type: 'object', required: ['id', 'english_word', 'mara_word', 'part_of_speech', 'pronunciation', 'alternative_spellings', 'etymology', 'grammar', 'notes', 'updated_at', 'meanings', 'categories'],
    properties: {
      id: int({ description: 'Concept id (the same id /api/updates and /api/word use).' }), english_word: str(), mara_word: str({ description: 'Empty string when the concept has no Mara word yet.' }),
      part_of_speech: nstr({ description: 'Of the first sense.' }),
      pronunciation: { oneOf: [{ type: 'null' }, obj({ ipa: nstr(), audio_url: nstr(), accent: nstr() })], description: 'The default pronunciation, with its audio URL.' },
      alternative_spellings: arr(str(), { description: 'Reserved: always empty today (no source column exists).' }),
      etymology: { oneOf: [{ type: 'null' }, obj({ origin_language: nstr(), origin_word: nstr(), description: nstr() })] },
      grammar: nstr({ description: 'Grammar note of the first sense.' }), notes: nstr({ description: 'Usage note of the first sense.' }),
      updated_at: str({ format: 'date-time' }),
      meanings: arr(ref('UpdateMeaning')),
      categories: arr(int(), { description: 'Category ids (names: GET /api/categories).' }),
    },
  },
  SnapshotFile: {
    type: 'object', required: ['version', 'data_updated_at', 'entries'],
    description: 'The decompressed content of snapshot-vN.json.gz: every APPROVED entry, ordered by concept id. UTF-8, Unicode NFC.',
    properties: { version: int(), data_updated_at: nstr(), entries: arr(ref('SnapshotEntry')) },
  },
  SubmissionAccepted: obj({ success: { type: 'boolean', const: true }, id: int() }, ['success', 'id']),
  AppSuggestionStatus: obj({
    id: int(),
    status: str({ enum: ['new', 'pending', 'approved', 'rejected'], description: '`approved` means the reviewers accepted the idea; the word itself still goes through the normal edit-and-publish workflow.' }),
    reviewed_at: nstr({ description: 'When the status last became approved/rejected.' }),
    public_note: nstr({ description: 'Short note written by a reviewer for the submitter. May be null.' }),
  }),
  FeedbackRequest: {
    type: 'object', required: ['subject', 'message', 'app_version'],
    properties: {
      subject: str({ maxLength: 200 }), message: str({ maxLength: 5000, description: 'Newlines allowed.' }),
      email: str({ maxLength: 254, description: 'Optional. Required when `reply_requested` is true.' }),
      reply_requested: { type: 'boolean' },
      app_version: str({ maxLength: 32, pattern: '^[0-9A-Za-z._+-]+$' }),
      os_version: str({ maxLength: 32, pattern: '^[0-9A-Za-z._+ -]+$' }),
    },
  },
  SuggestionRequest: {
    type: 'object', required: ['source_word', 'source_lang', 'suggested_definition'],
    properties: {
      source_word: str({ maxLength: 120 }), source_lang: str({ enum: ['en', 'mrh'] }), suggested_definition: str({ maxLength: 5000 }),
      english_word: str({ maxLength: 120 }), mara_word: str({ maxLength: 120 }),
      suggested_example: str({ maxLength: 1000 }), notes: str({ maxLength: 2000 }),
      submitter_name: str({ maxLength: 80, description: 'Optional, and only accepted together with `credit_opt_in: true`.' }),
      credit_opt_in: { type: 'boolean', description: 'true = the submitter agrees to be credited by name.' },
      submitter_email: str({ maxLength: 254 }),
    },
  },
  WebSuggestionRequest: {
    type: 'object', required: ['source_word', 'source_lang', 'suggested_definition', 'turnstile_token'],
    properties: {
      source_word: str({ maxLength: 120 }), source_lang: str({ enum: ['en', 'mrh'] }), suggested_definition: str({ maxLength: 5000 }),
      english_word: str(), mara_word: str(), suggested_example: str(), notes: str(), submitter_name: str(), submitter_email: str(),
      turnstile_token: str({ description: 'Cloudflare Turnstile token (web only; the app uses /api/app/suggestions).' }),
    },
  },
  WebFeedbackRequest: {
    type: 'object', required: ['subject', 'message', 'turnstile_token'],
    properties: {
      subject: str({ maxLength: 200 }), message: str({ maxLength: 5000 }), email: str(), reply_requested: { type: 'boolean' },
      app_version: str(), turnstile_token: str(),
    },
  },
};

// ── reusable responses / headers ───────────────────────────────────────────────
const errorContent = jsonBody(ref('Error'));
const rateHeaders = { 'Retry-After': hdr('RetryAfter'), 'RateLimit-Limit': hdr('RateLimitLimit'), 'RateLimit-Remaining': hdr('RateLimitRemaining'), 'RateLimit-Reset': hdr('RateLimitReset'), 'X-Request-Id': hdr('XRequestId') };
const components = {
  schemas,
  securitySchemes: {
    PartnerKey:{type:'http',scheme:'bearer',description:'Approved partner API key. Internal website and explicitly supported legacy Android sync use their separate existing access flow.'},
    InstallId: {
      type: 'apiKey', in: 'header', name: 'X-Install-Id',
      description: 'A random token the app generates once per installation (22–64 characters of `A-Za-z0-9_-`, e.g. a UUID or 128 bits of base64url). It is NOT an account and carries no personal data. The server stores only a SHA-256 of it, uses it to rate-limit, and uses it so a suggestion can be read back only by the install that sent it. Sent ONLY to the `/api/app/*` endpoints, never to read endpoints such as `/api/updates`.',
    },
  },
  headers: {
    XRequestId: { description: 'Unique id of this request (server generated). Quote it when reporting a problem.', schema: str() },
    ETag: { description: 'Validator for conditional requests; send it back as `If-None-Match`.', schema: str() },
    RetryAfter: { description: 'Seconds to wait before retrying.', schema: int({ minimum: 1 }) },
    RateLimitLimit: { description: 'Requests allowed in the current window for the limit that applies.', schema: int() },
    RateLimitRemaining: { description: 'Requests left in the current window.', schema: int() },
    RateLimitReset: { description: 'Seconds until the current window ends.', schema: int() },
  },
  responses: {
    BadRequest: { description: 'Invalid input. `fields` names each problem.', headers: { 'X-Request-Id': hdr('XRequestId') }, content: errorContent },
    Unauthorized:{description:'Approved API access required.',headers:{'X-Request-Id':hdr('XRequestId')},content:errorContent},
    NotFound: { description: 'Unknown resource (also returned when the resource belongs to another install).', headers: { 'X-Request-Id': hdr('XRequestId') }, content: errorContent },
    PayloadTooLarge: { description: 'Request body over 20,000 characters.', headers: { 'X-Request-Id': hdr('XRequestId') }, content: errorContent },
    RateLimited: { description: 'Rate limit exceeded; wait `Retry-After` seconds.', headers: rateHeaders, content: errorContent },
    ServerError: { description: 'Unexpected server error. Quote `X-Request-Id`.', headers: { 'X-Request-Id': hdr('XRequestId') }, content: errorContent },
    Unavailable: { description: 'The feature or the database is not available right now; respect Retry-After when present.', headers: { 'X-Request-Id': hdr('XRequestId'),'Retry-After':hdr('RetryAfter') }, content: errorContent },
    Conflict: { description: 'The request conflicts with the current state (for example: this install already answered this word).', headers: { 'X-Request-Id': hdr('XRequestId') }, content: errorContent },
  },
};

const std = { 401:resp('Unauthorized'),400: resp('BadRequest'), 429:resp('RateLimited'), 500: resp('ServerError'), 503:resp('Unavailable') };

// ── paths ──────────────────────────────────────────────────────────────────────
const paths = {
  '/': {
    get: {
      operationId: 'index', summary: 'Human-readable landing page', tags: ['meta'],
      responses: { 200: { description: 'HTML page listing a few endpoints.', content: { 'text/html': { schema: str() } } } },
    },
  },
  '/api/search': {
    get: {
      operationId: 'search', summary: 'Prefix search on headwords', tags: ['dictionary'],
      description: 'Every whitespace-separated term is prefix-matched and ANDed. Approved entries only.',
      parameters: [
        query('q', '1–100 characters.', str({ minLength: 1, maxLength: 100 }), 'water', true), LANG,
        query('limit', '1–200.', int({ minimum: 1, maximum: 200, default: 30 }), 5), query('offset', 'Rows to skip; online API maximum 3000.', int({ minimum: 0, maximum:3000, default: 0 }), 0),
      ],
      responses: { 200: ok('Matching entries.', obj({ query: str(), lang: str(), count: int({ description: 'Rows in this page.' }), results: arr(ref('Entry')) })), ...std },
    },
  },
  '/api/suggest': {
    get: {
      operationId: 'suggest', summary: 'Autocomplete (up to 8 headwords)', tags: ['dictionary'],
      description: 'Invalid autocomplete input may return an empty list; unavailable index returns 503 with Retry-After.',
      parameters: [query('q', 'Prefix.', str(), 'wat'), LANG],
      responses: { 200: ok('Up to 8 headwords, shortest first.', { type: 'object', required: ['suggestions'], properties: { suggestions: arr(str()), error: str() } }) },
    },
  },
  '/api/nearest': {
    get: {
      operationId: 'nearest', summary: '"Did you mean…?" fuzzy lookup', tags: ['dictionary'],
      parameters: [query('q', 'Up to 100 characters.', str({ maxLength: 100 }), 'wter'), LANG, query('limit', '1–10.', int({ minimum: 1, maximum: 10, default: 3 }), 3)],
      responses: { 200: ok('Closest headwords.', { type: 'object', required: ['nearest'], properties: { query: str(), lang: str(), nearest: arr(str()) } }) },
    },
  },
  '/api/word': {
    get: {
      operationId: 'word', summary: 'Full detail for an exact headword', tags: ['dictionary'],
      description: 'An unknown word is `200` with `count: 0`, not 404. `pronunciation`, `etymology`, `word_forms` and `categories` are omitted when empty.',
      parameters: [query('q', 'Exact headword (case-insensitive).', str(), 'water', true), LANG],
      responses: { 200: ok('One result per matching concept.', obj({ query: str(), lang: str(), count: int(), results: arr(ref('WordResult')), related: arr(str()) })), ...std },
    },
  },
  '/api/browse': {
    get: {
      operationId: 'browse', summary: 'Alphabetical browsing by prefix', tags: ['dictionary'],
      parameters: [
        query('letter', 'Any prefix, may be several characters.', str({ default: 'a' }), 'w'), LANG, query('page', 'Page size is fixed at 30.', int({ minimum: 1, maximum:100, default: 1 }), 1),
        query('exclude', 'Comma-separated prefixes (max 5) to carve out of the bucket.', str(), undefined), etagParam,
      ],
      responses: {
        200: ok('One page of headwords.', obj({ letter: str(), lang: str(), page: int(), perPage: int(), total: int(), totalPages: int(), words: arr(obj({ word: str(), part_of_speech: nstr() })) }), { etag: true }),
        304: notModified, ...std,
      },
    },
  },
  '/api/stats': {
    get: {
      operationId: 'stats', summary: 'Dictionary totals', tags: ['dictionary'],
      parameters: [etagParam],
      responses: { 200: ok('Counts over approved entries.', ref('Stats'), { etag: true }), 304: notModified, ...std },
    },
  },
  '/api/updates': {
    get: {
      operationId: 'updates', summary: 'Delta feed: approved entries changed since a point in time', tags: ['sync'],
      description: 'Oldest change first, ordered by `(updated_at, id)`. `since` is INCLUSIVE. Use `cursor` for stable paging. Never send `X-Install-Id` here.',
      parameters: [
        query('since', 'ISO-8601 instant (inclusive). Not needed when `cursor` is given.', str(), '1970-01-01T00:00:00.000Z', true),
        query('cursor', 'Opaque `next_cursor` from the previous page.', str(), undefined),
        query('limit', '1–200.', int({ minimum: 1, maximum: 200, default: 200 }), 2),
        query('offset', 'Legacy paging; prefer `cursor`; maximum 50000.', int({ minimum: 0, maximum:50000, default: 0 }), 0),
        query('include', 'Comma-separated: `meanings` adds `meanings[]`, `categories` adds `categories[]` (ids) to every row.', str(), 'meanings,categories'),
        query('include_removed', '`1` on the first page also returns `removed`.', str(), '1'),
      ],
      responses: {
        200: ok('One page of changes.', ref('UpdatesPage')),
        400: resp('BadRequest'),
        410: { description: '`resync_required`: incremental sync is no longer possible; download a fresh copy.', headers: { 'X-Request-Id': hdr('XRequestId') }, content: errorContent },
        429:resp('RateLimited'),500: resp('ServerError'),503:resp('Unavailable'),
      },
    },
  },
  '/api/version': {
    get: {
      operationId: 'version', summary: 'Has anything public changed? (cheap probe)', tags: ['sync'],
      description: '`api_version` is `1` for the whole `/api/*` surface described here. See "Versioning and deprecation" in API.md.',
      parameters: [etagParam],
      responses: { 200: ok('Current data version.', ref('Version'), { etag: true }), 304: notModified, 500: resp('ServerError') },
    },
  },
  '/api/categories': {
    get: {
      operationId: 'categories', summary: 'Topics: categories with the number of approved words', tags: ['dictionary'],
      description: 'A bare array. Only APPROVED entries are counted and categories without any are left out. `lang=mrh` counts only entries that already have a Mara word. Category names exist in English only. `slug` is URL friendly, keeps Unicode letters, and is stable (it does not depend on how many words a category has).',
      parameters: [LANG, etagParam],
      responses: {
        200: ok('Categories ordered by name.', arr(ref('Category')), { etag: true }), 304: notModified,
        400: resp('BadRequest'), 500: resp('ServerError'),
      },
    },
  },
  '/api/categories/{id}/words': {
    get: {
      operationId: 'categoryWords', summary: 'The approved words of one category, alphabetical', tags: ['dictionary'],
      description: 'Rows have the same shape as `/api/updates` results. Keyset paging: pass `next_cursor` back as `cursor`.',
      parameters: [
        { name: 'id', in: 'path', required: true, schema: int({ minimum: 1 }), example: 1 },
        query('limit', '1–200.', int({ minimum: 1, maximum: 200, default: 50 }), 2),
        query('cursor', 'Opaque `next_cursor` from the previous page.', str(), undefined),
        query('include', 'Comma-separated: `meanings`, `categories`.', str(), 'meanings'),
      ],
      responses: { 200: ok('One page of words.', ref('CategoryWords')), 400: resp('BadRequest'), 404: resp('NotFound'), 500: resp('ServerError'), 503: resp('Unavailable') },
    },
  },
  '/api/credits': {
    get: {
      operationId: 'credits', summary: 'Credits, contributors and partners (About screens)', tags: ['content'],
      description: 'Edited in the Developer Dashboard and shown on the About screen of the Android app and the website. Only visible entries, each group in the dashboard order. Cache it and ask again with `If-None-Match` (or compare `updated_at`): `304` costs almost nothing. Names, roles and labels are plain text: render them as text, never as markup. `503 migration_required` until migration 020 has been applied.',
      parameters: [etagParam],
      responses: { 200: ok('The three lists.', ref('Credits'), { etag: true }), 304: notModified, 500: resp('ServerError'), 503: resp('Unavailable') },
    },
  },
  '/api/credits/images/{id}': {
    get: {
      operationId: 'creditImage', summary: 'The logo or profile picture of a credit', tags: ['content'],
      description: 'The `image_url` of a credit. Cached for a year when `v` is the current version of the picture (a new picture has a new address); `404` for an entry without a picture, a hidden entry and an unknown id.',
      parameters: [
        { name: 'id', in: 'path', required: true, description: 'The credit id.', schema: int({ minimum: 1 }), example: 1 },
        query('v', 'The picture version from `image_url`.', int({ minimum: 0 }), undefined),
      ],
      responses: {
        200: { description: 'The picture.', headers: { 'X-Request-Id': hdr('XRequestId') }, content: { 'image/png': { schema: str({ contentMediaType: 'image/png', contentEncoding: 'binary' }) }, 'image/jpeg': { schema: str({ contentMediaType: 'image/jpeg', contentEncoding: 'binary' }) }, 'image/webp': { schema: str({ contentMediaType: 'image/webp', contentEncoding: 'binary' }) } } },
        404: resp('NotFound'), 500: resp('ServerError'), 503: resp('Unavailable'),
      },
    },
  },
  '/api/word-of-the-day': {
    get: {
      operationId: 'wordOfTheDay', summary: 'The word of the day (the same for every client)', tags: ['dictionary'],
      description: 'Chosen by the server the first time a date is requested and then stored, so every client agrees and a served day never changes. Prefers entries with a definition and an example; never repeats within 365 days (a dictionary with fewer words cycles through all of them first); never an offensive or distressing word (a sense labelled offensive, derogatory or vulgar, or profanity, slurs, sexual terms or the most distressing subjects in its text) -- such a word is skipped, and a stored one that turns out to be unsuitable is replaced once. `date` is the UTC date; today and one day either side are accepted (other time zones), anything else is `400 date_out_of_range`.',
      parameters: [query('date', 'UTC date `YYYY-MM-DD`. Default: today (UTC).', str({ pattern: '^\\d{4}-\\d{2}-\\d{2}$' }), undefined), etagParam],
      responses: {
        200: ok('The word of that day.', ref('WordOfTheDay'), { etag: true }), 304: notModified,
        400: resp('BadRequest'), 404: resp('NotFound'), 500: resp('ServerError'), 503: resp('Unavailable'),
      },
    },
  },
  '/api/recent': {
    get: {
      operationId: 'recent', summary: 'Most recently published or updated approved entries', tags: ['sync'],
      parameters: [query('limit', '1–50.', int({ minimum: 1, maximum: 50, default: 20 }), 3), query('include', 'Comma-separated: `meanings`, `categories`.', str(), 'meanings'), etagParam],
      responses: { 200: ok('Newest change first.', ref('RecentList'), { etag: true }), 304: notModified, 500: resp('ServerError') },
    },
  },
  '/api/changelog': {
    get: {
      operationId: 'changelog', summary: 'What changed since a point in time (for a quiet "17 new words" notification)', tags: ['sync'],
      description: '`added`: approved entries first published at or after `since`; `updated`: approved entries changed since then that were published earlier; `removed`: words un-published or archived since then that are not public now (from the audit trail); `examples`: up to 5 added words, newest first. `since` is inclusive, like `/api/updates`.',
      parameters: [query('since', 'ISO-8601 instant.', str(), '1970-01-01T00:00:00.000Z', true)],
      responses: { 200: ok('Counts and examples.', ref('Changelog')), 400: resp('BadRequest'), 500: resp('ServerError') },
    },
  },
  '/api/snapshot': {
    get: {
      operationId: 'snapshot', summary: 'The latest dictionary snapshot (bootstrap in one download)', tags: ['sync'],
      description: 'Points at a gzip JSON file in R2 holding the complete APPROVED dictionary. Built by a background job only when the data changed; the previous 3 versions stay available. Until the first one exists this answers `404 snapshot_not_ready`: use `/api/updates` instead. After downloading, check `sha256`, then continue with `GET /api/updates?since=<data_updated_at>`.',
      parameters: [etagParam],
      responses: {
        200: ok('The latest published snapshot.', ref('Snapshot'), { etag: true }), 304: notModified,
        404: resp('NotFound'), 500: resp('ServerError'), 503: resp('Unavailable'),
      },
    },
  },
  '/api/snapshot/{file}': {
    get: {
      operationId: 'snapshotFile', summary: 'Download a snapshot file', tags: ['sync'],
      description: 'The `url` from `GET /api/snapshot`. A gzip file (several gzip members concatenated, which every gzip reader accepts as one stream) whose decompressed JSON is a `SnapshotFile`. Immutable: `Cache-Control: public, max-age=31536000, immutable`, `ETag` = its sha256, `Range` requests supported so a download can resume. Versions older than the latest + 3 previous answer `410`.',
      parameters: [
        { name: 'file', in: 'path', required: true, description: 'snapshot-v<N>.json.gz', schema: str({ pattern: '^snapshot-v[1-9][0-9]*\\.json\\.gz$' }), example: 'snapshot-v1.json.gz' },
        { name: 'Range', in: 'header', description: 'A single byte range, e.g. `bytes=0-1023`, to resume a download.', schema: str() },
        etagParam,
      ],
      responses: {
        200: { description: 'The gzip file.', headers: { ETag: hdr('ETag'), 'X-Request-Id': hdr('XRequestId') }, content: { 'application/gzip': { schema: str({ contentMediaType: 'application/gzip', contentEncoding: 'binary', description: 'gzip of a JSON document matching #/components/schemas/SnapshotFile' }) } } },
        206: { description: 'The requested byte range (`Content-Range` says which).', headers: { ETag: hdr('ETag'), 'X-Request-Id': hdr('XRequestId') }, content: { 'application/gzip': { schema: str() } } },
        304: notModified,
        404: resp('NotFound'),
        410: { description: 'This version has been removed (older than the latest + 3 previous). `code`: `snapshot_pruned`.', headers: { 'X-Request-Id': hdr('XRequestId') }, content: errorContent },
        416: { description: 'The requested range cannot be satisfied.', headers: { 'X-Request-Id': hdr('XRequestId') } },
        500: resp('ServerError'), 503: resp('Unavailable'),
      },
    },
  },
  '/api/sitemap-words': {
    get: {
      operationId: 'sitemapWords', summary: 'Bulk headword listing for sitemaps', tags: ['meta'],
      parameters: [LANG, query('offset', 'Rows to skip; online API maximum 3000.', int({ minimum: 0, maximum:3000, default: 0 }), 0), query('limit', '1–45000.', int({ minimum: 1, maximum: 45000, default: 45000 }), 10)],
      responses: { 200: ok('Distinct lower-cased headwords.', obj({ lang: str(), offset: int(), limit: int(), total: int(), words: arr(obj({ word: str(), lastmod: nstr() })) })), ...std },
    },
  },
  '/api/health': {
    get: {
      operationId: 'health', summary: 'Liveness; `deep=1` also checks the database', tags: ['meta'],
      parameters: [query('deep', '`1` runs `SELECT 1` against the database.', str({ enum: ['1'] }), '1')],
      responses: {
        200: ok('Healthy.', ref('Health')),
        503: { description: '`deep=1` and the database did not answer.', headers: { 'X-Request-Id': hdr('XRequestId') }, content: jsonBody(ref('Health')) },
      },
    },
  },
  '/api/public-config': {
    get: {
      operationId: 'publicConfig', summary: 'Public client configuration', tags: ['meta'],
      responses: { 200: ok('Configuration.', obj({ turnstile_site_key: str(), help_translate: { type: 'boolean', description: 'Whether the Help translate endpoints are switched on. The app shows the screen only when true.' } })) },
    },
  },
  '/api/openapi.json': {
    get: {
      operationId: 'openapi', summary: 'This document', tags: ['meta'],
      parameters: [etagParam],
      responses: { 200: ok('OpenAPI 3.1 description of the public API.', { type: 'object', required: ['openapi', 'info', 'paths'], additionalProperties: true }, { etag: true }), 304: notModified },
    },
  },
  '/api/suggestions': {
    post: {
      operationId: 'submitSuggestionWeb', summary: 'Suggest an improvement (website; Turnstile protected)', tags: ['community'],
      description: 'Rate limit: 5 requests/hour/IP. Nothing is published automatically.',
      requestBody: { required: true, content: { 'application/json': { schema: ref('WebSuggestionRequest'), example: { source_word: 'water', source_lang: 'en', suggested_definition: 'A clear liquid you can drink.', turnstile_token: 'XXXX.DUMMY.TOKEN' } } } },
      responses: { 201: ok('Received.', obj({ success: { const: true }, id: int(), message: str() })), ...std, 429: resp('RateLimited') },
    },
  },
  '/api/feedback': {
    post: {
      operationId: 'submitFeedbackWeb', summary: 'Send feedback (website; Turnstile protected)', tags: ['community'],
      description: 'Rate limit: 5 requests/hour/IP.',
      requestBody: { required: true, content: { 'application/json': { schema: ref('WebFeedbackRequest'), example: { subject: 'Typo', message: 'There is a typo on the about page.', turnstile_token: 'XXXX.DUMMY.TOKEN' } } } },
      responses: { 201: ok('Received.', obj({ success: { const: true }, id: int(), message: str() })), ...std, 429: resp('RateLimited') },
    },
  },
  '/api/app/feedback': {
    post: {
      operationId: 'submitFeedbackApp', summary: 'Send feedback from the app', tags: ['app'], security: INSTALL,
      description: 'No Turnstile and no account. Lands in the same moderation inbox. Stores NO IP address, country or user agent, and sends no automatic email. Rate limits: 10 requests/hour/IP and 5/day/install. Text is stored as Unicode NFC; control characters are rejected.',
      requestBody: { required: true, content: { 'application/json': { schema: ref('FeedbackRequest'), example: { subject: 'Crash on search', message: 'The app closes when I search for "tlâh".', app_version: '1.4.2', os_version: 'Android 14' } } } },
      responses: { 201: ok('Received.', ref('SubmissionAccepted')), ...std, 413: resp('PayloadTooLarge'), 429: resp('RateLimited'), 503: resp('Unavailable') },
    },
  },
  '/api/app/suggestions': {
    post: {
      operationId: 'submitSuggestionApp', summary: 'Suggest a word or an improvement from the app', tags: ['app'], security: INSTALL,
      description: 'No Turnstile and no account. The suggestion waits in the reviewers\' queue: NOTHING a community member submits is ever published automatically. Rate limits: 30 requests/hour/IP and 20/day/install. A name is stored only with `credit_opt_in: true`. Read the decision back with `GET /api/app/suggestions/{id}`.',
      requestBody: { required: true, content: { 'application/json': { schema: ref('SuggestionRequest'), example: { source_word: 'water', source_lang: 'en', suggested_definition: 'A clear liquid you can drink.', mara_word: 'ti' } } } },
      responses: { 201: ok('Queued for review.', obj({ success: { const: true }, id: int(), status: str({ const: 'new' }) })), ...std, 413: resp('PayloadTooLarge'), 429: resp('RateLimited'), 503: resp('Unavailable') },
    },
  },
  '/api/app/suggestions/{id}': {
    get: {
      operationId: 'getSuggestionStatus', summary: 'Status of a suggestion this install submitted', tags: ['app'], security: INSTALL,
      description: 'Only the submitting install can read it; any other caller gets the same `404` as for an id that does not exist. This is the one read endpoint that takes `X-Install-Id`, because it returns private data. `Cache-Control: no-store`. Rate limit: 300 requests/hour/IP.',
      parameters: [{ name: 'id', in: 'path', required: true, schema: int({ minimum: 1 }), example: 1 }],
      responses: { 200: ok('Current status.', ref('AppSuggestionStatus')), 400: resp('BadRequest'), 404: resp('NotFound'), 429: resp('RateLimited'), 500: resp('ServerError'), 503: resp('Unavailable') },
    },
  },
  '/api/app/translate/tasks': {
    get: {
      operationId: 'getTranslateTasks', summary: 'Help translate: English words for this install to translate into Mara', tags: ['app'], security: INSTALL,
      description: 'English words nobody has translated yet, never one this install already answered or skipped, and never a word on the offensive / distressing lists. Words that already have one answer come first. While more than the configured number of agreed proposals wait for an editor, no words are handed out (`reason: review_backlog`). Off until the server enables it (`help_translate` in `/api/public-config`): `503 feature_disabled`. Rate limits: 600/day/IP and 100/day/install.',
      parameters: [query('count', 'How many words, 1 to 10. Default 5.', int({ minimum: 1, maximum: 10 }), 3)],
      responses: { 200: ok('Words to translate (an empty list says why).', ref('TranslateTasks')), 400: resp('BadRequest'), 429: resp('RateLimited'), 500: resp('ServerError'), 503: resp('Unavailable') },
    },
  },
  '/api/app/translate/answers': {
    post: {
      operationId: 'answerTranslateTask', summary: 'Help translate: send the Mara word for a task, or skip it', tags: ['app'], security: INSTALL,
      description: 'NOTHING sent here is published. When two different installs give the same first word, the proposal waits for an editor, who accepts, corrects or rejects it; publishing is a separate editorial step. The answer is always `202 received`, whether or not it agreed with anyone, so nobody can learn what others typed. One answer per install per word (`409` for a second). A task token that is forged, expired or another install\'s is `404 unknown_task`. Rate limits: 300/day/IP and 50/day/install.',
      requestBody: { required: true, content: { 'application/json': { schema: ref('TranslateAnswer'), example: { task: '<the task token from GET /api/app/translate/tasks>', action: 'answer', text: 'kal', consent_version: 'v1' } } } },
      responses: { 202: ok('Received.', obj({ status: str({ const: 'received' }) })), 400: resp('BadRequest'), 404: resp('NotFound'), 409: resp('Conflict'), 413: resp('PayloadTooLarge'), 429: resp('RateLimited'), 500: resp('ServerError'), 503: resp('Unavailable') },
    },
  },
};

export function buildOpenApi() {
  return {
    openapi: '3.1.0',
    info: {
      title: 'Haolei Dictionary API (English ⇄ Mara)',
      version: `${API_VERSION}.0.0`,
      description: [
        'Public API of the Haolei English ⇄ Mara dictionary. No account is needed.',
        '',
        '**Compatibility.** `/api/*` is API version 1 and is frozen: it only ever changes additively. Clients MUST ignore JSON fields they do not know. Breaking changes ship only under `/api/v2` with at least 12 months of overlap, announced through `Deprecation` and `Sunset` headers (see "Versioning and deprecation" in API.md).',
        '',
        '**Errors** are `{ "error": "…" }` plus, on newer endpoints, a stable `code` and, for validation, `fields`.',
        '',
        '**Every response** carries `X-Request-Id`. Rate-limited endpoints send `RateLimit-Limit`, `RateLimit-Remaining` and `RateLimit-Reset`, and every `429` sends `Retry-After`.',
        '',
        '**Privacy.** The server keeps no IP address or device identifier in clear: rate-limit counters hold keyed hashes that are purged after 48 hours.',
        '',
        'Dictionary content is published only by approved reviewers; community submissions are never published automatically.',
      ].join('\n'),
      license: { name: 'See the project repository' },
    },
    servers: [{ url: BASE_URL, description: 'Production' }],
    tags: [
      { name: 'dictionary', description: 'Look words up' }, { name: 'sync', description: 'Keep a local copy up to date' },
      { name: 'app', description: 'Endpoints for the Android app (use `X-Install-Id`)' }, { name: 'community', description: 'Website submissions' },
      { name: 'meta', description: 'Health, configuration and this document' },
    ],
    paths,
    components,
  };
}

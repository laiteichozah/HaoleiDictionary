# English ⇄ Mara Dictionary — API Reference

Complete reference for the HTTP API served by the **API Worker** (`worker/src/worker.js`), plus the
thin **Dashboard Worker** that fronts it for the admin SPA (`dashboard/worker.js`).

> This document was written from the source code. If code and docs disagree, the code wins —
> please fix the docs. The route list in the header comment of `worker/src/worker.js` is the other
> place to keep in sync.

## Contents

1. [Overview](#1-overview)
2. [Conventions](#2-conventions)
3. [Authentication & authorization](#3-authentication--authorization)
4. [Public endpoints](#4-public-endpoints)
5. [Auth endpoints](#5-auth-endpoints)
6. [Admin endpoints](#6-admin-endpoints)
7. [Dashboard proxy endpoints](#7-dashboard-proxy-endpoints)
8. [Data model](#8-data-model)
9. [Email notifications](#9-email-notifications)
10. [Configuration (bindings, secrets, variables)](#10-configuration)
11. [Appendix: quirks worth knowing](#11-appendix-quirks-worth-knowing)
12. [Versioning and deprecation](#12-versioning-and-deprecation)

---

## 1. Overview

| Item | Value |
|---|---|
| Runtime | Cloudflare Worker (plain JS, no framework; hand-rolled routing) |
| Database | Cloudflare D1 (SQLite), binding `DB`, database name `lexica` |
| API base URL | `https://api.example.invalid` — stable hostname for apps (routes the whole host to the Worker; see [§10](#10-configuration)) · `https://api-worker.example.invalid` keeps working (used by the website's Pages Functions; the dashboard uses a Service Binding) |
| Dashboard origin | `https://admindic.example.invalid` (proxies `/api/*` to the API worker via Service Binding `API`) |
| Format | JSON in, JSON out (`Content-Type: application/json; charset=utf-8`) |
| Languages | `en` = English (`language_id` 1) · `mrh` = Mara (`language_id` 2) |

### Three route tiers

The `fetch` handler dispatches on the path prefix (`worker.js`, top of file):

| Prefix | Handler | CORS | Authentication |
|---|---|---|---|
| `/api/auth/*` | `handleAuth` | `https://admindic.example.invalid`, credentials allowed | None (rate-limited; Turnstile / OTP on registration) |
| `/api/admin/*` | `handleAdmin` | same as above | `admin_session` cookie → approved account → RBAC permission |
| any other `/api/*` | inline `if` chain | `Access-Control-Allow-Origin: *` | None. `GET`/`HEAD` only, except `POST /api/suggestions` and `POST /api/feedback` |

```
Browser ─► dictionary/ (static site, Pages Functions for /word/*, sitemaps) ──► API Worker
Browser ─► Dashboard Worker (Turnstile gate → static SPA) ── Service Binding ─► API Worker ──► D1
```

---

## 2. Conventions

### 2.1 Requests

- Request bodies are JSON. A body that fails to parse returns `400 {"error":"Invalid JSON body"}`.
- All `:id` path segments are integers (`\d+`). A non-numeric id falls through to a 404.
- **`:id` in `/api/admin/entries/:id…` is the *concept id***, i.e. the `id` returned by the search/word/entries
  endpoints — not an `entries.id` row. See [§8](#8-data-model).
- `OPTIONS` on any path returns `204` with the CORS headers for its tier.

### 2.2 Responses

Success bodies are endpoint-specific (documented below). Mutations generally return `{ "success": true, … }`.

**Errors** always use this shape:

```json
{ "error": "Human-readable message" }
```

A `500` additionally includes `"details": "<internal error message>"`. Some `4xx` errors add
fields (e.g. login adds `account_status`; Turnstile failures add `details: [error-codes]`).

**Newer endpoints** (`/api/updates`, `/api/version`, and everything added for the app) also return a stable,
machine-readable `"code"` and, for validation failures, `"fields": { "<name>": "<reason>" }`, so clients never
need to parse messages:

```json
{ "error": "Invalid since: expected an ISO 8601 timestamp", "code": "invalid_since",
  "fields": { "since": "must be an ISO 8601 timestamp, e.g. 2026-01-31T12:00:00.000Z" } }
```

Existing endpoints keep their original `{ "error": … }` bodies unchanged.

| Status | Meaning in this API |
|---|---|
| `200` | OK |
| `201` | Created (`POST` that creates a row, incl. registration) |
| `202` | Accepted — an edit was saved as a **revision** instead of being applied (see `PUT /api/admin/entries/:id`) |
| `204` | CORS preflight |
| `400` | Validation error / bad state transition (e.g. "Entry is already approved") |
| `401` | No/expired session, or bad login |
| `403` | Not permitted: wrong role, account not `approved`, banned, or hard-delete attempt |
| `404` | Unknown route or unknown record |
| `405` | Wrong method on a public route |
| `409` | Duplicate (email, username, category, label) |
| `410` | `resync_required` — incremental sync is no longer possible; download a fresh snapshot (`/api/updates` with `include_removed=1`) |
| `429` | Rate limit exceeded / too many OTP attempts |
| `500` | Database or unexpected error |
| `502` | Upstream failure (Resend rejected/unreachable on feedback reply) |
| `503` | Registration unavailable (Turnstile secret not configured) |

Unknown routes: `404 {"error":"Not found"}` (public/auth) or `404 {"error":"Admin route not found"}` (admin).

### 2.3 Pagination — three styles

| Style | Used by | Request | Response envelope |
|---|---|---|---|
| **page / per_page** | all list routes under `/api/admin/` that paginate | `page` (≥1, default 1), `per_page` (1–100, default 50) | `{ page, perPage, total, totalPages, results }` |
| **limit / offset** | `/api/search`, `/api/updates`, `/api/sitemap-words` | `limit`, `offset` | `{ count, results }` (`count` = rows in *this* page, not the total) |
| **page (fixed size)** | `/api/browse` | `page`; page size fixed at 30 | `{ page, perPage, total, totalPages, words }` |

### 2.4 Timestamps

Two formats coexist: ISO-8601 (`2026-02-22T12:00:00.000Z`, written by the Worker) and SQLite
`YYYY-MM-DD HH:MM:SS` (written by `datetime('now')` defaults, e.g. `feedback`, `suggestions`,
`approved_at` on users). Treat both as UTC.

### 2.5 Status values

| Object | Values |
|---|---|
| Entry (`entries.status`) | `approved` (public), `pending`, `archived` (soft-deleted). Legacy `new` / `rejected` are treated as "pending" by the admin filter. |
| Revision | `pending`, `approved`, `rejected` |
| Suggestion | `new` (default), `pending`, `approved`, `rejected` |
| Feedback | `unread` (default), `read`, `replied`, `archived` |
| Admin user | `pending`, `approved`, `rejected`, `banned` |

### 2.6 Cache headers (public GETs)

| Endpoint | `Cache-Control` |
|---|---|
| `/api/search` | `public, max-age=300` (FTS path only; the `LIKE` fallback sends none) |
| `/api/suggest`, `/api/nearest`, `/api/word` | `public, max-age=60` |
| `/api/browse` | `public, max-age=600` |
| `/api/stats`, `/api/sitemap-words` | `public, max-age=3600` |
| `/api/public-config` | `public, max-age=300` |
| `/api/updates`, `/api/health?deep=1`, `/api/app/suggestions/{id}` | `no-store` |
| `/api/version` | `public, max-age=60` |
| `/api/snapshot` | `public, max-age=300` |
| `/api/categories` | `public, max-age=300` |
| `/api/categories/{id}/words`, `/api/recent`, `/api/changelog` | `public, max-age=60` |
| `/api/word-of-the-day` | `public, max-age=3600` |
| `/api/credits` | `public, max-age=300` |
| `/api/credits/images/{id}` | `public, max-age=31536000, immutable` when `?v=` is the picture's current version, otherwise `public, max-age=300` |
| `/api/snapshot/snapshot-vN.json.gz` | `public, max-age=31536000, immutable` |
| `/api/openapi.json` | `public, max-age=300` |
| `/api/health` (shallow), all other POST, `/api/auth/*`, `/api/admin/*` | none |

`/api/stats`, `/api/version`, `/api/browse`, `/api/openapi.json`, `/api/snapshot`, `/api/categories`, `/api/word-of-the-day`, `/api/recent` and `/api/credits` also support `ETag` / `If-None-Match` → `304` ([§2.8](#28-response-headers-for-client-developers)).

### 2.7 Rate limits

Fixed windows (a window starts at the first request and lasts N) stored in D1, keyed by the client IP (`CF-Connecting-IP`) unless noted. On a database
error the limiter **fails open** (the request is allowed).

**Privacy:** the key columns (named `ip_hash`, and `email` for the OTP limiter) hold a **keyed HMAC-SHA256**, never the
raw IP/email. IPs are salted with the current UTC date (a stored value cannot be linked to the same visitor on another
day); emails use a stable key because their window is 24 h. Counters older than **48 h are deleted on every check**.
The key comes from the Worker secret `RATE_LIMIT_SALT` (falls back to a key derived from `TURNSTILE_SECRET`; with
neither, limiting is skipped and a warning is logged). Implementation: `worker/src/ratelimit.mjs`.

| Endpoint | Limit | Table |
|---|---|---|
| `POST /api/suggestions` | 5 / hour / IP | `suggestion_rate_limits` |
| `POST /api/feedback` | 5 / hour / IP | `feedback_rate_limits` |
| `POST /api/auth/login` | 20 / hour / IP | `admin_login_rate_limits` |
| `POST /api/auth/request-otp` | 5 / 15 min / IP **and** 7 / 24 h / email | `otp_request_rate_limits`, `otp_email_rate_limits` |
| `POST /api/auth/forgot-password` | 5 / hour / IP | `forgot_password_rate_limits` |
| `POST /api/app/feedback` | 10 / hour / IP **and** 5 / day / install | `app_rate_limits` |
| `POST /api/app/suggestions` | 30 / hour / IP **and** 20 / day / install | `app_rate_limits` |
| `GET /api/app/suggestions/{id}` | 300 / hour / IP | `app_rate_limits` |

The app limits key on `X-Install-Id` as well as the IP (an IP alone punishes everyone behind one mobile-carrier NAT). Every refusal is a `429` with `Retry-After` and the `RateLimit-*` headers ([§2.8](#28-response-headers-for-client-developers)).

### 2.8 Response headers for client developers

| Header | Where | Meaning |
|---|---|---|
| `X-Request-Id` | **every** response (including `304`, `404`, `429`, `5xx` and CORS preflights) | A fresh UUID generated by the server; a client-supplied value is ignored. Quote it when reporting a problem. The same id is in the server's access log line `{rid, method, path, status, ms}` (plus the error text on a `5xx`). The log never contains IP addresses, query strings, headers or bodies. |
| `ETag` + `If-None-Match` | `GET /api/stats`, `/api/version`, `/api/browse`, `/api/openapi.json`, `/api/snapshot`, `/api/categories`, `/api/word-of-the-day`, `/api/recent`; the snapshot *file* uses its own `ETag` = the file's sha256 | Send the last `ETag` back as `If-None-Match`. If the data is unchanged the answer is **`304 Not Modified`** with no body (the `ETag`, `Cache-Control` and CORS headers are repeated). A comma-separated list and `*` are accepted; comparison is weak. `/api/stats` sends a weak validator that ignores its `last_updated` field, which is the time of the request, not of the data. Error responses are never tagged. |
| `Retry-After` | every `429` | Whole seconds to wait (always ≥ 1). For `POST /api/auth/verify-otp` after too many wrong codes it is an attempt budget, not a time window: the value is when that code expires (a new code can be requested sooner). |
| `RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset` | every `429`, and the `2xx` responses of the rate-limited public writes (`/api/suggestions`, `/api/feedback`, `/api/app/*`) | The quota of the limit that applies (when two apply, the one with the fewest requests left), the requests left, and the seconds until that window ends. Absent when nothing was counted (the limiter fails open on a database error). |
| `Access-Control-Expose-Headers` | public tier | Lists the headers above so browser clients can read them. `If-None-Match` and `X-Install-Id` are allowed request headers. |

Every `429` is produced by one helper (`tooMany` in `worker/src/http.mjs`), and a test fails if a bare `429` appears
anywhere in `worker/src/`.

---

## 3. Authentication & authorization

### 3.1 Session cookie

- `POST /api/auth/login` issues cookie **`admin_session`**:
  `Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=604800` (7 days).
- The cookie value is a random 256-bit token (base64url). Only its **SHA-256 hash** is stored
  (`admin_sessions.token_hash`). Expiry is fixed at creation (not sliding); `last_seen_at` is touched on use.
- Passwords are **PBKDF2-SHA256, 100,000 iterations**, 16-byte salt, stored as
  `pbkdf2$<iterations>$<salt_b64>$<hash_b64>`. Minimum length: **10** characters.
- Because the cookie is `SameSite=Lax` and the API lives on a different site than the dashboard, browsers
  should call `/api/auth/*` and `/api/admin/*` **through the dashboard origin** (which proxies same-origin and
  passes `Cookie`/`Set-Cookie` through), not directly against `workers.dev`.

### 3.2 Per-request checks (`/api/admin/*`)

1. Cookie missing → `401 "Authentication required. Please log in."`
2. Session unknown/expired → `401 "Session expired or invalid. Please log in again."`
3. Account `status` ≠ `approved` → `403` with a status-specific message (pending / rejected / banned).
   This is checked on **every** request, so banning takes effect immediately.
4. Route-level `can(role, permission)` → `403 "Permission denied"`.

### 3.3 Roles and permissions

`PERMISSIONS` in `worker.js` (line ~382):

| Permission | admin | manager | editor | reviewer | translator | viewer |
|---|:-:|:-:|:-:|:-:|:-:|:-:|
| `*` (everything) | ✅ | | | | | |
| `users.manage` | ✅ | ✅ | | | | |
| `entries.create` | ✅ | ✅ | ✅ | | ✅ | |
| `entries.edit` | ✅ | ✅ | ✅ | | | |
| `entries.propose` (edits go to revision queue) | ✅ | | | | ✅ | |
| `entries.publish` | ✅ | ✅ | ✅ | ✅ | | |
| `entries.archive` | ✅ | ✅ | | ✅ | | |
| `revisions.review` | ✅ | ✅ | | ✅ | | |
| `audit.read` | ✅ | ✅ | | ✅ | | |
| `taxonomy.manage` | ✅ | ✅ | | | | |
| `credits.manage` | ✅ | ✅ | | | | |
| `translate.review` (Help translate: review, accept, reject, hold) | ✅ | ✅ | ✅ | ✅ | | |
| `translate.manage` (Help translate: fill the queue) | ✅ | ✅ | | | | |
| `enrichment.manage` | ✅ | ✅ | ✅ | | ✅ | |
| `suggestions.manage` | ✅ | ✅ | ✅ | ✅ | ✅ | |
| `feedback.manage` | ✅ | | | | | |
| `entries.read` | ✅ | | | | | ✅ |

Notes:

- `feedback.manage` is intentionally reachable **only** through `admin`'s `*`.
- `entries.read` exists in the map but **no route checks it**; read routes only require an approved session.
- Assigning the `admin` role requires the caller to be `admin`.
- Valid roles: `viewer`, `translator`, `reviewer`, `editor`, `manager`, `admin`.

### 3.4 Registration lifecycle

```
request-otp ──► verify-otp ──► register ──► status=pending, role=viewer
                                               │  manager/admin: POST /users/:id/approve {role?}
                                               ▼
                                          status=approved ──► login
```

Admins can also **invite** (`POST /api/admin/users`) — creates an `approved` account and returns a one-time
`password_token` to hand over; the invitee then calls `POST /api/auth/set-password`.

---

## 4. Public endpoints

All public read endpoints return **only `status = 'approved'`** entries. CORS: `Access-Control-Allow-Origin: *`.
Methods other than `GET`/`HEAD` (except the two `POST` routes) → `405`.

`lang` is `en` (English → Mara) or `mrh` (Mara → English); default `en` unless stated. An invalid `lang` returns
`400 {"error":"Invalid lang…"}` (except `/api/suggest`, which returns an empty list).

### `GET /api/search`

Prefix search on headwords in the source language (FTS5, every whitespace-separated term is prefix-matched and
ANDed). Special characters `" ^ * ( ) [ ] { } : !` are stripped from the query.

| Param | Type | Required | Default | Notes |
|---|---|---|---|---|
| `q` | string | yes | — | 1–100 chars |
| `lang` | `en`\|`mrh` | no | `en` | language of `q` |
| `limit` | int | no | `30` | 1–200 |
| `offset` | int | no | `0` | |

```json
{
  "query": "water",
  "lang": "en",
  "count": 2,
  "results": [
    { "id": 1234, "english_word": "water", "mara_word": "ti",
      "part_of_speech": "noun", "definition": "…", "example_sentence": "…" }
  ]
}
```

- `id` is the **concept id**. `part_of_speech` / `definition` / `example_sentence` come from the entry's primary
  meaning (`display_order = 0`) and may be `null`.
- Ordered by relevance, then by the source-language headword: **the exact word first** (any letter case), then the headwords that
  begin with `q`, then every other match (a word that merely contains a word starting with `q`, such as `(all) in good time` for `go`);
  A–Z ignoring letter case inside each group, the same on every page of `offset`/`limit`. If the FTS query throws, the handler falls back to a
  `headword LIKE 'q%'` scan (same shape).
- Errors: `400` missing `q` / `q` > 100 chars / bad `lang`.

### `GET /api/suggest`

Autocomplete (up to 8 headwords, shortest first). Never returns an error status: bad input returns an empty list, and
a database error returns `200` with an empty list plus an `error` string.

| Param | Notes |
|---|---|
| `q` | prefix |
| `lang` | `en`\|`mrh` |

```json
{ "suggestions": ["water", "waterfall", "watermelon"] }
```

### `GET /api/nearest`

"Did you mean…?" fuzzy lookup (Levenshtein). Returns headwords within distance
`max(3, ceil(len(q)/2))`, excluding exact matches, closest first (ties alphabetical).

| Param | Default | Notes |
|---|---|---|
| `q` | — | ≤ 100 chars; empty `q` → `{ nearest: [] }` |
| `lang` | `en` | |
| `limit` | `3` | 1–10 |

```json
{ "query": "watr", "lang": "en", "nearest": ["water", "wafer", "waiter"] }
```

Candidate pool: all Mara headwords; for English, up to 3000 headwords sharing the first letter (falling back to
headwords within ±2 characters of length if fewer than 20 share it). A DB error returns `nearest: []` with `200`.

### `GET /api/word`

Full detail for an **exact** (case-insensitive) headword. One result per matching concept, ordered by part of
speech (noun, verb, adjective, adverb, phrase, interjection, number, particle, other).

| Param | Required | Notes |
|---|---|---|
| `q` | yes | exact headword |
| `lang` | no | `en` (default) or `mrh` |

```json
{
  "query": "water",
  "lang": "en",
  "count": 1,
  "results": [{
    "id": 1234,
    "english_word": "water",
    "mara_word": "ti",
    "part_of_speech": "noun",
    "definition": "…",
    "example_sentence": "…",
    "meanings": [{
      "part_of_speech": "noun",
      "definition": "…",
      "examples": ["…"],
      "synonyms": ["…"],
      "antonyms": [],
      "labels": ["informal"],
      "translations": ["ti", "…"]
    }],
    "pronunciation": { "ipa": "…", "audio_url": "…", "accent": "…" },
    "etymology": { "origin_language": "…", "origin_word": "…", "description": "…" },
    "word_forms": [{ "form": "waters", "form_type": "plural" }],
    "categories": ["Nature"]
  }],
  "related": ["watch", "water-bird"]
}
```

- `pronunciation`, `etymology`, `word_forms`, `categories` are **omitted** when empty. They are best-effort: an error
  loading them is logged and the core response is still returned.
- `pronunciation` is the default (else first) pronunciation; `etymology` is the first row.
- `synonyms` / `antonyms` are stored per entry, so every meaning of an entry shows the same lists.
- `related`: up to 10 other approved headwords sharing the first 3 characters (or the whole query if shorter).
- A word that does not exist returns **`200` with `count: 0, results: []`** (not 404).
- Errors: `400` missing `q` / bad `lang`; `500` database.

### `GET /api/browse`

Alphabetical browsing by headword prefix, **A–Z ignoring letter case** (`gab`, `gabby`, `Gabon`: a word and its capitalised twin are neighbours).
The prefix is matched as plain text, read as one range of the NOCASE headword index, so a page costs a few reads instead of a table scan.

| Param | Default | Notes |
|---|---|---|
| `letter` | `a` | Any prefix (may be multi-character, e.g. Mara `aw`). Case-insensitive |
| `lang` | `en` | |
| `page` | `1` | Page size is fixed at 30 |
| `exclude` | — | Comma-separated prefixes (max 5) to carve out of the bucket, e.g. `letter=a&exclude=aw` for Mara |

```json
{
  "letter": "a", "lang": "mrh", "page": 1, "perPage": 30, "total": 412, "totalPages": 14,
  "words": [{ "word": "abua", "part_of_speech": "noun" }]
}
```

### `GET /api/stats`

```json
{
  "total_entries": 121000,
  "unique_english": 0, "unique_mara": 0, "pos_count": 0,
  "with_definition": 0, "with_example": 0,
  "parts_of_speech": [{ "part_of_speech": "noun", "count": 0 }],
  "last_updated": "2026-02-22T12:00:00.000Z"
}
```

Counts cover approved entries only. `last_updated` is the time of the request, not of the data.

### `GET /api/updates`

Delta feed for clients that keep a local copy (the Android app, the website's offline cache): approved entries
changed since a point in time, oldest first. Implementation: `worker/src/sync.mjs`.

| Param | Required | Default | Notes |
|---|---|---|---|
| `since` | yes\* | — | ISO-8601 instant, **inclusive** (`>=`), so a client can pass the `updated_at` of the last row it saw and never miss rows that share it. Also accepts `YYYY-MM-DD` and SQLite `YYYY-MM-DD HH:MM:SS` (UTC). \*Not needed when `cursor` is given |
| `cursor` | no | — | Opaque `next_cursor` from the previous page; keyset paging on `(updated_at, id)`, stable under concurrent edits. Supersedes `since` and `offset` |
| `limit` | no | `200` | 1–200 |
| `offset` | no | `0` | Legacy paging (used by the website). Prefer `cursor` |
| `include` | no | — | Comma-separated. `meanings` adds `meanings[]` to each row; `categories` adds `categories: [ids]` (names and slugs: [`GET /api/categories`](#get-apicategories)). Unknown values are ignored; the honoured ones are echoed in `include`. Assigning or removing a category moves the entry's change clock, so the app re-syncs it |
| `include_removed` | no | — | `1`: on the **first page** (no `cursor`, `offset=0`) also return `removed` |

```json
{
  "since": "2026-07-01T00:00:00.000Z",
  "count": 1,
  "results": [
    { "id": 2, "english_word": "water", "mara_word": "ti", "part_of_speech": "noun",
      "definition": "A clear liquid.", "example_sentence": "Ti a dei.",
      "updated_at": "2026-07-11T15:14:33.594Z",
      "meanings": [ { "id": 3, "part_of_speech": "noun", "definition": "A clear liquid.",
                      "examples": ["Ti a dei."], "synonyms": ["liquid"], "antonyms": [], "translations": ["ti"] } ] }
  ],
  "hasMore": false,
  "next_cursor": "WyIyMDI2LTA3LTExVDE1OjE0OjMzLjU5NFoiLDJd",
  "data_updated_at": "2026-08-01T00:00:00.000Z",
  "include": ["meanings"],
  "removed": [3, 5]
}
```

- **Compatibility:** without `cursor`/`include`/`include_removed` the row shape and the original keys
  (`since`, `count`, `results`, `hasMore`) are unchanged; `next_cursor` and `data_updated_at` are added. The
  website (`dictionary/script.js`) keeps working unmodified.
- **Ordering:** `updated_at ASC, id ASC` (deterministic, ties broken by concept id).
- **`hasMore`** is exact (the server fetches `limit + 1` rows).
- **`next_cursor`** points at the last row returned (`null` when the page is empty). Pass it back as `cursor`.
- **`data_updated_at`** is the newest change to anything that is or ever was public — including un-publishing or
  archiving. Compare it with the value from `/api/version` to decide whether to sync at all.
- **`meanings[]`** carries the `meanings.id`, so the client can address individual senses.
  `synonyms`/`antonyms` are entry-level and repeat on each sense (same as `/api/word`).
- **`removed`** lists concept ids that were public and no longer are (unpublished or archived) with a change at or
  after `since`. Concepts that were never public are never listed. If more than 5000 would be returned, or the
  database was rebuilt after `since`, the response is `410 { "code": "resync_required" }` and the client must
  download a fresh snapshot.
- **What bumps `updated_at`:** every write path — entry create/edit, publish / unpublish / archive / restore,
  revision approval, and any insert/update/delete of a meaning, example, relationship, pronunciation, etymology,
  word form, media item, category assignment or label assignment (database triggers, migration 014).
- Errors: `400` with `code` `missing_since` | `invalid_since` | `invalid_cursor` (and `fields`), `410 resync_required`.

### `GET /api/version`

Cheap probe: has anything public changed since my last sync?

```json
{ "api_version": 1, "data_updated_at": "2026-08-01T00:00:00.000Z", "approved_entries": 10 }
```

`Cache-Control: public, max-age=60`. `api_version` is `1` for the whole `/api/*` surface documented here.

### `GET /api/categories`

Topics for the app. Implementation: `worker/src/content.mjs`. **A bare array** (as specified), ordered by name:

```json
[ { "id": 2, "name": "Greetings", "slug": "greetings", "count": 1 },
  { "id": 1, "name": "Nature",    "slug": "nature",    "count": 2 } ]
```

| Param | Default | Notes |
|---|---|---|
| `lang` | `en` | `en`: count approved concepts in the category. `mrh`: count only those that already have a Mara word. Any other value: `400 validation_failed` (`fields.lang`). Category **names exist in English only** |

- **Only approved entries are counted**; a category with no approved entry is left out (so an empty topic never shows in the app).
- `slug` is lower-case and URL friendly, **keeps Unicode letters** (Mara accents are never stripped), and is stable: it is computed
  from all categories, not only the listed ones, so it does not change when another category gains or loses words. If two names
  collide (`Food & Drink`, `Food-Drink`) the later id gets its id appended (`food-drink-5`); a name with no letters becomes `category-<id>`.
- `ETag` + `If-None-Match` → `304`; `Cache-Control: public, max-age=300`.

### `GET /api/categories/{id}/words`

The approved words of one category, alphabetical (case-insensitive headword, then concept id).

```json
{ "category": { "id": 1, "name": "Nature", "slug": "nature", "count": 2 }, "count": 1,
  "results": [ { "id": 8, "english_word": "liquid", "mara_word": "tia", "part_of_speech": "noun",
                 "definition": "A substance that flows.", "example_sentence": null, "updated_at": "2026-11-10T08:00:00.000Z" } ],
  "hasMore": true, "next_cursor": "WyJsaXF1aWQiLDhd" }
```

| Param | Default | Notes |
|---|---|---|
| `limit` | `50` | 1–200 |
| `cursor` | — | the previous `next_cursor` (keyset paging, exact `hasMore`); a bad value is `400 invalid_cursor` |
| `include` | — | `meanings` and/or `categories`, exactly as in `/api/updates` |

Rows have **the `/api/updates` row shape**. `category.count` is the number of approved entries in the whole category. An existing
category with no approved word is `200` with an empty `results`; an unknown or non-numeric id is `404 not_found`.
`Cache-Control: public, max-age=60`.

### `GET /api/word-of-the-day`

One approved entry in the `/api/updates` row shape **plus `meanings[]`** (with ids) and the UTC `date`:

```json
{ "date": "2026-11-13", "id": 1, "english_word": "hello", "mara_word": "samaw", "part_of_speech": "interjection",
  "definition": "A common greeting.", "example_sentence": "Samaw!", "updated_at": "2026-11-13T07:58:50.467Z",
  "meanings": [ { "id": 1, "part_of_speech": "interjection", "definition": "A common greeting.",
                  "examples": ["Samaw!"], "synonyms": [], "antonyms": [], "translations": ["samaw"] } ] }
```

| Param | Default | Notes |
|---|---|---|
| `date` | today (UTC) | `YYYY-MM-DD`, **the UTC date**. Today and **one day either side** are accepted (clients in other time zones). Malformed or impossible (`2026-02-30`): `400 invalid_date`; further away: `400 date_out_of_range`. Both carry `fields.date` |

- **The same for every client and stable per date.** The first request for a date picks the word and stores it
  (`word_of_the_day`, migration 017); every later request returns that row. (If that word has been un-published meanwhile, the
  date gets an approved replacement, which is then stable again.)
- **Never repeats within 365 days:** the pick skips the words shown on the nearest other dates within 365 days (at most
  `min(365, approved − 1)` of them), so a dictionary with fewer than 365 words cycles through every word before repeating.
- **Prefers a definition and an example:** entries whose first sense has both come first, then those with a definition, then
  any. Among equals the order is a hash of (date, concept id), so simultaneous first requests agree.
- **Never an offensive or distressing word.** The best 60 candidates (in the order above) are screened and the first acceptable
  one is stored, so the choice is still the same for every concurrent request. A word is kept out when a sense carries a usage
  label such as `offensive`, `derogatory` or `vulgar`, or when its headword, or the definition, usage note or example of any sense,
  contains a listed word: profanity, slurs, sexual terms, and the most distressing subjects (killing, torture, abuse, suicide,
  terror, hatred), as whole words only (`class` is never mistaken for `ass`). A word stored for a date before it was found unsuitable
  (a label added later) is replaced once, then stays. The rules and lists are in `worker/src/wotd-safety.mjs`. The words are English:
  a vulgar Mara word is kept out by giving its English entry one of those labels in the dashboard.
- `404 no_entries` when nothing is approved, or nothing approved is suitable; `503 migration_required` before migration 017.
  `ETag` + `If-None-Match` → `304`; `Cache-Control: public, max-age=3600`.

### `GET /api/recent`

The most recently published or updated approved entries, newest change first (`updated_at DESC`, then id).

```json
{ "count": 3, "results": [ { "id": 1, "english_word": "hello", "…": "…", "updated_at": "2026-11-13T07:58:50.467Z" } ] }
```

`limit` 1–50 (default 20); `include=meanings,categories` as in `/api/updates`. Rows have the `/api/updates` row shape. Editing a
word, assigning it a category, or changing its meanings moves it to the top (the change clock, [§4 `/api/updates`](#get-apiupdates)).
`ETag` + `If-None-Match` → `304`; `Cache-Control: public, max-age=60`.

### `GET /api/credits`

The names shown on the **About** screens of the Android app and the website: people and organisations that are *credited* for the work,
*contributors*, and *partners*. They are edited in the Developer Dashboard ([6.11](#611-credits-contributors-and-partners)); this endpoint
lets the apps load them in the background instead of having them written into the code.

```json
{
  "updated_at": "2026-11-19T10:41:02.119Z",
  "credits": [
    { "id": 1, "name": "Laitei", "role": "Developer",
      "links": [{ "label": "Website", "url": "https://developer.example.invalid" }], "image_url": null }
  ],
  "contributors": [],
  "partners": [
    { "id": 2, "name": "Mara Language Preservation (MLP)", "role": null,
      "links": [{ "label": "project.example.invalid", "url": "https://project.example.invalid" }],
      "image_url": "https://api.example.invalid/api/credits/images/2?v=3" }
  ]
}
```

- Only **visible** entries, each group in the order set in the dashboard. A group can be empty; show a section only when it has entries.
- `updated_at` is the time of the last change of any entry (including a deletion). `ETag` / `If-None-Match` → `304` make a refresh cost almost nothing.
- `role` and every `links[]` are optional (`null` / `[]`). Links are always `https://`. **All text is plain text**: draw it as text, never as markup.
- `image_url` is the logo or profile picture (png, jpeg or webp, at most 1 MB) or `null`. The address carries a version (`?v=`), so a new picture
  has a new address and a cached one never goes stale; cache pictures by that address.
- `503 migration_required` until [migration 020](#10-database-migrations) has been applied.

### `GET /api/credits/images/{id}`

The picture of one entry (the `image_url` above): the bytes with their `Content-Type`. `404` for an entry without a picture, a hidden entry or an unknown
id. `Cache-Control: public, max-age=31536000, immutable` when `v` is the picture's current version.

### `GET /api/changelog`

Counts for a quiet "17 new words" notification.

```json
{ "added": 2, "updated": 1, "removed": 1, "examples": ["liquid", "waterfall"] }
```

| Param | Required | Notes |
|---|---|---|
| `since` | yes | ISO-8601 instant, **inclusive** like `/api/updates`; `400 missing_since` / `invalid_since` |

- `added`: approved entries first published at or after `since`. `updated`: approved entries changed since then that were
  published before it. `removed`: distinct words that were **un-published or archived** at or after `since` and are not public now. This is read from the audit trail (every un-publish/archive is logged with its time), not from `updated_at`, so housekeeping edits to words that are not public are never counted as removals.
- `examples`: up to **5 added** English words, newest first (empty when nothing was added).
- `Cache-Control: public, max-age=60`.

### `GET /api/snapshot`

The complete **approved** dictionary as one gzip JSON file, so the app can bootstrap in a single download (and the
maintainers can rebuild the bundled database without scraping). A background job builds it; this endpoint describes the
latest published file.

```json
{ "version": 3, "data_updated_at": "2026-11-13T05:37:04.182Z", "entries": 1250, "bytes": 184233,
  "sha256": "0000000000000000000000000000000000000000000000000000000000000000",
  "url": "https://api.example.invalid/api/snapshot/snapshot-v3.json.gz" }
```

| Field | Meaning |
|---|---|
| `version` | Rises by one each time a new snapshot is published. **A new version is built only when the data changed.** |
| `data_updated_at` | The change clock **when the build started**. Continue with `GET /api/updates?since=<this value>`: anything edited while the build ran is simply sent again (upserts by `id`), never missed. |
| `entries`, `bytes` | Entry count and size of the `.gz` file. |
| `sha256` | SHA-256 of the `.gz` file exactly as served. **Verify it after downloading.** |
| `url` | Absolute URL of the file. |

- `ETag` + `If-None-Match` → `304` ([§2.8](#28-response-headers-for-client-developers)); `Cache-Control: public, max-age=300`.
- `404 snapshot_not_ready`: none has been built yet (the app should fall back to `/api/updates?since=1970-01-01T00:00:00Z`).
- `503 snapshot_unavailable`: the R2 bucket is not bound on this server; `503 migration_required`: migration 016 is missing.
- The latest version **and the 3 previous ones** are kept. Older ones are deleted and answer `410 snapshot_pruned`.

### `GET /api/snapshot/snapshot-v{N}.json.gz`

The file named by `url`. `Content-Type: application/gzip` (it is **not** sent with `Content-Encoding`, so clients receive
the raw `.gz` and can verify its `sha256`), `Cache-Control: public, max-age=31536000, immutable`, `ETag` = `"<sha256>"`,
`Accept-Ranges: bytes`.

- `If-None-Match` → `304` without touching storage. `HEAD` works.
- `Range: bytes=a-b` (one range, also `a-` and `-n`) → `206` with `Content-Range`, so an interrupted download resumes;
  an unsatisfiable range → `416`.
- Only published versions are reachable (no temporary build parts, no path tricks): everything else is `404`.
- The file is several gzip members written one per build step and concatenated. Every gzip reader (Java's
  `GZIPInputStream`, `gunzip`, Python, Node `zlib`) reads that as one ordinary stream.

**Decompressed content** (UTF-8, Unicode NFC; schema `SnapshotFile` in `openapi.json`, checked by the tests):

```json
{ "version": 3, "data_updated_at": "2026-11-13T05:37:04.182Z",
  "entries": [
    { "id": 2, "english_word": "water", "mara_word": "ti", "part_of_speech": "noun",
      "pronunciation": { "ipa": "/ˈwɔːtə/", "audio_url": "https://…/water.ogg", "accent": "UK" },
      "alternative_spellings": [],
      "etymology": { "origin_language": "Old English", "origin_word": "wæter", "description": "…" },
      "grammar": null, "notes": null,
      "updated_at": "2026-07-11T15:14:33.594Z",
      "meanings": [ { "id": 3, "part_of_speech": "noun", "definition": "A clear liquid.",
                      "examples": ["Ti a dei."], "synonyms": ["liquid"], "antonyms": ["hello"], "translations": ["ti"] } ],
      "categories": [1] } ] }
```

- One entry per approved concept, ordered by `id` (the concept id: the same `id` `/api/updates` and `/api/word` use).
  Pending, archived and un-published entries never appear. `mara_word` is `""` when there is no Mara word yet.
- `meanings[]` is the same shape as `GET /api/updates?include=meanings`, so one parser serves both.
- `categories` is the list of category ids the entry belongs to (empty if none); names, slugs and counts come from `GET /api/categories`.
- `part_of_speech`, `grammar` (the first sense's grammar note) and `notes` (its usage note) come from the first sense.
  `pronunciation` is the default pronunciation (with its audio URL) or `null`; `etymology` the first one or `null`.
- `alternative_spellings` is **reserved and always empty**: no source column exists yet.
- **Layout versions:** the file layout is tracked as `snapshots.format` (1 = before `categories`, 2 = with `categories`, 3 = every meaning carries `translations`). When the Worker ships a newer layout the job **rebuilds once** even though the data did not change.
- **Reproducible:** entries are ordered by id and keys are in a fixed order, so the same data always decompresses to the
  same bytes, however the build was chunked; the same data and settings also give the same `.gz` and `sha256`.

### `GET /api/sitemap-words`

Bulk headword listing used by the sitemap Pages Functions.

| Param | Default | Notes |
|---|---|---|
| `lang` | `en` | |
| `offset` | `0` | |
| `limit` | `45000` | 1–45000 |

```json
{ "lang": "en", "offset": 0, "limit": 45000, "total": 100000,
  "words": [{ "word": "a", "lastmod": "2026-01-01T00:00:00.000Z" }] }
```

One row per distinct lower-cased headword; `lastmod` is the latest `updated_at` (else `created_at`).

### `GET /api/health`

```json
{ "status": "ok", "timestamp": "2026-02-22T12:00:00.000Z" }
```

`GET /api/health?deep=1` also runs `SELECT 1` against the database (`Cache-Control: no-store`):

```json
{ "status": "ok", "timestamp": "2026-11-13T09:00:00.000Z", "database": "ok" }
```

If the database does not answer: `503 { "status": "error", "database": "error", "error": "Database unavailable", "code": "database_unavailable", "timestamp": "…" }` (the internal error text is only in the server log, found via `X-Request-Id`). Use the shallow form for liveness and `deep=1` for monitoring.

### `GET /api/openapi.json`

A complete **OpenAPI 3.1** description of every public endpoint (staff-only `/api/auth/*` and `/api/admin/*` are not listed), served with `ETag` and `Cache-Control: public, max-age=300`. Generate client code or Postman collections from it. The document lives in `worker/src/openapi.mjs` and **is checked against the code by `npm test`**: every public route found in the source must be documented, and every operation is called with its documented example and its real status and body must match the schema (a response field the document does not mention fails the test).

### `GET /api/public-config`

```json
{ "turnstile_site_key": "0x4AAAA…", "help_translate": false }
```

`turnstile_site_key` is an empty string if `TURNSTILE_SITE_KEY` is unset. `help_translate` says whether the Help translate
endpoints are switched on (variable `HELP_TRANSLATE_ENABLED`); the app shows its Help translate screen only when it is `true`.

### `GET /`

Returns a small HTML page listing a few endpoints.

### `POST /api/suggestions`

Submit a community improvement suggestion. Protected by Turnstile and rate limiting (5/hour/IP).

| Field | Type | Required | Limits |
|---|---|---|---|
| `source_word` | string | yes | ≤ 120 chars |
| `source_lang` | `en`\|`mrh` | yes | |
| `suggested_definition` | string | yes | ≤ 5000 chars |
| `turnstile_token` | string | yes | |
| `english_word` | string | no | |
| `mara_word` | string | no | |
| `suggested_example` | string | no | |
| `notes` | string | no | |
| `submitter_name` | string | no | |
| `submitter_email` | string | no | must match `\S+@\S+\.\S+` |

`201 { "success": true, "id": 42, "message": "Suggestion submitted successfully" }`

Errors: `400` (missing/invalid/too long, missing or failed Turnstile), `429` (with `Retry-After`), `500` (also when `TURNSTILE_SECRET` is unset). The Android app uses [`POST /api/app/suggestions`](#post-apiappsuggestions) instead (no Turnstile).

### `POST /api/feedback`

Public feedback form (replaces the old contact page). Turnstile + 5/hour/IP.

| Field | Type | Required | Limits |
|---|---|---|---|
| `subject` | string | yes | ≤ 200 chars |
| `message` | string | yes | ≤ 5000 chars |
| `turnstile_token` | string | yes | |
| `email` | string | no | required if `reply_requested` is true |
| `reply_requested` | boolean | no | |
| `app_version` | string | no | |

The server also records `country` (from `request.cf`), `ip_address`, and the parsed `os` / `browser` / `device_type`
plus the raw `user_agent`. If `email` is given, a "feedback received" confirmation email is sent (best-effort).

`201 { "success": true, "id": 7, "message": "Feedback submitted successfully" }`

The Android app uses [`POST /api/app/feedback`](#post-apiappfeedback) instead: no Turnstile, and it stores no IP address.

### App endpoints (`/api/app/*`)

Used by the Android app. **No account, no Turnstile.** Abuse is limited per IP **and** per install. Implementation:
`worker/src/app.mjs` (handlers), `worker/src/validate.mjs` (input rules). Migration `015_app_feedback.sql` is required;
until it is applied these endpoints answer `503 { "code": "migration_required" }` and nothing else changes.

**Principles these endpoints keep**

- Nothing submitted here is ever published. It lands in the same moderation inboxes as the website's submissions, and
  only an approved reviewer can publish dictionary content.
- Privacy by default: no accounts, no IP address stored with the submission, no country, no user agent, no automatic
  email. Rate-limit counters hold keyed hashes only, purged after 48 h ([§2.7](#27-rate-limits)).
- Mara text is stored as Unicode **NFC** and is never stripped or folded (a decomposed `a` + U+0302 becomes `â`; `ô` and
  `â` survive exactly).
- Types are strict (a number is not a string), every text field has a length cap, and control characters,
  bidirectional-override characters and lone surrogates are rejected (a newline/tab is accepted only in multi-line
  fields: `message`, `suggested_definition`, `suggested_example`, `notes`).

#### The install token: `X-Install-Id`

A random value the app generates **once per installation** and keeps (for example a UUID, or 128 random bits as
base64url): **22–64 characters of `A–Z a–z 0–9 - _`**. It is not an account and is not tied to a person or device.

- Required on the three endpoints below and **only** on them: never send it to `/api/updates` or any other read endpoint.
- The raw token is never stored. The server keeps its **SHA-256** (`suggestions.install_hash`) so that only the
  submitting install can read a suggestion back, and a keyed HMAC of it in the rate-limit counters.
- `GET /api/app/suggestions/{id}` is the one read that takes it, because it returns private data.
- Missing header: `400` `missing_install_id`; malformed: `400` `invalid_install_id` (`fields: { "X-Install-Id": … }`).

#### Errors common to the three endpoints

| Status | `code` | When |
|---|---|---|
| `400` | `missing_install_id`, `invalid_install_id` | bad `X-Install-Id` |
| `400` | `invalid_json` | body is not a JSON object |
| `400` | `validation_failed` | any invalid field; `fields` lists **every** bad field: `{ "subject": "is required", … }` |
| `413` | `payload_too_large` | body over 20,000 characters |
| `404` | `not_found` | (status read only) see below |
| `405` | `method_not_allowed` | wrong method; the `Allow` header names the right one |
| `429` | `rate_limited` | over a limit; `Retry-After` + `RateLimit-*` headers |
| `503` | `migration_required` | migration 015 not applied yet |

#### `POST /api/app/feedback`

| Field | Type | Required | Rules |
|---|---|---|---|
| `subject` | string | yes | ≤ 200 chars, single line |
| `message` | string | yes | ≤ 5000 chars, newlines allowed |
| `app_version` | string | yes | ≤ 32 chars: letters, digits, `. _ + -` |
| `email` | string | no | ≤ 254 chars, `\S+@\S+\.\S+`; **required when `reply_requested` is true** |
| `reply_requested` | boolean | no | `true`/`false` only |
| `os_version` | string | no | ≤ 32 chars: letters, digits, space, `. _ + -` (stored in the inbox's `os` column) |

`201 { "success": true, "id": 12 }`. The item appears in the admin Feedback Inbox (`feedback.source = 'app'`) with
`ip_address`, `country` and `user_agent` empty. **No confirmation email is sent** (an unverified address could otherwise
be used to spam someone); an admin reply still works through the normal inbox.

Limits: **10 / hour / IP** and **5 / day / install**.

#### `POST /api/app/suggestions`

| Field | Type | Required | Rules |
|---|---|---|---|
| `source_word` | string | yes | ≤ 120 chars, single line |
| `source_lang` | `en` \| `mrh` | yes | |
| `suggested_definition` | string | yes | ≤ 5000 chars |
| `english_word`, `mara_word` | string | no | ≤ 120 chars each |
| `suggested_example` | string | no | ≤ 1000 chars |
| `notes` | string | no | ≤ 2000 chars |
| `submitter_name` | string | no | ≤ 80 chars; **only accepted together with `credit_opt_in: true`** |
| `credit_opt_in` | boolean | no | `true` = the submitter agrees to be credited by name (stored as `suggestions.credit_opt_in`) |
| `submitter_email` | string | no | ≤ 254 chars |

`201 { "success": true, "id": 42, "status": "new" }`. Stored with `source = 'app'`; it appears in the admin Suggestions
list like any other. Limits: **30 / hour / IP** and **20 / day / install**.

#### `GET /api/app/suggestions/{id}`

Header `X-Install-Id` (the same token that submitted it).

```json
{ "id": 42, "status": "approved", "reviewed_at": "2026-11-13T09:30:00.000Z", "public_note": "Thank you! We added this word." }
```

| Field | Meaning |
|---|---|
| `status` | `new` (just received) · `pending` (a reviewer is looking at it) · `approved` · `rejected` |
| `reviewed_at` | ISO-8601 instant the status last became `approved` or `rejected`; `null` otherwise |
| `public_note` | optional short note (≤ 280 chars) written by a reviewer for the submitter; `null` if none |

- **`approved` records the reviewers' decision only.** The word itself still goes through the normal edit-and-publish
  workflow; approving a suggestion publishes nothing and does not move `/api/updates` or `/api/version`.
- **Only the submitting install can read it.** An unknown id, somebody else's suggestion, and a suggestion made on the
  website (which has no install) all return the **same** `404 { "code": "not_found" }`, so ids cannot be probed.
- `Cache-Control: no-store`. Limit: **300 / hour / IP**. A non-numeric id is a plain `404`.
- Reviewers set `public_note` (and the status) with `PATCH /api/admin/suggestions/:id` ([§6.7](#67-suggestions-inbox-for-post-apisuggestions)).

---

## 5. Auth endpoints

All `POST`, JSON bodies, CORS limited to the dashboard origin. Emails are trimmed and lower-cased.

### `POST /api/auth/request-otp` — registration step 1

| Field | Required | Notes |
|---|---|---|
| `name` | yes | stored as the user's display name |
| `email` | yes | |
| `turnstile_token` | yes | |

Verifies Turnstile, applies the IP and per-email rate limits, rejects an email that already has an account
(`409`), deletes any prior unused code for that email, stores the **SHA-256 of a 7-character code**
(`A–Z0–9`), and emails the code. The code is valid for **10 minutes**.

`200 { "success": true, "message": "Verification code sent. Please check your email." }`

Errors: `400` (validation, Turnstile failed), `409`, `429`, `503` (Turnstile not configured).

### `POST /api/auth/verify-otp` — step 2

| Field | Notes |
|---|---|
| `email` | |
| `otp` | case-insensitive |

`200 { "success": true }`. Idempotent once verified.
Errors: `400` (no code found, expired, wrong code — the message includes remaining attempts), `429` (≥ 5 wrong attempts; request a new code).

### `POST /api/auth/register` — step 3

| Field | Required | Rules |
|---|---|---|
| `email` | yes | must have a verified, unconsumed, unexpired OTP |
| `username` | yes | 3–30 chars of `[A-Za-z0-9_.-]` |
| `password` | yes | ≥ 10 chars |
| `confirm_password` | yes | must equal `password` |

Creates the account as **`role: viewer`, `status: pending`**, consumes the OTP, and notifies other admins/managers.

`201 { "success": true, "message": "Registration submitted. An administrator will review your request." }`

Errors: `400` (validation, "Please verify your email first.", verification expired), `409` (email or username taken).

> The 10-minute window is measured from when the code was **requested**, not when it was verified.

### `POST /api/auth/login`

| Field | Required |
|---|---|
| `email` | yes |
| `password` | yes |

`200 { "success": true, "role": "editor" }` plus `Set-Cookie: admin_session=…` ([§3.1](#31-session-cookie)).

Errors: `400` missing fields · `401 "Invalid email or password"` (same message for unknown user and wrong password) ·
`403 { "error": "…", "account_status": "pending" | "rejected" | "banned" }` (only after the password is verified) · `429`.

### `POST /api/auth/logout`

Deletes the session server-side (if present) and clears the cookie. Always `200 { "success": true }`.

### `POST /api/auth/set-password`

Consumes a one-time token (from an invite, an admin-generated link, or forgot-password) — valid 24 h, single use.

| Field | Rules |
|---|---|
| `token` | required |
| `password` | ≥ 10 chars |

`200 { "success": true, "message": "Password set. You can now log in." }`
Errors: `400` ("Invalid or expired link", "This link has already been used", "This link has expired", short password).

### `POST /api/auth/forgot-password`

| Field | Notes |
|---|---|
| `email` | |

Always returns the same generic `200` (`"If that email is registered, a password reset link has been sent."`)
whether or not the account exists, and even on internal errors, to prevent account enumeration. A reset email is
sent only for **approved** accounts. The link is `<dashboard_url>/?set-password=<token>`.
Errors: `400` invalid email, `429`.

---

### Help translate (`/api/app/translate/*`, F3)

App users are shown English words nobody has translated yet and type the Mara word. Design and reasoning:
[`docs/F3-help-translate-design.md`](docs/F3-help-translate-design.md). Implementation: `worker/src/translate.mjs`,
`worker/src/translate-rules.mjs`; migration `021_help_translate.sql`.

- **Off until switched on.** Until the variable `HELP_TRANSLATE_ENABLED` is `1` (or `true`) both endpoints answer
  `503 feature_disabled`; before migration 021, `503 migration_required`.
- **Nothing is published.** When two different installs give the same first word, the proposal waits for an editor
  ([6.12](#612-help-translate-review)), who accepts it as a *pending* Mara entry, corrects it or rejects it. Publishing is the
  usual separate step (`POST /api/admin/entries/:id/approve`).
- **Blind.** The answer is always `202 {"status":"received"}`, whether or not it agreed with anyone, so nobody can learn what
  others typed; the app never sees other people's answers.
- **Privacy** as on the other app endpoints: the install token is stored only as its SHA-256, the IP only as the rate limiter's
  daily-salted keyed hash, which is emptied after two days.
- **Limits:** answers and skips 300/day/IP and 50/day/install; asking for words 600/day/IP and 100/day/install.

**`GET /api/app/translate/tasks?count=1..10`** (default 5) →
`{ "tasks": [{ "task", "headword", "part_of_speech", "definition", "example" }] }`. `task` is a token signed for this word
and **this install**, valid 24 hours. Words that already have one answer come first; a word this install answered or skipped,
a word on the Word-of-the-Day exclusion lists (it is put on hold for the editors), and a word five people skipped are never
offered. An empty list carries `reason`: `none_left`, or `review_backlog` while more than `TRANSLATE_MAX_BACKLOG` (default 500)
agreed proposals wait for review.

**`POST /api/app/translate/answers`** `{ "task", "action": "answer" | "skip", "text", "consent_version": "v1" }` →
`202 { "status": "received" }`.

- `text` (answers only): Mara letters `a aw â b ch d e f h i k l m n ng o ô p r s t u v y z`, space, hyphen, apostrophe, brackets `( )`; commas
  separate up to 5 alternatives and only the **first** word counts for agreement; at most 120 characters; NFC. Other letters are a
  `400` whose `details.invalid_characters` lists them. The special letters are `â`, `aw`, `ch` and `ng` (confirmed by a native
  speaker, 2026-11-25): there is no `âw`, so a word written with it is refused and its `w` is listed. The alphabet is one constant
  in `translate-rules.mjs`.
- `consent_version` (answers only) must be the version of the consent text the app showed (`v1`); a missing or older one is a
  `400`. Skips need neither text nor consent.
- `404 unknown_task`: the token is forged, expired or another install's. `409 already_answered`: one answer per install per word.
- A word that left the queue since its task was issued (accepted, held) is answered `202` and nothing is stored.

## 6. Admin endpoints

All require the `admin_session` cookie of an **approved** account ([§3.2](#32-per-request-checks-apiadmin)).
"Any" in the *Permission* column means *any approved account* (no `can()` check in the handler).

### 6.1 Summary

| Method | Path | Permission |
|---|---|---|
| `GET` | `/api/admin/me` | any |
| `GET` | `/api/admin/directory` | any |
| `PUT` | `/api/admin/profile` | any (own profile) |
| `GET` | `/api/admin/users/:id/profile` | any |
| `POST` / `DELETE` | `/api/admin/users/:id/follow` | any |
| `GET` | `/api/admin/audit-logs` | `audit.read` |
| `GET` / `POST` | `/api/admin/users` | `users.manage` |
| `PUT` / `DELETE` | `/api/admin/users/:id` | `users.manage` |
| `POST` | `/api/admin/users/:id/approve` · `reject` · `ban` · `unban` · `password-link` | `users.manage` |
| `PUT` | `/api/admin/users/:id/role` | `users.manage` |
| `GET` | `/api/admin/stats` | any |
| `GET` | `/api/admin/entries` | any |
| `POST` | `/api/admin/entries` | `entries.create` |
| `PUT` | `/api/admin/entries/:id` | `entries.edit` **or** `entries.propose` |
| `DELETE` | `/api/admin/entries/:id` | always `403` (hard deletes blocked) |
| `POST` | `/api/admin/entries/:id/approve` · `unpublish` | `entries.publish` |
| `POST` | `/api/admin/entries/:id/archive` · `restore` | `entries.archive` |
| `GET` | `/api/admin/entries/:id/meanings` | any |
| `GET` | `/api/admin/revisions` · `/:id` | any |
| `POST` | `/api/admin/revisions/:id/approve` · `reject` | `revisions.review` |
| `GET` | `/api/admin/suggestions` | any |
| `PATCH` / `DELETE` | `/api/admin/suggestions/:id` | `suggestions.manage` |
| `GET` `PATCH` `DELETE` | `/api/admin/feedback`, `/feedback/:id` | `feedback.manage` |
| `POST` | `/api/admin/feedback/:id/reply` | `feedback.manage` |
| `GET` | `/api/admin/languages` | any |
| `GET` | `/api/admin/entries/:id/{pronunciations,etymologies,word-forms,media}` | any |
| `POST` | `/api/admin/entries/:id/{pronunciations,etymologies,word-forms,media}` | `enrichment.manage` |
| `PUT` / `DELETE` | `/api/admin/{pronunciations,etymologies,word-forms,media}/:id` | `enrichment.manage` |
| `GET` | `/api/admin/categories` · `/labels` | any |
| `POST` / `DELETE` | `/api/admin/categories` · `/labels` (`DELETE …/:id`) | `taxonomy.manage` |
| `GET` | `/api/admin/entries/:id/categories` · `/api/admin/meanings/:id/labels` | any |
| `POST` | `/api/admin/entries/:id/categories` · `/api/admin/meanings/:id/labels` | `enrichment.manage` |
| `DELETE` | `/api/admin/entries/:id/categories/:categoryId` · `/api/admin/meanings/:id/labels/:labelId` | `enrichment.manage` |
| `GET` / `POST` | `/api/admin/credits` ([6.11](#611-credits-contributors-and-partners)) | `credits.manage` |
| `PUT` / `DELETE` | `/api/admin/credits/:id` · `/api/admin/credits/:id/image` | `credits.manage` |
| `POST` | `/api/admin/credits/reorder` | `credits.manage` |
| `GET` | `/api/admin/translate/stats` · `/queue` · `/concepts/:id` ([6.12](#612-help-translate-review)) | `translate.review` |
| `POST` | `/api/admin/translate/proposals/:id/accept` · `/reject` | `translate.review` |
| `POST` / `DELETE` | `/api/admin/translate/concepts/:id/hold` | `translate.review` |
| `POST` | `/api/admin/translate/seed` | `translate.manage` |

Every mutation writes an [audit log](#get-apiadminaudit-logs) row.

### 6.2 Current user, directory, profiles

#### `GET /api/admin/me`

```json
{ "id": 3, "email": "a@b.example.test", "role": "editor",
  "username": "ada", "display_name": "Ada", "avatar_url": "/avatars/avatar-2.svg" }
```

#### `GET /api/admin/directory`

Roster of approved admins (for the Contributors / Developers views):
`{ "results": [{ "id", "username", "display_name", "avatar_url", "role" }] }`.

#### `PUT /api/admin/profile`

Edit **your own** profile. Per field: omit the key to leave it unchanged; send `null` (or an empty string) to clear it.

| Field | Rules |
|---|---|
| `username` | 3–30 chars of `[A-Za-z0-9_.-]`; unique (`409 "Username already taken"`) |
| `display_name` | free text |
| `avatar_url` | must be one of `/avatars/avatar-1.svg` … `/avatars/avatar-7.svg` |
| `bio` | free text |

`200 { "success": true, "profile": { id, email, role, username, display_name, avatar_url, bio } }`

#### `GET /api/admin/users/:id/profile`

Profile, contribution stats (derived from the audit log), badges and follow state.

```json
{
  "id": 3, "email": "…", "role": "editor", "status": "approved", "created_at": "…",
  "username": "ada", "display_name": "Ada", "avatar_url": "…", "bio": "…",
  "stats": {
    "total_actions": 0, "entries_created": 0, "entries_updated": 0, "entries_archived": 0,
    "revisions_approved": 0, "revisions_rejected": 0, "suggestions_handled": 0,
    "feedback_replies_sent": 0
  },
  "badges": [{ "key": "first_entry", "name": "First Entry", "icon": "🌱",
               "category": "Entries", "description": "…", "earned_at": "…" }],
  "followers_count": 0, "following_count": 0, "is_following": false, "is_self": false
}
```

- `email` is included only for the profile owner or a caller with `users.manage`.
- Viewing a profile **awards** any newly eligible badges (idempotent) and returns all earned badges.
- Badge keys: `first_entry` (1 entry created), `contributor` (10), `prolific_editor` (50), `dictionary_champion` (200),
  `first_approval` (1 revision approved), `trusted_reviewer` (10), `suggestion_handler` (25 suggestions handled),
  `helpful_hand` (5 feedback replies), `community_voice` (25), `three_months_in` (90 days approved),
  `one_year_strong` (365 days).
- `404 "Admin not found"`.

#### `POST /api/admin/users/:id/follow` · `DELETE /api/admin/users/:id/follow`

`200 { "success": true, "following": true | false }`. Following yourself → `400`; following an unknown user → `404`.
`DELETE` is idempotent.

### 6.3 Audit log

#### `GET /api/admin/audit-logs`

Permission: `audit.read`. Params: `page`, `per_page` (≤ 100). Newest first.

```json
{ "page": 1, "perPage": 50, "total": 10, "totalPages": 1,
  "results": [{ "id": 1, "action": "approve_entry", "table_name": "concepts", "record_id": 12,
                "performed_by": "a@b.example.test", "old_value": "{…json…}", "new_value": "{…json…}",
                "created_at": "…" }] }
```

`old_value` / `new_value` are JSON **strings** (or `null`).

Action names written by the API: `create_entry`, `update_entry`, `approve_entry`, `unpublish_entry`, `archive_entry`,
`restore_entry`, `create_revision`, `approve_revision`, `reject_revision`, `update_suggestion`, `delete_suggestion`,
`create_user`, `update_user`, `delete_user`, `approve_user`, `reject_user`, `ban_user`, `unban_user`, `update_user_role`,
`generate_password_link`, `update_profile`, `update_feedback_status`, `delete_feedback`, `feedback_reply`,
`create_category`, `delete_category`, `assign_category`, `unassign_category`, `create_label`, `delete_label`,
`assign_label`, `unassign_label`, and `create_/update_/delete_` + `pronunciations` | `etymologies` | `word_forms` | `media`.

### 6.4 User management

Permission: `users.manage` (roles `manager`, `admin`). Only an `admin` may assign the `admin` role (`403`).

#### `GET /api/admin/users`

Optional `status` filter: `pending` | `approved` | `rejected` | `banned` (anything else = all).

```json
{ "results": [{ "id", "email", "role", "status", "created_at",
                "username", "display_name", "avatar_url", "has_password" }] }
```

#### `POST /api/admin/users` — invite

| Field | Required | Notes |
|---|---|---|
| `email` | yes | |
| `role` | yes | one of the valid roles |
| `name` | no | stored as `display_name` |

Creates an **already-approved** account without a password.
`201 { "success": true, "user": { id, email, role, status, created_at }, "password_token": "…" }` — give the token to
the invitee, who redeems it at `POST /api/auth/set-password` (24 h, single use). `409 "Email already exists"`.

#### `PUT /api/admin/users/:id`

Body: `role` and/or `status` (each optional, validated). Sends `role_modified` and/or `banned` notification emails
when those change. `200 { "success": true, "user": {…} }`.

#### `DELETE /api/admin/users/:id`

Body (JSON, on a `DELETE`): `{ "reason": "…" }` — **required** (`400` otherwise). You cannot delete yourself.
Removes the user's sessions, password tokens and follow edges, then the user; emails the deleted person and other
admins (`deleted`). `200 { "success": true, "deleted_id": 9 }`.

#### `POST /api/admin/users/:id/approve`

Body (optional): `{ "role": "editor" }`. Sets `status=approved` (stamping `approved_at` once) and the role. Sends the
`approved` email only when the account was not already approved. `200 { "success": true, "user": {…} }`.

#### `POST /api/admin/users/:id/reject` · `ban` · `unban`

Sets `rejected` / `banned` / `approved`. `reject` and `ban` also **delete the user's sessions**. You cannot change your
own status (`400`). `ban` sends the `banned` email. `200 { "success": true, "user": {…} }`.

#### `PUT /api/admin/users/:id/role`

Body `{ "role": "…" }`. Sends `role_modified` email if the role changed. `200 { "success": true, "user": {…} }`.

#### `POST /api/admin/users/:id/password-link`

Generates a one-time password-set/reset token and **returns it** (no email is sent):
`200 { "success": true, "token": "…" }`. Build the link as `<dashboard>/?set-password=<token>`.

### 6.5 Dictionary entries

An "entry" in the admin API is a **concept**: one English headword + (optionally) one Mara headword + the English
entry's meanings. `:id` is the concept id.

#### Entry object

```json
{
  "id": 1234,
  "english_word": "water", "mara_word": "ti",
  "part_of_speech": "noun", "definition": "…", "example_sentence": "…",
  "status": "approved", "version": 3,
  "approved_by": "a@b.example.test", "approved_at": "…",
  "updated_by": "a@b.example.test", "updated_at": "…", "created_at": "…"
}
```

(Create/update/status endpoints return a fuller row from the same view, including `en_entry_id` and `mrh_entry_id`.)

#### `GET /api/admin/entries`

| Param | Default | Notes |
|---|---|---|
| `page`, `per_page` | 1, 50 | max `per_page` 100 |
| `q` | — | FTS prefix match on headword, in `lang` |
| `lang` | English | `mrh` searches Mara headwords; anything else = English |
| `status` | all | `approved` · `archived` · `pending` (matches `pending`, `new`, `rejected`) · `missing_definition` (no primary definition) |

Sorted by `english_word`. Response: `{ page, perPage, total, totalPages, results: [Entry] }`.

#### `POST /api/admin/entries` — create

Permission: `entries.create`. Creates a concept, an English entry and a Mara entry. **The new entry is created with
`status: "approved"` (published immediately), `version: 1`.**

| Field | Required | Notes |
|---|---|---|
| `english_word` | yes | |
| `mara_word` | yes | |
| `meanings` | no | array of [Meaning input](#meaning-input); if present and non-empty it takes precedence over the flat fields |
| `part_of_speech`, `definition`, `example` / `example_sentence` | no | flat form for a single primary meaning |

`201 { "success": true, "entry": {…} }`

##### Meaning input

Used by `meanings[]` on create/update (and in stored revisions). The array is a **full replace** of the entry's
meanings, examples, labels and synonym/antonym relationships.

| Field | Type | Notes |
|---|---|---|
| `definition` | string | **required** — meanings without one are skipped |
| `part_of_speech` | string | |
| `usage_note`, `grammar_note` | string | |
| `example` | string | stored as the example `sentence` |
| `translated_example` | string | stored as `translated_sentence` |
| `example_source` | string | |
| `labels` | string[] | label names; created if they do not exist |
| `synonyms`, `antonyms` | string[] | **English headwords**; unresolved words are silently skipped. Stored per entry, not per meaning |

Array order becomes `display_order` (counting only stored senses, so the first stored sense is always `0`). Entries
without a `definition` are skipped, and **identical senses (same part of speech + definition) are stored once**.

#### `PUT /api/admin/entries/:id` — update

Permission: `entries.edit` **or** `entries.propose`. Body: `english_word` and `mara_word` (**both required**), plus either
`meanings[]` or the flat fields (same as create), and optionally `submit_as_revision: true`.

Two behaviours:

| Condition | Result |
|---|---|
| Caller has `entries.edit` and `submit_as_revision` is not `true` | Applied directly: headwords updated, `version` incremented, meanings replaced. **Never changes `status`.** → `200 { "success": true, "entry": {…} }`. A blank `mara_word` deletes the Mara entry. |
| Caller lacks `entries.edit` (e.g. translator) **or** sends `submit_as_revision: true` | A `word_revisions` row is created and the entry is untouched → **`202 { "success": true, "revision": true, "revision_id": 5, "message": "Revision created. Awaiting senior reviewer approval." }`** |

`404 "Entry not found"`. (Roles with neither permission, e.g. `reviewer`, get `403`.)

With the **flat fields** (no `meanings[]`) only the primary meaning (`display_order 0`) is rewritten and other senses are
left alone; an empty `definition` **deletes** the primary meaning. With `meanings[]`, everything is replaced.

#### `POST /api/admin/entries/:id/approve` — publish

Permission: `entries.publish`. Sets both language entries to `approved` and stamps `approved_by` / `approved_at`.
`400` if already approved. `200 { "success": true, "entry": {…} }`.

#### `POST /api/admin/entries/:id/unpublish`

Permission: `entries.publish`. `approved` → `pending`. `400 "Entry is not currently approved"` otherwise.

#### `POST /api/admin/entries/:id/archive` — soft delete

Permission: `entries.archive`. Body `{ "reason": "…" }` — **required**. `400` if already archived. The reason is stored in
the audit log. `200 { "success": true, "entry": {…} }`.

#### `POST /api/admin/entries/:id/restore`

Permission: `entries.archive`. `archived` → `approved`. `400 "Entry is not archived"` otherwise.

#### `DELETE /api/admin/entries/:id`

Always `403 { "error": "Hard deletes are not allowed. Use POST /api/admin/entries/:id/archive instead." }`.

#### `GET /api/admin/entries/:id/meanings`

Full meaning data for the editor. Note that several fields are **JSON-encoded strings**, not arrays:

```json
{ "results": [{
  "id": 88, "part_of_speech": "noun", "definition": "…",
  "usage_note": null, "grammar_note": null, "order": 0,
  "examples": "[{\"sentence\":\"…\",\"translated_sentence\":null,\"source\":null}]",
  "synonyms": "[\"…\"]",
  "antonyms": null,
  "labels": "[\"informal\"]"
}] }
```

`examples` is always a string (`"[]"` when empty); `synonyms` / `antonyms` / `labels` are `null` when empty. Synonyms
and antonyms are entry-level, so they repeat on every meaning. Returns `{ "results": [] }` if the concept has no English entry.

#### `GET /api/admin/stats`

```json
{ "total_entries": 0, "unique_english": 0, "unique_mara": 0,
  "approved": 0, "pending": 0, "archived": 0,
  "with_definition": 0, "missing_definition": 0, "with_example": 0 }
```

### 6.6 Revisions

A revision is a proposed edit awaiting review. Created by `PUT /api/admin/entries/:id` (see above).

**Revision object** (`word_revisions` row): `id`, `word_id` (concept id), `proposed_english_word`,
`proposed_mara_word`, `proposed_definition`, `proposed_example`, `proposed_part_of_speech`, `proposed_meanings`
(JSON string of [Meaning input](#meaning-input), or `null`), `created_by`, `created_at`, `status`, `reviewed_by`,
`reviewed_at`, `review_note`.

#### `GET /api/admin/revisions`

Params: `status` (`pending` | `approved` | `rejected`; omitted = all), `page`, `per_page`. Newest first. Each row is the
revision plus `english_word`, `mara_word` and `current_version` of the live entry.
Envelope: `{ page, perPage, total, totalPages, results }`.

#### `GET /api/admin/revisions/:id`

`200 { "revision": { …revision…, english_word, mara_word, part_of_speech, definition, example_sentence, current_version, word_status } }` — the `current` fields let the UI diff against what is live. `404 "Revision not found"`.

#### `POST /api/admin/revisions/:id/approve`

Permission: `revisions.review`. Applies the revision: updates headwords (creating or deleting the Mara entry as needed),
replaces meanings (from `proposed_meanings`, or the flat proposed fields), increments `version`, and **sets the entry's
status to `approved`** and stamps approval. Marks the revision `approved`.
`200 { "success": true, "entry": {…} }`. `400 "Revision is already <status>"`, `404`.

#### `POST /api/admin/revisions/:id/reject`

Permission: `revisions.review`. Optional body `{ "note": "…" }` (or `reason`). Marks it `rejected`.
`200 { "success": true, "revision_id": 5, "status": "rejected" }`.

### 6.7 Suggestions (inbox for `POST /api/suggestions`)

#### `GET /api/admin/suggestions`

Params: `q` (substring of `source_word` / `suggested_definition`), `status`, `page`, `per_page`. Newest first.

```json
{ "page": 1, "perPage": 50, "total": 1, "totalPages": 1,
  "results": [{ "id", "source_word", "source_lang", "english_word", "mara_word",
                "suggested_definition", "suggested_example", "notes",
                "submitter_name", "submitter_email", "status", "created_at",
                "source", "public_note", "reviewed_at", "credit_opt_in" }] }
```

#### `PATCH /api/admin/suggestions/:id`

Permission: `suggestions.manage`. Any subset of `status` (`new` | `pending` | `approved` | `rejected`), `source_word`,
`source_lang`, `suggested_definition`, `notes`, `submitter_name`, `submitter_email`, and **`public_note`** (≤ 280 characters, one line, `""`/`null` clears it; this is what the submitting app install sees, see [`GET /api/app/suggestions/{id}`](#get-apiappsuggestionsid)). `source_word` and
`suggested_definition` cannot become empty. `200 { "success": true, "suggestion": {…} }`.

Changing `status` to `approved` or `rejected` stamps `reviewed_at` (ISO-8601); moving back to `new`/`pending` clears it. **This records a decision only: it publishes nothing.** The install hash never appears in this API or in the audit log.

#### `DELETE /api/admin/suggestions/:id`

Permission: `suggestions.manage`. `200 { "success": true, "deleted_id": 3 }`.

### 6.8 Feedback inbox (admin role only)

Permission `feedback.manage` (granted only to `admin`).

#### `GET /api/admin/feedback`

Params: `q` (substring of subject / message / email), `status`, `sort` (`created_at_desc` default · `created_at_asc` · `status`),
`page`, `per_page`. Rows are summaries: `{ id, subject, email, country, status, source, created_at }` (`source` is `web` or `app`).

#### `GET /api/admin/feedback/:id`

`{ "feedback": { …all columns incl. message, ip_address, os, browser, device_type, user_agent, app_version… },
"replies": [{ "id", "reply_body", "sent_by", "sent_at" }] }`

#### `PATCH /api/admin/feedback/:id`

Body `{ "status": "unread" | "read" | "replied" | "archived" }`. `200 { "success": true, "feedback": {…} }`.

#### `DELETE /api/admin/feedback/:id`

Deletes the item and its replies. `200 { "success": true, "deleted_id": 7 }`.

#### `POST /api/admin/feedback/:id/reply`

Body `{ "message": "…" }` (required, ≤ 10,000 chars). Emails the submitter (`Re: <subject>`, signed with the replying
admin's display name) **synchronously**. Only if the email is accepted does it record the reply and set the item to
`replied`. `200 { "success": true, "feedback": {…}, "reply": {…} }`.
Errors: `400` (empty/too long, or the feedback has no email), `404`, `502` (email service failed or not configured).

### 6.9 Languages

#### `GET /api/admin/languages`

`{ "results": [{ "id", "code", "iso639_3", "name", "native_name", "script", "direction", "is_active" }] }`

### 6.10 Enrichment child records

Four entry-scoped collections share identical routes, driven by one config (`CHILD_TABLES` in `worker.js`). They
attach to the **English entry** of the concept `:id`.

| URL segment | Columns | Validation |
|---|---|---|
| `pronunciations` | `accent`, `ipa`, `speaker`, `audio_url`, `is_default` (bool→0/1) | `ipa` or `audio_url` required |
| `etymologies` | `origin_language`, `origin_word`, `description` | at least one field |
| `word-forms` | `form`, `form_type`, `display_order` (int, default 0) | `form` and `form_type` required |
| `media` | `media_type`, `url`, `caption`, `license`, `copyright`, `display_order` | `media_type` and `url` required |

| Method | Path | Permission | Success |
|---|---|---|---|
| `GET` | `/api/admin/entries/:id/<segment>` | any | `200 { "results": [{ "id", …columns }] }` (empty if the concept has no English entry) |
| `POST` | `/api/admin/entries/:id/<segment>` | `enrichment.manage` | `201 { "success": true, "id": 12 }` (`404` unknown entry) |
| `PUT` | `/api/admin/<segment>/:itemId` | `enrichment.manage` | `200 { "success": true }` |
| `DELETE` | `/api/admin/<segment>/:itemId` | `enrichment.manage` | `200 { "success": true, "deleted_id": 12 }` |

- `PUT` is a **full-row replace**: every column is rewritten from the body, and omitted columns become `null` (or
  `0` for `is_default` / `display_order`). Empty strings are stored as `null`.
- List order: pronunciations `is_default DESC, id`; etymologies `id`; word-forms and media `display_order, id`.
- Audit actions use the table name, e.g. `create_word_forms`.
- Of these, only the default pronunciation, the first etymology and the word forms are exposed publicly by `/api/word`; `media` is admin-only for now.

### 6.11 Taxonomy: categories and labels

Global lists, with per-entry (categories) and per-meaning (labels) assignment.

| Method | Path | Permission | Body → Result |
|---|---|---|---|
| `GET` | `/api/admin/categories` | any | `{ results: [{ id, name, description }] }` |
| `POST` | `/api/admin/categories` | `taxonomy.manage` | `{ name, description? }` → `201 { success, id, name }`; `409 "Category already exists"` |
| `DELETE` | `/api/admin/categories/:id` | `taxonomy.manage` | also removes its assignments → `{ success, deleted_id }` |
| `GET` | `/api/admin/entries/:id/categories` | any | `{ results: [{ id, name }] }` |
| `POST` | `/api/admin/entries/:id/categories` | `enrichment.manage` | `{ category_id }` → `200 { success: true }` (idempotent) |
| `DELETE` | `/api/admin/entries/:id/categories/:categoryId` | `enrichment.manage` | `200 { success: true }` |
| `GET` | `/api/admin/labels` | any | `{ results: [{ id, name, description }] }` |
| `POST` | `/api/admin/labels` | `taxonomy.manage` | `{ name, description? }` → `201 { success, id, name }`; `409 "Label already exists"` |
| `DELETE` | `/api/admin/labels/:id` | `taxonomy.manage` | also removes its assignments → `{ success, deleted_id }` |
| `GET` | `/api/admin/meanings/:id/labels` | any | `{ results: [{ id, name }] }` (`:id` is a **meaning** id) |
| `POST` | `/api/admin/meanings/:id/labels` | `enrichment.manage` | `{ label_id }` → `200 { success: true }` (idempotent) |
| `DELETE` | `/api/admin/meanings/:id/labels/:labelId` | `enrichment.manage` | `200 { success: true }` |

Heads-up: labels assigned through these routes are **replaced** the next time the entry's `meanings[]` is saved (labels
are rebuilt by name on every full-replace save).

### 6.11 Credits, contributors and partners

The **Credits** tab of the Developer Dashboard. Requires `credits.manage` (admin, manager); everything is written to the [audit log](#get-apiadminaudit-logs)
(`create_credit`, `update_credit`, `delete_credit`, `credit_image`, `credit_image_removed`, `reorder_credits`). What is entered here is served to the app and the
website by [`GET /api/credits`](#get-apicredits), which they load in the background.

| Method | Path | Body → answer |
|---|---|---|
| `GET` | `/api/admin/credits` | `{ results: [{ id, category, name, role, links, is_visible, display_order, image_path, updated_at, updated_by }] }`, hidden entries too |
| `POST` | `/api/admin/credits` | `{ category, name, role?, links?, is_visible? }` → `201 { success, id, item }`; put last in its group |
| `PUT` | `/api/admin/credits/:id` | any of the same keys → `{ success, item }`; a new `category` puts it last in that group; `role: ""` / `links: []` clear them |
| `DELETE` | `/api/admin/credits/:id` | `{ success, deleted_id }`; its picture is removed from R2 too |
| `PUT` | `/api/admin/credits/:id/image` | the picture itself as the body, `Content-Type` `image/png` `image/jpeg` or `image/webp`, at most 1 MB → `{ success, item }` (`image_path` has the new version) |
| `DELETE` | `/api/admin/credits/:id/image` | removes the picture → `{ success, item }` |
| `POST` | `/api/admin/credits/reorder` | `{ category, ids: [...] }` → the listed entries first, in that order, then the others as they were |

- `category` is `credit`, `contributor` or `partner`. `name` 1–120 characters, `role` at most 160, up to 6 `links` `{ label?, url }` (label at most 40, defaults
  to the site name; `url` must be `https://`, at most 300 characters, no embedded login).
- Errors: `400 validation_failed` with `fields` ({ name: "…" }) for invalid input, `404` unknown id, `413` picture over 1 MB, `415` not a PNG / JPEG / WebP (the first
  bytes are checked, not the label: an SVG can carry script and is refused), `503 storage_unavailable` without the R2 bucket.
- Pictures are stored in the snapshot bucket (`SNAPSHOTS`, `haolei-snapshots`) under `credits/<id>/v<version>`; replacing one removes the old file. The dashboard shrinks
  a picture to at most 512 px before uploading it.

---

### 6.12 Help translate review

The editors' side of [Help translate](#help-translate-apiapptranslate-f3). Nothing here publishes anything.

| Endpoint | What it does |
|---|---|
| `GET /api/admin/translate/stats` | `{ enabled, queue: {open, agreed, done, hold}, proposals: {collecting, agreed, accepted, rejected, superseded}, submissions: {answers, skips, installs}, backlog, max_backlog, acceptance_rate }` |
| `GET /api/admin/translate/queue?state=agreed&page=1&limit=30` | proposals in one state (default `agreed`), oldest first: `{ results: [{ id, concept_id, english_word, part_of_speech, definition, text, key, support, flags, state, agreed_at, same_network }], page, limit, total }`. `flags`: `same_as_english`, `list`. `same_network`: two supporters came from the same address on the same day. |
| `GET /api/admin/translate/concepts/:id` | the English side (headword, status, every sense with its examples), the queue row and every proposal for the word |
| `POST /api/admin/translate/proposals/:id/accept` `{ text? }` | writes the Mara word as a **pending** entry and as the preferred translation of the first sense (`translations.notes = "help-translate:<id>"`), marks the proposal `accepted` (with `merged_entry_id`), the others for the word `superseded`, the word `done`, and writes the audit log. `text` lets the editor correct the word; editors are not held to the app's alphabet. One atomic batch: if the word gained a Mara entry or was reviewed meanwhile, `409` and nothing is written. |
| `POST /api/admin/translate/proposals/:id/reject` `{ reason }` | `rejected` with the reason; the word goes back into circulation unless another proposal is waiting. An identical later answer never makes it agreed again. |
| `POST` / `DELETE /api/admin/translate/concepts/:id/hold` | takes a word out of circulation / puts it back |
| `POST /api/admin/translate/seed` `{ after?, limit? }` | `translate.manage`. Adds, in concept order after `after`, up to `limit` (1–5000, default 2000) English words that are **pending and have no Mara word**, each with a fixed random rank. Idempotent. Answers `{ added, scanned, next_after, done }`: call it again with `after = next_after` until `done`. |

## 7. Dashboard proxy endpoints

The Dashboard Worker (`haolei-dashboard-example`, `dashboard/worker.js`) serves the admin SPA and sits in front of the API.

### Turnstile entry gate

Every request must carry a valid signed `gate_pass` cookie (HMAC-SHA256 over the expiry, key derived from
`TURNSTILE_SECRET`; 24 h; `HttpOnly; Secure; SameSite=Lax`) **except** `/gate.html`, `/gate`, `/api/gate-verify` and the
favicon files. Without it:

- `/api/*` → `403 { "error": "gate_required", "gate_url": "/gate?dest=…" }` (the SPA redirects the browser)
- anything else → `302` to `/gate?dest=<original path>`

The gate **fails open** (no check) if `TURNSTILE_SECRET` is not configured on the dashboard worker.

### `POST /api/gate-verify`

Body `{ "token": "<turnstile token>" }`. Verifies with Cloudflare, then sets `gate_pass`.
`200 { "success": true }` · `400` (missing token / `Verification failed` with `error-codes`) · `405` non-POST ·
`502` verification service unreachable · `503` secret not configured.

### `/api/*` proxy

Everything else under `/api/` is forwarded to the API Worker through the Service Binding `env.API`. Only these request
headers are passed on: `Content-Type`, `Cookie`, `CF-Connecting-IP`, `User-Agent`. The response is re-wrapped with
`Access-Control-Allow-Origin: <dashboard origin>` and `Access-Control-Allow-Credentials: true`; `Set-Cookie` is
preserved. A failed binding call returns `502 { "error": "Proxy error", … }`.

Because the gate runs first, the **public** endpoints are also gated when reached through the dashboard origin.

---

## 8. Data model

Database `lexica` (D1). The API reads/writes these tables; migrations live in `worker/migrations/`.

### Credits

| Table | Purpose |
|---|---|
| `credits` | The About-screen names: `category` (`credit` `contributor` `partner`), `name`, `role`, `links` (JSON), `image_key` / `image_type` / `image_version` (the picture in R2), `display_order`, `is_visible`, `updated_by/at`. Every write bumps `meta.credits_version`. |

### Core lexicon

| Table | Purpose |
|---|---|
| `languages` | `id` 1 = English (`en`), 2 = Mara (`mrh`) |
| `concepts` | The cross-language unit; its `id` is the **entry id used throughout the API** |
| `entries` | One row per concept per language: `headword`, `language_id`, `concept_id`, `status`, `version`, `approved_by/at`, `updated_by/at`, `created_at`, `uuid` |
| `meanings` | Senses of the **English** entry: `part_of_speech`, `definition`, `usage_note`, `grammar_note`, `display_order` (0 = primary) |
| `examples` | Per meaning: `sentence`, `translated_sentence`, `source`, `display_order`; written with `language_id = 2` |
| `relationships` | `source_entry_id` → `target_entry_id`, `relationship_type` ∈ `synonym` \| `antonym` |
| `entries_fts` | FTS5 index over `entries.headword` (joined by `rowid = entries.id`) |

> **Note:** these tables were created out of band when the legacy table was migrated
> (`worker/scripts/migrate-to-lexica.mjs` only loads data). Their DDL, read from production, is now in
> `worker/migrations/000_core_lexica_schema.sql` (idempotent: a no-op on production), so a fresh database can be
> rebuilt from the repository: `000`, then `006`–`013`, then `014`.
> `meta(key, value, updated_at)` (migration 014) stores `resync_floor`, the instant before which incremental sync
> cannot be trusted (set when a concept is ever physically deleted).

The legacy flat "dictionary row" returned by search/entries (`id`, `english_word`, `mara_word`, `part_of_speech`,
`definition`, `example_sentence`, `status`, `version`, …) is **reconstructed** by a SQL CTE (`DICT_CTE`): concept → English
entry → optional Mara entry → primary meaning → primary example. English and Mara entries of a concept always share
status changes (`updateConceptStatus`).

### Editorial & community

`word_revisions`, `suggestions`, `audit_logs`, `feedback`, `feedback_replies`.

Migration 015 adds to `suggestions`: `source` (`web`/`app`), `install_hash` (SHA-256 of the app install token; never returned by any endpoint), `public_note`, `reviewed_at`, `credit_opt_in`; to `feedback`: `source`; and the counter table `app_rate_limits(key_hash, count, window_start)`.

Migration 016 adds `snapshots` (one row per snapshot version: `status` building/ready/failed/pruned, `data_updated_at`, `entries`, `bytes`, `sha256`, `r2_key`, plus the resumable build state `after_id`, `parts`, `part_sizes`, `chunk_size`, `in_flight`, `lease_until`, `error`).

Migration 017 adds `word_of_the_day(date PK, concept_id, created_at)` (the word stored for each UTC date) and `snapshots.format` (layout version of the snapshot file). Categories need no new table: `GET /api/categories` reads `categories` and `entry_categories`, and `slug` is computed.

### Enrichment

`pronunciations`, `etymologies`, `word_forms`, `media`, `categories`, `entry_categories`, `labels`, `meaning_labels`;
reference lists: `media_types`, `licenses`, `sources`, `statuses`, `parts_of_speech`, `relationship_types`.

### Accounts & security

`admin_users`, `admin_sessions`, `admin_password_tokens`, `admin_follows`, `admin_badges`, `registration_otps`, and the
rate-limit tables listed in [§2.7](#27-rate-limits).

---

## 9. Email notifications

Sent through **Resend** using `worker/src/email-templates.json` (copy) and `email-render.mjs` (HTML shell). Sent
best-effort via `ctx.waitUntil` — a missing `RESEND_API_KEY` or a Resend outage is logged and **never** fails the
request. The one exception is the feedback reply, which is synchronous ([§6.8](#68-feedback-inbox-admin-role-only)).

| Event key | Audience | Triggered by |
|---|---|---|
| `otp_verification` | user | `POST /api/auth/request-otp` |
| `password_reset` | user | `POST /api/auth/forgot-password` (approved accounts only) |
| `feedback_received` | submitter | `POST /api/feedback` when `email` is provided |
| `registered` | user + admins | `POST /api/auth/register` |
| `approved` | user + admins | `POST /api/admin/users/:id/approve` (if not already approved) |
| `role_modified` | user + admins | `PUT /api/admin/users/:id`, `PUT /api/admin/users/:id/role` (if role changed) |
| `banned` | user + admins | `POST /api/admin/users/:id/ban`, or `PUT /api/admin/users/:id` setting `status: banned` |
| `deleted` | user + admins | `DELETE /api/admin/users/:id` |

"Admins" = every approved `admin` / `manager` except the acting user and the affected user.

---

## 10. Configuration

### API Worker (`worker/wrangler.toml`, name `haolei-dictionary-example`)

| Name | Kind | Purpose |
|---|---|---|
| `DB` | D1 binding | database `lexica` |
| `SNAPSHOTS` | R2 binding | bucket `haolei-snapshots` (F1; see [Dictionary snapshot job](#dictionary-snapshot-job-r2--cron--workers-free)) |
| cron `*/5 * * * *` | Cron Trigger | builds the next dictionary snapshot when the data changed |
| `TURNSTILE_SECRET` | secret | server-side Turnstile verification (registration OTP, suggestions, feedback) |
| `TURNSTILE_SITE_KEY` | variable | exposed via `GET /api/public-config` |
| `RATE_LIMIT_SALT` | secret (recommended) | HMAC key for rate-limit counters (`npx wrangler secret put RATE_LIMIT_SALT`). Falls back to a key derived from `TURNSTILE_SECRET` |
| `RESEND_API_KEY` | secret | outbound email |
| `HELP_TRANSLATE_ENABLED` | variable | `1` switches Help translate on (F3); anything else, or unset, keeps it off. Exposed as `help_translate` in `GET /api/public-config` |
| `TRANSLATE_TASK_SECRET` | secret (recommended) | signs Help translate task tokens (`npx wrangler secret put TRANSLATE_TASK_SECRET`). Falls back to a key derived from `RATE_LIMIT_SALT`, then `TURNSTILE_SECRET` |
| `TRANSLATE_MAX_BACKLOG` | variable (optional) | stop handing out Help translate words while this many agreed proposals wait for review (default 500) |
| `RESEND_FROM_EMAIL` | variable (optional) | defaults to `Haolei Dictionary Team <dic-noreply@project.example.invalid>` |

### Public hostname

`wrangler.toml` routes `api.example.invalid/*` (the whole host, zone `project.example.invalid`) to this Worker, so `/` and any non-API
path get the Worker's own response (a small HTML page at `/`, `404` JSON elsewhere) rather than a Cloudflare `522`. Before the first deploy, add a
**proxied** DNS record for `api` in that zone (for example `AAAA api 100::` — the address is never contacted);
without it requests never reach Cloudflare and the route cannot match. The `*.workers.dev` URL stays active **because `wrangler.toml` sets
`workers_dev = true`** (Wrangler turns it off as soon as `routes` is set; keep that line). Who calls which address:

- Pages in a visitor's browser (`dictionary/script.js`, `feedback.html`, `about.html`, the dashboard's `gate.html`) call `https://api.example.invalid`.
- The website's Pages Functions (`functions/`: the sitemaps and the word pages) still call the `workers.dev` address, and must not be pointed at
  `api.example.invalid`: a Worker that fetches another Worker on the same Cloudflare zone is error 1042 (both hostnames are in `project.example.invalid`).
  `worker/test/website.test.mjs` pins this.
- The dashboard Worker calls the API through its Service Binding (no hostname involved).

The Worker name (`haolei-dictionary-example`) must not change.

### Migrations

| File | Kind | Purpose |
|---|---|---|
| `000_core_lexica_schema.sql` | schema, idempotent | DDL of the core tables (no-op on production) |
| `006`–`013` | schema | workflow, enrichment, auth, OTP, feedback, badges |
| `014_foundations.sql` | schema, idempotent | `meta` table, 27 change-clock triggers, resync trigger, partial indexes, rate-limit purge indexes |
| `014a_normalize_timestamps.sql` | data | ISO-8601 `updated_at` for public / ever-public rows |
| `014b_dedupe_meanings.sql` | data | remove identical duplicate senses (run **after** 014) |
| `014c_purge_raw_ip_rate_limits.sql` | data | empty counters that hold raw IPs/emails (run **after** deploying the new Worker) |
| `014_foundations.down.sql` | rollback | drops everything 014 created |
| `015_app_feedback.sql` | schema, run once | F2: `suggestions` (+`source`, `install_hash`, `public_note`, `reviewed_at`, `credit_opt_in`), `feedback.source`, `app_rate_limits` |
| `015_app_feedback.down.sql` | rollback | drops those columns and the table (rows are kept) |
| `016_snapshots.sql` | schema, idempotent | F1: `snapshots` table (build state + published versions) and the partial index `idx_entries_approved_concept` |
| `016_snapshots.down.sql` | rollback | drops them (files in R2 are not touched) |
| `017_content_features.sql` | schema, run once | F5/F6: `word_of_the_day` table and `snapshots.format` |
| `017_content_features.down.sql` | rollback | drops them |
| `018_translations_index.sql` | schema, idempotent | index on `translations(meaning_id)`; **required before stage two of the Mara import** (see below) |
| `018_translations_index.down.sql` | rollback | drops the index |
| `020_credits.sql` | schema, idempotent | the `credits` table (Credits / Contributors / Partners with optional links and picture) with its index and a change clock (`meta.credits_version`) |
| `020_credits.down.sql` | rollback | drops them (picture files in R2 are not removed) |
| `021_help_translate.sql` | schema, idempotent | Help translate (F3): `translate_queue`, `translate_proposals`, `translate_submissions`. Additive only |
| `021_help_translate.down.sql` | rollback | drops exactly these three tables; Mara entries accepted from proposals are ordinary entries and stay |
| `019_translations_change_clock.sql` | schema, idempotent | three triggers: adding, changing or removing a sense's Mara word (`translations`) bumps `updated_at` of that sense's English entry, so the apps receive the change through `/api/updates` |
| `019_translations_change_clock.down.sql` | rollback | drops the triggers |

Back up first with a D1 Time Travel bookmark (`npx wrangler d1 time-travel info lexica`); the data scripts are
undone by restoring that bookmark. The Worker tolerates being deployed before 014 (it falls back to un-pinned queries) and before 015 (the admin Suggestions and Feedback screens fall back to their old queries; the `/api/app/*` endpoints answer `503 migration_required`). Still, **run the migration first, then deploy**. Migration 017 follows the same rule: until it is applied `GET /api/word-of-the-day` answers `503 migration_required` and the snapshot job does nothing (the snapshot already published keeps being served).

### Dictionary snapshot job (R2 + cron) — Workers Free

Code: `worker/src/snapshot.mjs`. A **Cron Trigger every 5 minutes** (`[triggers]` in `wrangler.toml`) builds the next
snapshot when the data changed; the file lives in the R2 bucket bound as `SNAPSHOTS` (`haolei-snapshots`).

**One-time setup (before the first deploy that contains it)**

1. `npx wrangler r2 bucket create haolei-snapshots` (the Cloudflare dashboard asks you to enable R2 on the account the first
   time). `wrangler deploy` is refused while the bucket named in `wrangler.toml` does not exist, so a missed step can never
   take the live API down.
2. Time Travel bookmark, then `npm run db:migrate:016:remote` (additive and idempotent).
3. `npx wrangler deploy`. Within a few minutes `GET /api/snapshot` stops answering `404 snapshot_not_ready`.

Gated per feature: without the R2 binding (or before migration 016) the cron run does nothing and `/api/snapshot*`
answer `503`; every other route is unaffected. Roll back with `npm run db:rollback:016:remote` (files already in R2
stay until you delete them).

**Why it is built in small steps.** Workers Free allows **10 ms of CPU and 50 subrequests per invocation**, and D1 queries
and R2 calls both count as subrequests. So no run ever processes the whole dictionary:

- Each run writes **one chunk** (default 100 entries) as an independent gzip member to `build/vN/part-NNNNN.gz` and records
  its progress in the D1 table `snapshots`. A later run **merges** the parts (a byte copy, no recompression), computes the
  SHA-256, writes `snapshot-vN.json.gz` and marks the version `ready`. A small dictionary (≤ one chunk, such as today's 10
  approved entries) is published by a single run.
- **Self-adjusting:** a Worker cannot measure its own CPU time, so if a run never finished (it was killed for exceeding the
  limit) the next run **halves the chunk size** and then grows it back.
- **Safe to retry:** a lease prevents two runs from working on one build; parts are written idempotently; a build that
  cannot finish within 24 hours is abandoned; after a failure the job backs off for 6 hours; temporary parts are
  deleted. A test checks that no run uses more than 45 subrequests, even when merging the maximum number of parts.
- **Not too often:** nothing is built unless `data_updated_at` changed, and a new build does not start within 30 minutes of
  the previous one.

**Ceiling on the Free plan:** `SNAPSHOT_CHUNK × SNAPSHOT_MAX_PARTS` = 100 × 36 = **3,600 approved entries**. Beyond that the
build fails cleanly (`snapshots.error` starts with `too_many_parts`) and the app keeps using `/api/updates`. On the Workers
Paid plan (30 s CPU, 1,000 subrequests) raise both variables: `wrangler.toml` now sets 1000 × 60 = **60,000 entries**
(production has 19,193 approved entries since the Mara import, section "Stage three" below). On a downgrade to Free remove both
lines, because the merge run reads one R2 object per part and would exceed 50 subrequests.

| Variable (optional) | Default | Meaning |
|---|---|---|
| `SNAPSHOT_CHUNK` | `100` | entries per cron run |
| `SNAPSHOT_MAX_PARTS` | `36` | most parts one build may have (keeps the merge run under 50 subrequests) |
| `SNAPSHOT_MIN_INTERVAL_MIN` | `30` | minimum minutes between builds |
| `SNAPSHOT_KEEP_PREVIOUS` | `3` | older versions kept besides the latest |

**Watching it.** Each run that did work logs one line, e.g. `{"event":"snapshot","action":"published","version":3,"entries":1250,"bytes":184233}`
(`chunk`, `published`, `failed`, `error`; idle runs are silent). Look at the Worker's *Metrics → CPU time* after the first
runs: if the p99 is near 10 ms, lower `SNAPSHOT_CHUNK`. The state of every build is one query away:

```sql
SELECT version, status, entries, parts, chunk_size, in_flight, error, finished_at FROM snapshots ORDER BY version DESC;
```

**Free-plan budget:** R2 free tier is 10 GB-month, 1 M writes and 10 M reads per month with free egress; a build of the
current size costs a handful of operations. Each download is one Worker request (100,000 per day on Free).

### Filling Mara words from a source dictionary (`scripts/import-mara-words.mjs`)

Most of the 121,219 English words have no Mara word yet. This script proposes Mara words for the **existing** English
words from a decoded copy of a third-party English–Mara dictionary app (an SQLite file whose `entries.xml` holds the
senses; Mara glosses are the `<g l="3">` elements). It adds no new English words.

**What it will and will not do**

- Only English entries that are **not approved** and have **no Mara entry** get one. Existing Mara words are never
  overwritten (the source's suggestion for them goes to `skipped.csv`), and a public English word is never touched.
- New Mara entries are `pending`, `version 1`, `updated_by = 'import:eng-mara-app-1.0.5'`. Public visibility comes from the
  **English** entry's status, which the import does not change, so **nothing becomes public until an editor approves the
  word** (approving publishes both entries of the concept, `updateConceptStatus`). `test/import-mara-words.test.mjs`
  proves it by calling the real `/api/search` before and after approval.
- Matching is on the exact English headword (NFC, same letter case). Case-only matches (source `AID` vs database `aid`) are
  listed in `skipped.csv`, not imported. Mara text is composed to NFC and accents are never folded.
- Chosen text: the **first sense that has Mara text** (of the first homonym), its first **3** alternatives joined with `, `
  (the style already used in the database), at most 120 characters. `--max-alternatives 1` keeps the primary word only.
- `review.csv` carries a `flags` column for the editors: `descriptive` (the source gives a phrase, not a word),
  `more_alternatives`, `more_senses`, `homonyms` (other source entries also have Mara text), `digits`,
  `unbalanced_parens` (the source text is cut off).

**Procedure** (everything before step 4 is offline or read-only)

1. `node scripts/import-mara-words.mjs pull-pairs --out <folder outside the repo>/pairs.json`: one read-only `SELECT`
   (concept id, English headword/status, Mara sibling) through `wrangler d1 execute lexica --remote`.
2. `node scripts/import-mara-words.mjs plan --source <mara.sqlite> --pairs <same pairs.json>`: writes `import-001.sql` …,
   `rollback.sql`, `review.csv`, `skipped.csv`, `not-in-database.csv` and `summary.json` into
   `worker/migrations/data/mara-import/` (git-ignored; the script refuses to write inside `src/`, `test/`, `scripts/` or the
   website folders).
3. Skim `summary.json` and `review.csv`. Optionally rehearse on a local copy: replay migrations with
   `wrangler d1 execute lexica --local --persist-to <dir> --file=…` and run the files there.
4. Time Travel bookmark (`npx wrangler d1 time-travel info lexica`), then apply the files **one at a time**:
   `npx wrangler d1 execute lexica --remote --file=migrations/data/mara-import/import-001.sql`.
5. Editors review in the dashboard and approve the words they accept.

**Write budget.** Measured on production: a 2,000-word file writes **16,013 rows** (about 8 per word), so all 19,164 words
are about 155,000 rows. That is nothing on Workers Paid (50 million per month included), but on D1 **Free** (100,000 rows per
day, shared with the live API) apply no more than 3 files per day. Every statement is guarded (English headword
unchanged, English still not approved, no Mara sibling yet), so a file that fails part-way, for example on a transient
`Authentication error [code: 10000]` from wrangler, can simply be run again; running a file twice changes nothing.
Each applied file adds one `audit_logs` row (`import_mara_words`) with the running `imported_total`.

**Undo.** `rollback.sql` deletes only imported rows nobody touched since (`pending`, `version 1`, still tagged). A word an
editor edited or published keeps its Mara word. Or restore the Time Travel bookmark.

**Before publishing.** The source is another party's dictionary. Confirm you may use and redistribute it, and record its
credit, before approving its words for the public API and the app.

#### Stage two: definitions, labels, examples, synonyms (`scripts/import-mara-extras.mjs`)

For the words stage one imported, the source also has English definitions, part of speech, usage tags, a Mara word for
every sense, example sentences and synonym/antonym references. `plan-extras` turns them into rows the existing
`/api/word` and `/api/updates` already read:

| Source | Becomes |
|---|---|
| a sense with an English definition | a `meanings` row (`definition`, `display_order`); identical senses (same part of speech and definition) are stored once, and the senses of every homonym follow each other |
| `n`, `v`, `vt`, `adj`, `idm`, … | `meanings.part_of_speech` as the full word (`noun`, `verb`, `adjective`, `idiom`, …); anything unrecognised is `other` |
| `vt` / `vi`, `(p & pp abandoned)`, `(-ier, -iest)`, `prep & adv` | `meanings.grammar_note` (admin only; the public API does not return it) |
| `(infml)`, `(Bot.)`, `(Brit)` … | `labels` + `meaning_labels` (`informal`, `botany`, `British`), returned as `meanings[].labels` |
| every Mara alternative of a sense | `translations` (language 2, the first one `is_preferred`), returned as `meanings[].translations` (preferred first) by `/api/word`, `/api/updates`, `/api/word-of-the-day` and the snapshot |
| an example sentence | `examples` with `language_id = 1` (English) and a translation only when the source has a Mara one (4 do) |
| synonym / antonym reference | `relationships` (`synonym`/`antonym`, `note` = the import tag) between two English words that both exist |

What is **not** imported: Burmese text, pronunciation respellings (the source font's glyphs do not survive), senses that have
no English definition (a meaning needs one; the plan counts them: 8,688 senses, 3,490 of them with Mara text), and examples
attached to such senses.

Same guards as stage one, checked **inside every statement**: the English entry is not approved, its Mara word is still the
untouched import (`updated_by` = the import tag, `pending`), and it has no meaning an editor wrote. Imported meanings get a
recognisable uuid (version 5, ending `-ec0de0xxxxxx`, which `randomUUID()` can never produce), so
`extras-rollback.sql` removes exactly those rows (plus their examples, translations and labels, the tagged relationships,
and labels the import created that nothing uses) and never anything an editor saved. An editor who re-saves a word in the
dashboard replaces its meanings with their own, which the rollback then leaves alone. Run `pull-pairs` again after stage one:
its `mr_imported` column (a yes/no, never an editor's email) is what selects the words.

```bash
node scripts/import-mara-extras.mjs plan-extras --source <mara.sqlite> --pairs <pairs.json>   # -> extras-001.sql … extras-rollback.sql
npx wrangler d1 execute lexica --remote --file=migrations/data/mara-import/extras-001.sql      # one file at a time
```

**Apply migration 018 first** (`npx wrangler d1 execute lexica --remote --file=migrations/018_translations_index.sql`, after a
Time Travel bookmark). `translations.meaning_id` had no index, and SQLite scans a child table on every insert into
`meanings` (the statements fire triggers) and on every duplicate check. On production the first trial file, without
the index, ran for **100 seconds, read 423 million rows, and the public API stopped answering for about 95 seconds**
(D1 serves no queries while a large import runs). With the index, and with the Mara-entry guard pinned to
`idx_entries_concept_id`, all nine files take **1.9 seconds in total** on the same data (a test, "every statement is
index-driven", fails if a statement scans a table or the planner picks `idx_entries_status` again). Even so, apply one file
first and watch the API (`curl https://api.example.invalid/api/search?q=water`) before applying the rest.

Each meaning insert also fires the change-clock and search-index triggers of migration 014; the first apply of each file prints
`rows written`. Every file adds one `audit_logs` row (`import_mara_extras`) with the running `meanings_total` and
`relationships_total`.

#### Stage three: publishing the imported words (`scripts/approve-imported-words.mjs`)

Everything above is `pending`. Publishing is the dashboard's approve, done in bulk: **both** entries of the concept get
`status = 'approved'`, `updated_by`/`approved_by` and `updated_at`/`approved_at`. The fresh `updated_at` is what puts the word
into the sync feed (`GET /api/updates`) and moves `data_updated_at`, so the Android app picks it up.

```bash
node scripts/import-mara-words.mjs pull-pairs --out <folder outside the repo>/pairs.json     # read-only, fresh
node scripts/approve-imported-words.mjs plan-approve --pairs <same pairs.json>               # -> approve-001.sql … + approve-NNN.rollback.sql
npx wrangler d1 execute lexica --remote --file=migrations/data/mara-import/approve-001.sql    # one first, watch the API, then the rest
```

- Words are in scope when the English entry is `pending` **and** the Mara entry is still the untouched import (`pending`,
  `updated_by` = the import tag). Every statement re-checks that by primary key, together with the English headword, so a stale
  plan cannot publish a word an editor changed, renamed, archived or already published.
- The English half runs first and the Mara half only for concepts whose English entry carries this step's stamp, so an
  interrupted file never leaves a word half approved: run it again.
- The approver is the script tag `bulk-approve:eng-mara-app-1.0.5`, not a person's email. A word an editor changes afterwards
  carries that editor's email in `updated_by`, and the rollback then leaves it alone.
- 1,000 words per file (about 2,000 row updates, a fraction of a second of SQL on production). Each file adds an `audit_logs`
  row (`bulk_approve_imported_words`) with the running `approved_total`.
- **Undo** one file with its `approve-NNN.rollback.sql`: back to `pending`, approval fields cleared, `updated_by` restored to what
  stage one wrote, so `rollback.sql` of stage one still works afterwards. Apps that already synced the words keep them until
  they next resync (the feed carries no deletions).
- **After publishing** the snapshot job at its Free-plan defaults (`SNAPSHOT_CHUNK` 100 × `SNAPSHOT_MAX_PARTS` 36 = 3,600 entries)
  cannot cover 19,000 entries and fails cleanly with `too_many_parts`; the app then keeps using the feed (96 pages of 200).
  `worker/wrangler.toml` therefore sets `SNAPSHOT_CHUNK = "1000"` and `SNAPSHOT_MAX_PARTS = "60"` (ceiling 60,000 entries,
  **Workers Paid only**) together with `keep_vars = true`, which makes `wrangler deploy` keep the variables set in the dashboard
  (`TURNSTILE_SITE_KEY`, …). They take effect on the next `npx wrangler deploy`; a build already running adopts them (its chunk
  grows by 25% per cron run up to the new size), so nothing needs restarting.

`PAIRS_SQL` pins both joins to `idx_entries_concept_id` (a test checks the plan): without it a local SQLite chose
`idx_entries_language_id` and the query ran quadratically.

#### Stage four: the core words and the words the database never had (`scripts/import-mara-new-words.mjs`)

Stages one to three only fill English words that were already in the database. Two groups were left out:

- **Core words** — the ~65 words typed in by hand (`go`, `come`, `eat`, `fire`, …), still `pending`, so invisible. Their English entry,
  Mara word, senses and examples are the maintainer's and are **never changed**; the script only adds the source's further senses
  (`ec0de2` uuids), the Mara words of every sense (also the maintainer's own senses get the Mara word of the headword, so every sense of a
  numbered list shows one), examples and similar/opposite words, and `core-approve.sql` publishes them. A hand-entered word that is not
  a word (`a'body` → `ss`) is excluded (`CORE_EXCLUDE`).
- **New words** — source headwords, phrasal verbs and idioms that the database does not have (7,862: 2,970 with senses, 4,892 headword +
  Mara word only). Each becomes a concept with an English entry, a Mara entry (first three alternatives of the first Mara-bearing sense,
  as in stage one) and its senses, Mara words per sense, examples and similar/opposite words. They arrive `pending`, stamped with
  the stage-one tag, so `approve-imported-words.mjs` (stage three) publishes them unchanged.

```bash
node scripts/import-mara-words.mjs pull-pairs --out <folder outside the repo>/pairs.json                          # read-only, fresh
node scripts/import-mara-new-words.mjs pull-core-state --pairs <pairs.json> --out <core-state.json>               # read-only: the 130 entries of the core words
node scripts/import-mara-new-words.mjs plan-new --source <mara.sqlite> --pairs <pairs.json> --core-state <core-state.json> [--out <dir>] [--words-per-file 400]
# -> core.sql, core-approve.sql (+ .rollback), new-001.sql … new-NNN.sql, new-rel-001.sql, new-rollback.sql, *.csv for review
```

Run order: `core.sql`, then `new-001 … new-NNN.sql`, then `new-rel-001.sql` (the similar/opposite links; a target can be a new word of a later
file), then `core-approve.sql`, then a fresh `pull-pairs` and stage three for the new words. Take a Time Travel bookmark first and try ONE
file while watching `/api/search?q=water`.

- **Names are matched after normalising the apostrophe**: the source writes `don’t` / `o’clock` with a typographic apostrophe, the
  database `don't` / `o'clock`; `normalizeHeadword` (stages one and two, too) turns the former into the latter, which also found 13
  common words stage one had missed. New headwords are stored with the straight apostrophe, the way people type them.
- A source word that differs from a database word only by letter case is **not** added (`new-words-skipped.csv`: 496 names, mostly
  `Monday` for `monday`); two new words that differ only by case (`I` / `i`) become one, the richer entry.
- Every statement re-checks what it relies on (pending, untouched by an editor, same headword), uses `idx_entries_headword` (NOCASE) to be
  sure the word is still missing, and is idempotent; production took 60–220 ms per 400-word file. A test explains every statement.
- Identification: uuids ending `-ec0de1…` (new senses), `-ec0de2…` (senses added to core words), `-ec0de3…` / `-ec0de4…` (English / Mara
  entry of a new word), `-ec0de5…` (concept); `translations.notes` and `relationships.note` carry `import:eng-mara-app-1.0.5:new-words`
  or `…:core-words`.
- **Undo**: `core-approve.rollback.sql` puts the core words back exactly as they were (it embeds their previous state);
  `approve-NNN.rollback.sql` un-publishes the new words; then `new-rollback.sql` removes the new words that nobody has touched since
  (pending, version 1, still stamped) and `core-rollback.sql` the senses added to the core words. Deleting a concept makes the sync feed tell
  the apps to resync once (`trg_concepts_after_delete`).

### Dashboard Worker (`dashboard/wrangler.toml`, name `haolei-dashboard-example`)

| Name | Kind | Purpose |
|---|---|---|
| `API` | service binding → `haolei-dictionary-example` | proxy target |
| `ASSETS` | static assets (`./public`, `run_worker_first = true`) | the SPA, `gate.html`, avatars |
| `TURNSTILE_SECRET` | secret | gate verification and cookie signing |

### Scripts (`worker/package.json`)

`npm run dev` (wrangler dev, `http://localhost:8787`) · `npm run deploy` · `npm test` (email renderer tests, the characterization/foundations/app-feedback/platform suites and the OpenAPI drift checks) ·
`npm run db:migrate:0NN[:remote]` for migrations 006–017 (and `db:rollback:014:remote` … `db:rollback:017:remote`) · `npm run db:migrate-data`.

---

## 11. Appendix: quirks worth knowing

Behaviours that are correct per the code but easy to trip over:

1. **New entries are published immediately.** `POST /api/admin/entries` sets `status = 'approved'`, even for roles
   (e.g. `translator`) whose *edits* must go through review.
2. **Approving a revision re-publishes the entry** (status becomes `approved`, even if it was `pending` or `archived`).
3. **`PUT /api/admin/entries/:id` never changes `status`.** Use `approve` / `unpublish` / `archive` / `restore`.
4. **`:id` is a concept id** for entries, but an entry-row id is never exposed; `meanings/:id/labels` takes a **meaning** id.
5. **`GET /api/word` returns `200` with an empty list** for unknown words; use `count` to detect misses.
6. **`count` in `/api/search` is the page size**, not the total match count.
7. **`GET …/meanings` returns JSON strings** for `examples`, `synonyms`, `antonyms`, `labels`.
8. **Synonyms/antonyms are entry-level** and resolved by English headword; unknown words are dropped silently.
9. **Saving `meanings[]` replaces labels, examples and relationships wholesale.**
10. **Enrichment `PUT` overwrites every column** — send the full object.
11. **Many admin `GET` routes have no permission check** (any approved account, including `viewer`): `me`, `directory`, `stats`,
    `entries`, `revisions`, `suggestions`, `languages`, `categories`, `labels`, enrichment lists and `…/meanings`.
12. **Rate-limit key columns are named `ip_hash` / `email` and hold keyed hashes** (salted daily for IPs, purged after 48 h) — see [§2.7](#27-rate-limits). `feedback.ip_address` (the admin Feedback Inbox) is a separate column and still stores the submitter's IP.
13. **`500` responses include `details`** with the underlying error message.
14. **`/api/updates` signals removals only on request** (`include_removed=1`, first page); without it the feed lists only currently-approved entries.
15. **`DELETE /api/admin/users/:id` expects a JSON body** (`reason`), unusual for a `DELETE`.
16. **An `approved` suggestion is not a published word.** It records that reviewers accepted the idea; publishing still happens through the entry workflow.
17. **`X-Install-Id` is accepted only by `/api/app/*`**, and `GET /api/app/suggestions/{id}` is the one read that needs it (private data).
18. **`/api/stats` revalidates although `last_updated` changes every request:** its weak `ETag` ignores that field.
19. **The snapshot is not a point-in-time copy:** it is read in chunks over several cron runs. That is safe for syncing because `data_updated_at` is the clock at the START of the build, so `/api/updates?since=<it>` re-sends anything edited meanwhile.
20. **`/api/snapshot` is `404 snapshot_not_ready` until the first build finishes**, and `503 snapshot_unavailable` if the R2 bucket is not bound.
21. **`GET /api/categories` is a bare JSON array** (as specified), so it cannot gain envelope fields later; rows can still gain fields. It lists only categories that have at least one approved entry.
22. **`GET /api/word-of-the-day` writes**: the first request for a date stores the pick. Only today ± 1 day is accepted, so the table grows by about one row per day.
23. **`removed` in `/api/updates?include_removed=1` is a superset:** it lists concepts that were public once, are not public now and changed since `since`, so it can include a never-delivered word whose row was merely touched (for example by a migration). Deleting a local copy that does not exist is harmless; `GET /api/changelog` counts real un-publish/archive actions instead.
24. **`approved_at` can be a legacy `YYYY-MM-DD HH:MM:SS` string**; `/api/changelog` normalises it, while the `updated_at` comparisons rely on migration 014a having made the public rows ISO-8601.

---

## 12. Versioning and deprecation

**Version 1 is frozen.** Everything under `/api/*` documented in this file is **API version 1** (`api_version: 1` in
`GET /api/version`, `info.version` `1.x` in `GET /api/openapi.json`).

### What may change inside v1 (additive; no announcement needed)

- new endpoints, new optional query parameters, new optional request fields;
- new fields in JSON responses, new response headers, new error `code` values;
- bug fixes that bring behaviour in line with this document.

**Clients must ignore** JSON fields, headers and error codes they do not know. (The test suite checks the other direction
too: a response field that is missing from `openapi.json` fails the build.)

### What is a breaking change (shipped only as `/api/v2`, never inside v1)

- removing or renaming an endpoint, parameter or field;
- changing the type or meaning of a field, or making an optional input required;
- changing a status code, an error `code` or the shape of an error body;
- changing ordering or paging guarantees (for example the `(updated_at, id)` order of `/api/updates`);
- tightening validation so that a request that was valid becomes invalid. (Rate limits may be tuned; they are
  advertised in the `RateLimit-*` headers.)

### Deprecation process

1. The replacement ships first, in `/api/v2` or as an additive alternative in v1.
2. The deprecated v1 operation then answers with `Deprecation: true`, a `Sunset: <HTTP-date>` header and
   `Link: <…>; rel="successor-version"`, is marked `deprecated: true` in `/api/openapi.json`, and is listed below.
3. At least **12 months** pass between the first `Deprecation` header and the `Sunset` date, because app updates reach
   users slowly. After the sunset date the operation may answer `410 Gone` (`"code": "gone"`).
4. A security problem may shorten this; the reason is then stated in the deprecation notice.

**Currently deprecated:** nothing.

### Not covered

`/api/auth/*` and `/api/admin/*` serve the admin dashboard, are not in `openapi.json`, and may change with the dashboard.

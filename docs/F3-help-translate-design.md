# F3 · Help translate — design for approval

Status: **decided and built for the server and the dashboard (phases 1–2), shipped OFF.** Issue:
[#9](https://github.com/example-owner/haolei-source/issues/9) (milestone M6). The maintainer asked the developer to take the
decisions as a professional and continue; section 2 records what was decided. Section 1 is the two-minute version; the rest is
the detail behind it. Where the build differs from the first draft of this document, the text below says what was built.

---

## 1. Summary

App users are shown one English word at a time and type its Mara word. Nothing they send is ever published. A word reaches an
editor's review queue only when **two different installs** typed the same Mara word. An editor then accepts, edits or rejects it
in the dashboard, and only an accepted word becomes a dictionary entry.

What is reused, not invented (all of it exists in the repository today):

| Need | Reused from |
|---|---|
| No accounts; a random install token that is only ever stored hashed | `src/app.mjs` (`X-Install-Id`, SHA-256 of the token) |
| Limits per IP and per install, stored as keyed hashes, purged after 48 h | `src/ratelimit.mjs`, table `app_rate_limits` |
| Mara text kept as NFC and never stripped | `src/validate.mjs` |
| Submissions never published automatically; reviewers decide | the Suggestions inbox (`suggestions.manage`) |
| Publishing an English + Mara concept, with an audit trail | dashboard approve (`updateConceptStatus`, `insertAuditLog`) |
| Additive migration, Time Travel bookmark, `.down.sql` | migrations 015–020 |
| Keeping unsuitable words out of what users are shown | `src/wotd-safety.mjs` |

What is new: three tables (migration 021), two app endpoints (tasks, answers) plus a few admin endpoints, one new permission
(`translate.review`), a dashboard tab, one app screen, and a consent text.

Everything hidden stays hidden: the queue lives in its own tables, and no public endpoint (`/api/search`, `/api/word`,
`/api/updates`, the snapshot, the sitemaps, the browse pages) reads them. A test will prove it (section 11).

---

## 2. Decisions taken

Taken by the developer at the maintainer's request (each was the recommendation of the first draft). Section 14 explains the
reasoning. One of them still gates the **launch** (not the build): the consent wording (D3). The alphabet (D4) was confirmed by a native speaker on 2026-11-25.

| # | Decision | Recommendation |
|---|---|---|
| D1 | **Who may accept a word, and does accepting publish the English side too?** Visibility is decided by the *English* entry's status, so accepting a Mara word for a pending English headword would make the English headword and its definition public as well. | Accept creates the Mara entry as `pending`. Publishing is a separate, deliberate click that needs `entries.publish`, and the review screen shows the English definition next to the Mara word. |
| D2 | **What does "agreement" compare?** The allowed characters include a comma, so answers can be lists. | Compare the **first word** of each answer (normalised); keep the rest as alternatives for the editor. |
| D3 *(launch gate)* | **Contributor consent and licence.** Submissions become dictionary content. Your Terms (§4) cover website suggestions; the app has no equivalent yet. | Decide the licence wording *before* collecting anything (section 9). Contributions collected under a narrow grant cannot be re-licensed later without asking everyone again. |
| D4 *(confirmed 2026-11-25)* | **The allowed Mara characters.** A native speaker confirmed that the special letters are `â`, `aw`, `ch` and `ng`, and that there is **no `âw`**. | Built as confirmed. Appendix A, run on the 27,135 Mara words in production: 96.4% pass; the rest fail on digits, brackets, slashes, dots and English-spelled loanwords (`taxi`), not on a Mara letter; no word has `âw`. |
| D5 | **The IP limit of 300 a day.** Shared Wi-Fi and mobile networks put many phones behind one IP. | Keep 300 as a backstop, count only answers (not reading tasks), and watch the share of `429` answers during the pilot. |
| D6 | **Back-pressure:** stop handing out new words while editors are behind. | Stop when more than 500 agreed words are waiting for review. |
| D7 | **Pilot before launch.** | 30–50 invited testers for two weeks; go/no-go on the numbers in section 13. |
| D8 | **Credit by name** (as suggestions already allow). | Optional, off by default, in a later version. |

**What was built for each decision:**

- **D1.** Accept writes a `pending` Mara entry and the translation of the first sense; publishing stays
  `POST /api/admin/entries/:id/approve` (`entries.publish`). A test proves a word stays hidden after accept and appears after publish.
- **D2.** Agreement compares the normalised first word; alternatives are kept for the editor.
- **D3.** The developer cannot write legal terms, so the server enforces the *mechanism* instead: an answer is refused (`400`)
  unless it carries `consent_version`, the version of the consent text the app showed, and every submission stores it. The text
  itself must be approved by someone qualified before `HELP_TRANSLATE_ENABLED` is switched on.
- **D4.** The alphabet is one constant (`DIGRAPHS`, `SINGLES` in `worker/src/translate-rules.mjs`), as the native speaker confirmed it
  (2026-11-25): `aw`, `ch`, `ng` are two-character letters, `â` and `ô` single ones, and there is no `âw`. Changing it is a two-line edit.
- **D5.** 300 answers a day per IP and 50 per install; asking for words has its own looser limits (600 and 100), so reading never
  uses up answers.
- **D6.** Back-pressure at 500 agreed proposals, adjustable with the variable `TRANSLATE_MAX_BACKLOG`.
- **D7.** The pilot is a process decision: switch the flag on for a test build only, and read `GET /api/admin/translate/stats`.
- **D8.** Credit by name: not in this version.

---

## 3. What was agreed, and where each rule is enforced

| Agreed in the issue | Enforced by |
|---|---|
| Submissions are never published automatically | There is no code path from a submission to `entries` except an editor's *accept* (section 5.3). A test fails if one appears. |
| Queued concepts stay hidden | The queue is separate tables. Concepts stay `pending`; every public read already filters `status = 'approved'`. |
| About 300 requests per IP and 50 per install per day | A new limiter in `APP_LIMITS`: `translate: { ip: [300, DAY], install: [50, DAY] }` (see D5 for what counts). |
| A Mara word equal to the English word is flagged, not rejected | `flags` on the proposal; shown to the editor, never blocks. |
| Allowed Mara characters | Server-side validator (section 6), mirrored in the app for instant feedback. The server is the authority. |
| Agreement threshold 2 | Two **distinct installs** with the same normalised first word make a proposal `agreed`. |
| A written design goes to the maintainer first | This document. |

---

## 4. Facts about today's system that shape the design

These were read from the code, not assumed.

1. **The ~121k in the issue predates the Mara import.** The live sitemaps list 27,134 approved English headwords and 24,099 approved
   Mara headwords (distinct, ignoring letter case). The words that still need a translation are the English concepts that are not approved and have **no Mara entry at
   all**. The real queue is therefore smaller than 121k and must be measured (Appendix A) before any capacity planning is trusted.
2. **Visibility follows the English entry.** `updateConceptStatus` sets the status of every entry of a concept together, and the
   public API filters on the English entry. So "accept and publish" publishes English content that may never have been reviewed (D1).
3. **A Mara word is two kinds of row:** an `entries` row (language 2, the headword) and a `translations` row on the first sense
   (what `meanings[].translations` and the "Mara words of every sense" display read). The accept path must write both, in the way
   the import (`scripts/import-mara-words.mjs`) and the editor's save already do. The database triggers from migrations 014 and 019
   advance the change clock, so the Android sync picks accepted words up without extra work.
4. **Existing limits are per hour for suggestions** (`ip: 30/hour`, `install: 20/day`) and **300 per hour for reads**. The issue's
   limits are per *day*, and different enough to be their own entry in `APP_LIMITS`.
5. **A full scan is expensive here.** Existing code comments record that reading all ~121,000 English rows per lookup was a problem.
   So "pick a random pending word" must never scan the table (section 5.2).
6. **`GET /api/public-config` returns only the Turnstile site key**, so a feature flag can be added there for the app to read.
7. **Roles:** `translator`, `reviewer`, `editor`, `manager`, `admin`. There is no permission for this feature yet.

---

## 5. Data model — migration `021_help_translate.sql`

Additive only: three new tables, nothing existing is altered. Same conventions as 015–020: a Time Travel bookmark first, run once,
rollback in `021_help_translate.down.sql`.

### 5.1 Tables (sketch)

```sql
-- The words people may be asked about, in a fixed random order.
CREATE TABLE IF NOT EXISTS translate_queue (
  concept_id  INTEGER PRIMARY KEY REFERENCES concepts(id),
  rank        INTEGER NOT NULL,             -- fixed random order, so "the next words" is an index range scan
  state       TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open','agreed','done','hold')),
  answers     INTEGER NOT NULL DEFAULT 0,   -- distinct installs that gave a word (recomputed, never incremented)
  skips       INTEGER NOT NULL DEFAULT 0,
  updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_translate_queue_pick ON translate_queue (state, answers, rank);

-- One row per (word, normalised Mara answer): what agreement is counted on, and what an editor reviews.
CREATE TABLE IF NOT EXISTS translate_proposals (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  concept_id       INTEGER NOT NULL REFERENCES concepts(id),
  text_key         TEXT NOT NULL,           -- normalised first word (section 6.2)
  display_text     TEXT NOT NULL,           -- as first typed, NFC, may include alternatives after commas
  support          INTEGER NOT NULL DEFAULT 1,   -- distinct installs (recomputed from submissions)
  flags            TEXT,                    -- JSON array: same_as_english, list, same_network ...
  state            TEXT NOT NULL DEFAULT 'collecting'
                   CHECK (state IN ('collecting','agreed','accepted','rejected','superseded')),
  agreed_at        TEXT, reviewed_by TEXT, reviewed_at TEXT, review_note TEXT,
  merged_entry_id  INTEGER,                 -- the Mara entry an accepted proposal created (for rollback)
  UNIQUE (concept_id, text_key)
);
CREATE INDEX idx_translate_proposals_review ON translate_proposals (state, agreed_at);

-- What each install sent. One row per install per word: a second answer replaces nothing and counts nothing.
CREATE TABLE IF NOT EXISTS translate_submissions (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  concept_id   INTEGER NOT NULL,
  install_hash TEXT NOT NULL,               -- SHA-256 of the install token, as in suggestions.install_hash
  kind         TEXT NOT NULL CHECK (kind IN ('answer','skip')),
  text         TEXT,                        -- NFC, as typed; NULL for a skip
  proposal_id  INTEGER REFERENCES translate_proposals(id),
  ip_key       TEXT,                        -- the same daily-salted keyed hash the rate limiter uses; purged after 48 h
  created_at   TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (concept_id, install_hash)
);
CREATE INDEX idx_translate_submissions_install ON translate_submissions (install_hash, created_at);
```

No raw IP, no raw install token, no device details are stored.

### 5.2 Choosing which words to show (and not reading the whole table)

`translate_queue` is filled once by a script, in the same style as the import scripts (plan → SQL files → run; idempotent;
read-only first). A concept goes in only if its English entry is not approved, it has **no Mara entry**, and it passes the same
screening as the Word of the Day (`wotd-safety.mjs`), so users are never asked to translate a vulgar or distressing word. Those
are left for editors.

Handing out words is an index range scan, never a table scan:

1. Prefer words with exactly one answer (`answers = 1`), because a second answer is what turns them into agreed proposals.
2. Then words with none (`answers = 0`).
3. Start the scan at a point that depends on the install and the day (`rank >` a value derived from a hash), and wrap around, so
   different installs are shown different words.
4. Skip words this install already answered (the `UNIQUE (concept_id, install_hash)` index makes that a cheap check).

A call reads a few dozen rows, whatever the size of the queue.

### 5.3 What a submission does (one atomic D1 batch)

1. Insert the proposal if this normalised answer is new for the word (`INSERT OR IGNORE`).
2. Insert the submission (`INSERT OR IGNORE`, so a retry changes nothing).
3. **Recompute** `support` and `answers` from the rows (never `+1`), so a repeated request cannot count twice.
4. If `support >= 2`: proposal `agreed`, queue row `agreed`.

The answer to the app is always the same (`202 received`), whether this answer agreed with another or not (section 7).

**Accepting** (editor): in one batch, compare-and-swap the queue row from `agreed`/`open` to `done`; insert the Mara `entries`
row (status `pending`, `updated_by` = the editor) and the `translations` row on the first sense; mark the proposal `accepted`
with `merged_entry_id`; write the audit log. If the swap changed nothing (another editor got there first, or the concept gained a
Mara word meanwhile), the second editor gets `409` and nothing is written. Other proposals for the word become `superseded`.

---

## 6. Rules for the Mara text

### 6.1 Allowed characters

The issue's list is read as a list of **letters**, some of them two characters long: `a aw â b ch d e f h i k l m n ng o ô p r
s t u v y z`, plus space, hyphen, apostrophe, comma and brackets `( )` (a note in brackets is part of the word, every bracket must be closed, and a comma inside brackets does not split the answer; added after a tester's real answer, "ti hnei hluh tna (pôh chô liata)", was refused: the dictionary's own Mara words use brackets in about 310 headwords). Text is converted to NFC and lower-case first. A letter written with
two characters (`aw`, `ch`, `ng`) is only valid as that letter, so a lone `w`, `c` or `g` is rejected. In one expression:

```
^(?:aw|ch|ng|[abdefhiklmnoprstuvyzâô]|[ \-',()])+$     (and at least one letter; brackets closed)
```

**Confirmed by a native speaker (2026-11-25).** The special letters are `â`, `aw`, `ch` and `ng`; there is **no `âw`**. An earlier
draft allowed `âw` only because the invented sample word `kâsâw` needed it; that was removed, and the real dictionary agrees: none of
its 4,481 Mara headwords that contain a `w` has `âw`. A `w` is valid only as the second half of `aw`.

Length 1–120 characters (the limit the import already uses). On failure the app gets `400 validation_failed` (the status every
app endpoint uses for invalid input) with `details.invalid_characters`, so it can say "`j` is not used in Mara spelling" and not
just "invalid".

This is the list from the issue with the native speaker's correction (D4): no `âw`. Measured against the 27,135 Mara headwords in
production on 2026-11-25, 96.4% pass. The 982 that fail do so on brackets, slashes, dots, digits and English-spelled loanwords
(`taxi`, `oxygen`): a person typing a word in the app cannot send those, which is intended. Still open, if you want loanwords to be
sendable: whether `c`, `g`, `w`, `x` should be allowed in them.

### 6.2 Normalisation and agreement

`text_key` = NFC, lower-case, spaces around commas and doubled spaces collapsed, then the **first** comma-separated word. Two
answers agree when their `text_key` is equal, from two distinct installs (D2). Alternatives after the first comma are kept in
`display_text` for the editor but never counted. This stops a long list of guesses from "agreeing" with everything.

### 6.3 Flags (shown to the editor, never a rejection)

`same_as_english` (the answer equals the English headword, as the issue asks: borrowed words are real), `list` (alternatives
given), `same_network` (the agreeing installs came from the same network on the same day).

---

## 7. Endpoints

All under `/api/app/…` like the existing app endpoints: `X-Install-Id` required, JSON, no accounts, errors in the existing shape.

### 7.1 App

| | |
|---|---|
| `GET /api/app/translate/tasks?count=1..10` | Returns up to `count` words: `{ task, headword, part_of_speech, definition, example }`. `task` is an opaque, signed token (HMAC of concept, install and expiry, valid 24 h). Never returns other users' answers. |
| `POST /api/app/translate/answers` | `{ task, action: "answer" \| "skip", text?, consent_version }`. Always `202 { status: "received" }`, whether or not the answer agreed with another. `400` invalid text (with `details.invalid_characters`) or missing consent, `404` unknown or expired task, `409` already answered, `429` rate limited, `503` disabled. |
| `GET /api/app/translate/mine` *(later version)* | The install's own answers and their fate: `received` / `used` / `not_used`. Never shows another install's text. |

Why a signed `task`: an answer can only be sent for a word that was handed to that install. Nobody can send answers for arbitrary
concept ids, in particular not for words that are already public.

Why the answer never says "agreed": users must not learn what others typed, or they could copy it to push a wrong word through.
Agreement is then blind and independent.

### 7.2 Dashboard (admin session, new permission `translate.review`)

| | |
|---|---|
| `GET /api/admin/translate/queue?state=agreed&flag=&page=` | Proposals waiting for review, oldest first. |
| `GET /api/admin/translate/concepts/:id` | The English side (headword, definitions, examples), every proposal with its support count and flags. |
| `POST /api/admin/translate/proposals/:id/accept` | `{ text? }` (the editor may correct it). Creates the Mara entry as `pending` (section 5.3). |
| `POST /api/admin/translate/proposals/:id/reject` | `{ reason }`. |
| `POST /api/admin/translate/concepts/:id/hold` | Park a word (wrong English entry, needs a specialist). |
| `GET /api/admin/translate/stats` | Served, answered, agreed, accepted, rejected, acceptance rate, backlog. |

Permission: `translate.review` for `manager`, `editor`, `reviewer` (and `admin` through `*`). Publishing stays behind
`entries.publish`, as today. Everything is written to the audit log.

### 7.3 Public config and kill switch

`GET /api/public-config` gains `help_translate: true|false`, driven by a Worker variable. The app hides the screen when it is
false; the app endpoints answer `503 feature_disabled`. It ships **off**.

---

## 8. Abuse risks

| Risk | How it could happen | What stops or limits it | What remains |
|---|---|---|---|
| Junk or vandalism reaching "agreed" | Two colluding or fake installs type the same text | Nothing is ever published without an editor. Agreement only decides what editors look at first. Flags and a visible support count. | Editor time wasted on junk. Watch the rejection rate. |
| Many fake installs (random tokens) | A script makes up install ids | Per-IP limit (300/day) and per-install limit (50/day); agreement needs two distinct installs; same-network pairs are flagged. Later, if needed: Play Integrity attestation. | A determined attacker with many IPs. The editor gate still holds. |
| Copying others' answers | Users see what others typed and repeat it | They never see other answers; the response never reveals agreement. | None known. |
| Writing to the wrong word | An answer for an already-public word, to change it | Signed task tokens; the queue holds only words with no Mara entry; accept re-checks that. | None known. |
| Offensive text in answers | Insults or vulgar words typed as "translations" | Answers are shown only to staff in the dashboard, never to other users or publicly. Character rules. Editors decide. | Staff may see offensive text. |
| Offensive words *shown* to users | A vulgar English word handed out as a task | The queue is filled with the Word-of-the-Day screening, so such words are never served. | Words the English lists do not catch. |
| Reading the whole queue | A script collects tasks to learn the pending words | Limits, a few words per call, and the English word list is not secret. | Low value to an attacker. |
| Two editors accept different answers for one word | Simultaneous clicks | Compare-and-swap in the batch; the second gets `409`. | None. |
| Editors overwhelmed | Contributors outrun reviewers | Back-pressure (D6): stop giving out new words above 500 agreed and waiting. | Needs a rule for who reviews. |
| Wrong word that two people agree on | A common mistake or a regional spelling | Editor review; alternatives kept; acceptance rate tracked per release. | Some wrong words will be accepted. They go through the normal edit and audit tools. |
| Cost | Heavy use raises database writes | Limits, kill switch, reads without scans (section 12). | Check the account's D1 plan. |
| Identifying a person | Install hash plus timing | No IP, no device details, no name stored; the IP key is daily-salted and purged in 48 h. The app privacy policy is updated (section 9). | The install hash is a stable pseudonym until the proposal is closed. |

---

## 9. Privacy, consent and licence

Honest wording for the app policy (`dictionary/app-privacy.html`): the app sends the word you type, with a one-way fingerprint of
the install code, to the server; nothing is published automatically; reviewers see it; counts of requests per network and per
install are kept as keyed one-way fingerprints and deleted after about two days. The Google Play *Data safety* form also needs the
user-generated-content answer.

**Consent and licence (D3).** The Terms (§4) say a user who suggests a word grants "a non-exclusive, royalty-free licence to use,
edit, and publish that contribution as part of the dictionary". The app needs an equivalent screen the user accepts before the
first answer. The wording matters beyond this feature: it also decides what you may do with the dictionary later (for example
whether it may be licensed to others, which came up in the discussion about selling the API). A grant limited to "publish as part
of the dictionary" does not obviously cover that. Because thousands of contributions cannot be re-licensed afterwards without
asking everyone again, **the wording should be settled by someone qualified before the first public answer is collected**.
The app should also state that contributions are volunteered, can be rejected, and are not paid.

**Credit.** Suggestions already have `credit_opt_in` and the About screen has a Contributors section. Optional crediting by a
display name fits the same pattern, in a later version (D8).

---

## 10. Migration, seeding, rollout, rollback

1. `021_help_translate.sql` (additive). Time Travel bookmark first (`npx wrangler d1 time-travel info lexica`), run once.
   Rollback: `021_help_translate.down.sql` drops the three tables. Nothing existing is touched, so the rollback is clean.
2. Set a new Worker secret for signing task tokens (`npx wrangler secret put TRANSLATE_TASK_SECRET`), then deploy the Worker
   **after** the migration. Before it, the new endpoints answer `503 migration_required`, like 015–017.
3. **Fill the queue** with `POST /api/admin/translate/seed` (the dashboard's *Fill the queue* button), chunk by chunk until `done`.
   *Built differently from the first draft:* an admin endpoint instead of a local script, because the selection is one indexed
   SQL query, no dictionary data has to leave the database, and the maintainer can do it from the dashboard. Only English words
   that are `pending` (not archived) and have no Mara word are added; unsuitable words are caught when they are first served and
   put on hold. Re-running changes nothing.
4. Everything ships **off**: the flag is false and the app has no screen yet.
5. Pilot (D7), then widen.
6. **Undoing accepted words:** `merged_entry_id` and the audit log identify exactly the entries created from this feature, so a
   bad batch can be rolled back by a script, as the bulk-approve was designed to be.
7. **Kill switch:** set the Worker variable to false. The app hides the screen and the endpoints answer `503`.

---

## 11. Tests, written before the code (the repository's habit)

- **Hidden stays hidden.** After many answers and an agreement, the word is still absent from `/api/search`, `/api/word`,
  `/api/updates`, the snapshot, `/api/sitemap-words`, the browse pages and the Word of the Day.
- **Never published automatically:** no sequence of app calls changes any `entries` row.
- **Limits:** the 51st answer from one install and the 301st from one IP in a day are `429`; a different day resets.
- **Characters:** accepted and rejected examples, NFC and decomposed input, upper case, digraph edge cases, length 120/121, the
  offending characters named in the error.
- **Agreement:** two installs agree; one install twice does not; a retry does not double count; a list does not agree on its
  alternatives; the answer is byte-identical whether or not it agreed.
- **Signed tasks:** a forged, expired or other install's token is `404`; an answer for a word never served is refused.
- **Accept:** writes the entry and the translation, is atomic, `409` for the second editor, `superseded` for the others, audit
  row present; a concept that gained a Mara word meanwhile is not overwritten.
- **Flags:** same-as-English is flagged and still accepted into the queue.
- **Privacy:** no table holds a raw token or IP.
- **Migration:** up, down, up again; the Worker before the migration answers `503 migration_required`.
- **Kill switch and back-pressure.**

---

## 12. Capacity and cost

*Row reads:* a task call reads a few dozen rows (section 5.2). *Row writes:* an answer writes about six rows (proposal, submission,
recounts, queue row, two rate-limit counters). At 10,000 answers a day that is about 60,000 writes a day. As far as I know the
free D1 plan allows 100,000 a day, so **check which plan the account is on** before a wide launch.

*Illustration only; replace these with the pilot's numbers.* Say the real queue is Q ≈ 94,000 words (121,219 English words minus
27,134 approved; unmeasured, see Appendix A). Two answers per word means about 188,000 answers.

| Active contributors × answers each a day | Days to a first answer for every word |
|---|---|
| 100 × 20 | about 94 |
| 500 × 20 | about 19 |
| 1,000 × 30 | about 6 |

The scarce resource is **editors**. If half the words reach agreement, that is about 47,000 decisions: roughly 200 hours at 15
seconds each, 390 hours at 30. That is why back-pressure (D6) and a fast review screen (the English side, the proposals and
their counts on one page, accept and reject with one key) matter more than the app screen.

---

## 13. Phases and the go-gate

| Phase | What | Done when |
|---|---|---|
| 0 | This design approved; D1–D8 decided; native speaker confirms the characters; licence wording agreed | You say go |
| 1 | Migration 021, endpoints, seeding endpoint, tests (section 11), all behind the flag, **off** — **built** | Tests pass; flag off; nothing visible |
| 2 | Dashboard review tab and the `translate.review` permission — **built** | Editors can review test data |
| 3 | Android screen, consent text, offline retry of answers; privacy policy and Data safety updated | Works on a test build |
| 4 | Pilot: 30–50 testers, two weeks | Go/no-go (below) |
| 5 | Widen gradually; watch the numbers weekly | |

Suggested go/no-go for the pilot: at least 60% of agreed proposals accepted by editors; the median review takes under 30 seconds;
under 2% of answers fail the character check (otherwise the list is wrong); under 5% of calls get `429`; no accepted word later
reported as wrong more than a handful of times.

Later, not in this scope: asking users to **confirm** the imported Mara words that are still unverified, using the same
machinery; Play Integrity; a "my answers" screen; credit by name.

**Not doing, on purpose:** accounts, points or leaderboards (they reward quantity, not quality), showing other people's answers,
automatic publishing, a website version (the issue is about app users).

---

## 14. Reasoning behind the recommendations

- **D1 (accepting does not publish by itself).** Visibility belongs to the English entry. The English definitions of pending words
  have not been through review as far as the code shows, so a one-click "accept and publish" would publish unreviewed English. Two
  separate actions cost one extra click and remove the risk. If you know the English side is already vetted, D1 can be relaxed.
- **D2 (first word).** Exact-string agreement almost never happens for lists; any-overlap agreement lets a long list agree with
  anything. The first word is what readers see as "the" translation.
- **D5 (IP limit).** 300 a day per IP is generous for one person but small for a hostel, a school or one mobile-network address.
  Counting only answers and watching `429` in the pilot gives real data before changing the number.
- **D6 (back-pressure).** Without it, the pile of unreviewed words grows without bound and contributors' effort is wasted.

---

## Appendix A — measure before approving

Run these once. They only read.

**A1. How big is the real queue?** (from the `worker` folder; the same command style as before)

```sql
-- English words that are not public and have no Mara word at all: the queue
SELECT COUNT(*) AS queue FROM entries en
WHERE en.language_id = 1 AND en.status <> 'approved'
  AND NOT EXISTS (SELECT 1 FROM entries mr WHERE mr.concept_id = en.concept_id AND mr.language_id = 2);

-- Not public, but already carrying an (imported) Mara word that awaits review: NOT in the queue
SELECT COUNT(*) AS awaiting_review FROM entries en
WHERE en.language_id = 1 AND en.status <> 'approved'
  AND EXISTS (SELECT 1 FROM entries mr WHERE mr.concept_id = en.concept_id AND mr.language_id = 2);
```

**A2. Does the character list fit the Mara words you already have?** Save as `check-mara-chars.mjs` and run `node check-mara-chars.mjs`.
It downloads the public word list and reports how many existing Mara words would be rejected and which characters cause it.

```js
// (the rule is section 6.1)
const res = await fetch('https://api.example.invalid/api/sitemap-words?lang=mrh&offset=0&limit=45000');
const { words } = await res.json();
const LETTER = 'aw|ch|ng|[abdefhiklmnoprstuvyzâô]';
const OK = new RegExp(`^(?:${LETTER}|[ \\-',()])+$`, 'u');
const STRIP = new RegExp(`${LETTER}|[ \\-',()]`, 'gu');
let bad = 0; const chars = new Map();
for (const { word } of words) {
  const w = word.normalize('NFC').toLowerCase();
  if (OK.test(w) && /[a-zâô]/.test(w)) continue;
  bad++;
  for (const c of w.replace(STRIP, '')) chars.set(c, (chars.get(c) || 0) + 1);
}
console.log(`${bad} of ${words.length} existing Mara words would fail (${(100 * bad / words.length).toFixed(1)}%)`);
console.log('characters that cause it:', [...chars].sort((a, b) => b[1] - a[1]).slice(0, 25).map(([c, n]) => `${c} ×${n}`).join('  '));
```

Result on 2026-11-25 (production, 27,135 Mara headwords): 982 fail (3.6%), all on brackets, slashes, dots, digits and English-spelled loanwords; none on a Mara letter. D4 is settled.

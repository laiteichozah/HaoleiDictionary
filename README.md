# Haolei English–Mara Dictionary · Open Source

Haolei is a dictionary website and API with an editorial dashboard, searchable public entries, static approved metadata, offline-oriented sync, and Mara language support. Original project maintainer: Laitei. The dictionary is a community contribution, with thanks to the entire Mara language community and its contributors; it is not the work of one individual alone. This repository is the independent Apache-2.0 source edition, approved for public release by the project maintainer. It contains software and synthetic test fixtures only. It is not the live deployment repository and does not contain the dictionary corpus.

Project: [Haolei English–Mara Dictionary](https://dic.marareih.org/) · [Android app](https://play.google.com/store/apps/details?id=org.marareih.haolei).

Haolei is a volunteer-maintained, free, non-profit language-preservation project. This source edition enables developers to study, test, and contribute to the dictionary software without accessing production systems or community data.

## Source and architecture

- `dictionary/`: browser application, static pages, no advertising, local preferences/search cache, configurable donation links.
- `functions/`: Cloudflare Pages gateway, word pages, alphabetic browse and XML sitemap; cache-aware and bounded routes.
- `worker/`: D1 schema/migrations, Worker API, access controls, delta and approved-snapshot architecture, data-import tooling, offline unit and integration tests.
- `dashboard/`: protected editorial interface using a service binding; no real administrator is seeded.
- `examples/`: inactive configuration examples only.

Production origins, service identifiers, database and rate-limit IDs, account references and signing configuration have been replaced by safe examples. Artwork consists of neutral review placeholders, not the production logo or avatar collection. No real dictionary corpus, backups, state, editor identifiers, credentials, account cache, compiled binary or Git history is included.

## Local development only

Use Node.js 22 or later and npm. No Cloudflare login, cloud credentials, remote database or actual dictionary corpus is required for the tests.

```sh
cd worker
npm ci
npm test
```

These tests replay migrations in throwaway local SQLite and exercise public API, editorial permissions, local Word of the Day/sync, real Pages rendering, privacy and anti-ad behavior. A small existing synthetic test fixture can be generated with `node test/helpers/make-local-seed.mjs`. It exists to test schemas and UI, not to serve as a Mara learning resource; do not treat test text as verified lexical data.

### Run a complete local review stack (from the extracted project root)

Use three terminals, with this extracted root as the working directory. Install dependencies and initialize a **fresh** disposable D1 fixture first; no real corpus, current account, default admin or cloud login is necessary.

```sh
npm ci --prefix worker --no-audit --no-fund
node worker/scripts/setup-local-review.mjs
```

To reuse a fixture already initialized in this copy, skip the setup command. To start the local API in terminal 1:

```sh
cd worker
npx --no-install wrangler dev --local --ip 127.0.0.1 --port 18787 --persist-to .local-d1 --var DICTIONARY_INTERNAL_TOKEN:local-fixture-token-only
```

Terminal 2, **from project root** (the project-local Wrangler dependency is used):

```sh
node worker/node_modules/wrangler/bin/wrangler.js pages dev dictionary --ip 127.0.0.1 --port 18788 --binding DICTIONARY_INTERNAL_TOKEN=local-fixture-token-only
```

Terminal 3, **from project root**:

```sh
cd dashboard
node ../worker/node_modules/wrangler/bin/wrangler.js dev --local --ip 127.0.0.1 --port 18789
```

The root Pages configuration automatically binds the API to the already-running **local** Worker; verify Wrangler reports the binding as connected. Open http://127.0.0.1:18788/ and search for the test fixture 'water'. Direct API calls without the explicit local token are rejected; the browser calls the same-origin Pages gateway, which forwards only through the service binding. Without a configured dashboard Turnstile secret it intentionally returns 503 (no automatic bypass, no default admin). The synthetic token above is for disposable local test use only: never deploy it, and do not add credentials to checked-in config. Do not attempt live Turnstile or email flows in the local review. Browser pages may reference external font/Turnstile resources; use offline/browser network blocking if a strictly offline visual review is required.

The fixture runner refuses existing state, runs migrations in numeric order (including migrations 091, 092 and 093) and seeds test-only examples. All generated local state is excluded from the source archive. To run the synthetic benchmark from worker/, use `node --import ./test/helpers/register.mjs scripts/benchmark-public-reads.mjs src/worker.js`. This compares the same current implementation as a reproducibility check, not a production performance claim. A different authorized local baseline can be supplied; never use a remote URL or real corpus.

The static asset mount `worker/static-snapshot/` contains no release data. Create candidate metadata using the documented local builders once a rights-cleared corpus has been authorized. If assets are missing, the Worker fails closed rather than querying an unrelated production database.

Do not run remote import, migration, snapshot or deployment commands from this source edition. Remote-capable import pull, migration, analytics and snapshot refresh entrypoints are disabled in this copy; offline import plans and snapshot-building logic are retained for review only; any later use requires a separately authorized source file, database, scoped credentials, data license and quota budget. Never commit `.dev.vars`, credentials, real administrator details, private exports or generated snapshots.

The Android App Links example in `examples/assetlinks.example.json` deliberately has no valid fingerprint and is not deployed at `/.well-known/assetlinks.json`. The website continues to have no advertising; donation URLs are inactive placeholder destinations in this copy, to be configured only by a future maintainer. Existing website privacy/no-ad regression checks remain.

## Code license — Apache License 2.0

The maintainer selected Apache-2.0 for original software source code to the extent the copyright holders have authority to grant it. See [LICENSE](LICENSE) and [NOTICE](NOTICE). The license grant is code-only: dictionary datasets, translations, definitions, examples, imported material, site content, branding, logos, fonts, marks and separately licensed third-party code are not covered by this blanket grant. Existing third-party terms and notices apply. No public data license is granted by this source release.

The dictionary is community-contributed and may include separately authorized third-party material. The full dataset is not included or licensed by this repository. See [Data provenance](DATA-PROVENANCE.md) and [Third-party notices](THIRD-PARTY-NOTICES.md).

See [Administrator security review](docs/admin-security-rollout.md) for the local-only security changes. For a fresh isolated source edition only, after fixture setup and before starting Wrangler, run `node worker/test/admin-security-d1-smoke.mjs seed`. With the documented local Worker running, run `node worker/test/admin-security-d1-smoke.mjs test`; stop the local Worker, then run `node worker/test/admin-security-d1-smoke.mjs verify`. These commands use only disposable synthetic users and 127.0.0.1. Never use a real account or database.

The separate own-session Active Devices feature and its country-only privacy boundaries are described in [Active Devices review](docs/active-devices-rollout.md).

For the additional Active Devices loopback smoke, after the 091 auth smoke succeeds, run the local dashboard on port 18789 with the local-only CLI flag `--var TURNSTILE_SECRET:synthetic-local-gate-only` (do not configure a live Turnstile secret). Run `node worker/test/active-devices-d1-smoke.mjs` from project root. It generates a synthetic local gate cookie without network access, validates the dashboard UI HTML and real proxied own-session API, then signs out only synthetic sessions. Stop both servers after the test. This is test-only, not a live gate bypass.

The optional Authenticator TOTP feature and local-only security boundaries are described in [Authenticator 2FA review](docs/admin-totp-rollout.md). No encryption key or real enrollment is contained in this source copy.

For the additional Authenticator smoke after the synthetic 091/092 flows, use a randomly generated **test-only** 32-byte base64 `ADMIN_MFA_ENCRYPTION_KEY` via ephemeral local Wrangler CLI configuration, never store it in the source. Start the local dashboard with the documented synthetic gate CLI option and run `node worker/test/admin-totp-d1-smoke.mjs`. Stop the local Worker and restart without that test key to check `node worker/test/admin-totp-d1-smoke.mjs missing`. Stop both local servers when finished. No real key, email, authenticator or external service is used or printed.

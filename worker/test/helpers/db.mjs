// Builds a throwaway database by replaying the repository's own migrations, so
// the tests exercise the real DDL (000 core schema + 006-013 + 014 foundations).
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { D1Shim } from './d1.mjs';

const MIGRATIONS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../migrations');

export const BASE_MIGRATIONS = [
  '000_core_lexica_schema.sql',
  '006_lexica_workflow_tables.sql',
  '007_lexica_enrichment_schema.sql',
  '008_admin_profiles.sql',
  '009_auth_rbac.sql',
  '010_registration_otp.sql',
  '011_feedback.sql',
  '012_otp_email_rate_limit.sql',
  '013_admin_badges.sql',
];

export function readMigration(name) {
  return readFileSync(path.join(MIGRATIONS, name), 'utf8');
}

export function applyMigration(db, name) {
  db.sqlite.exec(readMigration(name));
}

/**
 * @param {{ foundations?: boolean }} [opts]  foundations=false builds the schema as it
 *   was BEFORE migration 014 (used to show the "before" behaviour in tests).
 */
export function createTestDb(opts = {}) {
  const foundations = opts.foundations ?? process.env.WITHOUT_014 !== '1';
  const db = new D1Shim();
  for (const m of BASE_MIGRATIONS) applyMigration(db, m);
  if (foundations) applyMigration(db, '014_foundations.sql');
  applyMigration(db, '091_admin_security.sql');
  applyMigration(db, '092_active_devices.sql');
  applyMigration(db, '093_admin_totp.sql');
  return db;
}

// ── Seed data ───────────────────────────────────────────────────────────────
// Mirrors the awkward shapes found in production on 2026-11-13: space-format
// timestamps from the import, ISO from the admin API, never-published pending
// rows, an ever-published-then-pending row, and the duplicated "hello" sense.
//
// updated_at values are written LAST (after all child rows) because the 014
// triggers legitimately bump them whenever a child row is inserted.
export const T = {
  hello:     '2026-06-26 14:42:42',            // space format (import)
  water:     '2026-07-11T15:14:33.594Z',
  tie_a:     '2026-07-01T00:00:00.000Z',       // waterfall  (same instant ...)
  tie_b:     '2026-07-01T00:00:00.000Z',       // liquid     (... as this one)
  cat:       '2026-03-01 10:00:00',            // pending but ever approved, space format
  tree:      '2026-08-01T00:00:00.000Z',       // archived
  dog:       '2026-02-01 00:00:00',            // pending, never public
  zebra:     '2026-02-01 00:00:00',
};

export function seedDictionary(db) {
  const s = db.sqlite;
  const concept = (id) => s.prepare("INSERT INTO concepts (id, uuid, created_at) VALUES (?, ?, '2026-01-01 00:00:00')").run(id, `c-${id}`);
  const entry = (id, cid, lang, headword, status, extra = {}) => s.prepare(`
    INSERT INTO entries (id, uuid, headword, language_id, status, version, approved_by, approved_at, updated_by, created_at, concept_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'seed@test', '2026-01-01 00:00:00', ?)`)
    .run(id, `e-${id}`, headword, lang, status, extra.version ?? 1, extra.approved_by ?? null, extra.approved_at ?? null, cid);
  const meaning = (id, entryId, pos, def, order = 0) => s.prepare(
    'INSERT INTO meanings (id, uuid, entry_id, part_of_speech, definition, display_order) VALUES (?, ?, ?, ?, ?, ?)')
    .run(id, `m-${id}`, entryId, pos, def, order);
  const example = (id, meaningId, sentence, order = 0) => s.prepare(
    'INSERT INTO examples (id, meaning_id, language_id, sentence, display_order) VALUES (?, ?, 2, ?, ?)')
    .run(id, meaningId, sentence, order);

  const OK = { approved_by: 'seed@test', approved_at: '2026-06-26T14:42:42.739Z' };

  // c1 hello / samaw - approved, DUPLICATED sense (meanings 1 and 2), space-format clock
  concept(1); entry(1, 1, 1, 'hello', 'approved', { ...OK, version: 3 }); entry(2, 1, 2, 'samaw', 'approved', OK);
  meaning(1, 1, 'interjection', 'A common greeting.', 0); example(1, 1, 'Samaw!');
  meaning(2, 1, 'interjection', 'A common greeting.', 1); example(2, 2, 'Samaw!');

  // c2 water / ti - approved, one sense, one example, synonym -> liquid
  concept(2); entry(3, 2, 1, 'water', 'approved', { ...OK, version: 3 }); entry(4, 2, 2, 'ti', 'approved', OK);
  meaning(3, 3, 'noun', 'A clear liquid.', 0); example(3, 3, 'Ti a dei.');

  // c7 waterfall / ti-zing - approved, no meaning yet
  concept(7); entry(13, 7, 1, 'waterfall', 'approved', OK); entry(14, 7, 2, 'ti-zing', 'approved', OK);

  // c8 liquid / tia - approved, same instant as waterfall (exercises cursor tie-break)
  concept(8); entry(15, 8, 1, 'liquid', 'approved', OK); entry(16, 8, 2, 'tia', 'approved', OK);
  meaning(4, 15, 'noun', 'A substance that flows.', 0);
  s.prepare("INSERT INTO relationships (source_entry_id, target_entry_id, relationship_type) VALUES (3, 15, 'synonym')").run();
  s.prepare("INSERT INTO relationships (source_entry_id, target_entry_id, relationship_type) VALUES (3, 1, 'antonym')").run();

  // c3 cat - pending NOW but approved_at set (was public once)
  concept(3); entry(5, 3, 1, 'cat', 'pending', OK); entry(6, 3, 2, 'miezao', 'pending', OK);
  // c4 dog - pending, never public
  concept(4); entry(7, 4, 1, 'dog', 'pending'); entry(8, 4, 2, 'ui', 'pending');
  // c5 tree - archived (was public)
  concept(5); entry(9, 5, 1, 'tree', 'archived', OK); entry(10, 5, 2, 'thing', 'archived', OK);
  // c6 zebra - pending, English only (no Mara word yet)
  concept(6); entry(11, 6, 1, 'zebra', 'pending');

  const clock = (entryIds, ts) => s.prepare(`UPDATE entries SET updated_at = ? WHERE id IN (${entryIds.join(',')})`).run(ts);
  clock([1, 2], T.hello);
  clock([3, 4], T.water);
  clock([13, 14], T.tie_a);
  clock([15, 16], T.tie_b);
  clock([5, 6], T.cat);
  clock([9, 10], T.tree);
  clock([7, 8, 11], T.dog);
}

// ── Admin session helper ────────────────────────────────────────────────────
import { createHash, randomBytes } from 'node:crypto';

export function addAdmin(db, { role = 'admin', email = `${role}@example.test`, status = 'approved' } = {}) {
  const info = db.sqlite.prepare(`
    INSERT INTO admin_users (email, role, status, username, display_name, approved_at)
    VALUES (?, ?, ?, ?, ?, '2026-01-01 00:00:00')`).run(email, role, status, role + '_user', role + ' user');
  const userId = Number(info.lastInsertRowid);
  const token = randomBytes(24).toString('base64url');
  const hash = createHash('sha256').update(token).digest('hex');
  db.sqlite.prepare('INSERT INTO admin_sessions (token_hash, user_id, expires_at, user_agent) VALUES (?, ?, ?, ?)')
    .run(hash, userId, new Date(Date.now() + 86_400_000).toISOString(), 'test');
  return { userId, email, role, cookie: `admin_session=${token}` };
}

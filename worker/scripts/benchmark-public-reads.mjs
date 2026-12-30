// Local synthetic D1 benchmark. Supply the path to an authorized local baseline worker; no production corpus required.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import worker from '../src/worker.js';
import { applyMigration, createTestDb, readMigration, seedDictionary } from '../test/helpers/db.mjs';

if (!process.argv[2]) throw new Error('Pass the path to the baseline worker/src/worker.js');
const baseline = (await import(pathToFileURL(resolve(process.argv[2])).href)).default;
const require = createRequire(import.meta.url);
const { Miniflare, convertV4MiniflareOptions } = createRequire(require.resolve('wrangler/package.json'))('miniflare');
const emulator = new Miniflare(convertV4MiniflareOptions({
  cf: false,
  workers: [{
    name: 'public-read-fixture', modules: true, compatibilityDate: '2024-12-01',
    script: 'export default { fetch: () => new Response("local fixture") }',
    d1Databases: { DB: 'public-read-fixture' },
  }],
}));

async function insertRows(db, fixture, table, columns) {
  const placeholders = columns.map(() => '?').join(', ');
  const insert = `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${placeholders})`;
  const rows = fixture.rows(`SELECT ${columns.join(', ')} FROM ${table}`);
  await db.batch(rows.map(row => db.prepare(insert).bind(...columns.map(column => row[column]))));
}

async function seed(db) {
  const fixture = createTestDb();
  for (const name of ['016_snapshots.sql', '018_translations_index.sql', '019_translations_change_clock.sql', '022_approved_headword_index.sql']) {
    applyMigration(fixture, name);
  }
  seedDictionary(fixture);
  const schema = fixture.rows(`
    SELECT sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'
    AND name NOT IN ('entries_fts_data', 'entries_fts_idx', 'entries_fts_docsize', 'entries_fts_config') ORDER BY rowid
  `);
  await db.batch(schema.map(({ sql }) => db.prepare(sql)));
  await insertRows(db, fixture, 'languages', ['id', 'code', 'iso639_3', 'name', 'native_name', 'script', 'direction', 'is_active']);

  const input = { entries: Array.from({length: 1000}, (_, i) => ({english_word: 'synthetic-benchmark-' + i, mara_word: '', status: 'pending'})) };
  console.log('Using synthetic benchmark rows only; not representative of production corpus.');
  const prefixes = ['synthetic-fixture-mrh-'];
  const data = input.entries.map((word, i) => {
    const n = i + 100;
    return {
      n, enId: n * 2, mrhId: n * 2 + 1, english: word.english_word,
      mara: i < 19000 ? `${prefixes[i % prefixes.length]}${String(i).padStart(5, '0')}` : word.status === 'approved' ? word.mara_word : '',
      approved: i < 19000 || word.status === 'approved' ? 'approved' : 'pending',
    };
  });
  for (let start = 0; start < data.length; start += 500) {
    const chunk = JSON.stringify(data.slice(start, start + 500));
    await db.batch([
      db.prepare(`INSERT INTO concepts(id, uuid)
        SELECT value->>'n', 'bench-c-'||(value->>'n') FROM json_each(?)`).bind(chunk),
      db.prepare(`INSERT INTO entries(id, uuid, headword, language_id, status, concept_id)
        SELECT value->>'enId', 'bench-en-'||(value->>'n'), value->>'english', 1, value->>'approved', value->>'n' FROM json_each(?)`).bind(chunk),
      db.prepare(`INSERT INTO entries(id, uuid, headword, language_id, status, concept_id)
        SELECT value->>'mrhId', 'bench-mrh-'||(value->>'n'), value->>'mara', 2, value->>'approved', value->>'n'
        FROM json_each(?) WHERE COALESCE(value->>'mara', '') <> ''`).bind(chunk),
      db.prepare(`INSERT INTO meanings(id, uuid, entry_id, part_of_speech, definition)
        SELECT 1000+(value->>'n'), 'bench-m-'||(value->>'n'), value->>'enId', 'noun', 'Fixture definition'
        FROM json_each(?) WHERE value->>'approved' = 'approved'`).bind(chunk),
    ]);
  }
  await insertRows(db, fixture, 'concepts', ['id', 'uuid']);
  await insertRows(db, fixture, 'entries', ['id', 'uuid', 'headword', 'language_id', 'status', 'created_at', 'updated_at', 'concept_id']);
  await insertRows(db, fixture, 'meanings', ['id', 'uuid', 'entry_id', 'part_of_speech', 'definition', 'display_order']);
  await insertRows(db, fixture, 'examples', ['id', 'meaning_id', 'language_id', 'sentence', 'display_order']);
  await insertRows(db, fixture, 'relationships', ['id', 'source_entry_id', 'target_entry_id', 'relationship_type']);
}

async function read(db, implementation, path) {
  const queries = [];
  const measured = {
    prepare(sql) {
      return {
        bind(...values) {
          const all = async () => {
            const reply = await db.prepare(sql).bind(...values).all();
            queries.push({ sql, values, rows: reply.meta.rows_read });
            return reply;
          };
          return { all, first: async () => (await all()).results[0] || null };
        },
      };
    },
  };
  const response = await implementation.fetch(new Request(`https://local.test${path}`), { DB: measured, LOG_REQUESTS: '0' }, {});
  return { status: response.status, body: await response.json(), queries, rows: queries.reduce((sum, query) => sum + query.rows, 0) };
}

async function explain(db, path, phase, { queries }) {
  for (const { sql, values } of queries) {
    const { results } = await db.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...values).all();
    console.log(JSON.stringify({ path, phase, plan: results.map(row => row.detail) }));
  }
}

const paths = [
  '/api/search?q=water&lang=en', '/api/search?q=w&lang=en', '/api/search?q=i%20am&lang=en',
  '/api/search?q=samaw&lang=mrh', '/api/search?q=ti&lang=mrh', '/api/search?q=t&lang=mrh',
  '/api/search?q=ch%C3%B4&lang=mrh', '/api/search?q=ti&lang=mrh&limit=2&offset=6',
  '/api/search?q=ti-&lang=mrh', '/api/search?q=ti-_&lang=mrh', '/api/search?q=ti&lang=mrh&offset=30000',
  '/api/suggest?q=ti&lang=mrh', '/api/word?q=water&lang=en', '/api/word?q=ti&lang=mrh', '/api/word?q=unknown&lang=mrh',
  '/api/browse?letter=t&lang=mrh', '/api/sitemap-words?lang=mrh&limit=1', '/api/sitemap-words?lang=mrh',
];
const sitemapPaths = paths.filter(path => path.startsWith('/api/sitemap-words?'));

try {
  const db = await emulator.getD1Database('DB');
  await seed(db);
  const { results: fixture } = await db.prepare('SELECT language_id, status, COUNT(*) AS entries FROM entries GROUP BY 1, 2').all();
  console.log(JSON.stringify({ fixture }));
  const original = new Map();
  for (const path of paths) {
    const before = await read(db, baseline, path);
    original.set(path, before);
    const after = await read(db, worker, path);
    console.log(JSON.stringify({ path, before: before.rows, after: after.rows, equal: JSON.stringify(before.body) === JSON.stringify(after.body) }));
    if (before.status !== 200 || after.status !== 200) throw new Error(`Failed to benchmark ${path}`);
    if (/q=(samaw|ti-&|w&)|sitemap-words.*limit=1/.test(path)) {
      await explain(db, path, 'before', before);
      await explain(db, path, 'after', after);
    }
  }
  await db.prepare(readMigration('023_sitemap_headword_order.sql')).run();
  for (const path of sitemapPaths) {
    const after = await read(db, worker, path);
    console.log(JSON.stringify({ path, with023: after.rows, equal: JSON.stringify(original.get(path).body) === JSON.stringify(after.body) }));
    await explain(db, path, 'with023', after);
  }

  // Check the FTS maintenance step separately. The local D1 counters do not expose
  // the work inside an FTS5 rebuild, so they cannot estimate its billing impact.
  const rebuilt = createTestDb();
  applyMigration(rebuilt, '024_repair_entries_fts.sql');
  const triggers = rebuilt.rows(`SELECT name, sql FROM sqlite_master WHERE type = 'trigger'
    AND name IN ('trg_entries_fts_after_update', 'trg_entries_fts_after_delete') ORDER BY name`);
  await db.batch([
    ...triggers.map(({ name }) => db.prepare(`DROP TRIGGER ${name}`)),
    ...triggers.map(({ sql }) => db.prepare(sql)),
    db.prepare("INSERT INTO entries_fts(entries_fts) VALUES ('rebuild')"),
    db.prepare("INSERT INTO entries_fts(entries_fts, rank) VALUES ('integrity-check', 1)"),
  ]);
  console.log(JSON.stringify({ rebuildFixture: 'passed external-content integrity check' }));
} finally {
  await emulator.dispose();
}

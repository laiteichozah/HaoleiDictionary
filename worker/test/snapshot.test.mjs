// F1 - the dictionary snapshot, built by a cron Worker on the Workers FREE plan
// (10 ms CPU and 50 subrequests per invocation, D1 and R2 calls included). Written BEFORE the implementation.
//
//   node --import ./test/helpers/register.mjs --test test/snapshot.test.mjs
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import worker from '../src/worker.js';
import { createTestDb, seedDictionary, applyMigration, readMigration } from './helpers/db.mjs';
import { makeEnv, call, callRaw, stubNetwork } from './helpers/app.mjs';
import { fakeR2, countingDb } from './helpers/r2.mjs';
import { validate } from './helpers/schema.mjs';
import { runSnapshotTick, snapshotConfig, SQL } from '../src/snapshot.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MIN5 = 5 * 60_000;
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

let restoreNetwork;
before(() => { restoreNetwork = stubNetwork(); });
after(() => restoreNetwork());

/** A seeded database (4 approved entries: hello, water, waterfall, liquid), an in-memory R2 and a tick driver. */
function setup(extraEnv = {}, { migrate = true, db = createTestDb() } = {}) {
  applyMigration(db, '015_app_feedback.sql');
  if (migrate) { applyMigration(db, '016_snapshots.sql'); applyMigration(db, '017_content_features.sql'); }
  seedDictionary(db);
  const r2 = fakeR2();
  const env = makeEnv(db, { SNAPSHOTS: r2, ...extraEnv });
  let now = Date.UTC(2026, 10, 13, 12, 0, 0);
  const tick = async () => { const r = await runSnapshotTick(env, now); now += MIN5; return r; };
  /** run ticks until the job has nothing left to do; returns the actions seen */
  const drain = async (max = 120) => {
    const seen = [];
    for (let i = 0; i < max; i++) {
      const r = await tick();
      seen.push(r.action);
      if (['idle', 'throttled', 'backoff', 'disabled', 'migration_required'].includes(r.action)) break;
    }
    return seen;
  };
  return { db, r2, env, tick, drain, advance: (ms) => { now += ms; }, clock: () => now };
}

/** add n extra approved English+Mara entries (concept ids 100..) */
function addApproved(db, n, firstId = 100) {
  const s = db.sqlite;
  for (let i = 0; i < n; i++) {
    const c = firstId + i;
    s.prepare("INSERT INTO concepts (id, uuid, created_at) VALUES (?, ?, '2026-01-01 00:00:00')").run(c, `c-${c}`);
    s.prepare("INSERT INTO entries (id, uuid, headword, language_id, status, version, approved_by, approved_at, updated_by, created_at, concept_id, updated_at) VALUES (?, ?, ?, 1, 'approved', 1, 'seed@test', '2026-06-26T14:42:42.739Z', 'seed@test', '2026-01-01 00:00:00', ?, '2026-05-01T00:00:00.000Z')")
      .run(1000 + c * 2, `e-${1000 + c * 2}`, `word${c}`, c);
    s.prepare("INSERT INTO entries (id, uuid, headword, language_id, status, version, approved_by, approved_at, updated_by, created_at, concept_id, updated_at) VALUES (?, ?, ?, 2, 'approved', 1, 'seed@test', '2026-06-26T14:42:42.739Z', 'seed@test', '2026-01-01 00:00:00', ?, '2026-05-01T00:00:00.000Z')")
      .run(1001 + c * 2, `e-${1001 + c * 2}`, `mara${c}`, c);
    s.prepare("INSERT INTO meanings (entry_id, uuid, part_of_speech, definition, display_order) VALUES (?, ?, 'noun', ?, 0)").run(1000 + c * 2, `m-${c}`, `definition ${c}`);
  }
  s.prepare("UPDATE entries SET updated_at = '2026-05-01T00:00:00.000Z' WHERE concept_id >= ?").run(firstId);   // undo trigger bumps
}

const bump = (db, i) => db.sqlite.prepare('UPDATE entries SET updated_at = ? WHERE id = 3').run(`2026-12-${String(10 + i).padStart(2, '0')}T00:00:00.000Z`);

async function fetchSnapshot(env) {
  const info = await call(env, '/api/snapshot');
  assert.equal(info.status, 200, info.text);
  const file = await callRaw(env, new URL(info.json.url).pathname);
  assert.equal(file.status, 200);
  return { info: info.json, file: file.bytes, data: JSON.parse(gunzipSync(file.bytes).toString('utf8')) };
}

// ─────────────────────────────────────────────────────────── migration 016
describe('migration 016', () => {
  test('creates snapshots + the partial index; idempotent; down removes them', () => {
    const db = createTestDb();
    applyMigration(db, '016_snapshots.sql');
    applyMigration(db, '016_snapshots.sql');                                   // second run is a no-op
    const names = () => db.rows("SELECT name FROM sqlite_master WHERE name IN ('snapshots','idx_snapshots_status','idx_entries_approved_concept')").map((r) => r.name).sort();
    assert.deepEqual(names(), ['idx_entries_approved_concept', 'idx_snapshots_status', 'snapshots']);
    db.sqlite.exec(readMigration('016_snapshots.down.sql'));
    assert.deepEqual(names(), []);
    applyMigration(db, '016_snapshots.sql');
    assert.equal(names().length, 3);
  });

  test('each chunk reads through the tiny partial index (never a scan of the 121k pending rows)', () => {
    const { db } = setup();
    assert.ok(SQL.page && /idx_entries_approved_concept/.test(SQL.page), 'page SQL is pinned to the partial index');
    const plan = db.rows(`EXPLAIN QUERY PLAN ${SQL.page}`.replace(/\?1/g, '0').replace(/\?2/g, '10')).map((r) => r.detail).join('\n');
    assert.match(plan, /idx_entries_approved_concept/);
    assert.doesNotMatch(plan, /SCAN e\b(?! USING)|idx_entries_language_id/, plan);
  });
});

// ─────────────────────────────────────────────────── building a snapshot
describe('building and publishing', () => {
  test('a small dictionary is published by ONE cron run', async () => {
    const { drain, r2 } = setup();
    assert.deepEqual(await drain(), ['published', 'idle']);
    assert.deepEqual(r2.keys(), ['snapshot-v1.json.gz'], 'no temporary parts left behind');
  });

  test('a big one is built across several runs: chunk, chunk, ... then one merge', async () => {
    const { drain } = setup({ SNAPSHOT_CHUNK: '2' });
    assert.deepEqual(await drain(), ['chunk', 'chunk', 'published', 'idle']);
  });

  test('GET /api/snapshot -> {version,data_updated_at,entries,bytes,sha256,url} and the file matches its sha256', async () => {
    const { drain, env } = setup({ SNAPSHOT_CHUNK: '3' });
    await drain();
    const { info, file } = await fetchSnapshot(env);
    assert.deepEqual(Object.keys(info).sort(), ['bytes', 'data_updated_at', 'entries', 'sha256', 'url', 'version']);
    assert.equal(info.version, 1);
    assert.equal(info.entries, 4);
    assert.equal(info.bytes, file.length, 'bytes is the size of the downloaded .gz');
    assert.equal(info.sha256, sha256(file), 'sha256 verifies the downloaded file');
    assert.match(info.url, /^https:\/\/[^/]+\/api\/snapshot\/snapshot-v1\.json\.gz$/);
    assert.equal(info.data_updated_at, '2026-08-01T00:00:00.000Z', 'the change clock the build started from (the newest seed row)');
  });

  test('the snapshot has the agreed shape: top-level fields and meanings[{id,part_of_speech,definition,examples,synonyms,antonyms}]', async () => {
    const { drain, env } = setup({ SNAPSHOT_CHUNK: '2' });
    await drain();
    const { data } = await fetchSnapshot(env);
    assert.deepEqual(Object.keys(data), ['version', 'data_updated_at', 'entries']);
    assert.equal(data.version, 1);
    assert.deepEqual(data.entries.map((e) => e.id), [1, 2, 7, 8], 'one entry per approved concept, ordered by id');
    const water = data.entries.find((e) => e.id === 2);
    assert.deepEqual(Object.keys(water), ['id', 'english_word', 'mara_word', 'part_of_speech', 'pronunciation', 'alternative_spellings', 'etymology', 'grammar', 'notes', 'updated_at', 'meanings', 'categories']);
    assert.equal(water.english_word, 'water'); assert.equal(water.mara_word, 'ti'); assert.equal(water.part_of_speech, 'noun');
    assert.equal(water.updated_at, '2026-07-11T15:14:33.594Z');
    assert.deepEqual(water.meanings, [{ id: 3, part_of_speech: 'noun', definition: 'A clear liquid.', examples: ['Ti a dei.'], translations: [], synonyms: ['liquid'], antonyms: ['hello'] }]);
    for (const e of data.entries) assert.match(e.updated_at, ISO, 'updated_at is ISO-8601 even for legacy space-format rows');
    assert.deepEqual(water.alternative_spellings, []);
    assert.equal(water.pronunciation, null); assert.equal(water.etymology, null);
  });

  test('the file format is DOCUMENTED in openapi.json (components.schemas.SnapshotFile) and the real file validates against it', async () => {
    const { drain, env, db } = setup({ SNAPSHOT_CHUNK: '2' });
    db.sqlite.prepare("INSERT INTO pronunciations (entry_id, accent, ipa, audio_url, is_default) VALUES (3, 'UK', '/ˈwɔːtə/', 'https://cdn.example/water.ogg', 1)").run();
    db.sqlite.prepare("INSERT INTO etymologies (entry_id, origin_language, origin_word, description) VALUES (3, 'Old English', 'wæter', 'x')").run();
    await drain();
    const spec = (await call(env, '/api/openapi.json')).json;
    assert.ok(spec.components.schemas.SnapshotFile, 'SnapshotFile schema documented');
    const { data } = await fetchSnapshot(env);
    assert.deepEqual(validate(spec, { $ref: '#/components/schemas/SnapshotFile' }, data), []);
  });

  test('pronunciation URLs, etymology and grammar/notes are included when they exist', async () => {
    const { drain, env, db } = setup();
    db.sqlite.prepare("INSERT INTO pronunciations (entry_id, accent, ipa, audio_url, is_default) VALUES (3, 'UK', '/ˈwɔːtə/', 'https://cdn.example/water.ogg', 1)").run();
    db.sqlite.prepare("INSERT INTO etymologies (entry_id, origin_language, origin_word, description) VALUES (3, 'Old English', 'wæter', 'From Proto-Germanic.')").run();
    db.sqlite.prepare("UPDATE meanings SET grammar_note = 'uncountable', usage_note = 'often plural in idioms' WHERE id = 3").run();
    await drain();
    const water = (await fetchSnapshot(env)).data.entries.find((e) => e.id === 2);
    assert.deepEqual(water.pronunciation, { ipa: '/ˈwɔːtə/', audio_url: 'https://cdn.example/water.ogg', accent: 'UK' });
    assert.deepEqual(water.etymology, { origin_language: 'Old English', origin_word: 'wæter', description: 'From Proto-Germanic.' });
    assert.equal(water.grammar, 'uncountable'); assert.equal(water.notes, 'often plural in idioms');
  });

  test('ONLY approved entries: pending, archived and un-published ones never appear', async () => {
    const { drain, env, db } = setup({ SNAPSHOT_MIN_INTERVAL_MIN: '0' });
    await drain();
    assert.deepEqual((await fetchSnapshot(env)).data.entries.map((e) => e.english_word), ['hello', 'water', 'waterfall', 'liquid']);
    db.sqlite.prepare("UPDATE entries SET status = 'pending', updated_at = '2026-12-01T00:00:00.000Z' WHERE concept_id = 8").run();   // un-publish liquid
    await drain();
    const second = await fetchSnapshot(env);
    assert.equal(second.info.version, 2);
    assert.deepEqual(second.data.entries.map((e) => e.english_word), ['hello', 'water', 'waterfall']);
  });

  test('Mara text is NFC in the file (a decomposed a + U+0302 becomes â) and accents are kept', async () => {
    const { drain, env, db } = setup();
    db.sqlite.prepare("UPDATE entries SET headword = ? WHERE id = 2").run('tlâh ô');
    db.sqlite.prepare("UPDATE entries SET updated_at = '2026-08-01T00:00:00.000Z'").run();
    await drain();
    const hello = (await fetchSnapshot(env)).data.entries.find((e) => e.id === 1);
    assert.equal(hello.mara_word, 'tlâh ô');
  });

  test('an empty dictionary still yields a valid snapshot', async () => {
    const { drain, env, db } = setup();
    db.sqlite.prepare("UPDATE entries SET status = 'pending'").run();
    await drain();
    const { info, data } = await fetchSnapshot(env);
    assert.equal(info.entries, 0); assert.deepEqual(data.entries, []);
  });
});

// ───────────────────────────────── reproducible, verifiable, chunk-independent
describe('reproducibility', () => {
  test('same data + same settings -> byte-identical file and sha256 (two separate databases)', async () => {
    const a = setup({ SNAPSHOT_CHUNK: '2' }); const b = setup({ SNAPSHOT_CHUNK: '2' });
    await a.drain(); await b.drain();
    assert.equal((await fetchSnapshot(a.env)).info.sha256, (await fetchSnapshot(b.env)).info.sha256);
  });

  test('the DECOMPRESSED content does not depend on how it was chunked', async () => {
    const outputs = [];
    for (const chunk of ['1', '2', '3', '100']) {
      const s = setup({ SNAPSHOT_CHUNK: chunk });
      await s.drain();
      outputs.push(gunzipSync((await fetchSnapshot(s.env)).file).toString('utf8'));
    }
    for (const o of outputs.slice(1)) assert.equal(o, outputs[0]);
  });
});

// ───────────────────────────────────────── only when the data changed
describe('versions', () => {
  test('nothing changed -> nothing is built, nothing is written (a run costs a few reads)', async () => {
    const { drain, tick, r2, db, env } = setup();
    await drain();
    const { db: counted, counter } = countingDb(db);
    const quiet = { ...env, DB: counted };
    r2.resetStats();
    const r = await runSnapshotTick(quiet, Date.UTC(2026, 10, 14));
    assert.equal(r.action, 'idle');
    assert.equal(r2.total(), 0, 'no R2 operation when idle');
    assert.ok(counter.queries <= 5, `${counter.queries} queries`);
    assert.equal(db.rows('SELECT COUNT(*) n FROM snapshots')[0].n, 1);
    assert.equal((await tick()).action, 'idle');
  });

  test('a change makes ONE new version, but not more often than the minimum interval', async () => {
    const { drain, tick, db, advance } = setup();            // default minimum interval: 30 minutes
    await drain();
    bump(db, 1);
    assert.equal((await tick()).action, 'throttled', 'built a minute ago: wait');
    advance(30 * 60_000);
    assert.deepEqual(await drain(), ['published', 'idle']);
    assert.equal(db.rows("SELECT version FROM snapshots WHERE status = 'ready' ORDER BY version").length, 2);
  });

  test('keeps the latest version and the 3 previous ones; older files are deleted and answer 410', async () => {
    const { drain, db, r2, env, advance } = setup({ SNAPSHOT_MIN_INTERVAL_MIN: '0' });
    await drain();
    for (let i = 1; i <= 5; i++) { bump(db, i); advance(MIN5); await drain(); }
    assert.deepEqual(r2.keys(), ['snapshot-v3.json.gz', 'snapshot-v4.json.gz', 'snapshot-v5.json.gz', 'snapshot-v6.json.gz']);
    assert.deepEqual(db.rows("SELECT version FROM snapshots WHERE status = 'pruned' ORDER BY version").map((r) => r.version), [1, 2]);
    assert.equal((await call(env, '/api/snapshot')).json.version, 6);
    assert.equal((await callRaw(env, '/api/snapshot/snapshot-v6.json.gz')).status, 200);
    const gone = await call(env, '/api/snapshot/snapshot-v1.json.gz');
    assert.equal(gone.status, 410); assert.equal(gone.json.code, 'snapshot_pruned');
  });
});

// ────────────────────────────────── Workers Free: resumable, bounded, safe
describe('Workers Free limits', () => {
  test('EVERY run stays far below 50 subrequests (D1 queries + R2 calls), even merging the maximum parts', async () => {
    const base = setup({ SNAPSHOT_CHUNK: '1', SNAPSHOT_MAX_PARTS: '36' });
    addApproved(base.db, 30);                                        // 34 approved entries -> 34 one-entry parts
    const { db: counted, counter } = countingDb(base.db);
    const env = { ...base.env, DB: counted };
    let now = Date.UTC(2026, 10, 13);
    const worst = { run: 0, action: '' };
    for (let i = 0; i < 80; i++) {
      counter.queries = 0; base.r2.resetStats();
      const r = await runSnapshotTick(env, now); now += MIN5;
      const used = counter.queries + base.r2.total();
      if (used > worst.run) { worst.run = used; worst.action = r.action; }
      if (r.action === 'idle') break;
    }
    assert.ok(worst.run <= 45, `a run used ${worst.run} subrequests (${worst.action}); Workers Free allows 50`);
    assert.equal(base.db.rows("SELECT status FROM snapshots")[0].status, 'ready');
    assert.equal((await fetchSnapshot(base.env)).data.entries.length, 34);
  });

  test('a run that was killed (never finished) makes the next run use a smaller chunk, then the build completes intact', async () => {
    const { db, r2, env, tick } = setup({ SNAPSHOT_CHUNK: '2' });
    const realPut = r2.put.bind(r2);
    let failOnce = true;
    r2.put = async (key, ...rest) => { if (failOnce && key.includes('part-00001')) { failOnce = false; throw new Error('Exceeded CPU time limit'); } return realPut(key, ...rest); };
    assert.equal((await tick()).action, 'chunk');
    assert.equal(db.rows('SELECT chunk_size FROM snapshots')[0].chunk_size, 2);
    assert.equal((await tick()).action, 'error');                        // killed mid-run: in_flight stays 1
    assert.equal(db.rows('SELECT in_flight FROM snapshots')[0].in_flight, 1);
    const before = db.rows('SELECT entries FROM snapshots')[0].entries;           // 2: part 0 is stored
    const recovery = await tick();
    assert.equal(recovery.action, 'chunk');
    assert.equal(db.rows('SELECT entries FROM snapshots')[0].entries - before, 1, 'the retry used a HALVED chunk (1 entry instead of 2)');
    const seen = [];
    for (let i = 0; i < 20; i++) { const r = await tick(); seen.push(r.action); if (r.action === 'idle') break; }
    assert.ok(seen.includes('published'));
    const { data } = await fetchSnapshot(env);
    assert.deepEqual(data.entries.map((e) => e.id), [1, 2, 7, 8], 'no entry lost or duplicated');
  });

  test('two runs at the same moment never work on the same build (lease)', async () => {
    const { env, db } = setup({ SNAPSHOT_CHUNK: '2' });
    const now = Date.UTC(2026, 10, 13);
    const [a, b] = await Promise.all([runSnapshotTick(env, now), runSnapshotTick(env, now)]);
    assert.deepEqual([a.action, b.action].sort(), ['busy', 'chunk']);
    assert.equal(db.rows('SELECT COUNT(*) n FROM snapshots')[0].n, 1);
    assert.equal(db.rows('SELECT parts FROM snapshots')[0].parts, 1, 'the part was written once');
  });

  test('more entries than the part limit allows -> the build FAILS cleanly, leaves no junk, and backs off', async () => {
    const { drain, db, r2, tick, env } = setup({ SNAPSHOT_CHUNK: '1', SNAPSHOT_MAX_PARTS: '3' });
    const seen = await drain();
    assert.ok(seen.includes('failed'), seen.join());
    const row = db.rows('SELECT status, error FROM snapshots')[0];
    assert.equal(row.status, 'failed'); assert.match(row.error, /too_many_parts/);
    assert.deepEqual(r2.keys(), [], 'temporary parts are deleted');
    assert.equal((await tick()).action, 'backoff', 'does not retry every five minutes');
    const info = await call(env, '/api/snapshot');
    assert.equal(info.status, 404); assert.equal(info.json.code, 'snapshot_not_ready');
  });

  test('a build that cannot finish for a day is abandoned instead of retrying forever', async () => {
    const { db, tick, advance } = setup({ SNAPSHOT_CHUNK: '2' });
    await tick();
    advance(25 * 3600_000);
    const r = await tick();
    assert.equal(r.action, 'failed');
    assert.match(db.rows('SELECT error FROM snapshots')[0].error, /stalled/);
  });
});

// ─────────────────────────────────────────────────── gated per feature
describe('missing configuration never breaks anything else', () => {
  test('no R2 binding: the cron run does nothing, /api/snapshot says 503, every other route works', async () => {
    const db = createTestDb();
    applyMigration(db, '015_app_feedback.sql'); applyMigration(db, '016_snapshots.sql'); applyMigration(db, '017_content_features.sql'); seedDictionary(db);
    const env = makeEnv(db);                                           // no SNAPSHOTS
    assert.equal((await runSnapshotTick(env)).action, 'disabled');
    const r = await call(env, '/api/snapshot');
    assert.equal(r.status, 503); assert.equal(r.json.code, 'snapshot_unavailable');
    assert.equal((await call(env, '/api/health')).status, 200);
    assert.equal((await call(env, '/api/search?q=wat')).status, 200);
    assert.equal((await call(env, '/api/updates?since=1970-01-01T00:00:00.000Z')).status, 200);
  });

  test('migration 016 not applied yet: cron is a no-op and the endpoint answers 503 migration_required', async () => {
    const { env, tick } = setup({}, { migrate: false });
    assert.equal((await tick()).action, 'migration_required');
    const r = await call(env, '/api/snapshot');
    assert.equal(r.status, 503); assert.equal(r.json.code, 'migration_required');
    assert.equal((await call(env, '/api/version')).status, 200);
  });

  test('before the first snapshot exists: 404 snapshot_not_ready (the app falls back to /api/updates)', async () => {
    const { env } = setup();
    const r = await call(env, '/api/snapshot');
    assert.equal(r.status, 404); assert.equal(r.json.code, 'snapshot_not_ready');
    assert.equal((await call(env, '/api/snapshot/snapshot-v1.json.gz')).status, 404);
  });
});

// ──────────────────────────────────────────────────── serving the file
describe('GET /api/snapshot and /api/snapshot/snapshot-vN.json.gz', () => {
  async function ready(extra) { const s = setup(extra); await s.drain(); return s; }

  test('/api/snapshot has an ETag and answers 304 when unchanged', async () => {
    const { env } = await ready();
    const first = await call(env, '/api/snapshot');
    const tag = first.headers.get('ETag');
    assert.ok(tag);
    const again = await call(env, '/api/snapshot', { headers: { 'If-None-Match': tag } });
    assert.equal(again.status, 304); assert.equal(again.text, '');
    assert.match(first.headers.get('Cache-Control'), /public, max-age=\d+/);
  });

  test('the file: gzip bytes, immutable cache, strong ETag = its sha256, ranges allowed, no transparent decompression', async () => {
    const { env } = await ready();
    const sha = (await call(env, '/api/snapshot')).json.sha256;
    const r = await callRaw(env, '/api/snapshot/snapshot-v1.json.gz');
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('Content-Type'), 'application/gzip');
    assert.equal(r.headers.get('Content-Encoding'), null);
    assert.match(r.headers.get('Cache-Control'), /immutable/);
    assert.equal(r.headers.get('ETag'), `"${sha}"`);
    assert.equal(r.headers.get('Accept-Ranges'), 'bytes');
    assert.equal(Number(r.headers.get('Content-Length')), r.bytes.length);
    assert.deepEqual([...r.bytes.slice(0, 2)], [0x1f, 0x8b], 'gzip magic');
  });

  test('If-None-Match -> 304 without even reading R2', async () => {
    const { env, r2 } = await ready();
    const sha = (await call(env, '/api/snapshot')).json.sha256;
    r2.resetStats();
    const r = await callRaw(env, '/api/snapshot/snapshot-v1.json.gz', { headers: { 'If-None-Match': `"${sha}"` } });
    assert.equal(r.status, 304); assert.equal(r.bytes.length, 0);
    assert.equal(r2.stats.get, 0);
  });

  test('Range requests resume a download: 206 + Content-Range + exactly the bytes asked for', async () => {
    const { env } = await ready();
    const whole = (await callRaw(env, '/api/snapshot/snapshot-v1.json.gz')).bytes;
    const part = await callRaw(env, '/api/snapshot/snapshot-v1.json.gz', { headers: { Range: 'bytes=10-29' } });
    assert.equal(part.status, 206);
    assert.equal(part.headers.get('Content-Range'), `bytes 10-29/${whole.length}`);
    assert.deepEqual([...part.bytes], [...whole.slice(10, 30)]);
    const tail = await callRaw(env, '/api/snapshot/snapshot-v1.json.gz', { headers: { Range: 'bytes=-8' } });
    assert.deepEqual([...tail.bytes], [...whole.slice(-8)]);
  });

  test('HEAD returns the headers with no body', async () => {
    const { env } = await ready();
    const r = await callRaw(env, '/api/snapshot/snapshot-v1.json.gz', { method: 'HEAD' });
    assert.equal(r.status, 200); assert.equal(r.bytes.length, 0);
    assert.ok(Number(r.headers.get('Content-Length')) > 20);
  });

  test('only published snapshot files are reachable: no temporary parts, no path tricks', async () => {
    const { env, db, tick } = setup({ SNAPSHOT_CHUNK: '2' });
    await tick();                                                         // one part written, still building
    for (const p of ['/api/snapshot/build/v1/part-00000.gz', '/api/snapshot/snapshot-v1.json.gz', '/api/snapshot/../snapshot-v1.json.gz',
      '/api/snapshot/snapshot-v1.json.gz.bak', '/api/snapshot/SNAPSHOT-V1.JSON.GZ', '/api/snapshot/snapshot-v01.json.gz', '/api/snapshot/snapshot-v999.json.gz', '/api/snapshot/']) {
      assert.equal((await call(env, p)).status, 404, p);
    }
    assert.equal(db.rows("SELECT status FROM snapshots")[0].status, 'building');
  });

  test('a POST to the file or the info route is 405', async () => {
    const { env } = await ready();
    assert.equal((await call(env, '/api/snapshot', { method: 'POST', body: {} })).status, 405);
    assert.equal((await call(env, '/api/snapshot/snapshot-v1.json.gz', { method: 'POST', body: {} })).status, 405);
  });

  test('X-Request-Id is on the file response too', async () => {
    const { env } = await ready();
    assert.match((await callRaw(env, '/api/snapshot/snapshot-v1.json.gz')).headers.get('X-Request-Id') || '', /^[0-9a-f-]{36}$/);
  });
});

// ───────────────────────────────────────────── cron + deployment wiring
describe('cron and deployment wiring', () => {
  const toml = readFileSync(path.resolve(HERE, '../wrangler.toml'), 'utf8');

  test('the Worker exports a scheduled() handler that runs one snapshot tick', async () => {
    const { env } = setup();
    assert.equal(typeof worker.scheduled, 'function');
    const pending = [];
    await worker.scheduled({ cron: '*/5 * * * *', scheduledTime: Date.now() }, env, { waitUntil: (p) => pending.push(p) });
    await Promise.all(pending);
    assert.equal((await call(env, '/api/snapshot')).status, 200);
  });

  test('review config uses private static assets, disables R2 cron and public deployment', () => {
    assert.doesNotMatch(toml, /\[\[r2_buckets\]\]/); assert.match(toml, /\[assets\][^\[]*binding\s*=\s*"STATIC_SNAPSHOTS"[^\[]*run_worker_first\s*=\s*true/);
    assert.match(toml, /\[triggers\][^\[]*crons\s*=\s*\[\s*\]/);
    assert.match(toml, /^workers_dev\s*=\s*false\s*$/m);
    assert.match(toml, /^preview_urls\s*=\s*false\s*$/m);
    assert.doesNotMatch(toml, /^routes\s*=/m);
  });

  // 19,193 words were approved on 2026-11-16 (the Mara import), far beyond the Free-plan ceiling of 100 x 36 = 3,600.
  test('wrangler.toml retains inert legacy tunables, enables private API and holds no secrets', () => {
    const vars = toml.match(/^\[vars\][^\n]*\n((?:(?!\[)[^\n]*\n?)*)/m)?.[1] ?? '';
    const get = (name) => vars.match(new RegExp(`^${name}\\s*=\\s*"(\\d+)"\\s*(?:#.*)?$`, 'm'))?.[1];
    assert.ok(get('SNAPSHOT_CHUNK') && get('SNAPSHOT_MAX_PARTS'), 'both settings are in [vars]');
    const cfg = snapshotConfig({ SNAPSHOT_CHUNK: get('SNAPSHOT_CHUNK'), SNAPSHOT_MAX_PARTS: get('SNAPSHOT_MAX_PARTS') });
    assert.equal(String(cfg.chunk), get('SNAPSHOT_CHUNK'), 'the code does not clamp the chunk size');
    assert.equal(String(cfg.maxParts), get('SNAPSHOT_MAX_PARTS'), 'the code does not clamp the part count');
    assert.ok(cfg.chunk * cfg.maxParts >= 50_000, `ceiling ${cfg.chunk * cfg.maxParts} entries`);
    assert.ok(cfg.maxParts <= 900, 'the merge run reads one R2 object per part and must stay under the Paid subrequest limit');
    assert.match(toml.split(/^\[/m)[0], /^keep_vars\s*=\s*true\s*$/m, 'a top-level key: dashboard variables (TURNSTILE_SITE_KEY, ...) survive deploys');
    assert.equal(get('DICTIONARY_API_PRIVATE'), '1'); assert.equal(get('DICTIONARY_LEGACY_MOBILE_SYNC'), '1');
    assert.deepEqual(vars.match(/^[A-Z][A-Z0-9_]*(?=\s*=)/gm), ['DICTIONARY_API_PRIVATE','DICTIONARY_LEGACY_MOBILE_SYNC','DICTIONARY_SYNC_LIMITS','SNAPSHOT_CHUNK', 'SNAPSHOT_MAX_PARTS'], 'only non-secret feature flags and legacy settings');
  });

  test('an exception inside the scheduled handler is contained (the cron run never throws)', async () => {
    const broken = { prepare() { throw new Error('D1 down'); } };
    const env = makeEnv(broken, { SNAPSHOTS: fakeR2() });
    const r = await runSnapshotTick(env);
    assert.equal(r.action, 'error');
  });
});

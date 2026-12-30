// F3 "Help translate": app users propose Mara words for English words nobody has translated yet; two installs typing the same first
// word make a proposal an editor reviews; nothing is ever published automatically. Written BEFORE the implementation
// (src/translate.mjs, migration 021). Design: docs/F3-help-translate-design.md.
//
//   node --import ./test/helpers/register.mjs --test test/translate.test.mjs
//
//   GET  /api/app/translate/tasks?count=      words to translate for this install (signed task tokens)
//   POST /api/app/translate/answers           { task, action: "answer"|"skip", text?, consent_version }  -> 202 { status: "received" }
//   GET  /api/admin/translate/stats           translate.review
//   GET  /api/admin/translate/queue           proposals waiting for review
//   GET  /api/admin/translate/concepts/{id}   the English side + every proposal
//   POST /api/admin/translate/proposals/{id}/accept | reject
//   POST /api/admin/translate/concepts/{id}/hold      DELETE: release
//   POST /api/admin/translate/seed            translate.manage: fills the queue, chunk by chunk
import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createTestDb, seedDictionary, addAdmin, applyMigration, readMigration } from './helpers/db.mjs';
import { makeEnv, call } from './helpers/app.mjs';
import { signTask, CONSENT_VERSION, SKIP_PARK } from '../src/translate-rules.mjs';

const K = 2654435761, P = 4294967311;
const rankOf = (id) => (id * K) % P;
const sha = (s) => createHash('sha256').update(s).digest('hex');
const inst = (n) => `install-token-${String(n).padStart(6, '0')}-abcdefghijk`;      // 22-64 characters of [A-Za-z0-9_-]
const FIRST = 500, COUNT = 120;                                                     // concepts 500 .. 619, all in the queue

let db, env, admin, manager, editor, reviewer, translator, viewer;

/** An English word nobody has translated: pending, one sense with a definition and an example, no Mara entry (unless asked). */
function addConcept(id, { headword = `eng${id}`, definition = `definition of eng${id}`, example = `Example ${id}.`, status = 'pending', mara = null, pos = 'noun' } = {}) {
  const s = db.sqlite;
  s.prepare("INSERT INTO concepts (id, uuid, created_at) VALUES (?, ?, '2026-01-01 00:00:00')").run(id, `c-${id}`);
  const entry = (eid, lang, hw, st) => s.prepare(`INSERT INTO entries (id, uuid, headword, language_id, status, version, updated_by, created_at, concept_id, updated_at)
    VALUES (?, ?, ?, ?, ?, 1, 'seed@test', '2026-01-01 00:00:00', ?, '2026-01-01 00:00:00')`).run(eid, `e-${eid}`, hw, lang, st, id);
  entry(10_000 + id, 1, headword, status);
  if (mara) entry(20_000 + id, 2, mara, status);
  s.prepare('INSERT INTO meanings (id, uuid, entry_id, part_of_speech, definition, display_order) VALUES (?, ?, ?, ?, ?, 0)').run(10_000 + id, `m-${id}`, 10_000 + id, pos, definition);
  if (example) s.prepare("INSERT INTO examples (id, meaning_id, language_id, sentence, display_order) VALUES (?, ?, 2, ?, 0)").run(10_000 + id, 10_000 + id, example);
  s.prepare("UPDATE entries SET updated_at = '2026-01-01 00:00:00' WHERE concept_id = ?").run(id);
}
const enqueue = (ids, extra = '') => ids.forEach((id) => db.sqlite.prepare(`INSERT INTO translate_queue (concept_id, rank${extra ? ', ' + extra.split('=')[0] : ''}) VALUES (?, ?${extra ? ', ' + extra.split('=')[1] : ''})`).run(id, rankOf(id)));
const ids = (from, n) => Array.from({ length: n }, (_, i) => from + i);

const flagOn = { HELP_TRANSLATE_ENABLED: '1' };
function setup(extraEnv = flagOn, { migrate = true, concepts = COUNT } = {}) {
  db = createTestDb();
  applyMigration(db, '015_app_feedback.sql');                                      // app_rate_limits
  if (migrate) applyMigration(db, '021_help_translate.sql');
  for (const id of ids(FIRST, concepts)) addConcept(id);
  if (migrate) enqueue(ids(FIRST, concepts));
  env = makeEnv(db, extraEnv);
  admin = addAdmin(db, { role: 'admin' }); manager = addAdmin(db, { role: 'manager' }); editor = addAdmin(db, { role: 'editor' });
  reviewer = addAdmin(db, { role: 'reviewer' }); translator = addAdmin(db, { role: 'translator' }); viewer = addAdmin(db, { role: 'viewer' });
}
beforeEach(() => setup());

const ipOf = (token) => `198.51.100.${(Number(token.slice(14, 20)) % 200) + 1}`;
const app = (token, path, init = {}) => call(env, path, { ...init, headers: { 'X-Install-Id': token, ...(init.headers || {}) }, ip: init.ip ?? ipOf(token) });
const tasksOf = (token, count, init) => app(token, `/api/app/translate/tasks${count ? `?count=${count}` : ''}`, init);
const taskFor = (token, concept) => signTask(env, concept, sha(token));
const send = (token, body, init = {}) => app(token, '/api/app/translate/answers', { method: 'POST', body, ...init });
/** The answer of one install for one concept, with a task token made the way the server makes it. */
async function answer(token, concept, text, { ip, ...extra } = {}) {
  return send(token, { task: await taskFor(token, concept), action: 'answer', text, consent_version: CONSENT_VERSION, ...extra }, ip ? { ip } : {});
}
async function skip(token, concept) { return send(token, { task: await taskFor(token, concept), action: 'skip' }); }
const as = (who, path, init = {}) => call(env, path, { ...init, cookie: who.cookie });
const proposalRows = (concept) => db.rows('SELECT * FROM translate_proposals WHERE concept_id = ? ORDER BY id', concept);
const queueRow = (concept) => db.get('SELECT * FROM translate_queue WHERE concept_id = ?', concept);
const maraEntry = (concept) => db.get('SELECT * FROM entries WHERE concept_id = ? AND language_id = 2', concept);

// ───────────────────────────────────────────────────────────────── migration and switches
describe('migration 021 and the kill switch', () => {
  test('creates the three tables and their indexes, changes nothing else, and the down script removes exactly them', () => {
    const fresh = createTestDb();
    const objects = () => fresh.rows("SELECT type, name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name").map((r) => `${r.type}:${r.name}`);
    const before = objects();
    applyMigration(fresh, '021_help_translate.sql');
    const added = objects().filter((o) => !before.includes(o));
    for (const t of ['table:translate_queue', 'table:translate_proposals', 'table:translate_submissions']) assert.ok(added.includes(t), t);
    assert.ok(added.every((o) => /translate_/.test(o)), `only translate_* objects were added: ${added}`);
    applyMigration(fresh, '021_help_translate.sql');                                  // idempotent
    fresh.sqlite.exec(readMigration('021_help_translate.down.sql'));
    assert.deepEqual(objects(), before);
  });

  test('it ships OFF: without the variable the app endpoints answer 503 feature_disabled and public-config says so', async () => {
    for (const extra of [{}, { HELP_TRANSLATE_ENABLED: '0' }, { HELP_TRANSLATE_ENABLED: 'false' }, { HELP_TRANSLATE_ENABLED: '' }]) {
      setup(extra);
      const t = await tasksOf(inst(1));
      assert.equal(t.status, 503); assert.equal(t.json.code, 'feature_disabled');
      const a = await answer(inst(1), FIRST, 'kal');
      assert.equal(a.status, 503); assert.equal(a.json.code, 'feature_disabled');
      assert.equal((await call(env, '/api/public-config')).json.help_translate, false, JSON.stringify(extra));
    }
  });

  test('"1", "true" and "TRUE" switch it on, and public-config tells the app', async () => {
    for (const v of ['1', 'true', 'TRUE']) {
      setup({ HELP_TRANSLATE_ENABLED: v });
      assert.equal((await tasksOf(inst(1))).status, 200, v);
      assert.equal((await call(env, '/api/public-config')).json.help_translate, true, v);
    }
  });

  test('switching it off later stops the app endpoints at once; the dashboard still reads what was collected', async () => {
    await answer(inst(1), FIRST, 'kal'); await answer(inst(2), FIRST, 'kal');
    env.HELP_TRANSLATE_ENABLED = '0';
    assert.equal((await tasksOf(inst(3))).status, 503);
    assert.equal((await answer(inst(3), FIRST, 'kal')).status, 503);
    const q = await as(editor, '/api/admin/translate/queue');
    assert.equal(q.status, 200); assert.equal(q.json.results.length, 1);
  });

  test('before the migration: 503 migration_required, for the app and for the dashboard', async () => {
    setup(flagOn, { migrate: false });
    const t = await tasksOf(inst(1));
    assert.equal(t.status, 503); assert.equal(t.json.code, 'migration_required');
    assert.equal((await as(admin, '/api/admin/translate/stats')).json.code, 'migration_required');
    assert.equal((await as(admin, '/api/admin/translate/queue')).status, 503);
  });

  test('the install token is required and checked like on every app endpoint', async () => {
    const none = await call(env, '/api/app/translate/tasks', { ip: '203.0.113.1' });
    assert.equal(none.status, 400); assert.equal(none.json.code, 'missing_install_id');
    const bad = await call(env, '/api/app/translate/tasks', { headers: { 'X-Install-Id': 'short' }, ip: '203.0.113.1' });
    assert.equal(bad.status, 400); assert.equal(bad.json.code, 'invalid_install_id');
    const post = await call(env, '/api/app/translate/answers', { method: 'POST', body: {}, ip: '203.0.113.1' });
    assert.equal(post.status, 400); assert.equal(post.json.code, 'missing_install_id');
  });
});

// ───────────────────────────────────────────────────────────────── handing out words
describe('GET /api/app/translate/tasks', () => {
  test('returns words to translate: a signed task, the English word, its sense and example, and nothing that identifies the concept', async () => {
    const r = await tasksOf(inst(1));
    assert.equal(r.status, 200);
    assert.equal(r.json.tasks.length, 5, 'five by default');
    for (const t of r.json.tasks) {
      assert.deepEqual(Object.keys(t).sort(), ['definition', 'example', 'headword', 'part_of_speech', 'task']);
      assert.match(t.headword, /^eng\d+$/);
      assert.equal(t.definition, `definition of ${t.headword}`);
      assert.equal(t.part_of_speech, 'noun');
      assert.match(t.task, /^\d+\.\d+\.[A-Za-z0-9_-]+$/);
    }
    assert.match(r.headers.get('Cache-Control'), /no-store/);
    assert.ok(!r.text.includes('concept'), 'no concept id in the answer');
  });

  test('count: 1 to 10, default 5; anything else is a validation error', async () => {
    assert.equal((await tasksOf(inst(1), 1)).json.tasks.length, 1);
    assert.equal((await tasksOf(inst(1), 10)).json.tasks.length, 10);
    for (const c of ['0', '11', 'x', '1.5', '-2']) {
      const r = await tasksOf(inst(1), c);
      assert.equal(r.status, 400, c); assert.equal(r.json.code, 'validation_failed'); assert.ok(r.json.fields.count);
    }
  });

  test('a word without an example gives example null', async () => {
    setup(flagOn, { concepts: 0 });
    addConcept(900, { example: null }); enqueue([900]);
    assert.equal((await tasksOf(inst(1))).json.tasks[0].example, null);
  });

  test('different installs are shown different words, so the queue is worked through, not queued behind one word', async () => {
    const firsts = new Set();
    for (let n = 1; n <= 12; n++) firsts.add((await tasksOf(inst(n), 1)).json.tasks[0].headword);
    assert.ok(firsts.size > 3, `${firsts.size} different first words for 12 installs`);
  });

  test('a word that already has one answer comes first: a second answer is what makes it reviewable', async () => {
    await answer(inst(1), FIRST + 7, 'kal');
    for (const n of [2, 3, 4]) assert.equal((await tasksOf(inst(n), 1)).json.tasks[0].headword, `eng${FIRST + 7}`, `install ${n}`);
  });

  test('a word this install already answered or skipped is never offered to it again', async () => {
    await answer(inst(1), FIRST + 7, 'kal'); await skip(inst(1), FIRST + 8);
    const seen = new Set();
    for (const c of [10, 10, 10]) (await tasksOf(inst(1), c)).json.tasks.forEach((t) => seen.add(t.headword));
    assert.ok(!seen.has(`eng${FIRST + 7}`) && !seen.has(`eng${FIRST + 8}`));
  });

  test('a word that is public now, or already has a Mara word, is not offered', async () => {
    setup(flagOn, { concepts: 0 });
    addConcept(700); addConcept(701, { status: 'approved' }); addConcept(702, { mara: 'kal' }); addConcept(703, { status: 'archived' });
    enqueue([700, 701, 702, 703]);
    const r = await tasksOf(inst(1), 10);
    assert.deepEqual(r.json.tasks.map((t) => t.headword), ['eng700']);
    assert.equal(r.json.reason, undefined);
  });

  test('a word that is on the Word-of-the-Day exclusion lists is never offered, and is parked for the editors', async () => {
    setup(flagOn, { concepts: 0 });
    addConcept(710); addConcept(711, { definition: 'to murder a person' }); addConcept(712, { headword: 'bastard' });
    enqueue([710, 711, 712]);
    assert.deepEqual((await tasksOf(inst(1), 10)).json.tasks.map((t) => t.headword), ['eng710']);
    assert.equal(queueRow(711).state, 'hold'); assert.equal(queueRow(712).state, 'hold');
    assert.equal(queueRow(710).state, 'open');
  });

  test(`a word skipped by ${SKIP_PARK} people and answered by nobody is left to the editors`, async () => {
    setup(flagOn, { concepts: 0 });
    addConcept(720); addConcept(721); enqueue([720, 721]);
    db.sqlite.prepare('UPDATE translate_queue SET skips = ? WHERE concept_id = 721').run(SKIP_PARK);
    assert.deepEqual((await tasksOf(inst(1), 10)).json.tasks.map((t) => t.headword), ['eng720']);
  });

  test('held and finished words are not offered; when nothing is left the answer says so', async () => {
    setup(flagOn, { concepts: 0 });
    addConcept(730); addConcept(731); enqueue([730]); enqueue([731], 'state=\'done\'');
    db.sqlite.prepare("UPDATE translate_queue SET state = 'hold' WHERE concept_id = 730").run();
    const r = await tasksOf(inst(1));
    assert.equal(r.status, 200); assert.deepEqual(r.json.tasks, []); assert.equal(r.json.reason, 'none_left');
  });

  test('back-pressure: while too many agreed words wait for review, no new words are handed out', async () => {
    setup({ ...flagOn, TRANSLATE_MAX_BACKLOG: '2' });
    for (const c of [FIRST, FIRST + 1]) { await answer(inst(1), c, 'kal'); await answer(inst(2), c, 'kal'); }
    assert.equal(db.get("SELECT COUNT(*) n FROM translate_proposals WHERE state = 'agreed'").n, 2);
    const r = await tasksOf(inst(3));
    assert.equal(r.status, 200); assert.deepEqual(r.json.tasks, []); assert.equal(r.json.reason, 'review_backlog');
    await as(editor, `/api/admin/translate/proposals/${proposalRows(FIRST)[0].id}/reject`, { method: 'POST', body: { reason: 'not a word' } });
    assert.equal((await tasksOf(inst(3))).json.tasks.length > 0, true, 'a review frees the queue again');
  });
});

// ───────────────────────────────────────────────────────────────── answering
describe('POST /api/app/translate/answers', () => {
  test('an answer is received: 202, and it is stored as a proposal with one supporter', async () => {
    const r = await answer(inst(1), FIRST, 'Kal');
    assert.equal(r.status, 202); assert.deepEqual(r.json, { status: 'received' });
    const [p] = proposalRows(FIRST);
    assert.equal(p.text_key, 'kal'); assert.equal(p.display_text, 'Kal'); assert.equal(p.support, 1); assert.equal(p.state, 'collecting');
    assert.equal(queueRow(FIRST).answers, 1); assert.equal(queueRow(FIRST).state, 'open');
  });

  test('the task token must come from the server, for this install, unexpired: anything else is 404 unknown_task, and nothing is stored', async () => {
    const good = await taskFor(inst(1), FIRST);
    const [c, e, s] = good.split('.');
    const bad = [
      ['someone else\'s token', await taskFor(inst(2), FIRST)], ['forged signature', `${c}.${e}.${'A'.repeat(s.length)}`],
      ['another word', `${FIRST + 1}.${e}.${s}`], ['expired', await signTask(env, FIRST, sha(inst(1)), Date.now() - 25 * 3600_000)],
      ['garbage', 'not-a-token'], ['missing', undefined],
    ];
    for (const [why, task] of bad) {
      const r = await send(inst(1), { task, action: 'answer', text: 'kal', consent_version: CONSENT_VERSION });
      assert.ok([400, 404].includes(r.status), `${why}: ${r.status}`);
      if (task !== undefined) assert.equal(r.json.code, 'unknown_task', why);
    }
    assert.equal(db.get('SELECT COUNT(*) n FROM translate_submissions').n, 0);
  });

  test('a made-up concept id (a word that is not in the queue) is refused even with a valid signature', async () => {
    addConcept(800, { status: 'approved' });
    const r = await answer(inst(1), 800, 'kal');
    assert.equal(r.status, 202, 'looks the same to the app');
    assert.equal(db.get('SELECT COUNT(*) n FROM translate_submissions').n, 0, 'but nothing about a public word is stored');
    assert.equal(maraEntry(800), null);
  });

  test('validation errors name the field: bad JSON, missing or wrong action, missing text, consent missing or out of date', async () => {
    const t = await taskFor(inst(1), FIRST);
    const post = (body) => send(inst(1), body);
    const raw = await call(env, '/api/app/translate/answers', { method: 'POST', body: '{nope', headers: { 'X-Install-Id': inst(1) }, ip: ipOf(inst(1)) });
    assert.equal(raw.status, 400); assert.equal(raw.json.code, 'invalid_json');
    assert.equal((await post({ action: 'answer', text: 'kal', consent_version: CONSENT_VERSION })).json.fields.task != null, true);
    for (const action of [undefined, 'publish', 42]) assert.ok((await post({ task: t, action, text: 'kal', consent_version: CONSENT_VERSION })).json.fields.action);
    const noText = await post({ task: t, action: 'answer', consent_version: CONSENT_VERSION });
    assert.equal(noText.status, 400); assert.ok(noText.json.fields.text);
    for (const consent_version of [undefined, 'v0', '', 1]) {
      const r = await post({ task: t, action: 'answer', text: 'kal', consent_version });
      assert.equal(r.status, 400, String(consent_version)); assert.ok(r.json.fields.consent_version, String(consent_version));
    }
    assert.equal(db.get('SELECT COUNT(*) n FROM translate_submissions').n, 0);
  });

  test('text that breaks the alphabet is a 400 that names the characters; letters like j, q, x, digits and markup are refused', async () => {
    const t = await taskFor(inst(1), FIRST);
    const r = await send(inst(1), { task: t, action: 'answer', text: 'jesus 2', consent_version: CONSENT_VERSION });
    assert.equal(r.status, 400); assert.equal(r.json.code, 'validation_failed');
    assert.deepEqual(r.json.details.invalid_characters.sort(), ['2', 'j']);
    assert.match(r.json.fields.text, /"j"/);
    for (const text of ['<script>', 'w', 'kal!', 'k'.repeat(121), ', kal', '😀']) {
      assert.equal((await send(inst(1), { task: t, action: 'answer', text, consent_version: CONSENT_VERSION })).status, 400, text);
    }
    assert.equal(db.get('SELECT COUNT(*) n FROM translate_submissions').n, 0);
  });

  test('the same install answering the same word twice: 409 already_answered, counted once', async () => {
    await answer(inst(1), FIRST, 'kal');
    const again = await answer(inst(1), FIRST, 'cha');
    assert.equal(again.status, 409); assert.equal(again.json.code, 'already_answered');
    assert.equal(proposalRows(FIRST).length, 1);
    assert.equal(proposalRows(FIRST)[0].support, 1);
    assert.equal((await skip(inst(1), FIRST)).status, 409, 'a skip after an answer is also a repeat');
  });

  test('a skip needs no consent and no text; it counts as a skip, not an answer', async () => {
    const r = await skip(inst(1), FIRST);
    assert.equal(r.status, 202); assert.deepEqual(r.json, { status: 'received' });
    assert.equal(queueRow(FIRST).skips, 1); assert.equal(queueRow(FIRST).answers, 0);
    assert.equal(proposalRows(FIRST).length, 0);
    assert.equal(db.get('SELECT kind, text, consent_version FROM translate_submissions').kind, 'skip');
  });
});

// ───────────────────────────────────────────────────────────────── agreement
describe('agreement: two different installs typing the same first word', () => {
  test('the second matching answer makes the proposal agreed and the word waits for an editor', async () => {
    await answer(inst(1), FIRST, 'kal');
    assert.equal(proposalRows(FIRST)[0].state, 'collecting');
    await answer(inst(2), FIRST, 'kal');
    const [p] = proposalRows(FIRST);
    assert.equal(p.state, 'agreed'); assert.equal(p.support, 2); assert.ok(p.agreed_at);
    assert.equal(queueRow(FIRST).state, 'agreed'); assert.equal(queueRow(FIRST).answers, 2);
  });

  test('case, spaces and alternatives do not matter; only the first word does', async () => {
    await answer(inst(1), FIRST, 'Kal');
    await answer(inst(2), FIRST, '  kal , cha ');
    assert.equal(proposalRows(FIRST).length, 1);
    assert.equal(proposalRows(FIRST)[0].state, 'agreed');
    assert.equal(proposalRows(FIRST)[0].display_text, 'Kal', 'as first typed');
  });

  test('different words do not agree, and one answer never agrees with itself', async () => {
    await answer(inst(1), FIRST, 'kal'); await answer(inst(2), FIRST, 'cha');
    assert.deepEqual(proposalRows(FIRST).map((p) => [p.text_key, p.state, p.support]), [['kal', 'collecting', 1], ['cha', 'collecting', 1]]);
    assert.equal(queueRow(FIRST).state, 'open'); assert.equal(queueRow(FIRST).answers, 2);
    await answer(inst(1), FIRST + 1, 'kal'); await answer(inst(1), FIRST + 1, 'kal');
    assert.equal(proposalRows(FIRST + 1)[0].state, 'collecting');
  });

  test('a long list does not agree with an unrelated list that only shares an alternative', async () => {
    await answer(inst(1), FIRST, 'kal, cha, ti'); await answer(inst(2), FIRST, 'pa, cha');
    assert.equal(proposalRows(FIRST).every((p) => p.state === 'collecting'), true);
  });

  test('a third supporter is counted, and the proposal stays agreed', async () => {
    for (const n of [1, 2, 3]) await answer(inst(n), FIRST, 'kal');
    assert.deepEqual([proposalRows(FIRST)[0].state, proposalRows(FIRST)[0].support], ['agreed', 3]);
  });

  test('the answer to the app is byte-for-byte the same whether it agreed with another or not: users cannot learn what others typed', async () => {
    const first = await answer(inst(1), FIRST, 'kal');
    const agreeing = await answer(inst(2), FIRST, 'kal');
    const different = await answer(inst(3), FIRST, 'cha');
    assert.equal(first.text, agreeing.text); assert.equal(first.text, different.text);
    assert.equal([...first.headers.keys()].filter((h) => !/^ratelimit|^x-request-id|^retry/i.test(h)).sort().join(),
      [...agreeing.headers.keys()].filter((h) => !/^ratelimit|^x-request-id|^retry/i.test(h)).sort().join());
  });

  test('an answer that would be the same as a rejected proposal never makes it agreed again', async () => {
    await answer(inst(1), FIRST, 'kal'); await answer(inst(2), FIRST, 'kal');
    const [p] = proposalRows(FIRST);
    assert.equal((await as(editor, `/api/admin/translate/proposals/${p.id}/reject`, { method: 'POST', body: { reason: 'wrong word' } })).status, 200);
    await answer(inst(3), FIRST, 'kal');
    assert.equal(proposalRows(FIRST)[0].state, 'rejected');
    assert.equal(queueRow(FIRST).state, 'open');
  });

  test('flags: the same word as the English one and a list are flagged for the editor, and still accepted', async () => {
    setup(flagOn, { concepts: 0 });
    addConcept(740, { headword: 'radio' }); enqueue([740]);
    assert.equal((await answer(inst(1), 740, 'Radio')).status, 202);
    assert.deepEqual(JSON.parse(proposalRows(740)[0].flags), ['same_as_english']);
    addConcept(741); enqueue([741]);
    await answer(inst(1), 741, 'kal, cha');
    assert.deepEqual(JSON.parse(proposalRows(741)[0].flags), ['list']);
  });

  test('the install and the network of each answer are stored only as one-way fingerprints, with the consent version', async () => {
    await answer(inst(1), FIRST, 'kal', { });
    const row = db.get('SELECT * FROM translate_submissions');
    assert.equal(row.install_hash, sha(inst(1)));
    assert.match(row.ip_key, /^[0-9a-f]{32}$/); assert.notEqual(row.ip_key, ipOf(inst(1)));
    assert.equal(row.consent_version, CONSENT_VERSION); assert.equal(row.kind, 'answer'); assert.equal(row.text, 'kal');
  });
});

// ───────────────────────────────────────────────────────────────── limits
describe('limits', () => {
  test('50 answers a day per install: the 51st is a 429 with Retry-After, and nothing is stored for it', async () => {
    let last;
    for (let i = 0; i < 50; i++) { last = await answer(inst(1), FIRST + i, 'kal'); assert.equal(last.status, 202, `answer ${i + 1}`); }
    const blocked = await answer(inst(1), FIRST + 50, 'kal');
    assert.equal(blocked.status, 429); assert.equal(blocked.json.code, 'rate_limited');
    assert.ok(Number(blocked.headers.get('Retry-After')) >= 1);
    assert.equal(db.get('SELECT COUNT(*) n FROM translate_submissions').n, 50);
    assert.equal((await answer(inst(2), FIRST + 50, 'kal')).status, 202, 'another install is not affected');
  });

  test('300 answers a day per network: the 301st, from another install on the same IP, is a 429', async () => {
    const ip = '203.0.113.77';
    for (let n = 1; n <= 6; n++) for (let i = 0; i < 50; i++) assert.equal((await answer(inst(n), FIRST + i, 'kal', { ip })).status, 202, `install ${n} answer ${i + 1}`);
    const blocked = await answer(inst(7), FIRST, 'kal', { ip });
    assert.equal(blocked.status, 429); assert.equal(blocked.json.code, 'rate_limited');
    assert.equal((await answer(inst(7), FIRST, 'kal', { ip: '203.0.113.78' })).status, 202, 'the same install on another network is fine');
  });

  test('reading words has its own, looser limits, so asking for words never uses up the answers', async () => {
    for (let i = 0; i < 12; i++) assert.equal((await tasksOf(inst(1), 1)).status, 200);
    assert.equal((await answer(inst(1), FIRST, 'kal')).status, 202);
  });

  test('every 429 on these endpoints carries Retry-After and RateLimit-* headers', async () => {
    for (let i = 0; i < 50; i++) await answer(inst(1), FIRST + i, 'kal');
    const r = await answer(inst(1), FIRST + 60, 'kal');
    assert.equal(r.status, 429);
    assert.ok(r.headers.get('Retry-After') && r.headers.get('RateLimit-Limit') && r.headers.get('RateLimit-Remaining') !== null);
  });
});

// ───────────────────────────────────────────────────────────────── hidden stays hidden
describe('a queued word stays hidden, and nothing is ever published automatically', () => {
  const PUBLIC = (h) => [
    `/api/search?q=${h}&lang=en`, `/api/word?q=${h}&lang=en`, `/api/suggest?q=${h.slice(0, 5)}&lang=en`, `/api/nearest?q=${h}&lang=en`,
    '/api/updates?since=1970-01-01T00:00:00Z&limit=200', `/api/sitemap-words?lang=en&offset=0&limit=45000`, '/api/browse?letter=e&lang=en',
    '/api/recent', '/api/changelog?since=1970-01-01T00:00:00Z',
  ];

  test('after many answers and an agreement, no public endpoint mentions the word, and no dictionary row changed', async () => {
    seedDictionary(db);
    const snapshot = () => JSON.stringify(['entries', 'meanings', 'translations', 'concepts'].map((t) => db.rows(`SELECT * FROM ${t} ORDER BY 1`)));
    const before = snapshot();
    for (let n = 1; n <= 6; n++) await answer(inst(n), FIRST, 'kal');
    await answer(inst(1), FIRST + 1, 'cha'); await skip(inst(2), FIRST + 1);
    assert.equal(queueRow(FIRST).state, 'agreed');
    assert.equal(snapshot(), before, 'not one row of the dictionary changed');
    for (const path of PUBLIC('eng500')) {
      const r = await call(env, path);
      // search, word and nearest echo the query they were asked ("query": "eng500"); what matters is what they RETURN
      const shown = r.json && !Array.isArray(r.json) ? JSON.stringify({ ...r.json, query: undefined }) : r.text;
      assert.ok(!shown.includes('eng500') && !shown.includes('eng501'), `${path} leaks a queued word: ${shown.slice(0, 200)}`);
    }
  });

  test('the Word of the Day never picks a queued word', async () => {
    seedDictionary(db); applyMigration(db, '016_snapshots.sql'); applyMigration(db, '017_content_features.sql');
    for (const n of [-1, 0, 1]) {
      const day = new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
      const r = await call(env, `/api/word-of-the-day?date=${day}`);
      assert.equal(r.status, 200); assert.ok(!r.text.includes('eng5'), day);
    }
  });

  test('the only way from a proposal to a dictionary entry is an editor accepting it', async () => {
    for (const n of [1, 2, 3]) await answer(inst(n), FIRST, 'kal');
    assert.equal(maraEntry(FIRST), null);
    const [p] = proposalRows(FIRST);
    const ok = await as(editor, `/api/admin/translate/proposals/${p.id}/accept`, { method: 'POST', body: {} });
    assert.equal(ok.status, 200);
    assert.ok(maraEntry(FIRST));
  });
});

// ───────────────────────────────────────────────────────────────── privacy
describe('privacy: no raw install token and no IP address is stored', () => {
  test('after answers and skips, no table holds the token or the address, only their fingerprints', async () => {
    const ip = '203.0.113.9';
    await answer(inst(1), FIRST, 'kal', {}); await tasksOf(inst(1), 3, { ip });
    await send(inst(1), { task: await taskFor(inst(1), FIRST + 1), action: 'skip' }, { ip });
    const dump = JSON.stringify(['translate_queue', 'translate_proposals', 'translate_submissions', 'app_rate_limits'].map((t) => db.rows(`SELECT * FROM ${t}`)));
    assert.ok(!dump.includes(inst(1)), 'the raw install token is not stored');
    assert.ok(!dump.includes(ip) && !dump.includes(ipOf(inst(1))), 'no IP address is stored');
    assert.ok(dump.includes(sha(inst(1))), 'its SHA-256 is');
  });
});

// ───────────────────────────────────────────────────────────────── the dashboard
describe('the dashboard: who may do what', () => {
  const READ = ['/api/admin/translate/stats', '/api/admin/translate/queue', `/api/admin/translate/concepts/${FIRST}`];

  test('reviewing needs translate.review: editor, reviewer, manager and admin; translator and viewer are refused; no session is 401', async () => {
    for (const path of READ) {
      for (const who of [editor, reviewer, manager, admin]) assert.equal((await as(who, path)).status, 200, `${who.role} ${path}`);
      for (const who of [translator, viewer]) assert.equal((await as(who, path)).status, 403, `${who.role} ${path}`);
      assert.equal((await call(env, path)).status, 401, `no session ${path}`);
    }
  });

  test('filling the queue needs translate.manage: manager and admin only', async () => {
    for (const who of [editor, reviewer, translator, viewer]) assert.equal((await as(who, '/api/admin/translate/seed', { method: 'POST', body: {} })).status, 403, who.role);
    for (const who of [manager, admin]) assert.equal((await as(who, '/api/admin/translate/seed', { method: 'POST', body: {} })).status, 200, who.role);
  });
});

describe('the dashboard: the review queue', () => {
  async function agreed(concept, text = 'kal', installs = [1, 2]) { for (const n of installs) await answer(inst(n), concept, text); return proposalRows(concept)[0]; }

  test('lists agreed proposals, oldest first, with the English word and sense, the support and the flags', async () => {
    const a = await agreed(FIRST, 'kal'); await agreed(FIRST + 1, 'Cha, ti', [1, 2, 3]);
    await answer(inst(5), FIRST + 2, 'pa');                                   // one answer only: not agreed, not listed
    const r = await as(editor, '/api/admin/translate/queue');
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.results.map((p) => p.concept_id), [FIRST, FIRST + 1]);
    assert.deepEqual(Object.keys(r.json.results[0]).sort(), ['agreed_at', 'concept_id', 'definition', 'english_word', 'flags', 'id', 'key', 'part_of_speech', 'same_network', 'state', 'support', 'text']);
    assert.deepEqual([r.json.results[0].id, r.json.results[0].english_word, r.json.results[0].definition, r.json.results[0].support], [a.id, 'eng500', 'definition of eng500', 2]);
    assert.deepEqual(r.json.results[1].flags, ['list']);
    assert.equal(r.json.total, 2);
  });

  test('state= filters (collecting, agreed, accepted, rejected); page and limit page through; bad values are 400', async () => {
    for (let i = 0; i < 5; i++) await agreed(FIRST + i);
    await answer(inst(9), FIRST + 10, 'pa');
    assert.equal((await as(editor, '/api/admin/translate/queue?state=collecting')).json.results.length, 1);
    const page1 = await as(editor, '/api/admin/translate/queue?limit=2&page=1'); const page3 = await as(editor, '/api/admin/translate/queue?limit=2&page=3');
    assert.equal(page1.json.results.length, 2); assert.equal(page3.json.results.length, 1); assert.equal(page1.json.total, 5);
    for (const q of ['state=published', 'limit=0', 'limit=101', 'page=0', 'page=x']) assert.equal((await as(editor, `/api/admin/translate/queue?${q}`)).status, 400, q);
  });

  test('same_network tells the editor when two supporters came from the same address on the same day', async () => {
    await send(inst(1), { task: await taskFor(inst(1), FIRST), action: 'answer', text: 'kal', consent_version: CONSENT_VERSION }, { ip: '203.0.113.50' });
    await send(inst(2), { task: await taskFor(inst(2), FIRST), action: 'answer', text: 'kal', consent_version: CONSENT_VERSION }, { ip: '203.0.113.50' });
    await agreed(FIRST + 1, 'cha');
    const r = await as(editor, '/api/admin/translate/queue');
    assert.deepEqual(r.json.results.map((p) => [p.concept_id, p.same_network]), [[FIRST, true], [FIRST + 1, false]]);
  });

  test('the concept page shows the English word, its senses and examples, the queue state and every proposal', async () => {
    await agreed(FIRST, 'kal'); await answer(inst(7), FIRST, 'cha');
    const r = await as(editor, `/api/admin/translate/concepts/${FIRST}`);
    assert.equal(r.status, 200);
    assert.deepEqual([r.json.concept_id, r.json.english.headword, r.json.english.status, r.json.queue.state], [FIRST, 'eng500', 'pending', 'agreed']);
    assert.deepEqual(r.json.english.meanings, [{ part_of_speech: 'noun', definition: 'definition of eng500', examples: ['Example 500.'] }]);
    assert.deepEqual(r.json.proposals.map((p) => [p.text, p.support, p.state]), [['kal', 2, 'agreed'], ['cha', 1, 'collecting']]);
    assert.equal((await as(editor, '/api/admin/translate/concepts/999999')).status, 404);
  });

  test('stats: the queue, the proposals, the submissions, the backlog and how many reviewed words were accepted', async () => {
    const a = await agreed(FIRST); await agreed(FIRST + 1); await answer(inst(5), FIRST + 2, 'pa'); await skip(inst(6), FIRST + 3);
    await as(editor, `/api/admin/translate/proposals/${a.id}/accept`, { method: 'POST', body: {} });
    await as(editor, `/api/admin/translate/proposals/${proposalRows(FIRST + 1)[0].id}/reject`, { method: 'POST', body: { reason: 'x' } });
    const s = (await as(editor, '/api/admin/translate/stats')).json;
    assert.equal(s.enabled, true);
    assert.deepEqual(s.queue, { open: COUNT - 1, agreed: 0, done: 1, hold: 0 }, 'one done; the rejected one went back to open');
    assert.deepEqual(s.proposals, { collecting: 1, agreed: 0, accepted: 1, rejected: 1, superseded: 0 });
    assert.deepEqual(s.submissions, { answers: 5, skips: 1, installs: 4 });
    assert.equal(s.backlog, 0); assert.equal(s.acceptance_rate, 0.5);
    env.HELP_TRANSLATE_ENABLED = '0';
    assert.equal((await as(editor, '/api/admin/translate/stats')).json.enabled, false);
  });
});

describe('the dashboard: accepting', () => {
  async function agreed(concept, text = 'kal') { for (const n of [1, 2]) await answer(inst(n), concept, text); return proposalRows(concept).find((p) => p.text_key === text.toLowerCase().split(',')[0].trim()); }
  const accept = (p, body = {}, who = editor) => as(who, `/api/admin/translate/proposals/${p.id}/accept`, { method: 'POST', body });

  test('writes the Mara word as a PENDING entry and on the first sense, records who and where from, and leaves the English side as it was', async () => {
    const p = await agreed(FIRST, 'Kal, cha');
    const english = () => JSON.stringify(db.rows('SELECT id, uuid, headword, status, version, approved_by, approved_at, updated_by FROM entries WHERE concept_id = ? AND language_id = 1', FIRST));
    const englishBefore = english();
    const r = await accept(p);
    assert.equal(r.status, 200);
    const mara = maraEntry(FIRST);
    assert.deepEqual([mara.headword, mara.status, mara.version, mara.updated_by, mara.approved_by], ['Kal, cha', 'pending', 1, editor.email, null]);
    assert.deepEqual(r.json, { success: true, entry_id: mara.id, concept_id: FIRST, status: 'pending', text: 'Kal, cha' });
    const tr = db.get('SELECT * FROM translations WHERE meaning_id = ?', 10_000 + FIRST);
    assert.deepEqual([tr.language_id, tr.translation, tr.is_preferred, tr.notes], [2, 'Kal, cha', 1, `help-translate:${p.id}`]);
    const after = db.get('SELECT * FROM translate_proposals WHERE id = ?', p.id);
    assert.deepEqual([after.state, after.reviewed_by, after.merged_entry_id], ['accepted', editor.email, mara.id]);
    assert.equal(queueRow(FIRST).state, 'done');
    assert.equal(english(), englishBefore, 'the English entry is untouched (only its sync clock may move)');
    const audit = db.get("SELECT * FROM audit_logs WHERE action = 'accept_translation'");
    assert.deepEqual([audit.record_id, audit.performed_by], [p.id, editor.email]);
  });

  test('the editor may correct the word, and is not held to the app\'s alphabet (a loanword is fine); an empty or over-long word is refused', async () => {
    const p = await agreed(FIRST, 'kal');
    assert.equal((await accept(p, { text: '   ' })).status, 400);
    assert.equal((await accept(p, { text: 'k'.repeat(121) })).status, 400);
    assert.equal(maraEntry(FIRST), null, 'nothing was written by the refused tries');
    const r = await accept(p, { text: '  Jesus ' });
    assert.equal(r.status, 200); assert.equal(maraEntry(FIRST).headword, 'Jesus');
  });

  test('accepting does NOT publish: the word stays hidden until an editor publishes it, and then the Mara word is there', async () => {
    const p = await agreed(FIRST, 'kal');
    await accept(p);
    const hidden = await call(env, '/api/word?q=eng500&lang=en');
    assert.ok(!hidden.text.includes('kal'), 'still hidden');
    const pub = await as(editor, `/api/admin/entries/${FIRST}/approve`, { method: 'POST', body: {} });
    assert.equal(pub.status, 200, pub.text);
    const shown = await call(env, '/api/word?q=eng500&lang=en');
    assert.equal(shown.json.results[0].mara_word, 'kal');
    assert.deepEqual(shown.json.results[0].meanings[0].translations, ['kal']);
  });

  test('the other proposals for the word are superseded, and a second accept is 409', async () => {
    const p = await agreed(FIRST, 'kal'); await answer(inst(7), FIRST, 'cha');
    await accept(p);
    assert.deepEqual(proposalRows(FIRST).map((x) => x.state), ['accepted', 'superseded']);
    const again = await accept(p);
    assert.equal(again.status, 409);
    assert.equal(db.get('SELECT COUNT(*) n FROM entries WHERE concept_id = ? AND language_id = 2', FIRST).n, 1);
    assert.equal(db.get('SELECT COUNT(*) n FROM translations WHERE meaning_id = ?', 10_000 + FIRST).n, 1);
  });

  test('two editors accepting different proposals at once: exactly one wins, the other is 409 and writes nothing', async () => {
    const a = await agreed(FIRST, 'kal'); await answer(inst(7), FIRST, 'cha'); await answer(inst(8), FIRST, 'cha');
    const b = proposalRows(FIRST).find((p) => p.text_key === 'cha');
    const [x, y] = await Promise.all([accept(a, {}, editor), accept(b, {}, manager)]);
    assert.deepEqual([x.status, y.status].sort(), [200, 409]);
    assert.equal(db.get('SELECT COUNT(*) n FROM entries WHERE concept_id = ? AND language_id = 2', FIRST).n, 1);
    assert.equal(db.get("SELECT COUNT(*) n FROM audit_logs WHERE action = 'accept_translation'").n, 1);
  });

  test('a word that gained a Mara entry meanwhile is never overwritten: 409, nothing written', async () => {
    const p = await agreed(FIRST, 'kal');
    db.sqlite.prepare("INSERT INTO entries (uuid, headword, language_id, status, version, updated_by, created_at, concept_id) VALUES ('x-1', 'ti', 2, 'pending', 1, 'someone@test', '2026-01-01', ?)").run(FIRST);
    const r = await accept(p);
    assert.equal(r.status, 409);
    assert.equal(db.get('SELECT headword FROM entries WHERE concept_id = ? AND language_id = 2', FIRST).headword, 'ti');
    assert.equal(db.get('SELECT COUNT(*) n FROM translations WHERE meaning_id = ?', 10_000 + FIRST).n, 0);
    assert.equal(db.get('SELECT state FROM translate_proposals WHERE id = ?', p.id).state, 'agreed');
  });

  test('an unknown proposal is 404, a rejected one is 409, and a proposal with a single supporter may be accepted by an editor who trusts it', async () => {
    assert.equal((await accept({ id: 999999 })).status, 404);
    const p = await agreed(FIRST, 'kal');
    await as(editor, `/api/admin/translate/proposals/${p.id}/reject`, { method: 'POST', body: { reason: 'no' } });
    assert.equal((await accept(p)).status, 409);
    await answer(inst(9), FIRST + 1, 'cha');
    assert.equal((await accept(proposalRows(FIRST + 1)[0])).status, 200);
  });

  test('only translate.review may accept; the others are 403 and nothing is written', async () => {
    const p = await agreed(FIRST);
    for (const who of [translator, viewer]) assert.equal((await accept(p, {}, who)).status, 403);
    assert.equal(maraEntry(FIRST), null);
  });
});

describe('the dashboard: rejecting, holding, releasing', () => {
  async function agreed(concept, text = 'kal') { for (const n of [1, 2]) await answer(inst(n), concept, text); return proposalRows(concept)[0]; }
  const reject = (p, body) => as(editor, `/api/admin/translate/proposals/${p.id}/reject`, { method: 'POST', body });

  test('rejecting needs a reason, records who and why, and puts the word back in the queue when nothing else is waiting', async () => {
    const p = await agreed(FIRST);
    assert.equal((await reject(p, {})).status, 400);
    assert.equal((await reject(p, { reason: '   ' })).status, 400);
    assert.equal(proposalRows(FIRST)[0].state, 'agreed');
    const r = await reject(p, { reason: 'This is the English word spelled the Mara way' });
    assert.equal(r.status, 200);
    const after = proposalRows(FIRST)[0];
    assert.deepEqual([after.state, after.reviewed_by, after.review_note], ['rejected', editor.email, 'This is the English word spelled the Mara way']);
    assert.equal(queueRow(FIRST).state, 'open');
    assert.equal((await reject(p, { reason: 'again' })).status, 409, 'a closed proposal is not rejected twice');
    assert.equal((await reject({ id: 999999 }, { reason: 'x' })).status, 404);
  });

  test('another agreed proposal keeps the word waiting', async () => {
    const a = await agreed(FIRST, 'kal'); for (const n of [3, 4]) await answer(inst(n), FIRST, 'cha');
    await reject(a, { reason: 'no' });
    assert.equal(queueRow(FIRST).state, 'agreed');
  });

  test('hold takes a word out of circulation, release puts it back; an unknown word is 404', async () => {
    setup(flagOn, { concepts: 3 });
    const h = await as(editor, `/api/admin/translate/concepts/${FIRST}/hold`, { method: 'POST' });
    assert.equal(h.status, 200); assert.equal(queueRow(FIRST).state, 'hold');
    assert.deepEqual((await tasksOf(inst(1), 10)).json.tasks.map((t) => t.headword).sort(), ['eng501', 'eng502']);
    const r = await as(editor, `/api/admin/translate/concepts/${FIRST}/hold`, { method: 'DELETE' });
    assert.equal(r.status, 200); assert.equal(queueRow(FIRST).state, 'open');
    assert.equal((await as(editor, '/api/admin/translate/concepts/999999/hold', { method: 'POST' })).status, 404);
  });

  test('a word that was already finished cannot be put on hold or released', async () => {
    const p = await agreed(FIRST); await as(editor, `/api/admin/translate/proposals/${p.id}/accept`, { method: 'POST', body: {} });
    assert.equal((await as(editor, `/api/admin/translate/concepts/${FIRST}/hold`, { method: 'POST' })).status, 409);
    assert.equal(queueRow(FIRST).state, 'done');
  });
});

describe('filling the queue: POST /api/admin/translate/seed', () => {
  const seed = (body = {}, who = admin) => as(who, '/api/admin/translate/seed', { method: 'POST', body });

  function freshDictionary() {
    setup(flagOn, { migrate: true, concepts: 0 });
    seedDictionary(db);                                         // c3 cat and c4 dog (pending, with a Mara word), c6 zebra (pending, none), c5 tree (archived)
    for (const id of [600, 601, 602]) addConcept(id);
    addConcept(603, { mara: 'kal' }); addConcept(604, { status: 'approved' }); addConcept(605, { status: 'archived' });
  }

  test('adds exactly the English words that are pending and have no Mara word at all', async () => {
    freshDictionary();
    const r = await seed();
    assert.equal(r.status, 200);
    assert.deepEqual(db.rows('SELECT concept_id FROM translate_queue ORDER BY concept_id').map((x) => x.concept_id), [6, 600, 601, 602]);
    assert.equal(r.json.added, 4); assert.equal(r.json.done, true);
  });

  test('every word gets a distinct rank and starts open with no answers', async () => {
    freshDictionary(); await seed();
    const rows = db.rows('SELECT * FROM translate_queue');
    assert.equal(new Set(rows.map((x) => x.rank)).size, rows.length);
    assert.ok(rows.every((x) => x.state === 'open' && x.answers === 0 && x.skips === 0 && x.rank === rankOf(x.concept_id)));
  });

  test('chunks: limit and after walk through the dictionary, next_after continues, done says when it ends', async () => {
    freshDictionary();
    const a = await seed({ limit: 2 });
    assert.deepEqual([a.json.added, a.json.done], [2, false]);
    const b = await seed({ limit: 2, after: a.json.next_after });
    assert.deepEqual([b.json.added, b.json.done], [2, true]);
    assert.equal(db.get('SELECT COUNT(*) n FROM translate_queue').n, 4);
  });

  test('running it again changes nothing: answers already collected are kept', async () => {
    freshDictionary(); await seed();
    await answer(inst(1), 600, 'kal');
    const again = await seed();
    assert.equal(again.json.added, 0);
    assert.equal(queueRow(600).answers, 1);
  });

  test('bad values are a 400: after and limit must be whole numbers, limit 1 to 5000', async () => {
    freshDictionary();
    for (const body of [{ limit: 0 }, { limit: 5001 }, { limit: 'x' }, { after: -1 }, { after: 'x' }, { limit: 1.5 }]) assert.equal((await seed(body)).status, 400, JSON.stringify(body));
  });
});

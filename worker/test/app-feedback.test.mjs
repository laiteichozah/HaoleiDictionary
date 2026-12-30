// F2 - feedback + suggestion status for the Android app. Written BEFORE the implementation.
//
//   node --import ./test/helpers/register.mjs --test test/app-feedback.test.mjs
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createTestDb, seedDictionary, addAdmin, applyMigration, readMigration } from './helpers/db.mjs';
import { makeEnv, call, stubNetwork } from './helpers/app.mjs';

const TOKEN = 'test_fixture_install_token_00000';             // 32 chars, URL-safe
const TOKEN2 = '0aB1cD2eF3gH4iJ5kL6mN7oP8qR9sT-_uV';
const sha256 = (s) => createHash('sha256').update(s).digest('hex');
const install = (t = TOKEN) => ({ 'X-Install-Id': t });
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const tok = (i) => `install-${String(i).padStart(4, '0')}-abcdefghijklmnop`;   // distinct valid tokens

function fresh(extra) {
  const db = createTestDb();
  applyMigration(db, '015_app_feedback.sql');
  seedDictionary(db);
  return { db, env: makeEnv(db, extra) };
}
const rows = (db, sql, ...args) => db.sqlite.prepare(sql).all(...args);
const row = (db, sql, ...args) => db.sqlite.prepare(sql).get(...args);

let restoreNetwork;
before(() => { restoreNetwork = stubNetwork(); });
after(() => restoreNetwork());

const FEEDBACK = { subject: 'Crash on search', message: 'The app closes when I search for "tlâh".', app_version: '1.4.2' };
const SUGGESTION = { source_word: 'water', source_lang: 'en', suggested_definition: 'A clear liquid you can drink.' };

// ─────────────────────────────────────────────────────────── migration 015
describe('migration 015', () => {
  const cols = (db, table) => rows(db, `PRAGMA table_info(${table})`).map((c) => c.name);

  test('adds the columns and counter table, keeps existing rows (source defaults to web)', () => {
    const db = createTestDb();
    db.sqlite.prepare("INSERT INTO suggestions (source_word, source_lang, suggested_definition) VALUES ('old','en','old row')").run();
    db.sqlite.prepare("INSERT INTO feedback (subject, message) VALUES ('old','old row')").run();
    applyMigration(db, '015_app_feedback.sql');
    for (const c of ['source', 'install_hash', 'public_note', 'reviewed_at', 'credit_opt_in']) assert.ok(cols(db, 'suggestions').includes(c), `suggestions.${c}`);
    assert.ok(cols(db, 'feedback').includes('source'));
    assert.deepEqual(cols(db, 'app_rate_limits'), ['key_hash', 'count', 'window_start']);
    const s = row(db, 'SELECT * FROM suggestions');
    assert.equal(s.source, 'web'); assert.equal(s.install_hash, null); assert.equal(s.credit_opt_in, 0);
    assert.equal(row(db, 'SELECT source FROM feedback').source, 'web');
  });

  test('down script removes exactly what up added, rows survive, and up can run again', () => {
    const db = createTestDb();
    const before = { s: cols(db, 'suggestions'), f: cols(db, 'feedback') };
    applyMigration(db, '015_app_feedback.sql');
    db.sqlite.prepare("INSERT INTO suggestions (source_word, source_lang, suggested_definition) VALUES ('keep','en','kept')").run();
    db.sqlite.exec(readMigration('015_app_feedback.down.sql'));
    assert.deepEqual(cols(db, 'suggestions'), before.s);
    assert.deepEqual(cols(db, 'feedback'), before.f);
    assert.equal(rows(db, "SELECT name FROM sqlite_master WHERE name = 'app_rate_limits'").length, 0);
    assert.equal(row(db, 'SELECT COUNT(*) AS n FROM suggestions').n, 1, 'submitted rows are kept');
    applyMigration(db, '015_app_feedback.sql');                       // re-apply after rollback
    assert.ok(cols(db, 'suggestions').includes('install_hash'));
  });
});

// ─────────────────────────────────────────────────── POST /api/app/feedback
describe('POST /api/app/feedback', () => {
  test('201 {success,id}; stored in the same inbox, marked as app, with NO ip/country/user-agent; no Turnstile', async () => {
    const { db, env } = fresh();
    const before = restoreNetwork.calls.length;
    const r = await call(env, '/api/app/feedback', {
      method: 'POST', headers: { ...install(), 'User-Agent': 'HaoleiApp/1.4.2 (Android 14; Pixel 8)' }, ip: '203.0.113.7',
      body: { ...FEEDBACK, os_version: 'Android 14', email: 'user@example.org', reply_requested: true },
    });
    assert.equal(r.status, 201);
    assert.deepEqual(Object.keys(r.json).sort(), ['id', 'success']);
    assert.equal(r.json.success, true);
    const f = row(db, 'SELECT * FROM feedback WHERE id = ?', r.json.id);
    assert.equal(f.source, 'app'); assert.equal(f.status, 'unread');
    assert.equal(f.subject, FEEDBACK.subject); assert.equal(f.app_version, '1.4.2'); assert.equal(f.os, 'Android 14');
    assert.equal(f.reply_requested, 1); assert.equal(f.email, 'user@example.org');
    assert.equal(f.ip_address, null); assert.equal(f.country, null); assert.equal(f.user_agent, null);
    assert.equal(restoreNetwork.calls.slice(before).filter((u) => u.includes('challenges.cloudflare.com')).length, 0, 'no Turnstile call');
  });

  test('no automatic confirmation email is sent to an address nobody has verified', async () => {
    const { env } = fresh({ RESEND_API_KEY: 're_test' });
    const before = restoreNetwork.calls.length;
    const r = await call(env, '/api/app/feedback', { method: 'POST', headers: install(), body: { ...FEEDBACK, email: 'victim@example.org' } });
    assert.equal(r.status, 201);
    assert.equal(restoreNetwork.calls.slice(before).filter((u) => u.includes('resend')).length, 0);
  });

  test('the install token is required and must look like a random token', async () => {
    const { env } = fresh();
    const none = await call(env, '/api/app/feedback', { method: 'POST', body: FEEDBACK });
    assert.equal(none.status, 400); assert.equal(none.json.code, 'missing_install_id');
    assert.deepEqual(Object.keys(none.json.fields), ['X-Install-Id']);
    for (const bad of ['short', 'has space in it padded 1234567890', 'x'.repeat(65), 'ünïcödé-ünïcödé-ünïcödé-123']) {
      const r = await call(env, '/api/app/feedback', { method: 'POST', headers: install(bad), body: FEEDBACK });
      assert.equal(r.status, 400, bad); assert.equal(r.json.code, 'invalid_install_id', bad);
    }
  });

  test('validation reports every bad field at once with code + fields', async () => {
    const { env } = fresh();
    const r = await call(env, '/api/app/feedback', { method: 'POST', headers: install(), body: {} });
    assert.equal(r.status, 400);
    assert.equal(r.json.code, 'validation_failed');
    assert.ok(r.json.error);
    assert.deepEqual(Object.keys(r.json.fields).sort(), ['app_version', 'message', 'subject']);
    for (const reason of Object.values(r.json.fields)) assert.equal(typeof reason, 'string');
  });

  test('types are strict (no coercion) and lengths are capped', async () => {
    const { env } = fresh();
    const bad = async (patch, field) => {
      const r = await call(env, '/api/app/feedback', { method: 'POST', headers: install(), body: { ...FEEDBACK, ...patch } });
      assert.equal(r.status, 400, field); assert.ok(r.json.fields && field in r.json.fields, `${field}: ${r.text}`);
    };
    await bad({ subject: 42 }, 'subject');
    await bad({ message: ['a'] }, 'message');
    await bad({ reply_requested: 'yes', email: 'a@b.example.test' }, 'reply_requested');
    await bad({ email: 123 }, 'email');
    await bad({ app_version: 1.4 }, 'app_version');
    await bad({ subject: 'x'.repeat(201) }, 'subject');
    await bad({ message: 'x'.repeat(5001) }, 'message');
    await bad({ app_version: '1'.repeat(33) }, 'app_version');
    await bad({ os_version: 'x'.repeat(33) }, 'os_version');
    await bad({ email: 'not-an-email' }, 'email');
    await bad({ reply_requested: true }, 'email');                       // a reply needs an address
    await bad({ subject: '   ' }, 'subject');                            // blank after trimming
  });

  test('control and bidi-override characters are rejected, newlines are fine in the message only', async () => {
    const { env } = fresh();
    const post = (patch) => call(env, '/api/app/feedback', { method: 'POST', headers: install(), body: { ...FEEDBACK, ...patch } });
    assert.equal((await post({ subject: 'a\u0000b' })).status, 400);
    assert.equal((await post({ subject: 'two\nlines' })).status, 400);
    assert.equal((await post({ message: 'bell\u0007' })).status, 400);
    assert.equal((await post({ message: 'rtl ‮override' })).status, 400);
    assert.equal((await post({ message: 'line one\nline two\ttabbed' })).status, 201);
  });

  test('Mara text is stored NFC and accents are never stripped', async () => {
    const { db, env } = fresh();
    const decomposed = 'tlâh ô â';                      // a/o + combining circumflex
    const r = await call(env, '/api/app/feedback', { method: 'POST', headers: install(), body: { ...FEEDBACK, message: decomposed } });
    assert.equal(r.status, 201);
    const stored = row(db, 'SELECT message FROM feedback WHERE id = ?', r.json.id).message;
    assert.equal(stored, 'tlâh ô â');
    assert.equal(stored, stored.normalize('NFC'));
  });

  test('bad JSON -> 400 invalid_json; oversized body -> 413; wrong method -> 405 with Allow', async () => {
    const { env } = fresh();
    const bad = await call(env, '/api/app/feedback', { method: 'POST', headers: install(), body: '{nope' });
    assert.equal(bad.status, 400); assert.equal(bad.json.code, 'invalid_json'); assert.equal(bad.json.error, 'Invalid JSON body');
    const big = await call(env, '/api/app/feedback', { method: 'POST', headers: install(), body: JSON.stringify({ ...FEEDBACK, message: 'x'.repeat(30000) }) });
    assert.equal(big.status, 413); assert.equal(big.json.code, 'payload_too_large');
    const get = await call(env, '/api/app/feedback', { headers: install() });
    assert.equal(get.status, 405); assert.equal(get.headers.get('Allow'), 'POST');
  });

  test('rate limit per install: 5/day, then 429 + Retry-After + code; other installs are unaffected', async () => {
    const { env } = fresh();
    const send = (token, ip) => call(env, '/api/app/feedback', { method: 'POST', headers: install(token), ip, body: FEEDBACK });
    for (let i = 0; i < 5; i++) {
      const r = await send(TOKEN, `198.51.100.${i + 1}`);                // different IPs: only the install is limited
      assert.equal(r.status, 201, `request ${i + 1}`);
      assert.equal(r.headers.get('RateLimit-Limit'), '5');
      assert.equal(r.headers.get('RateLimit-Remaining'), String(4 - i));
    }
    const blocked = await send(TOKEN, '198.51.100.99');
    assert.equal(blocked.status, 429);
    assert.equal(blocked.json.code, 'rate_limited');
    assert.ok(Number(blocked.headers.get('Retry-After')) >= 1 && Number(blocked.headers.get('Retry-After')) <= 86400);
    assert.equal(blocked.headers.get('RateLimit-Remaining'), '0');
    assert.equal((await send(TOKEN2, '198.51.100.99')).status, 201);
  });

  test('rate limit per IP: 10/hour across different installs', async () => {
    const { env } = fresh();
    const send = (i) => call(env, '/api/app/feedback', { method: 'POST', headers: install(tok(i)), ip: '203.0.113.50', body: FEEDBACK });
    for (let i = 0; i < 10; i++) assert.equal((await send(i)).status, 201, `request ${i + 1}`);
    const blocked = await send(10);
    assert.equal(blocked.status, 429); assert.equal(blocked.json.code, 'rate_limited');
    assert.ok(Number(blocked.headers.get('Retry-After')) >= 1 && Number(blocked.headers.get('Retry-After')) <= 3600);
  });

  test('admin Feedback Inbox shows app items (source) without any IP', async () => {
    const { env, db } = fresh();
    const admin = addAdmin(db, { role: 'admin' });
    const r = await call(env, '/api/app/feedback', { method: 'POST', headers: install(), ip: '203.0.113.9', body: FEEDBACK });
    const list = await call(env, '/api/admin/feedback', { cookie: admin.cookie });
    assert.equal(list.status, 200);
    const item = list.json.results.find((x) => x.id === r.json.id);
    assert.ok(item, 'app feedback appears in the inbox');
    assert.equal(item.source, 'app');
    const detail = await call(env, `/api/admin/feedback/${r.json.id}`, { cookie: admin.cookie });
    assert.equal(detail.json.feedback.ip_address, null);
    assert.equal(detail.json.feedback.source, 'app');
  });
});

// ───────────────────────────────────────────────── POST /api/app/suggestions
describe('POST /api/app/suggestions', () => {
  test('201 {success,id,status:new}; stored as app; only the SHA-256 of the install token is kept', async () => {
    const { db, env } = fresh();
    const r = await call(env, '/api/app/suggestions', { method: 'POST', headers: install(), body: SUGGESTION });
    assert.equal(r.status, 201);
    assert.deepEqual(r.json, { success: true, id: r.json.id, status: 'new' });
    const s = row(db, 'SELECT * FROM suggestions WHERE id = ?', r.json.id);
    assert.equal(s.source, 'app'); assert.equal(s.status, 'new');
    assert.equal(s.install_hash, sha256(TOKEN));
    assert.equal(s.credit_opt_in, 0); assert.equal(s.submitter_name, null);
  });

  test('never publishes: dictionary entries and the public change clock are untouched', async () => {
    const { db, env } = fresh();
    const before = { entries: row(db, 'SELECT COUNT(*) n FROM entries').n, concepts: row(db, 'SELECT COUNT(*) n FROM concepts').n };
    const v0 = (await call(env, '/api/version')).json;
    await call(env, '/api/app/suggestions', { method: 'POST', headers: install(), body: { ...SUGGESTION, english_word: 'newword', mara_word: 'nawm' } });
    assert.equal(row(db, 'SELECT COUNT(*) n FROM entries').n, before.entries);
    assert.equal(row(db, 'SELECT COUNT(*) n FROM concepts').n, before.concepts);
    const v1 = (await call(env, '/api/version')).json;
    assert.deepEqual(v1, v0);
  });

  test('install token required; no Turnstile needed; the web endpoint still demands Turnstile', async () => {
    const { env } = fresh();
    const none = await call(env, '/api/app/suggestions', { method: 'POST', body: SUGGESTION });
    assert.equal(none.status, 400); assert.equal(none.json.code, 'missing_install_id');
    const web = await call(env, '/api/suggestions', { method: 'POST', body: SUGGESTION });
    assert.equal(web.status, 400); assert.equal(web.json.error, 'Missing Turnstile token');
  });

  test('validation: required fields, enums, lengths, types, with fields{}', async () => {
    const { env } = fresh();
    const post = (body) => call(env, '/api/app/suggestions', { method: 'POST', headers: install(), body });
    const empty = await post({});
    assert.equal(empty.status, 400); assert.equal(empty.json.code, 'validation_failed');
    assert.deepEqual(Object.keys(empty.json.fields).sort(), ['source_lang', 'source_word', 'suggested_definition']);
    const cases = [
      [{ source_lang: 'fr' }, 'source_lang'],
      [{ source_word: 'x'.repeat(121) }, 'source_word'],
      [{ suggested_definition: 'x'.repeat(5001) }, 'suggested_definition'],
      [{ suggested_example: 'x'.repeat(1001) }, 'suggested_example'],
      [{ notes: 'x'.repeat(2001) }, 'notes'],
      [{ english_word: 'x'.repeat(121) }, 'english_word'],
      [{ mara_word: 7 }, 'mara_word'],
      [{ submitter_email: 'nope' }, 'submitter_email'],
      [{ submitter_email: 'a'.repeat(250) + '@b.example.test' }, 'submitter_email'],
      [{ source_word: 'bad\u0000word' }, 'source_word'],
      [{ credit_opt_in: 'true' }, 'credit_opt_in'],
    ];
    for (const [patch, field] of cases) {
      const r = await post({ ...SUGGESTION, ...patch });
      assert.equal(r.status, 400, field); assert.ok(field in (r.json.fields || {}), `${field}: ${r.text}`);
    }
  });

  test('a name is only stored when the submitter explicitly opts in to credit', async () => {
    const { db, env } = fresh();
    const post = (body) => call(env, '/api/app/suggestions', { method: 'POST', headers: install(), body: { ...SUGGESTION, ...body } });
    const no = await post({ submitter_name: 'Ada' });
    assert.equal(no.status, 400); assert.ok('credit_opt_in' in no.json.fields);
    const yes = await post({ submitter_name: 'Ada', credit_opt_in: true });
    assert.equal(yes.status, 201);
    const s = row(db, 'SELECT submitter_name, credit_opt_in FROM suggestions WHERE id = ?', yes.json.id);
    assert.deepEqual({ ...s }, { submitter_name: 'Ada', credit_opt_in: 1 });
    const anon = await post({});
    assert.equal(row(db, 'SELECT credit_opt_in, submitter_name FROM suggestions WHERE id = ?', anon.json.id).credit_opt_in, 0);
  });

  test('Mara text stays NFC and keeps its accents', async () => {
    const { db, env } = fresh();
    const r = await call(env, '/api/app/suggestions', { method: 'POST', headers: install(), body: {
      source_word: 'tlâh', source_lang: 'mrh', mara_word: 'ô', suggested_definition: 'how are you? â' } });
    assert.equal(r.status, 201);
    const s = row(db, 'SELECT source_word, mara_word, suggested_definition FROM suggestions WHERE id = ?', r.json.id);
    assert.equal(s.source_word, 'tlâh'); assert.equal(s.mara_word, 'ô'); assert.equal(s.suggested_definition, 'how are you? â');
  });

  test('rate limits: 20/day per install, 30/hour per IP; 429 carries code + Retry-After', async () => {
    const { env } = fresh();
    const send = (token, ip) => call(env, '/api/app/suggestions', { method: 'POST', headers: install(token), ip, body: SUGGESTION });
    for (let i = 0; i < 20; i++) assert.equal((await send(TOKEN, `198.51.100.${(i % 200) + 1}`)).status, 201, `install request ${i + 1}`);
    const byInstall = await send(TOKEN, '198.51.100.250');
    assert.equal(byInstall.status, 429); assert.equal(byInstall.json.code, 'rate_limited'); assert.ok(Number(byInstall.headers.get('Retry-After')) >= 1);
    for (let i = 0; i < 30; i++) assert.equal((await send(tok(i), '203.0.113.77')).status, 201, `ip request ${i + 1}`);
    const byIp = await send(tok(99), '203.0.113.77');
    assert.equal(byIp.status, 429); assert.ok(Number(byIp.headers.get('Retry-After')) >= 1);
  });
});

// ──────────────────────────────────────────── GET /api/app/suggestions/{id}
describe('GET /api/app/suggestions/{id}', () => {
  async function submit(env, token = TOKEN) {
    const r = await call(env, '/api/app/suggestions', { method: 'POST', headers: install(token), body: SUGGESTION });
    assert.equal(r.status, 201);
    return r.json.id;
  }

  test('the submitting install reads {id,status,reviewed_at,public_note}; never cached', async () => {
    const { env } = fresh();
    const id = await submit(env);
    const r = await call(env, `/api/app/suggestions/${id}`, { headers: install() });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json, { id, status: 'new', reviewed_at: null, public_note: null });
    assert.equal(r.headers.get('Cache-Control'), 'no-store');
  });

  test('anyone else gets the SAME 404 as for an id that does not exist (no probing)', async () => {
    const { env } = fresh();
    const id = await submit(env);
    const other = await call(env, `/api/app/suggestions/${id}`, { headers: install(TOKEN2) });
    const missing = await call(env, '/api/app/suggestions/99999', { headers: install() });
    assert.equal(other.status, 404); assert.equal(missing.status, 404);
    assert.equal(other.json.code, 'not_found');
    assert.equal(other.text, missing.text, 'identical bodies');
    const noToken = await call(env, `/api/app/suggestions/${id}`);
    assert.equal(noToken.status, 400); assert.equal(noToken.json.code, 'missing_install_id');
  });

  test('a suggestion from the website (no install) cannot be claimed by any token', async () => {
    const { db, env } = fresh();
    db.sqlite.prepare("INSERT INTO suggestions (source_word, source_lang, suggested_definition) VALUES ('w','en','from the website')").run();
    const id = row(db, 'SELECT id FROM suggestions').id;
    for (const t of [TOKEN, sha256('')]) assert.equal((await call(env, `/api/app/suggestions/${id}`, { headers: install(t) })).status, 404);
  });

  test('reviewer decisions show up: approved/rejected set reviewed_at + public_note; pending clears reviewed_at', async () => {
    const { db, env } = fresh();
    const admin = addAdmin(db, { role: 'reviewer' });
    const id = await submit(env);
    const patch = (body) => call(env, `/api/admin/suggestions/${id}`, { method: 'PATCH', cookie: admin.cookie, body });
    const read = async () => (await call(env, `/api/app/suggestions/${id}`, { headers: install() })).json;

    assert.equal((await patch({ status: 'pending' })).status, 200);
    assert.deepEqual(await read(), { id, status: 'pending', reviewed_at: null, public_note: null });

    assert.equal((await patch({ status: 'approved', public_note: 'Thank you! We added this word.' })).status, 200);
    const approved = await read();
    assert.equal(approved.status, 'approved'); assert.equal(approved.public_note, 'Thank you! We added this word.');
    assert.match(approved.reviewed_at, ISO);

    assert.equal((await patch({ status: 'rejected', public_note: null })).status, 200);
    const rejected = await read();
    assert.equal(rejected.status, 'rejected'); assert.equal(rejected.public_note, null); assert.match(rejected.reviewed_at, ISO);

    assert.equal((await patch({ status: 'new' })).status, 200);
    assert.equal((await read()).reviewed_at, null);
  });

  test('approving a suggestion publishes NOTHING (it only records the decision)', async () => {
    const { db, env } = fresh();
    const admin = addAdmin(db, { role: 'reviewer' });
    const id = await submit(env);
    const v0 = (await call(env, '/api/version')).json;
    await call(env, `/api/admin/suggestions/${id}`, { method: 'PATCH', cookie: admin.cookie, body: { status: 'approved' } });
    assert.deepEqual((await call(env, '/api/version')).json, v0);
  });

  test('public_note: max 280 chars, no control characters, "" clears it', async () => {
    const { db, env } = fresh();
    const admin = addAdmin(db, { role: 'reviewer' });
    const id = await submit(env);
    const patch = (body) => call(env, `/api/admin/suggestions/${id}`, { method: 'PATCH', cookie: admin.cookie, body });
    assert.equal((await patch({ public_note: 'x'.repeat(281) })).status, 400);
    assert.equal((await patch({ public_note: 'bad\u0000note' })).status, 400);
    assert.equal((await patch({ public_note: 'x'.repeat(280) })).status, 200);
    assert.equal((await patch({ public_note: '' })).status, 200);
    assert.equal(row(db, 'SELECT public_note FROM suggestions WHERE id = ?', id).public_note, null);
  });

  test('the install hash never leaks through the admin API or the audit log', async () => {
    const { db, env } = fresh();
    const admin = addAdmin(db, { role: 'admin' });
    const id = await submit(env);
    const h = sha256(TOKEN);
    const patched = await call(env, `/api/admin/suggestions/${id}`, { method: 'PATCH', cookie: admin.cookie, body: { status: 'approved', public_note: 'ok' } });
    const list = await call(env, '/api/admin/suggestions', { cookie: admin.cookie });
    assert.ok(!patched.text.includes(h) && !list.text.includes(h) && !patched.text.includes('install_hash') && !list.text.includes('install_hash'));
    const audit = rows(db, 'SELECT old_value, new_value FROM audit_logs');
    assert.ok(audit.length > 0);
    assert.ok(!JSON.stringify(audit).includes(h), 'audit log must not contain the install hash');
    const item = list.json.results.find((x) => x.id === id);
    assert.equal(item.source, 'app'); assert.equal(item.public_note, 'ok'); assert.match(item.reviewed_at, ISO);
    const del = await call(env, `/api/admin/suggestions/${id}`, { method: 'DELETE', cookie: admin.cookie });
    assert.equal(del.status, 200);
    assert.ok(!JSON.stringify(rows(db, 'SELECT old_value FROM audit_logs')).includes(h), 'delete audit entry has no hash either');
  });

  test('reads are rate limited per IP (300/hour) and other methods are 405', async () => {
    const { env } = fresh();
    const id = await submit(env);
    for (let i = 0; i < 300; i++) {
      const r = await call(env, `/api/app/suggestions/${id}`, { headers: install(), ip: '203.0.113.200' });
      assert.equal(r.status, 200, `read ${i + 1}`);
    }
    const blocked = await call(env, `/api/app/suggestions/${id}`, { headers: install(), ip: '203.0.113.200' });
    assert.equal(blocked.status, 429); assert.ok(Number(blocked.headers.get('Retry-After')) >= 1);
    const del = await call(env, `/api/app/suggestions/${id}`, { method: 'DELETE', headers: install() });
    assert.equal(del.status, 405); assert.equal(del.headers.get('Allow'), 'GET');
  });

  test('a non-numeric id is a plain 404', async () => {
    const { env } = fresh();
    assert.equal((await call(env, '/api/app/suggestions/abc', { headers: install() })).status, 404);
  });
});

// ─────────────────────────────────────────────────────────────── privacy
describe('privacy of the app endpoints', () => {
  test('the raw install token and raw IP appear nowhere in the database', async () => {
    const { db, env } = fresh();
    const ip = '203.0.113.123';
    await call(env, '/api/app/feedback', { method: 'POST', headers: install(), ip, body: FEEDBACK });
    const sid = (await call(env, '/api/app/suggestions', { method: 'POST', headers: install(), ip, body: SUGGESTION })).json.id;
    await call(env, `/api/app/suggestions/${sid}`, { headers: install(), ip });
    const tables = rows(db, "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'entries_fts%' AND name NOT LIKE 'sqlite_%'").map((t) => t.name);
    let dump = '';
    for (const t of tables) dump += JSON.stringify(rows(db, `SELECT * FROM ${t}`));
    assert.ok(!dump.includes(TOKEN), 'raw install token stored somewhere');
    assert.ok(!dump.includes(ip), 'raw IP stored somewhere');
    const keys = rows(db, 'SELECT key_hash FROM app_rate_limits');
    assert.ok(keys.length >= 4, 'limiters recorded');
    for (const k of keys) assert.match(k.key_hash, /^[0-9a-f]{32}$/);
  });

  test('counters older than 48 h are purged on the next check', async () => {
    const { db, env } = fresh();
    db.sqlite.prepare("INSERT INTO app_rate_limits (key_hash, count, window_start) VALUES ('stale', 3, datetime('now', '-3 days'))").run();
    await call(env, '/api/app/feedback', { method: 'POST', headers: install(), body: FEEDBACK });
    assert.equal(row(db, "SELECT COUNT(*) n FROM app_rate_limits WHERE key_hash = 'stale'").n, 0);
  });
});

// ─────────────────────────────────────── existing web endpoints keep working
describe('web endpoints are unchanged', () => {
  test('POST /api/suggestions and /api/feedback still work, still marked web', async () => {
    const { db, env } = fresh();
    const s = await call(env, '/api/suggestions', { method: 'POST', body: { ...SUGGESTION, turnstile_token: 't' } });
    assert.equal(s.status, 201); assert.deepEqual(Object.keys(s.json).sort(), ['id', 'message', 'success']);
    assert.equal(row(db, 'SELECT source, install_hash FROM suggestions WHERE id = ?', s.json.id).source, 'web');
    const f = await call(env, '/api/feedback', { method: 'POST', ip: '203.0.113.5', body: { ...FEEDBACK, turnstile_token: 't' } });
    assert.equal(f.status, 201);
    const stored = row(db, 'SELECT source, ip_address FROM feedback WHERE id = ?', f.json.id);
    assert.equal(stored.source, 'web');
  });
});

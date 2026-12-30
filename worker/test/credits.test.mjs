// Credits, Contributors and Partners: edited in the Developer Dashboard, stored in D1 (logos and profile pictures in R2), served by
// the public API, loaded by the Android app and the website. Written BEFORE the implementation (src/credits.mjs, migration 020):
//
//   node --import ./test/helpers/register.mjs --test test/credits.test.mjs
//
//   GET    /api/credits                      { updated_at, credits[], contributors[], partners[] }   public, visible entries only
//   GET    /api/credits/images/{id}?v=       the entry's logo / profile picture (R2)
//   GET    /api/admin/credits                every entry, hidden ones too                        credits.manage (admin, manager)
//   POST   /api/admin/credits                { category, name, role?, links?, is_visible? }
//   PUT    /api/admin/credits/{id}           partial update
//   DELETE /api/admin/credits/{id}
//   PUT    /api/admin/credits/{id}/image     the picture as the request body (png / jpeg / webp, at most 1 MB)
//   DELETE /api/admin/credits/{id}/image
//   POST   /api/admin/credits/reorder        { category, ids: [...] }
import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createTestDb, addAdmin, applyMigration, readMigration } from './helpers/db.mjs';
import { makeEnv, call } from './helpers/app.mjs';
import { fakeR2 } from './helpers/r2.mjs';
import { validate } from './helpers/schema.mjs';
import { buildOpenApi } from '../src/openapi.mjs';

const PNG = (n = 64) => Uint8Array.from({ length: n }, (_, i) => [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a][i] ?? i % 251);
const JPEG = (n = 64) => Uint8Array.from({ length: n }, (_, i) => [0xff, 0xd8, 0xff, 0xe0][i] ?? i % 251);
const WEBP = (n = 64) => Uint8Array.from({ length: n }, (_, i) => [0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50][i] ?? i % 251);
const GIF = () => Uint8Array.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1, 0, 1, 0]);
const SVG = () => new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');

let db, r2, env, admin, manager, editor, viewer;

beforeEach(() => {
  db = createTestDb();
  applyMigration(db, '020_credits.sql');
  r2 = fakeR2();
  env = makeEnv(db, { SNAPSHOTS: r2 });
  admin = addAdmin(db, { role: 'admin' });
  manager = addAdmin(db, { role: 'manager' });
  editor = addAdmin(db, { role: 'editor' });
  viewer = addAdmin(db, { role: 'viewer' });
});

const as = (who, path, init = {}) => call(env, path, { ...init, cookie: who.cookie });
const create = (body, who = admin) => as(who, '/api/admin/credits', { method: 'POST', body });
const publicList = () => call(env, '/api/credits');
const upload = (id, bytes, type = 'image/png', who = admin) => as(who, `/api/admin/credits/${id}/image`, { method: 'PUT', body: bytes, headers: { 'Content-Type': type } });
const names = (items) => items.map((x) => x.name);

describe('migration 020', () => {
  test('creates the table, an index and a change clock that moves with every insert, update and delete; the down script removes them', () => {
    const clock = () => db.sqlite.prepare("SELECT value FROM meta WHERE key = 'credits_version'").get()?.value ?? null;
    assert.equal(clock(), null, 'no changes yet');
    db.sqlite.prepare("INSERT INTO credits (category, name) VALUES ('credit', 'A')").run();
    const afterInsert = clock();
    assert.match(afterInsert, /^\d{4}-\d{2}-\d{2}T/);
    db.sqlite.prepare("UPDATE credits SET name = 'B'").run();
    assert.ok(clock() >= afterInsert);
    db.sqlite.prepare('DELETE FROM credits').run();
    assert.ok(clock() >= afterInsert);
    applyMigration(db, '020_credits.sql');                                           // idempotent
    db.sqlite.exec(readMigration('020_credits.down.sql'));
    assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name LIKE '%credits%'").get().n, 0);
  });

  test('a category outside credit / contributor / partner is refused by the table itself', () => {
    assert.throws(() => db.sqlite.prepare("INSERT INTO credits (category, name) VALUES ('sponsor', 'X')").run(), /CHECK/);
  });
});

describe('GET /api/credits (public)', () => {
  test('is empty and valid before anything is entered', async () => {
    const r = await publicList();
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.credits, []);
    assert.deepEqual(r.json.contributors, []);
    assert.deepEqual(r.json.partners, []);
    assert.match(r.json.updated_at, /^\d{4}-\d{2}-\d{2}T/);
  });

  test('lists the visible entries of each group in their order, with exactly the fields apps need', async () => {
    await create({ category: 'contributor', name: 'Second contributor' });
    await create({ category: 'contributor', name: 'First contributor', role: 'Translations', links: [{ label: 'Facebook', url: 'https://facebook.com/first' }] });
    await create({ category: 'partner', name: 'A partner' });
    await create({ category: 'credit', name: 'A credit', is_visible: false });
    const j = (await publicList()).json;
    assert.deepEqual(names(j.contributors), ['Second contributor', 'First contributor'], 'in the order they were added');
    assert.deepEqual(names(j.partners), ['A partner']);
    assert.deepEqual(j.credits, [], 'a hidden entry is not public');
    assert.deepEqual(Object.keys(j.contributors[1]).sort(), ['id', 'image_url', 'links', 'name', 'role']);
    assert.deepEqual(j.contributors[1].links, [{ label: 'Facebook', url: 'https://facebook.com/first' }]);
    assert.equal(j.contributors[1].role, 'Translations');
    assert.equal(j.contributors[0].role, null);
    assert.equal(j.contributors[0].image_url, null);
  });

  test('has an ETag so apps and the website can check cheaply, and a cache lifetime', async () => {
    await create({ category: 'credit', name: 'X' });
    const first = await publicList();
    const tag = first.headers.get('etag');
    assert.ok(tag);
    assert.match(first.headers.get('cache-control') || '', /max-age=\d+/);
    const again = await call(env, '/api/credits', { headers: { 'If-None-Match': tag } });
    assert.equal(again.status, 304);
  });

  test('updated_at moves whenever an entry is added, changed, hidden or deleted', async () => {
    const t0 = (await publicList()).json.updated_at;
    const id = (await create({ category: 'credit', name: 'X' })).json.id;
    await new Promise((r) => setTimeout(r, 5));
    const t1 = (await publicList()).json.updated_at;
    assert.ok(t1 > t0);
    await new Promise((r) => setTimeout(r, 5));
    await as(admin, `/api/admin/credits/${id}`, { method: 'PUT', body: { name: 'Y' } });
    const t2 = (await publicList()).json.updated_at;
    assert.ok(t2 > t1);
    await new Promise((r) => setTimeout(r, 5));
    await as(admin, `/api/admin/credits/${id}`, { method: 'DELETE' });
    assert.ok((await publicList()).json.updated_at > t2, 'a deletion must be visible to clients that cached the list');
  });

  test('answers 503 migration_required until migration 020 has been applied', async () => {
    const bare = createTestDb();
    const r = await call(makeEnv(bare), '/api/credits');
    assert.equal(r.status, 503);
    assert.equal(r.json.code, 'migration_required');
  });

  test('is documented in openapi.json and the real answer validates against it', async () => {
    await create({ category: 'partner', name: 'P', role: 'Hosting', links: [{ label: 'Site', url: 'https://example.org' }] });
    await upload((await publicList()).json.partners[0].id, PNG());
    const spec = buildOpenApi();
    const path = spec.paths['/api/credits'];
    assert.ok(path && path.get, '/api/credits is missing from openapi.json');
    assert.ok(spec.paths['/api/credits/images/{id}'], 'the image route is missing from openapi.json');
    const body = (await publicList()).json;
    const errs = validate(spec, spec.components.schemas.Credits, body);
    assert.deepEqual(errs, []);
    assert.match(body.partners[0].image_url, /^https:\/\/api\.test\/api\/credits\/images\/\d+\?v=1$/);
  });
});

describe('GET /api/credits/images/{id}', () => {
  test('serves the stored picture with its type, and caches it for a year when the version in the address is current', async () => {
    const id = (await create({ category: 'partner', name: 'P' })).json.id;
    const bytes = PNG(300);
    assert.equal((await upload(id, bytes)).status, 200);
    const url = (await publicList()).json.partners[0].image_url;
    const r = await call(env, new URL(url).pathname + new URL(url).search);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('content-type'), 'image/png');
    assert.match(r.headers.get('cache-control'), /max-age=31536000, immutable/);
    const raw = await (await import('./helpers/app.mjs')).callRaw(env, new URL(url).pathname + new URL(url).search);
    assert.deepEqual(Array.from(raw.bytes), Array.from(bytes));
    const stale = await call(env, `/api/credits/images/${id}?v=0`);
    assert.doesNotMatch(stale.headers.get('cache-control'), /immutable/, 'an old address must not be cached for a year');
  });

  test('is 404 for an unknown entry, an entry without a picture, and a hidden entry', async () => {
    const plain = (await create({ category: 'credit', name: 'No picture' })).json.id;
    const hidden = (await create({ category: 'credit', name: 'Hidden', is_visible: false })).json.id;
    await upload(hidden, PNG());
    assert.equal((await call(env, '/api/credits/images/99999')).status, 404);
    assert.equal((await call(env, `/api/credits/images/${plain}`)).status, 404);
    assert.equal((await call(env, `/api/credits/images/${hidden}`)).status, 404);
    assert.equal((await call(env, '/api/credits/images/abc')).status, 404);
  });
});

describe('who may change credits', () => {
  test('nobody without a session, and not an editor or a viewer; an admin and a manager may', async () => {
    assert.equal((await call(env, '/api/admin/credits')).status, 401);
    assert.equal((await call(env, '/api/admin/credits', { method: 'POST', body: { category: 'credit', name: 'X' } })).status, 401);
    for (const who of [editor, viewer]) {
      assert.equal((await as(who, '/api/admin/credits')).status, 403, who.role);
      assert.equal((await create({ category: 'credit', name: 'X' }, who)).status, 403, who.role);
    }
    assert.equal((await create({ category: 'credit', name: 'By admin' }, admin)).status, 201);
    assert.equal((await create({ category: 'credit', name: 'By manager' }, manager)).status, 201);
  });
});

describe('POST /api/admin/credits', () => {
  test('creates an entry, trims it, puts it last in its group and writes an audit log row', async () => {
    const r = await create({ category: 'contributor', name: '  Pu Lalhmangaiha  ', role: '  Mara reviewer ', links: [{ label: ' Facebook ', url: ' https://facebook.com/x ' }] });
    assert.equal(r.status, 201);
    assert.equal(r.json.success, true);
    assert.equal(r.json.item.name, 'Pu Lalhmangaiha');
    assert.equal(r.json.item.role, 'Mara reviewer');
    assert.deepEqual(r.json.item.links, [{ label: 'Facebook', url: 'https://facebook.com/x' }]);
    assert.equal(r.json.item.is_visible, true);
    assert.equal(r.json.item.image_path, null);
    const second = await create({ category: 'contributor', name: 'Next' });
    assert.ok(second.json.item.display_order > r.json.item.display_order);
    const log = db.sqlite.prepare("SELECT performed_by, new_value FROM audit_logs WHERE action = 'create_credit' ORDER BY id").all();
    assert.equal(log.length, 2);
    assert.equal(log[0].performed_by, admin.email);
    assert.equal(JSON.parse(log[0].new_value).name, 'Pu Lalhmangaiha');
  });

  test('a link without a label is labelled with its site, and the url is normalised', async () => {
    const r = await create({ category: 'partner', name: 'P', links: [{ url: 'https://project.example.invalid/about' }] });
    assert.equal(r.json.item.links[0].label, 'project.example.invalid');
    assert.equal(r.json.item.links[0].url, 'https://project.example.invalid/about');
  });

  test('rejects what is not valid, naming the field', async () => {
    const bad = async (body, field) => {
      const r = await create(body);
      assert.equal(r.status, 400, JSON.stringify(body));
      assert.ok(r.json.fields && r.json.fields[field], `expected a message for "${field}" in ${JSON.stringify(r.json)}`);
    };
    await bad({ category: 'sponsor', name: 'X' }, 'category');
    await bad({ category: 'credit' }, 'name');
    await bad({ category: 'credit', name: '   ' }, 'name');
    await bad({ category: 'credit', name: 'x'.repeat(121) }, 'name');
    await bad({ category: 'credit', name: 'X', role: 'r'.repeat(161) }, 'role');
    await bad({ category: 'credit', name: 'X', links: 'https://x.org' }, 'links');
    await bad({ category: 'credit', name: 'X', links: Array.from({ length: 7 }, (_, i) => ({ url: `https://x${i}.org` })) }, 'links');
    await bad({ category: 'credit', name: 'X', links: [{ label: 'a', url: 'javascript:alert(1)' }] }, 'links');
    await bad({ category: 'credit', name: 'X', links: [{ label: 'a', url: 'http://insecure.org' }] }, 'links');
    await bad({ category: 'credit', name: 'X', links: [{ label: 'a', url: 'https://user:pass@x.example.test' }] }, 'links');
    await bad({ category: 'credit', name: 'X', links: [{ label: 'a', url: 'not a url' }] }, 'links');
    await bad({ category: 'credit', name: 'X', links: [{ label: 'l'.repeat(41), url: 'https://x.org' }] }, 'links');
    assert.equal(db.sqlite.prepare('SELECT COUNT(*) AS n FROM credits').get().n, 0, 'nothing was stored');
  });

  test('refuses a body that is not JSON', async () => {
    const r = await as(admin, '/api/admin/credits', { method: 'POST', body: 'not json' });
    assert.equal(r.status, 400);
  });
});

describe('GET /api/admin/credits', () => {
  test('lists every entry, hidden ones too, with what the dashboard needs', async () => {
    await create({ category: 'credit', name: 'Visible' });
    await create({ category: 'partner', name: 'Hidden', is_visible: false });
    const r = await as(manager, '/api/admin/credits');
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.results.map((x) => x.name).sort(), ['Hidden', 'Visible']);
    const hidden = r.json.results.find((x) => x.name === 'Hidden');
    assert.equal(hidden.is_visible, false);
    assert.equal(hidden.category, 'partner');
    for (const k of ['id', 'category', 'name', 'role', 'links', 'is_visible', 'display_order', 'image_path', 'updated_at', 'updated_by']) assert.ok(k in hidden, `missing ${k}`);
  });
});

describe('PUT /api/admin/credits/{id}', () => {
  test('changes only what was sent', async () => {
    const id = (await create({ category: 'credit', name: 'Old', role: 'Role', links: [{ label: 'L', url: 'https://x.org' }] })).json.id;
    const r = await as(admin, `/api/admin/credits/${id}`, { method: 'PUT', body: { name: 'New' } });
    assert.equal(r.status, 200);
    assert.equal(r.json.item.name, 'New');
    assert.equal(r.json.item.role, 'Role');
    assert.equal(r.json.item.links.length, 1);
    assert.equal(r.json.item.updated_by, admin.email);
  });

  test('can clear the role and the links, and hide an entry from the public list', async () => {
    const id = (await create({ category: 'credit', name: 'X', role: 'Role', links: [{ label: 'L', url: 'https://x.org' }] })).json.id;
    const r = await as(admin, `/api/admin/credits/${id}`, { method: 'PUT', body: { role: '', links: [], is_visible: false } });
    assert.equal(r.json.item.role, null);
    assert.deepEqual(r.json.item.links, []);
    assert.equal(r.json.item.is_visible, false);
    assert.deepEqual((await publicList()).json.credits, []);
  });

  test('moving an entry to another group puts it last there', async () => {
    const a = (await create({ category: 'credit', name: 'A' })).json.id;
    await create({ category: 'partner', name: 'P1' });
    await as(admin, `/api/admin/credits/${a}`, { method: 'PUT', body: { category: 'partner' } });
    assert.deepEqual(names((await publicList()).json.partners), ['P1', 'A']);
    assert.deepEqual((await publicList()).json.credits, []);
  });

  test('validates like creating does, and is 404 for an unknown entry', async () => {
    const id = (await create({ category: 'credit', name: 'X' })).json.id;
    const bad = await as(admin, `/api/admin/credits/${id}`, { method: 'PUT', body: { name: '' } });
    assert.equal(bad.status, 400);
    assert.ok(bad.json.fields.name);
    assert.equal((await as(admin, '/api/admin/credits/999', { method: 'PUT', body: { name: 'Y' } })).status, 404);
  });

  test('writes an audit log row with the old and the new value', async () => {
    const id = (await create({ category: 'credit', name: 'Before' })).json.id;
    await as(admin, `/api/admin/credits/${id}`, { method: 'PUT', body: { name: 'After' } });
    const row = db.sqlite.prepare("SELECT old_value, new_value FROM audit_logs WHERE action = 'update_credit'").get();
    assert.equal(JSON.parse(row.old_value).name, 'Before');
    assert.equal(JSON.parse(row.new_value).name, 'After');
  });
});

describe('DELETE /api/admin/credits/{id}', () => {
  test('removes the entry and its picture, and is logged', async () => {
    const id = (await create({ category: 'partner', name: 'P' })).json.id;
    await upload(id, PNG());
    assert.equal(r2.keys().length, 1);
    const r = await as(admin, `/api/admin/credits/${id}`, { method: 'DELETE' });
    assert.equal(r.status, 200);
    assert.equal(r2.keys().length, 0, 'the picture is not left behind in R2');
    assert.deepEqual((await publicList()).json.partners, []);
    assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'delete_credit'").get().n, 1);
    assert.equal((await as(admin, `/api/admin/credits/${id}`, { method: 'DELETE' })).status, 404);
  });
});

describe('the picture (logo or profile photo): optional', () => {
  test('png, jpeg and webp are accepted; the entry then has an image address, version 1', async () => {
    for (const [type, bytes] of [['image/png', PNG()], ['image/jpeg', JPEG()], ['image/webp', WEBP()]]) {
      const id = (await create({ category: 'contributor', name: `With ${type}` })).json.id;
      const r = await upload(id, bytes, type);
      assert.equal(r.status, 200, type);
      assert.equal(r.json.item.image_path, `/api/credits/images/${id}?v=1`);
    }
  });

  test('a newer picture replaces the old one: version +1 and the old file is removed from R2', async () => {
    const id = (await create({ category: 'partner', name: 'P' })).json.id;
    await upload(id, PNG());
    const first = r2.keys();
    const r = await upload(id, JPEG(), 'image/jpeg');
    assert.equal(r.json.item.image_path, `/api/credits/images/${id}?v=2`);
    assert.equal(r2.keys().length, 1);
    assert.notDeepEqual(r2.keys(), first);
  });

  test('refuses what is not a png / jpeg / webp, whatever the declared type says', async () => {
    const id = (await create({ category: 'partner', name: 'P' })).json.id;
    assert.equal((await upload(id, GIF(), 'image/gif')).status, 415);
    assert.equal((await upload(id, SVG(), 'image/svg+xml')).status, 415, 'an SVG can carry script');
    assert.equal((await upload(id, SVG(), 'image/png')).status, 415, 'the bytes are checked, not the label');
    assert.equal((await upload(id, PNG(), 'image/jpeg')).status, 415, 'a png sent as jpeg is a mismatch');
    assert.equal((await upload(id, PNG(), 'text/plain')).status, 415);
    assert.equal(r2.keys().length, 0);
  });

  test('refuses an empty body and a picture over 1 MB', async () => {
    const id = (await create({ category: 'partner', name: 'P' })).json.id;
    assert.equal((await upload(id, new Uint8Array(0))).status, 400);
    assert.equal((await upload(id, PNG(1_048_577))).status, 413);
    assert.equal((await upload(id, PNG(1_048_576))).status, 200);
  });

  test('can be removed again, and is 404 for an unknown entry', async () => {
    const id = (await create({ category: 'partner', name: 'P' })).json.id;
    await upload(id, PNG());
    const r = await as(admin, `/api/admin/credits/${id}/image`, { method: 'DELETE' });
    assert.equal(r.status, 200);
    assert.equal(r.json.item.image_path, null);
    assert.equal(r2.keys().length, 0);
    assert.equal((await publicList()).json.partners[0].image_url, null);
    assert.equal((await upload(999, PNG())).status, 404);
  });

  test('says so when there is no place to keep pictures (503), and keeps the rest working', async () => {
    const noR2 = makeEnv(db);
    const id = (await call(noR2, '/api/admin/credits', { method: 'POST', cookie: admin.cookie, body: { category: 'credit', name: 'X' } })).json.id;
    const r = await call(noR2, `/api/admin/credits/${id}/image`, { method: 'PUT', cookie: admin.cookie, body: PNG(), headers: { 'Content-Type': 'image/png' } });
    assert.equal(r.status, 503);
  });

  test('only people who may manage credits can upload', async () => {
    const id = (await create({ category: 'partner', name: 'P' })).json.id;
    assert.equal((await upload(id, PNG(), 'image/png', editor)).status, 403);
    assert.equal((await call(env, `/api/admin/credits/${id}/image`, { method: 'PUT', body: PNG(), headers: { 'Content-Type': 'image/png' } })).status, 401);
  });
});

describe('GET /api/admin/credits/{id}/image (the dashboard preview, also for hidden entries)', () => {
  test('returns the picture of any entry to people who may manage credits, hidden or not', async () => {
    const id = (await create({ category: 'contributor', name: 'Hidden one', is_visible: false })).json.id;
    const bytes = PNG(120);
    await upload(id, bytes);
    assert.equal((await call(env, `/api/credits/images/${id}`)).status, 404, 'the public route still refuses a hidden entry');
    const r = await as(manager, `/api/admin/credits/${id}/image`);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('content-type'), 'image/png');
    assert.match(r.headers.get('cache-control'), /no-store|private/);
    const raw = await (await import('./helpers/app.mjs')).callRaw(env, `/api/admin/credits/${id}/image`, { headers: { Cookie: manager.cookie } });
    assert.deepEqual(Array.from(raw.bytes), Array.from(bytes));
  });

  test('is 404 without a picture, 401 without a session, 403 for an editor', async () => {
    const id = (await create({ category: 'credit', name: 'Plain' })).json.id;
    assert.equal((await as(admin, `/api/admin/credits/${id}/image`)).status, 404);
    assert.equal((await call(env, `/api/admin/credits/${id}/image`)).status, 401);
    assert.equal((await as(editor, `/api/admin/credits/${id}/image`)).status, 403);
  });

  test('the admin list says which picture version an entry has', async () => {
    const id = (await create({ category: 'credit', name: 'X' })).json.id;
    await upload(id, PNG());
    await upload(id, JPEG(), 'image/jpeg');
    const item = (await as(admin, '/api/admin/credits')).json.results.find((x) => x.id === id);
    assert.equal(item.image_version, 2);
  });
});

describe('POST /api/admin/credits/reorder', () => {
  test('puts a group in the order given', async () => {
    const ids = [];
    for (const n of ['A', 'B', 'C']) ids.push((await create({ category: 'contributor', name: n })).json.id);
    const r = await as(admin, '/api/admin/credits/reorder', { method: 'POST', body: { category: 'contributor', ids: [ids[2], ids[0], ids[1]] } });
    assert.equal(r.status, 200);
    assert.deepEqual(names((await publicList()).json.contributors), ['C', 'A', 'B']);
    assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'reorder_credits'").get().n, 1);
  });

  test('entries left out of the list keep their order after the listed ones', async () => {
    const ids = [];
    for (const n of ['A', 'B', 'C', 'D']) ids.push((await create({ category: 'credit', name: n })).json.id);
    await as(admin, '/api/admin/credits/reorder', { method: 'POST', body: { category: 'credit', ids: [ids[3]] } });
    assert.deepEqual(names((await publicList()).json.credits), ['D', 'A', 'B', 'C']);
  });

  test('refuses an id that belongs to another group, a repeated id, and a list that is not a list', async () => {
    const a = (await create({ category: 'credit', name: 'A' })).json.id;
    const p = (await create({ category: 'partner', name: 'P' })).json.id;
    assert.equal((await as(admin, '/api/admin/credits/reorder', { method: 'POST', body: { category: 'credit', ids: [a, p] } })).status, 400);
    assert.equal((await as(admin, '/api/admin/credits/reorder', { method: 'POST', body: { category: 'credit', ids: [a, a] } })).status, 400);
    assert.equal((await as(admin, '/api/admin/credits/reorder', { method: 'POST', body: { category: 'credit', ids: 'x' } })).status, 400);
    assert.equal((await as(admin, '/api/admin/credits/reorder', { method: 'POST', body: { category: 'nope', ids: [] } })).status, 400);
    assert.equal((await as(editor, '/api/admin/credits/reorder', { method: 'POST', body: { category: 'credit', ids: [a] } })).status, 403);
  });
});

describe('what the public list must never expose', () => {
  test('no email, no internal fields, no hidden entry', async () => {
    await create({ category: 'credit', name: 'Shown' });
    await create({ category: 'credit', name: 'Hidden', is_visible: false });
    const text = (await publicList()).text;
    assert.ok(!text.includes(admin.email));
    for (const k of ['updated_by', 'display_order', 'is_visible', 'image_key', 'image_version', 'created_at']) assert.ok(!text.includes(`"${k}"`), k);
    assert.ok(!text.includes('Hidden'));
  });

  test('the strings are returned as text, never interpreted: a name with markup comes back as written', async () => {
    await create({ category: 'credit', name: '<img src=x onerror=alert(1)>' });
    assert.equal((await publicList()).json.credits[0].name, '<img src=x onerror=alert(1)>');
  });
});

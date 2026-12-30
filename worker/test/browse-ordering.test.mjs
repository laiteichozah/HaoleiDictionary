// GET /api/browse. Written when the capitalised words of the imported dictionary (Gabon, Gaza, Gemini, ...) filled the first
// pages of every letter: the list was sorted with a case-SENSITIVE comparison, so all capitals came before "g", "gab", "gabby".
// It also scanned the whole entries table on every call (LOWER(headword) LIKE ... cannot use an index): about 0.6 s per page.
//
//   node --import ./test/helpers/register.mjs --test test/browse-ordering.test.mjs
//
// Wanted: A-Z ignoring letter case (a word and its capitalised twin sit next to each other), the same totals and page sizes as
// before, the `exclude` carve-out for Mara letters unchanged, and a plan that walks the NOCASE headword index.
import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';
import { createTestDb, applyMigration } from './helpers/db.mjs';
import { makeEnv, call } from './helpers/app.mjs';

let env, db;
const sqls = [];
before(() => {
  db = createTestDb();
  applyMigration(db, '022_approved_headword_index.sql');
  const s = db.sqlite;
  let n = 0;
  const word = (en, mr, status = 'approved') => {
    n += 1;
    s.prepare("INSERT INTO concepts (id, uuid, created_at) VALUES (?, ?, '2026-01-01 00:00:00')").run(n, `c-${n}`);
    for (const [lang, hw] of [[1, en], [2, mr]]) {
      s.prepare("INSERT INTO entries (uuid, headword, language_id, status, version, approved_by, approved_at, created_at, updated_at, concept_id) VALUES (?, ?, ?, ?, 1, 't', '2026-01-02T00:00:00.000Z', '2026-01-01 00:00:00', '2026-01-02T00:00:00.000Z', ?)").run(`e-${n}-${lang}`, hw, lang, status, n);
    }
  };
  // inserted in an order that is neither alphabetical nor case-insensitive
  word('Gabon', 'mg1'); word('gab', 'mg2'); word('Gaza', 'mg3'); word('gabby', 'mg4'); word('g', 'mg5'); word('God', 'mg6'); word('good', 'mg7');
  word('Gram: Feminine Gender', 'mg8'); word('hello', 'mh1'); word('F', 'mf1'); word('g_x', 'mg9'); word('ghost', 'mg0', 'pending');
  // Mara letters: "a" vs "aw"
  word('e1', 'aw ka'); word('e2', 'a ka'); word('e3', 'Aw kb'); word('e4', 'ab kc');
  // the handler goes through the spy so the tests can look at the statements it sends
  const spy = {
    prepare(sql) {
      const stmt = db.prepare(sql);
      return new Proxy(stmt, { get(target, prop) { if (prop === 'bind') return (...args) => { sqls.push({ sql, args }); return target.bind(...args); }; const v = target[prop]; return typeof v === 'function' ? v.bind(target) : v; } });
    },
  };
  env = makeEnv(spy);
});

const words = async (path) => (await call(env, path)).json.words.map((w) => w.word);

describe('GET /api/browse', () => {
  test('is A-Z ignoring letter case: a word and its capitalised twin sit next to each other', async () => {
    assert.deepEqual(await words('/api/browse?letter=g&lang=en'), ['g', 'g_x', 'gab', 'gabby', 'Gabon', 'Gaza', 'God', 'good', 'Gram: Feminine Gender']);
  });

  test('the total counts the same words, pending ones excluded, and the letter is not case sensitive', async () => {
    const r = (await call(env, '/api/browse?letter=G&lang=en')).json;
    assert.equal(r.total, 9);
    assert.equal(r.letter, 'g');
    assert.equal(r.totalPages, 1);
    assert.equal(r.perPage, 30);
    assert.deepEqual(await words('/api/browse?letter=f&lang=en'), ['F']);
  });

  test('an underscore (or percent sign) in the letter is a plain character, not a wildcard', async () => {
    assert.deepEqual(await words('/api/browse?letter=g_&lang=en'), ['g_x']);
    assert.deepEqual(await words('/api/browse?letter=%25&lang=en'), []);
  });

  test('the Mara side keeps the exclude carve-out ("a" without the "aw" words), also ignoring case', async () => {
    assert.deepEqual(await words('/api/browse?letter=a&lang=mrh'), ['a ka', 'ab kc', 'aw ka', 'Aw kb']);
    assert.deepEqual(await words('/api/browse?letter=a&lang=mrh&exclude=aw'), ['a ka', 'ab kc']);
    assert.equal((await call(env, '/api/browse?letter=a&lang=mrh&exclude=aw')).json.total, 2);
  });

  test('pages continue in the same order', async () => {
    const all = await words('/api/browse?letter=g&lang=en');
    const rows = [];
    for (let p = 1; p <= 1; p += 1) rows.push(...await words(`/api/browse?letter=g&lang=en&page=${p}`));
    assert.deepEqual(rows, all);
    assert.deepEqual(await words('/api/browse?letter=g&lang=en&page=2'), []);
  });

  test('the shape of the answer is unchanged', async () => {
    const r = (await call(env, '/api/browse?letter=h&lang=en')).json;
    assert.deepEqual(Object.keys(r).sort(), ['lang', 'letter', 'page', 'perPage', 'total', 'totalPages', 'words']);
    assert.deepEqual(Object.keys(r.words[0]).sort(), ['part_of_speech', 'word']);
  });

  // A bad plan is how stage two of the import once ran for 100 s: look at what SQLite really does with these two statements.
  test('both statements walk the NOCASE headword index instead of scanning the table', async () => {
    sqls.length = 0;
    await call(env, '/api/browse?letter=g&lang=en&exclude=ga');
    const browse = sqls.filter((x) => /FROM entries/.test(x.sql));
    assert.equal(browse.length, 2, 'a count and a list');
    for (const { sql, args } of browse) {
      assert.match(sql, /INDEXED BY idx_entries_approved_headword/);
      const plan = db.sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args).map((r) => r.detail);
      assert.ok(plan.some((d) => /idx_entries_approved_headword .*language_id=\? AND headword>\? AND headword<\?/.test(d)), plan.join(' | '));
      assert.ok(!plan.some((d) => /\bSCAN (e|entries)\b/.test(d)), `table scan: ${plan.join(' | ')}`);
    }
  });
});

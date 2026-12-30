// GET /api/search ranking. Written when the dictionary grew from 19,000 to 27,000 words and "go" stopped being on the first page of its own
// search: the full-text query matches any word that STARTS with "go" anywhere in the headword ("(all) in good time", "be/go bananas"...)
// and the results were simply sorted A-Z and cut at 30, so the word that was asked for fell off the page.
//
//   node --import ./test/helpers/register.mjs --test test/search-ranking.test.mjs
//
// Order wanted: the exact word, then the words that begin with the query, then every other match; A-Z (ignoring letter case) inside each group.
import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';
import { createTestDb } from './helpers/db.mjs';
import { makeEnv, call } from './helpers/app.mjs';

let env;
before(() => {
  const db = createTestDb();
  const s = db.sqlite;
  let n = 0;
  const word = (en, mr) => {
    n += 1;
    s.prepare("INSERT INTO concepts (id, uuid, created_at) VALUES (?, ?, '2026-01-01 00:00:00')").run(n, `c-${n}`);
    for (const [lang, hw] of [[1, en], [2, mr]]) {
      s.prepare("INSERT INTO entries (uuid, headword, language_id, status, version, approved_by, approved_at, created_at, updated_at, concept_id) VALUES (?, ?, ?, 'approved', 1, 't', '2026-01-02T00:00:00.000Z', '2026-01-01 00:00:00', '2026-01-02T00:00:00.000Z', ?)").run(`e-${n}-${lang}`, hw, lang, n);
    }
  };
  // inserted in an order that is neither alphabetical nor the wanted one
  word('(all) in good time', 'kha');
  word('be/go bananas', 'kb');
  word('goat', 'ka');
  word('go', 'sie');
  word('good', 'pha');
  word('gown', 'kg');
  word('Go-between', 'kbw');
  word('ago', 'ko');
  word('God', 'Khazohpa');
  word('x1', 'sie-sie');
  env = makeEnv(db);
});

const words = async (path) => (await call(env, path)).json.results.map((r) => r.english_word);

describe('GET /api/search ranking', () => {
  test('the exact word comes first, then the words that begin with it, then the rest, A-Z inside each group', async () => {
    assert.deepEqual(await words('/api/search?q=go&lang=en'), ['go', 'Go-between', 'goat', 'God', 'good', 'gown', '(all) in good time', 'be/go bananas']);
  });

  test('the exact word is found whatever the letter case of the query', async () => {
    assert.equal((await words('/api/search?q=GO&lang=en'))[0], 'go');
    assert.equal((await words('/api/search?q=god&lang=en'))[0], 'God');
  });

  test('it stays on the first page when there are more matches than the page holds', async () => {
    assert.deepEqual(await words('/api/search?q=go&lang=en&limit=2'), ['go', 'Go-between']);
    assert.deepEqual(await words('/api/search?q=go&lang=en&limit=2&offset=2'), ['goat', 'God'], 'paging continues in the same order');
  });

  test('a query with several words keeps working (every word is a prefix)', async () => {
    assert.deepEqual(await words('/api/search?q=in%20good&lang=en'), ['(all) in good time']);
  });

  test('the Mara direction ranks the same way', async () => {
    const r = (await call(env, '/api/search?q=sie&lang=mrh')).json.results.map((x) => x.mara_word);
    assert.deepEqual(r, ['sie', 'sie-sie']);
  });
});

// Searching Google for "tomorrow in Mara" or "Pathaihna in English" should land on the word's page in this dictionary.
//
//   node --import ./test/helpers/register.mjs --test test/website-search.test.mjs
//
// What the search engine reads is pinned here: a title and description that say the query and carry the answer, one real <h1>
// naming the word, one canonical address per word (a letter-case variant is a 301), structured data that parses, and a title the
// page script does not overwrite. A word with no translation yet must never claim one.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const ORIGIN = 'https://dic.example.invalid';

/** One /word/<lang>/<term> request against the real Pages Function, with the API and the static home page faked. */
async function render(lang, rawTerm, rows, { related = [] } = {}) {
  const mod = await import(new URL('../../functions/word/[lang]/[term].js', import.meta.url).href);
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const q = new URL(String(url)).searchParams.get('q');
    return new Response(JSON.stringify({ query: q, lang, count: rows.length, results: rows, related }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    const env = { API: { fetch: request => globalThis.fetch(request.url) }, ASSETS: { fetch: async () => new Response(read('dictionary/index.html'), { status: 200 }) } };
    const res = await mod.onRequestGet({ params: { lang, term: rawTerm }, request: new Request(`${ORIGIN}/word/${lang}/${rawTerm}`), env });
    return { res, page: res.status === 301 || res.status === 404 && !res.headers.get('content-type')?.includes('html') ? '' : await res.text() };
  } finally { globalThis.fetch = realFetch; }
}

const row = (o) => ({ id: 1, english_word: 'tomorrow', mara_word: '', part_of_speech: 'noun', definition: 'the day after today', example_sentence: null, meanings: [], ...o });
const tag = (page, re) => (page.match(re) || [])[1];
const titleOf = (page) => tag(page, /<title>([\s\S]*?)<\/title>/);
const descriptionOf = (page) => tag(page, /<meta name="description" content="([^"]*)">/);
const unescape = (s) => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

describe('"<word> in Mara" and "<word> in English" are what the page says, and the answer is in the title', () => {
  test('an English word is titled "<word> in Mara: <the Mara word>"', async () => {
    const { res, page } = await render('en', 'tomorrow', [row({ mara_word: 'ti' })]);
    assert.equal(res.status, 200);
    assert.equal(titleOf(page), 'tomorrow in Mara: ti | Haolei Mara Dictionary');
    assert.match(unescape(descriptionOf(page)), /^tomorrow in Mara: ti\. the day after today/);
  });

  test('a Mara word is titled "<word> in English: <the English word>"', async () => {
    const { page } = await render('mrh', 'Pathaihna', [row({ english_word: 'tomorrow', mara_word: 'Pathaihna' })]);
    assert.equal(titleOf(page), 'Pathaihna in English: tomorrow | Haolei Mara Dictionary');
    assert.match(unescape(descriptionOf(page)), /^Pathaihna in English: tomorrow\./);
  });

  test('every Mara word of every sense is offered, once, and the title shows the first two', async () => {
    const meanings = [
      { part_of_speech: 'noun', definition: 'd1', examples: [], translations: ['ti', 'Ti', 'tia'] },
      { part_of_speech: 'noun', definition: 'd2', examples: [], translations: ['tib', 'tia'] },
    ];
    const { page } = await render('en', 'tomorrow', [row({ mara_word: '', meanings })]);
    assert.equal(titleOf(page), 'tomorrow in Mara: ti, tia | Haolei Mara Dictionary');
    assert.match(unescape(descriptionOf(page)), /^tomorrow in Mara: ti, tia, tib\./);
  });

  test('an English word with no Mara word yet does not claim one: it is titled as a meaning', async () => {
    const { res, page } = await render('en', 'tomorrow', [row({ mara_word: '' })]);
    assert.equal(res.status, 200);
    assert.equal(unescape(titleOf(page)), 'tomorrow — meaning & definition | Haolei Mara Dictionary');
    assert.doesNotMatch(titleOf(page), /in Mara/);
    assert.doesNotMatch(descriptionOf(page), /in Mara:/);
  });

  test('the description stays a snippet: at most 160 characters, never cut mid-word', async () => {
    const long = 'a very long definition '.repeat(30).trim();
    const { page } = await render('en', 'tomorrow', [row({ mara_word: 'ti', definition: long })]);
    const d = unescape(descriptionOf(page));
    assert.ok(d.length <= 160, `${d.length} characters`);
    assert.ok(d.endsWith('…'));
    assert.doesNotMatch(d, /\bde…$/);
  });

  test('titles, descriptions and the heading are escaped', async () => {
    const { page } = await render('en', 'x', [row({ english_word: 'x', mara_word: '<img src=x onerror=alert(1)>', definition: '"quoted" & <b>' })]);
    assert.ok(!page.includes('<img src=x'));
    assert.ok(!titleOf(page).includes('<'), 'no markup inside <title>');
    assert.ok(titleOf(page).includes('&lt;img'), 'it is shown as text');
    assert.ok(descriptionOf(page) && !descriptionOf(page).includes('"'), 'the quotes of a description cannot close its attribute');
    assert.ok(unescape(descriptionOf(page)).includes('"quoted"'), 'and they still read as quotes');
  });
});

describe('the word is the page\'s own heading', () => {
  test('the word page carries exactly one <h1> naming the word, inside the entry card', async () => {
    const { page } = await render('en', 'tomorrow', [row({ mara_word: 'ti' })]);
    const card = page.slice(page.indexOf('dict-entry-detail'));
    assert.match(card, /<h1 class="dict-word dict-word-lg">tomorrow<\/h1>/);
  });

  test('the script draws the same <h1> when a word is opened inside the page', () => {
    assert.match(read('dictionary/script.js'), /<h1 class="dict-word dict-word-lg">\$\{_escapeHtml\(sourceWord\)\}<\/h1>/);
  });
});

describe('one address per word', () => {
  test('the canonical link and og:url are the stored headword, encoded', async () => {
    const { page } = await render('en', 'go%20out%20with%20sb', [row({ english_word: 'go out with sb', mara_word: 'ka' })]);
    const url = `${ORIGIN}/word/en/go%20out%20with%20sb`;
    assert.ok(page.includes(`<link rel="canonical" href="${url}">`));
    assert.ok(page.includes(`<meta property="og:url" content="${url}">`));
    assert.equal((page.match(/rel="canonical"/g) || []).length, 1);
  });

  test('a request that differs from the stored spelling only in letter case is a 301 to the stored one', async () => {
    const mod = await import(new URL('../../functions/word/[lang]/[term].js', import.meta.url).href);
    const realFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response(JSON.stringify({ results: [row({ english_word: 'Tomorrow', mara_word: 'ti' })], related: [] }), { status: 200 });
    let assetFetches = 0;
    try {
      const env = { API: { fetch: request => globalThis.fetch(request.url) }, ASSETS: { fetch: async () => { assetFetches++; return new Response(read('dictionary/index.html')); } } };
      const res = await mod.onRequestGet({ params: { lang: 'en', term: 'TOMORROW' }, request: new Request(`${ORIGIN}/word/en/TOMORROW`), env });
      assert.equal(res.status, 301);
      assert.equal(res.headers.get('Location'), `${ORIGIN}/word/en/Tomorrow`);
      assert.equal(assetFetches, 0, 'a redirect does not build a page');
      const same = await mod.onRequestGet({ params: { lang: 'en', term: 'Tomorrow' }, request: new Request(`${ORIGIN}/word/en/Tomorrow`), env });
      assert.equal(same.status, 200, 'the stored spelling is the page, not a redirect (no loop)');
    } finally { globalThis.fetch = realFetch; }
  });

  test('a Mara word is redirected the same way', async () => {
    const { res } = await render('mrh', 'pathaihna', [row({ english_word: 'tomorrow', mara_word: 'Pathaihna' })]);
    assert.equal(res.status, 301);
    assert.equal(res.headers.get('Location'), `${ORIGIN}/word/mrh/Pathaihna`);
  });

  test('a word that is not there is a 404 that asks search engines to leave it out, with no canonical link', async () => {
    const { res, page } = await render('en', 'zzzz', []);
    assert.equal(res.status, 404);
    assert.ok(page.includes('<meta name="robots" content="noindex">'));
    assert.ok(!page.includes('rel="canonical"'));
    assert.ok(!page.includes('application/ld+json'));
  });
});

describe('structured data', () => {
  const blocks = (page) => [...page.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1]));

  test('a word page has a DefinedTerm and a breadcrumb, both valid JSON that point at the page', async () => {
    const { page } = await render('en', 'tomorrow', [row({ mara_word: 'ti' })]);
    const [term, crumbs] = blocks(page);
    assert.equal(term['@type'], 'DefinedTerm');
    assert.equal(term.name, 'tomorrow');
    assert.equal(term.url, `${ORIGIN}/word/en/tomorrow`);
    assert.equal(term.inLanguage, 'en');
    assert.equal(term.description, 'the day after today');
    assert.equal(crumbs['@type'], 'BreadcrumbList');
    assert.deepEqual(crumbs.itemListElement.map((i) => [i.position, i.item]), [[1, `${ORIGIN}/`], [2, `${ORIGIN}/word/en/tomorrow`]]);
    assert.equal(crumbs.itemListElement[1].name, 'tomorrow in Mara');
  });

  test('a Mara word is marked as Mara (ISO 639-3 "mrh")', async () => {
    const { page } = await render('mrh', 'Pathaihna', [row({ english_word: 'tomorrow', mara_word: 'Pathaihna' })]);
    assert.equal(blocks(page)[0].inLanguage, 'mrh');
  });

  test('a headword can never close the script tag', async () => {
    const { page } = await render('en', 'x', [row({ english_word: 'x', mara_word: '</script><script>alert(1)</script>', definition: '</script>' })]);
    assert.ok(!page.includes('</script><script>alert(1)'));
    assert.ok(blocks(page).length >= 2, 'still parses');
  });
});

describe('the page script keeps the title the server wrote', () => {
  const script = read('dictionary/script.js');
  const fn = script.match(/function _wordPageTitle\([^)]*\) \{[\s\S]*?\r?\n  \}\r?\n/);

  test('a word opened inside the page is titled by the same rule as the server', async () => {
    assert.ok(fn, '_wordPageTitle is missing from script.js');
    const clientTitle = new Function(`${fn[0]}; return _wordPageTitle;`)();
    const cases = [
      ['en', 'tomorrow', [row({ mara_word: 'ti' })]],
      ['en', 'tomorrow', [row({ mara_word: '' })]],
      ['en', 'tomorrow', [row({ mara_word: '', meanings: [{ translations: ['ti', 'Ti', 'tia', 'tib'] }, { translations: ['tia'] }] })]],
      ['mrh', 'Pathaihna', [row({ english_word: 'tomorrow', mara_word: 'Pathaihna' }), row({ english_word: 'the next day', mara_word: 'Pathaihna' })]],
    ];
    for (const [lang, word, rows] of cases) {
      const { page } = await render(lang, encodeURIComponent(word), rows);
      assert.equal(clientTitle(rows, lang, word), unescape(titleOf(page)), `${lang} ${word}`);
    }
  });

  test('looking up a word does not first replace the title with a plainer one', () => {
    assert.match(script, /if \(!exactLookup\) document\.title = `\$\{query\} \\u2014 Haolei`;/);
    assert.match(script, /document\.title = _wordPageTitle\(results, lang, sourceWord\);/);
  });
});

describe('discovery: robots.txt and the sitemaps', () => {
  test('robots.txt lets crawlers in and names the sitemap index on the live host', () => {
    const robots = read('dictionary/robots.txt');
    assert.match(robots, /^User-agent: \*\s*$/m);
    assert.match(robots, /^Allow: \/\s*$/m);
    assert.doesNotMatch(robots.split(/User-agent:\s*\*/i).at(-1), /^Disallow:\s*\/(?:word|browse|sitemap)/m, 'general search engines retain access');
    assert.match(robots, /User-agent: GPTBot[\s\S]*?Disallow: \//);
    assert.match(robots, /^Sitemap: https:\/\/dic\.example\.invalid\/sitemap\.xml\s*$/m);
  });

  test('every word listed in a sitemap is a /word/<lang>/<encoded headword> address, the form the page function serves', async () => {
    const mod = await import(new URL('../../functions/sitemap/[lang]/[page].js', import.meta.url).href);
    const realFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response(JSON.stringify({ total: 2, words: [{ word: 'go out with sb', lastmod: '2026-11-01 10:00:00' }, { word: 'Pathaihna', lastmod: null }] }), { status: 200 });
    try {
      const res = await mod.onRequestGet({ params: { lang: 'mrh', page: '1' }, request: new Request(`${ORIGIN}/sitemap/mrh/1`), env: { API: { fetch: request => globalThis.fetch(request.url) } } });
      const xml = await res.text();
      assert.match(res.headers.get('Content-Type'), /xml/);
      assert.ok(xml.includes(`<loc>${ORIGIN}/word/mrh/go%20out%20with%20sb</loc><lastmod>2026-11-01</lastmod>`));
      assert.ok(xml.includes(`<loc>${ORIGIN}/word/mrh/Pathaihna</loc>`));
    } finally { globalThis.fetch = realFetch; }
  });
});

test('an initial word page embeds the exact response safely for client reuse', async () => {
  const definition = 'Avoid </script> and preserve $&';
  const { page } = await render('en', 'tomorrow', [row({ definition, mara_word: 'ti' })], ['today']);
  const embedded = tag(page, /<script type="application\/json" id="initial-word-data">([^<]*)<\/script>/);
  const { query, lang, data } = JSON.parse(embedded);
  assert.equal(query, 'tomorrow');
  assert.equal(lang, 'en');
  assert.equal(data.results[0].definition, definition);
  assert.match(read('dictionary/script.js'), /const data = initialWord \?\? await API\.word/);
});

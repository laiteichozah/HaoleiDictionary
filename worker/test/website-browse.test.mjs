// The A–Z browse pages: /browse/<en|mrh> and /browse/<en|mrh>/<n> (functions/browse/, functions/_lib/browse.js).
//
//   node --import ./test/helpers/register.mjs --test test/website-browse.test.mjs
//
// A search engine finds pages by following links, and the home page draws its word lists with JavaScript, so these server-rendered
// pages are the path from the site to every word: home -> index -> page -> word. What is pinned here: every page links to the
// indexes, an index links to every page, a page links to its words and neighbours, the numbers are exact, the cache stops a crawler
// from hammering the dictionary, and the shell (the About page) is patched with anchors that still exist.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertNoAdIntegration } from './helpers/no-ads.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const ORIGIN = 'https://dic.example.invalid';
const indexFn = await import(new URL('../../functions/browse/[lang].js', import.meta.url).href);
const pageFn = await import(new URL('../../functions/browse/[lang]/[page].js', import.meta.url).href);

/** `count` distinct, sorted words: "w0001", "w0002", ... */
const words = (count, prefix = 'w') => Array.from({ length: count }, (_, i) => `${prefix}${String(i + 1).padStart(4, '0')}`);

/**
 * One request to a browse function, with the Worker API faked (it honours offset and limit, like the real one) and the static
 * About page served by a fake ASSETS binding. `calls` lists every API address that was fetched.
 */
async function get(urlPath, { en = words(450), mrh = words(120, 'm'), asset = null, fail = false } = {}) {
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    if (fail) return new Response('boom', { status: 500 });
    const u = new URL(String(url));
    const list = u.searchParams.get('lang') === 'mrh' ? mrh : en;
    const off = Number(u.searchParams.get('offset')), lim = Number(u.searchParams.get('limit'));
    return new Response(JSON.stringify({ total: list.length, words: list.slice(off, off + lim).map((word) => ({ word, lastmod: null })) }), { status: 200 });
  };
  try {
    const shell = read('dictionary/about.html');
    const env = { API: { fetch: request => globalThis.fetch(request.url) }, ASSETS: { fetch: asset || (async () => new Response(shell, { status: 200 })) } };
    const parts = urlPath.split('/').filter(Boolean);           // ['browse', lang, page?]
    const context = { params: { lang: parts[1], page: parts[2] }, request: new Request(ORIGIN + urlPath), env, waitUntil: () => {} };
    const res = parts.length === 2 ? await indexFn.onRequestGet(context) : await pageFn.onRequestGet(context);
    return { res, text: await res.text(), calls };
  } finally { globalThis.fetch = realFetch; }
}
const tag = (page, re) => (page.match(re) || [])[1];
const hrefs = (page, cls) => [...page.matchAll(new RegExp(`<a[^>]*href="([^"]+)"`, 'g'))].map((m) => m[1]).filter((h) => !cls || h.startsWith(cls));
const unescape = (s) => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

describe('the index /browse/<lang> links to every page, labelled by its first and last word', () => {
  test('450 words make 3 pages of 200, 200 and 50: three links, in order, with the guide words', async () => {
    const { res, text } = await get('/browse/en');
    assert.equal(res.status, 200);
    assert.match(res.headers.get('Content-Type'), /text\/html/);
    const links = [...text.matchAll(/<li><a href="(\/browse\/en\/\d+)">([^<]*)<\/a><\/li>/g)].map((m) => [m[1], m[2]]);
    assert.deepEqual(links, [['/browse/en/1', 'w0001 – w0200'], ['/browse/en/2', 'w0201 – w0400'], ['/browse/en/3', 'w0401 – w0450']]);
  });

  test('title, description, canonical and the one <h1> say what the page is, with the exact number of words', async () => {
    const { text } = await get('/browse/en');
    assert.equal(tag(text, /<title>([\s\S]*?)<\/title>/), 'English words A–Z with Mara translations | Haolei Mara Dictionary');
    assert.match(unescape(tag(text, /<meta name="description" content="([^"]*)">/)), /^Browse all 450 English words .* its Mara translation/);
    assert.ok(text.includes(`<link rel="canonical" href="${ORIGIN}/browse/en">`));
    assert.equal((text.match(/<h1[ >]/g) || []).length, 1);
    assert.match(text, /<h1 class="about-heading">English words, A–Z<\/h1>/);
  });

  test('the Mara index says Mara words and English translations, and points to the English one', async () => {
    const { text } = await get('/browse/mrh');
    assert.equal(tag(text, /<title>([\s\S]*?)<\/title>/), 'Mara words A–Z with English translations | Haolei Mara Dictionary');
    assert.ok(text.includes('<a href="/browse/en">Browse English words, A–Z</a>'));
    assert.deepEqual([...text.matchAll(/<li><a href="(\/browse\/mrh\/\d+)">/g)].map((m) => m[1]), ['/browse/mrh/1']);
  });

  test('a dictionary of exactly 200 words is one page; one more word is a second page', async () => {
    assert.equal([...(await get('/browse/en', { en: words(200) })).text.matchAll(/href="\/browse\/en\/\d+"/g)].length, 1);
    assert.equal([...(await get('/browse/en', { en: words(201) })).text.matchAll(/href="\/browse\/en\/\d+"/g)].length, 2);
  });

  test('a breadcrumb in structured data: valid JSON that points at the pages', async () => {
    const { text } = await get('/browse/en');
    const ld = JSON.parse(tag(text, /<script type="application\/ld\+json">([\s\S]*?)<\/script>/));
    assert.equal(ld['@type'], 'BreadcrumbList');
    assert.deepEqual(ld.itemListElement.map((i) => [i.position, i.item]), [[1, `${ORIGIN}/`], [2, `${ORIGIN}/browse/en`]]);
  });
});

describe('a page /browse/<lang>/<n> lists its words as real links to the word pages', () => {
  test('page 2 holds words 201 to 400, each a link to /word/en/<word>, with the numbers stated', async () => {
    const { res, text } = await get('/browse/en/2');
    assert.equal(res.status, 200);
    const links = [...text.matchAll(/<li><a href="(\/word\/en\/[^"]+)">([^<]*)<\/a><\/li>/g)].map((m) => [m[1], m[2]]);
    assert.equal(links.length, 200);
    assert.deepEqual(links[0], ['/word/en/w0201', 'w0201']);
    assert.deepEqual(links[199], ['/word/en/w0400', 'w0400']);
    assert.match(text, /Words 201–400 of 450 \(page 2 of 3\)/);
    assert.equal(tag(text, /<title>([\s\S]*?)<\/title>/), 'English words: w0201 – w0400 (page 2 of 3) | Haolei Mara Dictionary');
    assert.ok(text.includes(`<link rel="canonical" href="${ORIGIN}/browse/en/2">`));
  });

  test('the last page holds what is left (50 words) and has no "next"; the first has no "previous"', async () => {
    const last = (await get('/browse/en/3')).text;
    assert.equal([...last.matchAll(/href="\/word\/en\//g)].length, 50);
    assert.match(last, /Words 401–450 of 450/);
    assert.ok(last.includes('rel="prev" href="/browse/en/2"') && !last.includes('rel="next"'));
    const first = (await get('/browse/en/1')).text;
    assert.ok(first.includes('rel="next" href="/browse/en/2"') && !first.includes('rel="prev"'));
    assert.ok(first.includes('<a href="/browse/en">All pages</a>'));
  });

  test('every word of the dictionary is on exactly one page, in order: nothing is lost between pages', async () => {
    const all = words(450);
    const seen = [];
    for (const n of [1, 2, 3]) seen.push(...[...(await get(`/browse/en/${n}`)).text.matchAll(/href="\/word\/en\/([^"]+)"/g)].map((m) => m[1]));
    assert.deepEqual(seen, all);
  });

  test('a Mara word is a link to /word/mrh/ marked lang="mrh", and an accent survives, encoded', async () => {
    const { text } = await get('/browse/mrh/1', { mrh: ['kâsâw', 'pahno'] });
    assert.ok(text.includes('<a href="/word/mrh/k%C3%A2s%C3%A2w" lang="mrh">kâsâw</a>'));
    assert.match(tag(text, /<title>([\s\S]*?)<\/title>/), /^Mara words: kâsâw – pahno \(page 1 of 1\)/);
    assert.match(unescape(tag(text, /<meta name="description" content="([^"]*)">/)), /with English translations: kâsâw, pahno/);
  });

  test('headwords with spaces, slashes, quotes and markup are encoded in the link and escaped in the text', async () => {
    const odd = ['<b>x</b>', 'be/go bananas', 'go out with sb', "ain't", '50%', '$&', 'a"b'];
    const { text } = await get('/browse/en/1', { en: odd });
    for (const w of odd) assert.ok(text.includes(`href="/word/en/${encodeURIComponent(w)}"`), `link for ${w}`);
    assert.ok(!text.includes('<b>x</b>') && text.includes('&lt;b&gt;x&lt;/b&gt;'));
    assert.ok(text.includes('>$&amp;<'), 'a "$&" in a headword is text, not a replacement pattern');
    assert.ok(tag(text, /<meta name="description" content="([^"]*)">/).includes('$&amp;'), 'and in the description, which is patched into the head');
  });

  test('a headword can never close the script tag of the structured data', async () => {
    const { text } = await get('/browse/en/1', { en: ['</script><script>alert(1)</script>', 'b'] });
    assert.ok(!text.includes('</script><script>alert(1)'));
    const blocks = [...text.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1]));
    assert.equal(blocks.length, 1);
  });
});

describe('what is not a page is a 404, and a Worker that is down is a 503, never a 404', () => {
  test('page 0, a page past the end, a leading zero, a fraction, a negative, text, and an unknown language', async () => {
    for (const p of ['/browse/en/0', '/browse/en/4', '/browse/en/02', '/browse/en/1.5', '/browse/en/-1', '/browse/en/abc', '/browse/en/1000000', '/browse/xx/1', '/browse/fr']) {
      assert.equal((await get(p)).res.status, 404, p);
    }
  });

  test('an upstream error is a 503 with Retry-After and no caching, so search engines come back instead of dropping the page', async () => {
    for (const p of ['/browse/en', '/browse/en/1']) {
      const { res } = await get(p, { fail: true });
      assert.equal(res.status, 503, p);
      assert.ok(Number(res.headers.get('Retry-After')) > 0);
      assert.equal(res.headers.get('Cache-Control'), 'no-store');
    }
  });

  test('an empty word list is also a 503 (a database with nothing in it must not become 404s everywhere)', async () => {
    assert.equal((await get('/browse/en', { en: [] })).res.status, 503);
  });
});

describe('load: the dictionary is read once, not once per page', () => {
  test('a long list is fetched in as many requests as the Worker allows, with the right offsets', async () => {
    const { calls, res } = await get('/browse/en/1', { en: words(100000) });
    assert.equal(res.status, 200);
    assert.equal(calls.length, 3);
    assert.deepEqual(calls.map((c) => new URL(c).searchParams.get('offset')), ['0', '45000', '90000']);
    assert.ok(calls.every((c) => c.startsWith('https://api-worker.example.invalid/api/sitemap-words?lang=en&')));
  });

  test('with the edge cache, the second page does not touch the Worker at all', async () => {
    const store = new Map();
    const realCaches = globalThis.caches;
    globalThis.caches = { default: {
      match: async (req) => { const hit = store.get(req.url); return hit ? hit.clone() : undefined; },
      put: async (req, res) => { store.set(req.url, res.clone()); },
    } };
    try {
      const first = await get('/browse/en/1');
      const second = await get('/browse/en/3');
      const third = await get('/browse/en');
      assert.equal(first.calls.length, 1, 'the first request reads the dictionary');
      assert.equal(second.calls.length, 0, 'the second is served from the cached list');
      assert.equal(third.calls.length, 0);
      assert.match(second.text, /Words 401–450 of 450/);
      assert.equal([...store.keys()].length, 1);
      assert.ok([...store.keys()][0].startsWith(ORIGIN + '/__cache/browse-en'));
    } finally { globalThis.caches = realCaches; }
  });

  test('a cache that fails is a cache miss, not an error', async () => {
    const realCaches = globalThis.caches;
    globalThis.caches = { default: { match: async () => { throw new Error('down'); }, put: async () => { throw new Error('down'); } } };
    try { assert.equal((await get('/browse/en/1')).res.status, 200); } finally { globalThis.caches = realCaches; }
  });
});

describe('the pages are the About page with the browse content in it', () => {
  test('nav, footer and theme script are the site\'s; the About page\'s own scripts and its "active" tab are gone', async () => {
    const { text } = await get('/browse/en/1');
    assert.ok(text.includes('<script src="/chrome.js"></script>'));
    assert.ok(text.includes('href="/style.css"') && !text.includes('href="style.css"'), 'the stylesheet is absolute, two segments deep');
    assert.ok(!text.includes('credits.js') && !text.includes('/api/stats') && !text.includes('stat-entries'));
    assert.ok(!text.includes('topnav-link active'), 'About is not the current page');
    assert.ok(!text.includes('aria-current="page"'));
    assert.ok(!text.includes('about-section') && !text.includes('A comprehensive English'), 'the About text is replaced');
    assert.equal((text.match(/<main /g) || []).length, 1);
    assert.equal((text.match(/<footer /g) || []).length, 1);
    assertNoAdIntegration(text,'rendered browse page');
  });

  test('the shell is found even when Pages answers /about.html with a redirect to /about', async () => {
    const shell = read('dictionary/about.html');
    const asset = async (req) => {
      const p = new URL(req.url).pathname;
      return p === '/about.html' ? new Response(null, { status: 308, headers: { Location: '/about' } }) : p === '/about' ? new Response(shell) : new Response('nf', { status: 404 });
    };
    assert.equal((await get('/browse/en/1', { asset })).res.status, 200);
  });

  test('no shell, no page: a 503, not an empty page', async () => {
    assert.equal((await get('/browse/en/1', { asset: async () => new Response('nf', { status: 404 }) })).res.status, 503);
  });

  test('every literal and pattern the page patches in about.html still exists there', () => {
    const lib = read('functions/_lib/browse.js');
    const about = read('dictionary/about.html');
    const literals = [...lib.matchAll(/\.replace\(\s*'([^']+)'/g)].map((m) => m[1]);
    assert.ok(literals.length >= 4, `found ${literals.length} literals`);
    for (const l of new Set(literals)) assert.ok(about.includes(l), `about.html lost the anchor: ${l}`);
    for (const re of [/<title>[\s\S]*?<\/title>/, /<meta name="description" content="[^"]*">/, /<main class="main">[\s\S]*?<\/main>/, /<script>\s*\/\/ ── Load stats from API ──[\s\S]*?<\/script>/]) assert.match(about, re);
    assert.ok(about.includes('</head>'));
  });

  test('the classes the pages use are in the stylesheet', () => {
    const css = read('dictionary/style.css');
    for (const c of ['browse-page', 'browse-crumbs', 'browse-switch', 'browse-words', 'browse-ranges', 'browse-pager', 'browse-all-link', 'about-page', 'about-heading', 'about-lead']) {
      if (c === 'browse-page') continue;                          // a hook for the page, no rule of its own
      assert.match(css, new RegExp(`\\.${c}\\b`), c);
    }
  });
});

describe('every page of the site leads to the indexes (the way in for a crawler)', () => {
  const PAGES = ['index', 'about', 'feedback', 'privacy', 'terms', 'app-privacy', 'links-disclaimer', 'donate'];

  test('the footer of every static page links to both indexes', () => {
    for (const n of PAGES) {
      const html = read(`dictionary/${n}.html`);
      assert.ok(html.includes('<li><a href="/browse/en">Browse English words</a></li>'), `${n}.html: English index`);
      assert.ok(html.includes('<li><a href="/browse/mrh">Browse Mara words</a></li>'), `${n}.html: Mara index`);
    }
  });

  test('the home page also shows them above its footer, in plain HTML (the letter browser is drawn by JavaScript)', () => {
    const home = read('dictionary/index.html');
    assert.ok(home.includes('<a href="/browse/en">English A–Z</a>') && home.includes('<a href="/browse/mrh">Mara A–Z</a>'));
  });

  test('the sitemap of static pages lists both indexes', async () => {
    const mod = await import(new URL('../../functions/sitemap-pages.xml.js', import.meta.url).href);
    const xml = await (await mod.onRequestGet({ request: new Request(`${ORIGIN}/sitemap-pages.xml`) })).text();
    assert.ok(xml.includes(`<loc>${ORIGIN}/browse/en</loc>`) && xml.includes(`<loc>${ORIGIN}/browse/mrh</loc>`));
  });

  test('robots.txt does not block /browse/', () => {
    for (const line of read('dictionary/robots.txt').split(/User-agent:\s*\*/i).at(-1).split(/\r?\n/)) {
      const m = /^\s*Disallow:\s*(\S*)/i.exec(line);
      if (m && m[1]) assert.ok(!'/browse/en/1'.startsWith(m[1]), `robots.txt disallows ${m[1]}`);
    }
  });
});

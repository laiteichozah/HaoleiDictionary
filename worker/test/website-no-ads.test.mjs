// The website shows no advertising, and nothing on it can bring an ad back by accident.
//
//   node --import ./test/helpers/register.mjs --test test/website-no-ads.test.mjs
//
// This file pins the no-ad result: no ad slot, frame, script or seller configuration in public source;
// the legacy Support address redirects to donations; legal copy remains truthful; local-storage consent still works.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { assertNoAdIntegration } from './helpers/no-ads.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');
const exists = (rel) => fs.existsSync(path.join(ROOT, rel));
const plain = (html) => html.replace(/<[^>]*>/g, ' ').replace(/&rsquo;|&lsquo;/g, "'").replace(/&amp;/g, '&').replace(/&ldquo;|&rdquo;/g, '"').replace(/\s+/g, ' ').trim();

const SITE_FILES = [
  ...fs.readdirSync(path.join(ROOT, 'dictionary'), {recursive:true}).filter((f) => /\.(html|js|mjs|css)$/.test(f)).map((f) => `dictionary/${f}`),
  ...fs.readdirSync(path.join(ROOT, 'functions'), { recursive: true }).filter((f) => /\.(js|mjs)$/.test(f)).map((f) => `functions/${f}`),
];


describe('nothing on the website loads, reserves room for, or names an advertisement', () => {
  test('no page, script, style sheet or Pages Function mentions an ad network, an ad slot or an ad frame', () => {
    assert.ok(SITE_FILES.length > 20, 'the scan found the site');
    for (const file of SITE_FILES) assertNoAdIntegration(read(file),file);
  });

  test('the ad frame pages, the Support page and its script are gone', () => {
    for (const gone of ['dictionary/ads', 'dictionary/ads/rect.html', 'dictionary/ads/banner.html', 'dictionary/ads/mobile.html', 'dictionary/support.html', 'dictionary/support.js']) {
      assert.ok(!exists(gone), `${gone} must not exist`);
    }
  });

  test('no page links to the old Support page, and its address redirects to the donation page', () => {
    for (const f of SITE_FILES.filter((x) => x.endsWith('.html'))) assert.doesNotMatch(read(f), /href="\/support(\.html)?"/, f);
    assert.match(read('dictionary/_redirects'), /^\/support\s+\/donate\s+302\s*$/m);
    assert.doesNotMatch(read('functions/sitemap-pages.xml.js'), /support/);
  });

  test('obsolete advertising seller and empty custom-header files remain absent', () => {
    assert.ok(!exists('dictionary/ads.txt'));
    assert.ok(!exists('dictionary/_headers'));
  });

  test('generic no-ad guard catches external scripts, frames, publisher identifiers and dynamic injection', () => {
    for (const value of ['<script src="https://example.invalid/tracker.js"></script>','<iframe src="/x"></iframe>','<div data-ad-client="test"></div>','pub-123456789','document.createElement("script")','<div class="ad-slot"></div>']) {
      assert.throws(()=>assertNoAdIntegration(value));
    }
    assert.doesNotThrow(()=>assertNoAdIntegration('<script src="/chrome.js"></script><script src="https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit"></script>'));
  });

  test('a word page built by the Pages Function carries no ad slot or ad script, found or not', async () => {
    const mod = await import(new URL('../../functions/word/[lang]/[term].js', import.meta.url).href);
    const realFetch = globalThis.fetch;
    try {
      for (const found of [true, false]) {
        globalThis.fetch = async (url) => {
          const q = new URL(String(url)).searchParams.get('q');
          const word = { id: 1, english_word: q, mara_word: 'ka', part_of_speech: 'noun', definition: 'a word', example_sentence: null, meanings: [] };
          return new Response(JSON.stringify({ query: q, lang: 'en', count: found ? 1 : 0, results: found ? [word] : [], related: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
        };
        const env = { API: { fetch: request => globalThis.fetch(request.url) }, ASSETS: { fetch: async () => new Response(read('dictionary/index.html'), { status: 200 }) } };
        const res = await mod.onRequestGet({ params: { lang: 'en', term: 'go' }, request: new Request('https://dic.example.invalid/word/en/go'), env });
        assert.equal(res.status, found ? 200 : 404);
        assertNoAdIntegration(await res.text(),'rendered word page');
      }
    } finally { globalThis.fetch = realFetch; }
  });
});

describe('the legal pages do not claim advertising', () => {
  const privacy = read('dictionary/privacy.html');
  const sections = [...privacy.matchAll(/<section class="about-section"[^>]*>[\s\S]*?<\/section>/g)].map((m) => m[0]);
  const titleOf = (s) => plain((/<h2[^>]*>([\s\S]*?)<\/h2>/.exec(s) || [])[1] || '');

  test('the Privacy Policy has no Advertising section and no link to one, and its sections are numbered 1 to 7 in order', () => {
    assert.doesNotMatch(privacy, /id="advertising"|#advertising/);
    assert.doesNotMatch(plain(privacy), /ad network|ads may be shown|Show the ads/i);
    assert.deepEqual(sections.map((s) => /^(\d+)\./.exec(titleOf(s))?.[1]), ['1', '2', '3', '4', '5', '6', '7']);
    assert.match(plain(privacy), /Last updated: December 2026/);
    assert.match(plain(privacy), /Haolei shows no advertising/);
  });

  test('the cookie section still says Haolei sets no tracking cookies and keeps only its own local storage', () => {
    const cookies = sections.find((s) => /Cookies &amp; Local Storage/.test(s));
    assert.match(plain(cookies), /Haolei itself does not use tracking cookies/);
    assert.doesNotMatch(plain(cookies), /exception|third-party/i);
  });

  test('the list of third-party services no longer names an ad network, and still names the others', () => {
    const t = plain(read('dictionary/links-disclaimer.html'));
    assert.doesNotMatch(t, /ad network|banner advertising/i);
    for (const still of ['Cloudflare Turnstile', 'Google Fonts', 'Discourse']) assert.match(t, new RegExp(still), still);
  });

  test("the App Privacy Policy still says the app shows no ads", () => {
    assert.match(plain(read('dictionary/app-privacy.html')), /No analytics, no advertising, no tracking/i);
  });
});

describe('the cookie notice is a plain notice with one button', () => {
  const INDEX = read('dictionary/index.html');
  const SCRIPT = read('dictionary/script.js');
  const banner = /<div id="cookie-banner"[\s\S]*?<\/p>[\s\S]*?<\/div>\s*<\/div>\s*<\/div>/.exec(INDEX)?.[0] || '';

  test('it names the site\'s own storage, links to the Privacy Policy, and offers one "Got it" button (no "Accept all", no "Essential only")', () => {
    assert.ok(banner, 'the notice is on the home page');
    assert.match(plain(banner), /Haolei uses cookies & local storage to cache searches and remember your preferences/);
    assert.match(banner, /href="\/privacy\.html"/);
    assert.equal((banner.match(/<button/g) || []).length, 1);
    assert.match(banner, /id="cookie-accept"[^>]*>Got it</);
    assert.doesNotMatch(plain(banner), /Accept all|Essential only|ads/i);
    assert.doesNotMatch(banner, /aria-label="[^"]*ads/i);
  });

  // The module is lifted out of script.js and run against a small fake page.
  function run({ stored = null, throwsOnStorage = false } = {}) {
    const config = /const Config = Object\.freeze\(\{[\s\S]*?\n\}\);/.exec(SCRIPT)[0];
    const module = /const CookieConsent = \(\(\) => \{[\s\S]*?\n\}\)\(\);/.exec(SCRIPT)[0];
    const classes = new Set(['hidden']);
    const handlers = {};
    const banner = { classList: { remove: (c) => classes.delete(c), add: (c) => classes.add(c) } };
    const accept = { addEventListener: (t, fn) => { handlers[t] = fn; } };
    const store = new Map(stored === null ? [] : [['mara_dict_cookie_ok', stored]]);
    const localStorage = {
      getItem: (k) => { if (throwsOnStorage) throw new Error('blocked'); return store.has(k) ? store.get(k) : null; },
      setItem: (k, v) => { if (throwsOnStorage) throw new Error('blocked'); store.set(k, v); },
    };
    const document = { getElementById: (id) => (id === 'cookie-banner' ? banner : id === 'cookie-accept' ? accept : null), dispatchEvent: () => assert.fail('no event is announced') };
    const mod = vm.runInNewContext(`${config}\n${module}\nCookieConsent`, { document, localStorage, CustomEvent: class {} });
    return { mod, classes, handlers, store };
  }

  test('a new visitor sees the notice; "Got it" hides it and the choice is remembered', () => {
    const { mod, classes, handlers, store } = run();
    mod.init();
    assert.ok(!classes.has('hidden'), 'the notice shows');
    handlers.click();
    assert.ok(classes.has('hidden'), 'and goes away');
    assert.ok([...store.values()].every((v) => typeof v === 'string' && v.length), 'something is stored');
    const again = run({ stored: [...store.values()][0] });
    again.mod.init();
    assert.ok(again.classes.has('hidden'), 'it does not come back');
  });

  test('a visitor of the older notice ("all", "essential" or "1") is not asked again', () => {
    for (const old of ['all', 'essential', '1']) {
      const { mod, classes } = run({ stored: old });
      mod.init();
      assert.ok(classes.has('hidden'), old);
    }
  });

  test('where storage is blocked the notice still works and nothing throws', () => {
    const { mod, classes, handlers } = run({ throwsOnStorage: true });
    mod.init();
    assert.ok(!classes.has('hidden'));
    assert.doesNotThrow(() => handlers.click());
    assert.ok(classes.has('hidden'));
  });

  test('the style sheet has no rule for the removed "Essential only" button, and no ad or Support page rules', () => {
    const css = read('dictionary/style.css');
    assert.doesNotMatch(css, /cookie-essential|\.ad-slot|\.support-(page|frames|ads|ad|actions|note|small)|#support-thanks/);
  });
});

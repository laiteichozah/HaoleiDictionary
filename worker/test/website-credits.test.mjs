// The About page of the website shows the Credits, Contributors and Partners that the developer dashboard manages. They are
// loaded from GET /api/credits IN THE BACKGROUND: the page is complete without them, shows the last list it knew at once, and
// swaps in the new one only when the server's list has changed. Written BEFORE dictionary/credits.js:
//
//   node --import ./test/helpers/register.mjs --test test/website-credits.test.mjs
//
// credits.js is a plain browser script, so these tests lift its functions out and run them against fake fetch / storage.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/^﻿/, '').replace(/\r\n/g, '\n');
const SCRIPT = read('dictionary/credits.js');
const ABOUT = read('dictionary/about.html');
const CSS = read('dictionary/style.css');

/** The script's constants and the named functions (declared at its 2-space indent), run on their own. */
function lift(names, deps = {}) {
  const consts = SCRIPT.match(/^  var [A-Z_]+ = .*;$/gm) || [];
  const parts = names.map((name) => {
    const m = SCRIPT.match(new RegExp(`\\n  (?:async )?function ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n  \\}\\n`));
    assert.ok(m, `function ${name} is missing from credits.js`);
    return m[0];
  });
  const keys = Object.keys(deps);
  return new Function(...keys, `${consts.join('\n')}\n${parts.join('\n')}\nreturn { ${names.join(', ')} };`)(...keys.map((k) => deps[k]));
}
const ALL = ['_escapeHtml', '_creditInitial', '_httpsUrl', '_normalizeCredits', '_creditCardHtml', '_creditsHtml', '_readCached', '_writeCached', '_renderCredits', '_loadCredits'];
const lib = lift(ALL);

const person = (extra = {}) => ({ id: 1, name: 'Pu Lalhmangaiha', role: 'Mara reviewer', links: [{ label: 'Facebook', url: 'https://facebook.com/pu' }], image_url: null, ...extra });
const payload = (extra = {}) => ({ updated_at: '2026-11-19T10:00:00.000Z', credits: [], contributors: [], partners: [], ...extra });

describe('the About page', () => {
  test('has a section for them that stays hidden until there is something to show, and loads credits.js', () => {
    assert.match(ABOUT, /<section class="about-credits" id="about-credits"[^>]*\bhidden\b[^>]*>/);
    assert.match(ABOUT, /id="about-credits-body"/);
    assert.match(ABOUT, /Credits, Contributors &amp; Partners/);
    assert.equal((ABOUT.match(/<script src="\/credits\.js"><\/script>/g) || []).length, 1);
  });

  test('the page does not depend on them: the existing contributor line stays', () => {
    assert.match(ABOUT, /<dt>Contributors<\/dt>\s*<dd>Mara Language Preservation \(MLP\)<\/dd>/);
  });
});

describe('where and how it asks', () => {
  test('one request to the stable API host, no timers, nothing sent about the visitor', () => {
    assert.match(SCRIPT, /^  var API_BASE = '\/web-api';$/m);
    assert.equal((SCRIPT.match(/\bfetchFn\(/g) || []).length, 1);
    assert.doesNotMatch(SCRIPT, /setInterval|setTimeout|serviceWorker|navigator\.sendBeacon|XMLHttpRequest/);
    assert.doesNotMatch(SCRIPT, /credentials\s*:|cookie/i);
    assert.match(SCRIPT, /API_BASE \+ '\/api\/credits'/);
  });
});

describe('what is drawn', () => {
  test('the first letter or digit stands in for a missing picture, in any script', () => {
    assert.equal(lib._creditInitial('laitei'), 'L');
    assert.equal(lib._creditInitial('  (MLP)'), 'M');
    assert.equal(lib._creditInitial('ပညာ'), 'ပ');
    assert.equal(lib._creditInitial('!!!'), '?');
  });

  test('only plain https addresses are ever links', () => {
    assert.equal(lib._httpsUrl('https://developer.example.invalid'), 'https://developer.example.invalid');
    assert.equal(lib._httpsUrl('  https://project.example.invalid/about  '), 'https://project.example.invalid/about');
    for (const bad of ['http://x.org', 'javascript:alert(1)', 'data:text/html,x', 'ftp://x.org', 'https://user:pw@x.example.test', 'developer.example.invalid', '', null, undefined, 42]) assert.equal(lib._httpsUrl(bad), null, String(bad));
  });

  test('a person: name, role, links that open in a new tab safely, and a picture', () => {
    const html = lib._creditCardHtml(person({ image_url: 'https://api.example.invalid/api/credits/images/1?v=2' }));
    assert.match(html, /Pu Lalhmangaiha/);
    assert.match(html, /Mara reviewer/);
    assert.match(html, /<a class="credit-link" href="https:\/\/facebook\.com\/pu" target="_blank" rel="noopener noreferrer">Facebook<\/a>/);
    assert.match(html, /<img class="credit-avatar" src="https:\/\/api\.example\.invalid\/api\/credits\/images\/1\?v=2" alt="" width="56" height="56" loading="lazy" decoding="async" referrerpolicy="no-referrer">/);
  });

  test('without a picture the first letter is shown; without a role or links those lines are simply not there', () => {
    const html = lib._creditCardHtml(person({ role: null, links: [] }));
    assert.match(html, /<span class="credit-avatar credit-avatar-fallback" aria-hidden="true">P<\/span>/);
    assert.doesNotMatch(html, /credit-role|credit-links|<img/);
  });

  test('a picture address that is not https is never loaded', () => {
    for (const url of ['http://x.org/a.png', 'javascript:alert(1)', 'data:image/svg+xml,<svg onload=alert(1)>']) {
      const html = lib._creditCardHtml(person({ image_url: url }));
      assert.doesNotMatch(html, /<img/);
      assert.match(html, /credit-avatar-fallback/);
    }
  });

  test('a link without a label is named by its site; one that is not https is left out', () => {
    const html = lib._creditCardHtml(person({ links: [{ label: '', url: 'https://developer.example.invalid/x' }, { label: 'Evil', url: 'javascript:alert(1)' }, { label: 'Plain', url: 'http://plain.org' }] }));
    assert.match(html, />developer\.example\.invalid<\/a>/);
    assert.doesNotMatch(html, /Evil|Plain|javascript|http:\/\//);
  });

  test('everything that was typed is escaped', () => {
    const html = lib._creditCardHtml(person({ name: '<img src=x onerror=alert(1)>', role: '"><script>x</script>', links: [{ label: '<b>l</b>', url: 'https://ok.org/?a=1&b="2"' }] }));
    assert.doesNotMatch(html, /<img src=x|<script>|<b>l/);
    assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
    assert.match(html, /href="https:\/\/ok\.org\/\?a=1&amp;b=&quot;2&quot;"/);
  });

  test('three groups in order, each only when it has people; nothing at all when none has', () => {
    const html = lib._creditsHtml(lib._normalizeCredits(payload({ credits: [person({ name: 'A' })], partners: [person({ name: 'P' })] })));
    assert.deepEqual([...html.matchAll(/<h3 class="credits-group-title">([^<]+)<\/h3>/g)].map((m) => m[1]), ['Credits', 'Partners']);
    assert.equal(lib._creditsHtml(lib._normalizeCredits(payload())), '');
    const all = lib._creditsHtml(lib._normalizeCredits(payload({ credits: [person()], contributors: [person()], partners: [person()] })));
    assert.deepEqual([...all.matchAll(/<h3 class="credits-group-title">([^<]+)<\/h3>/g)].map((m) => m[1]), ['Credits', 'Contributors', 'Partners']);
  });

  // The wording is pinned: the Android app's About dialog says exactly the same (AboutDialogTest there).
  const INTRO = {
    Credits: 'With sincere appreciation for the people and teams whose work brought Haolei to life.',
    Contributors: 'With gratitude to those who generously shared their knowledge, time and care to enrich the Mara dictionary.',
    Partners: 'In proud collaboration with the organisations that support the preservation and promotion of the Mara language.',
  };
  const introsIn = (html) => [...html.matchAll(/<h3 class="credits-group-title">([^<]+)<\/h3><p class="credits-group-intro">([^<]+)<\/p>/g)].map((m) => [m[1], m[2]]);

  test('each group that is shown opens with a line that says what the group is', () => {
    const all = lib._creditsHtml(lib._normalizeCredits(payload({ credits: [person()], contributors: [person()], partners: [person()] })));
    assert.deepEqual(introsIn(all), [['Credits', INTRO.Credits], ['Contributors', INTRO.Contributors], ['Partners', INTRO.Partners]]);
  });

  test('a group without anyone has neither heading nor line, and one group alone gets only its own line', () => {
    assert.deepEqual(introsIn(lib._creditsHtml(lib._normalizeCredits(payload({ contributors: [person()] })))), [['Contributors', INTRO.Contributors]]);
    const twoOfThree = lib._creditsHtml(lib._normalizeCredits(payload({ credits: [person()], partners: [person()] })));
    assert.deepEqual(introsIn(twoOfThree).map((x) => x[0]), ['Credits', 'Partners']);
    assert.ok(!twoOfThree.includes(INTRO.Contributors));
    assert.equal(lib._creditsHtml(lib._normalizeCredits(payload())), '');
  });

  test('the section is shown when there is something to show and hidden again when the list becomes empty', () => {
    const root = { hidden: true };
    const body = { innerHTML: '' };
    lib._renderCredits(root, body, lib._normalizeCredits(payload({ partners: [person({ name: 'P' })] })));
    assert.equal(root.hidden, false);
    assert.match(body.innerHTML, /credit-card/);
    lib._renderCredits(root, body, lib._normalizeCredits(payload()));
    assert.equal(root.hidden, true);
    assert.equal(body.innerHTML, '');
  });

  test('a picture that cannot be loaded falls back to the letter', () => {
    assert.match(SCRIPT, /addEventListener\('error', [\s\S]{0,600}credit-avatar-fallback[\s\S]{0,300}\}, true\);/);
  });
});

describe('what is accepted from the server', () => {
  test('anything that is not the credits list is refused, so an error body can never wipe the page or the saved list', () => {
    for (const bad of [null, undefined, 'x', 42, [], {}, { error: 'nope' }, { updated_at: 'x' }]) assert.equal(lib._normalizeCredits(bad), null, JSON.stringify(bad));
  });

  test('entries without a name are dropped; stray types are tidied; at most 6 links', () => {
    const data = lib._normalizeCredits(payload({
      credits: [{ name: '  Ok  ', role: 7, links: [{ url: 'https://a.org' }, { label: 5, url: 'https://b.org' }, 'junk', { label: 'x' }], image_url: 9 }, { name: '' }, { role: 'no name' }, null, 'text'],
      contributors: 'not a list',
      partners: [{ name: 'P', links: Array.from({ length: 10 }, (_, i) => ({ label: `L${i}`, url: `https://x${i}.org` })) }],
    }));
    assert.equal(data.credits.length, 1);
    assert.deepEqual(data.credits[0], { name: 'Ok', role: null, image_url: null, links: [{ label: '', url: 'https://a.org' }, { label: '', url: 'https://b.org' }] });
    assert.deepEqual(data.contributors, []);
    assert.equal(data.partners[0].links.length, 6);
  });
});

describe('loading in the background (stale while revalidate)', () => {
  const fakeStorage = (initial = {}) => {
    const store = { ...initial };
    return { store, getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); } };
  };
  const reply = (body, { ok = true } = {}) => async () => ({ ok, json: async () => body });
  const KEY = 'mara_dict_credits';
  const cacheOf = (data) => JSON.stringify({ v: 1, data: lib._normalizeCredits(data) });
  const run = async (fetchFn, storage) => { const shown = []; await lib._loadCredits(fetchFn, storage, (d) => shown.push(d)); return shown; };
  const OLD = payload({ updated_at: '2026-11-18T08:00:00.000Z', credits: [person({ name: 'Old' })] });
  const NEW = payload({ updated_at: '2026-11-19T10:00:00.000Z', credits: [person({ name: 'New' })] });

  test('first visit: nothing is shown until the list arrives, then it is shown and remembered', async () => {
    const storage = fakeStorage();
    const shown = await run(reply(NEW), storage);
    assert.equal(shown.length, 1);
    assert.equal(shown[0].credits[0].name, 'New');
    assert.ok(storage.store[KEY].includes('"New"'));
  });

  test('a later visit shows the remembered list at once, then the new one when the server has changed', async () => {
    const storage = fakeStorage({ [KEY]: cacheOf(OLD) });
    const shown = await run(reply(NEW), storage);
    assert.deepEqual(shown.map((d) => d.credits[0].name), ['Old', 'New']);
    assert.ok(storage.store[KEY].includes('"New"') && !storage.store[KEY].includes('"Old"'));
  });

  test('when nothing has changed (same updated_at) the page is not redrawn', async () => {
    const storage = fakeStorage({ [KEY]: cacheOf(NEW) });
    const shown = await run(reply(NEW), storage);
    assert.equal(shown.length, 1);
  });

  test('offline or an error from the server: the remembered list stays, and nothing throws', async () => {
    for (const fetchFn of [async () => { throw new TypeError('Failed to fetch'); }, reply({ error: 'x' }, { ok: false }), reply({ error: 'bad' }), async () => ({ ok: true, json: async () => { throw new SyntaxError('bad json'); } })]) {
      const storage = fakeStorage({ [KEY]: cacheOf(OLD) });
      const shown = await run(fetchFn, storage);
      assert.deepEqual(shown.map((d) => d.credits[0].name), ['Old']);
      assert.ok(storage.store[KEY].includes('"Old"'));
    }
  });

  test('offline on a first visit: nothing is shown and nothing breaks', async () => {
    assert.deepEqual(await run(async () => { throw new TypeError('offline'); }, fakeStorage()), []);
  });

  test('when every entry has been removed on the server the old names are not shown again', async () => {
    const storage = fakeStorage({ [KEY]: cacheOf(OLD) });
    const shown = await run(reply(payload({ updated_at: '2026-11-19T12:00:00.000Z' })), storage);
    assert.equal(shown.length, 2);
    assert.equal(lib._creditsHtml(shown[1]), '');
    assert.ok(!storage.store[KEY].includes('Old'));
  });

  test('storage that is unavailable or damaged is simply not used', async () => {
    const broken = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); } };
    assert.equal((await run(reply(NEW), broken)).length, 1);
    assert.equal((await run(reply(NEW), null)).length, 1);
    for (const junk of ['not json', '{"v":1,"data":"x"}', '{"v":99,"data":{}}', JSON.stringify({ v: 1, data: { error: 1 } })]) {
      const shown = await run(reply(NEW), fakeStorage({ [KEY]: junk }));
      assert.deepEqual(shown.map((d) => d.credits[0].name), ['New'], junk);
    }
  });

  test('the request carries no cookies or identifiers: a plain GET asking for JSON', async () => {
    const seen = [];
    await run(async (url, init) => { seen.push([url, init]); return { ok: true, json: async () => NEW }; }, fakeStorage());
    assert.equal(seen[0][0], '/web-api/api/credits');
    assert.deepEqual(seen[0][1], { headers: { Accept: 'application/json' } });
  });
});

describe('the look', () => {
  test('the stylesheet has every class the script draws', () => {
    for (const c of ['about-credits', 'credits-group', 'credits-group-title', 'credits-group-intro', 'credits-grid', 'credit-card', 'credit-avatar', 'credit-avatar-fallback', 'credit-body', 'credit-name', 'credit-role', 'credit-links', 'credit-link']) {
      assert.match(CSS, new RegExp(`\\.${c}\\b`), c);
    }
  });

  test('a person is a glass card like the others, edge included, and has no drop shadow', () => {
    // the glass edge is drawn by a ::before ring listed for every card; without mask support the cards get a plain border instead
    const edge = /([^{}]*)\{\s*content: '';\s*position: absolute;\s*inset: 0;/.exec(CSS);
    assert.ok(edge, 'the glass-edge rule');
    assert.match(edge[1], /\.credit-card::before\b/, 'the edge ring');
    const fallback = CSS.slice(CSS.indexOf('@supports not (-webkit-mask-composite: xor)'));
    assert.match(fallback.slice(0, fallback.indexOf('}') + 1), /\.credit-card\b[^{]*\{\s*border:/, 'the border where masks are unsupported');
    assert.match(fallback, /\.credit-card::before[^{]*\{\s*display: none;/, 'no ring where masks are unsupported');
    const rule = /\.credit-card\s*\{[^}]*\}/s.exec(CSS)[0];
    assert.match(rule, /var\(--glass-a\)/);
    assert.doesNotMatch(rule, /box-shadow/);
  });

  test('the colours are theme tokens, not fixed values', () => {
    const block = CSS.slice(CSS.indexOf('/* ── Credits'), CSS.indexOf('/* ===', CSS.indexOf('/* ── Credits')));
    assert.ok(block.length > 200, 'credits block of style.css');
    assert.doesNotMatch(block, /#[0-9a-fA-F]{3,8}\b|rgb\(/);
  });
});

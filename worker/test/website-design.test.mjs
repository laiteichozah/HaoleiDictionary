// The website follows the Android app's design system (Haolei; docs/DESIGN.md in the app repository):
// ink and light, frosted glass on a gradient backdrop, Newsreader + Inter, a floating pill navigation on phones.
// Written BEFORE the redesign:
//
//   node --import ./test/helpers/register.mjs --test test/website-design.test.mjs
//
// The colours are NOT hand-picked: scripts/website-themes.mjs ports the app's palette generator (ui/theme/Palette.kt) and
// style.css carries its output between two markers, so the two platforms cannot drift apart and the contrast guarantees
// of the app (every text/background pair at least WCAG AA) hold on the web too.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertNoAdIntegration } from './helpers/no-ads.mjs';
import { THEMES, tokens, contrast, over, mix, themeCss, BEGIN, END } from '../scripts/website-themes.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const PAGES = ['index', 'about', 'feedback', 'privacy', 'terms', 'app-privacy', 'links-disclaimer', 'donate'].map((n) => `dictionary/${n}.html`);
const CSS = read('dictionary/style.css');
const IDS = ['midnight', 'abyss', 'slate', 'forest', 'paper', 'arctic'];

describe('theme tokens come from the app palette generator', () => {
  test('style.css carries exactly the generator output between its markers', () => {
    const start = CSS.indexOf(BEGIN), end = CSS.indexOf(END);
    assert.ok(start > -1 && end > start, 'markers present in style.css');
    assert.equal(CSS.slice(start, end + END.length).replace(/\r\n/g, '\n'), themeCss().replace(/\r\n/g, '\n'), 'run: node scripts/website-themes.mjs --write');
  });

  test('the six app themes, Midnight first (the app default)', () => {
    assert.deepEqual(THEMES.map((t) => t.id), IDS);
  });

  for (const theme of IDS) for (const mode of ['light', 'dark']) {
    test(`${theme} / ${mode}: text, links and buttons reach WCAG AA (4.5:1) on the page, on glass cards and on the backdrop`, () => {
      const t = tokens(theme, mode);
      const dark = mode === 'dark';
      const art = {
        top: mix(t.bg, t.accentContainer, dark ? 0.58 : 0.5),
        mid: mix(t.bg, t.accentContainer, dark ? 0.16 : 0.14),
        bottom: dark ? mix(t.bg, '#000000', 0.3) : mix(t.bg, t.accent2Container, 0.3),
      };
      const glass = (under) => over(t.surfaceMid, dark ? 0.58 : 0.82, under);   // the lower (most transparent) alpha of a glass card
      const pairs = [
        ['text on page', t.text, t.bg], ['text-2 on page', t.text2, t.bg], ['text on surface', t.text, t.surface], ['text-2 on surface', t.text2, t.surface],
        ['link/accent on surface', t.accent, t.surface], ['button text on accent', t.onAccent, t.accent],
        ['on-container on container', t.onAccentContainer, t.accentContainer], ['gold on surface', t.gold, t.surface],
        ['on-gold on gold container', t.onGoldContainer, t.goldContainer],
        ...['top', 'mid', 'bottom'].flatMap((k) => [
          [`text on glass at the ${k}`, t.text, glass(art[k])], [`text-2 on glass at the ${k}`, t.text2, glass(art[k])],
          [`accent on glass at the ${k}`, t.accent, glass(art[k])], [`text on the bare backdrop (${k})`, t.text, art[k]],
          [`text-2 on the bare backdrop (${k})`, t.text2, art[k]],
        ]),
      ];
      for (const [name, fg, bg] of pairs) assert.ok(contrast(fg, bg) >= 4.5, `${name}: ${fg} on ${bg} = ${contrast(fg, bg).toFixed(2)}`);
    });
  }
});

describe('theme choice is one list everywhere', () => {
  const listOf = (text, re) => { const m = re.exec(text); assert.ok(m, `${re} not found`); return [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]); };

  test('the picker, every page head script and script.js offer the same themes, default first', () => {
    for (const f of PAGES) {
      const html = read(f);
      assert.deepEqual(listOf(html, /var VALID_COLOR_THEMES = \[([^\]]*)\]/), IDS, f);
      assert.match(html, /<html[^>]*data-color-theme="midnight"/, `${f}: Midnight is the page default`);
    }
    const picker = [...read('dictionary/index.html').matchAll(/class="theme-swatch-btn" data-color-theme="([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(picker, IDS);
    const js = read('dictionary/chrome.js');
    assert.deepEqual(listOf(js, /const VALID_THEMES = \[([^\]]*)\]/), IDS);
    assert.match(js, /const DEFAULT_THEME = 'midnight'/);
    for (const id of IDS) assert.match(CSS, new RegExp(`\\.theme-swatch-dot--${id}\\b`), `swatch dot for ${id}`);
  });

  test('one shared chrome.js drives the theme on every page: no inline or per-page copies are left', () => {
    for (const f of PAGES) {
      const html = read(f);
      assert.equal((html.match(/<script src="\/chrome\.js"><\/script>/g) || []).length, 1, `${f}: loads /chrome.js once`);
      const body = html.slice(html.indexOf('</footer>'));
      assert.doesNotMatch(body, /VALID_THEMES|META_COLORS|mara_dict_color_theme|mobile-menu/, `${f}: no copy of the theme code after the footer`);
    }
    const script = read('dictionary/script.js');
    for (const gone of ['ThemeToggle', 'ColorTheme', 'MobileMenu', 'VALID_THEMES']) assert.doesNotMatch(script, new RegExp(gone), `script.js no longer has ${gone}`);
    assert.doesNotMatch(read('dictionary/chrome.js'), /META_COLORS/);
  });

  test('a visitor who chose one of the old themes lands on the nearest new one instead of losing the choice', () => {
    const legacy = /const LEGACY_THEMES = \{([^}]*)\}/.exec(read('dictionary/chrome.js'));
    assert.ok(legacy, 'chrome.js maps the old theme ids');
    const map = Object.fromEntries([...legacy[1].matchAll(/'([^']+)':\s*'([^']+)'/g)].map((m) => [m[1], m[2]]));
    for (const old of ['highland-earth', 'ink-brass', 'refined-blue', 'monsoon-slate', 'sunrise-textile', 'midnight-jade', 'paper-ink']) {
      assert.ok(IDS.includes(map[old]), `${old} -> ${map[old]}`);
    }
    for (const f of PAGES) assert.match(read(f), /LEGACY_THEMES/, `${f}: the head script maps them too (no flash of the wrong theme)`);
  });

  test('the theme-color meta tag follows the page colour, not a per-theme table that can go stale', () => {
    for (const f of PAGES) assert.doesNotMatch(read(f), /META_COLORS/, f);
    assert.doesNotMatch(read('dictionary/script.js'), /META_COLORS/);
    assert.match(read('dictionary/chrome.js'), /getPropertyValue\('--bg'\)/);
  });
});

describe('the Forum link and icon are gone', () => {
  const FORUM = /forum\.example\.invalid/i;
  // Contact and legal wording whose destination is the maintainer's decision: reported to them, not silently rewritten.
  const KEPT_ON_PURPOSE = { 'dictionary/feedback.html': 1, 'dictionary/links-disclaimer.html': 2 };

  test('no page links to the forum, except the two contact/legal texts kept on purpose', () => {
    for (const f of PAGES) {
      const count = (read(f).match(new RegExp(FORUM, 'gi')) || []).length;
      assert.equal(count, KEPT_ON_PURPOSE[f] || 0, f);
    }
  });

  test('no forum icon, button or menu entry is left in the navigation, the footer or the About page', () => {
    for (const f of PAGES) {
      const html = read(f);
      assert.doesNotMatch(html, /Visit (our )?Forum/i, f);
      assert.doesNotMatch(html, /aria-label="[^"]*Forum[^"]*"/i, f);
      assert.doesNotMatch(html, /title="Forum"/, f);
      assert.doesNotMatch(html, /<li><a [^>]*>Forum<\/a><\/li>/, f);
      assert.doesNotMatch(html, /footer-github-btn/, f);
    }
  });

  test('the stylesheet carries no rules for the removed pieces', () => {
    assert.doesNotMatch(CSS, /\.footer-github-btn|\.topnav-link-icon/);
  });
});

describe('navigation: a floating pill on phones, a top bar elsewhere', () => {
  const NAV = [['Home', '/'], ['Browse', '/#alphabet-browser'], ['About', '/about.html'], ['Feedback', '/feedback.html']];
  const bar = (f) => { const m = /<nav class="bottomnav"[^>]*>([\s\S]*?)<\/nav>/.exec(read(f)); assert.ok(m, `${f}: bottom navigation present`); return m[0]; };

  test('every page has the phone navigation with Home, Browse, About, Feedback and the appearance button', () => {
    for (const f of PAGES) {
      const html = bar(f);
      for (const [label, href] of NAV) {
        const re = new RegExp(`<a href="${href.replace(/[/#.]/g, '\\$&')}"[^>]*class="bottomnav-link[^"]*"[^>]*>[\\s\\S]*?${label}`);
        assert.match(html, re, `${f}: ${label}`);
      }
      assert.match(html, /id="bottomnav-look"/, `${f}: appearance button`);
      assert.ok((html.match(/aria-current="page"/g) || []).length <= 1, `${f}: at most one current page`);
    }
    assert.match(bar('dictionary/index.html'), /href="\/"[^>]*aria-current="page"|aria-current="page"[^>]*href="\/"/);
    assert.match(bar('dictionary/about.html'), /href="\/about\.html"[^>]*aria-current="page"|aria-current="page"[^>]*href="\/about\.html"/);
    assert.match(bar('dictionary/feedback.html'), /href="\/feedback\.html"[^>]*aria-current="page"|aria-current="page"[^>]*href="\/feedback\.html"/);
  });

  test('the hamburger menu is gone (the pill replaces it)', () => {
    for (const f of PAGES) assert.doesNotMatch(read(f), /id="mobile-menu(-btn)?"/, f);
  });

  test('items are at least 48px tall and the pill respects the phone safe area', () => {
    assert.match(CSS, /\.bottomnav-link\s*\{[^}]*min-height:\s*(4[89]|[5-9]\d)px/);
    assert.match(CSS, /\.bottomnav\s*\{[^}]*env\(safe-area-inset-bottom/);
  });

  test('motion is optional: prefers-reduced-motion switches the animations off', () => {
    assert.match(CSS, /@media \(prefers-reduced-motion: reduce\)/);
  });
});

describe('the pre-rendered word pages (a Pages Function) still find what they patch in index.html', () => {
  const fn = read('functions/word/[lang]/[term].js');
  const home = read('dictionary/index.html');

  test('every literal the function replaces exists in index.html', () => {
    const anchors = [...fn.matchAll(/\.replace\(\s*'([^']+)'/g)].map((m) => m[1]);
    assert.ok(anchors.length >= 5, `found ${anchors.length} anchors`);
    for (const a of new Set(anchors)) assert.ok(home.includes(a), `index.html lost the anchor: ${a}`);
    for (const re of [/<title>[\s\S]*?<\/title>/, /<meta name="description" content="[^"]*">/, /<input\s+id="search-input"[^>]*?>/]) assert.match(home, re);
    assert.ok(home.includes('</head>'));
    assert.ok(home.includes('<div id="results-container" class="results-area"></div>'));
    assert.ok(home.includes('<div id="results-count" class="results-meta hidden"></div>'));
  });

  test('the word page it renders still uses classes the stylesheet knows', () => {
    for (const c of ['dict-entry-detail', 'dict-entry-header', 'dict-word-lg', 'dict-pos-section', 'dict-pos-heading', 'dict-translation-block', 'dict-translation', 'dict-definition', 'dict-example', 'empty-state', 'dict-meaning-mara', 'dict-meaning-mara-label', 'dict-meaning-mara-word']) {
      assert.match(CSS, new RegExp(`\\.${c}\\b`), c);
    }
  });
});

describe('the Mara word(s) of each sense (meanings[].translations) are shown, as in the Android app', () => {
  const script = read('dictionary/script.js');

  // The helper the browser script uses, lifted out of its IIFE and run on its own.
  const helper = (() => {
    const m = script.match(/function _renderMeaningMara\(list, headline, skipRepeat\) \{[\s\S]*?\r?\n  \}\r?\n/);
    assert.ok(m, '_renderMeaningMara is missing from script.js');
    const esc = (s) => (s ? String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#039;') : '');
    return new Function('_escapeHtml', `${m[0]}; return _renderMeaningMara;`)(esc);
  })();

  test('script.js carries every sense\'s translations into the rendering and shows them for one sense and for many', () => {
    assert.match(script, /translations:\s*m\.translations\s*\|\|\s*\[\]/);
    const calls = script.match(/_renderMeaningMara\(m\.translations,\s*targetWord,\s*(true|false)\)/g) || [];
    assert.equal(calls.length, 2, 'both the single-sense and the numbered multi-sense layout must call it');
    assert.ok(calls.some((c) => c.endsWith('true)')) && calls.some((c) => c.endsWith('false)')));
  });

  test('a sense lists its Mara words in order, and nothing is drawn for a sense without any', () => {
    const html = helper(['kal', 'cha'], 'kal', false);
    assert.match(html, /class="dict-meaning-mara"/);
    assert.ok(html.indexOf('>kal<') < html.indexOf('>cha<'));
    assert.equal(helper([], 'go', false), '');
    assert.equal(helper(undefined, 'go', false), '');
  });

  test('the Mara words are escaped', () => {
    const html = helper(['<img src=x onerror=alert(1)>'], 'x', false);
    assert.ok(!html.includes('<img'));
    assert.ok(html.includes('&lt;img'));
  });

  test('a single sense is not repeated when it only says what the headline above it already says; a numbered sense always shows its own', () => {
    assert.equal(helper(['Ti'], 'ti', true), '');
    assert.notEqual(helper(['ti', 'chi'], 'ti', true), '');
    assert.notEqual(helper(['ti'], 'ti', false), '');
  });

  test('the pre-rendered word page prints the same line, escaped, only when the sense has Mara words', async () => {
    const mod = await import(new URL('../../functions/word/[lang]/[term].js', import.meta.url).href);
    const word = {
      id: 1, english_word: 'go', mara_word: 'kal', part_of_speech: 'verb', definition: 'move', example_sentence: null,
      meanings: [
        { part_of_speech: 'verb', definition: 'to move', examples: [], synonyms: [], antonyms: [], labels: [], translations: ['kal', 'pachh<b>'] },
        { part_of_speech: 'verb', definition: 'to leave', examples: [], synonyms: [], antonyms: [], labels: [], translations: [] },
      ],
    };
    const realFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response(JSON.stringify({ query: 'go', lang: 'en', count: 1, results: [word], related: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
    try {
      const env = { API: { fetch: request => globalThis.fetch(request.url) }, ASSETS: { fetch: async () => new Response(read('dictionary/index.html'), { status: 200 }) } };
      const res = await mod.onRequestGet({ params: { lang: 'en', term: 'go' }, request: new Request('https://dic.example.invalid/word/en/go'), env });
      const page = await res.text();
      assert.equal(res.status, 200);
      assert.equal((page.match(/class="dict-meaning-mara"/g) || []).length, 1, 'one line, for the sense that has Mara words');
      assert.ok(page.includes('>kal<') && page.includes('pachh&lt;b&gt;'));
      assert.ok(!page.includes('pachh<b>'));
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

describe('the page follows the search direction: Word of the Day, hint, search box and alphabet are Mara in Mara -> English mode', () => {
  const script = read('dictionary/script.js');
  const grab = (name) => {
    const m = script.match(new RegExp(`function ${name}\\([^)]*\\) \\{[\\s\\S]*?\\r?\\n  \\}\\r?\\n`));
    assert.ok(m, `${name} is missing from script.js`);
    return m[0];
  };
  const esc = (s) => (s ? String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#039;') : '');
  const { _wotdHtml, _welcomeHint } = new Function('_escapeHtml', `${grab('_wotdHtml')}${grab('_welcomeHint')} return { _wotdHtml, _welcomeHint };`)(esc);
  const word = { english_word: 'castle', mara_word: 'kâsâw, kâsâwpi', part_of_speech: 'noun', definition: 'a large fortified building' };
  const headline = (html) => html.match(/<h2 class="wotd-word"[^>]*>([^<]*)<\/h2>/)[1];
  const second = (html) => html.match(/<p class="wotd-translation"[^>]*>([^<]*)<\/p>/)[1];

  test('in English -> Mara the English word is the headline and the Mara word follows', () => {
    const html = _wotdHtml(word, 'en');
    assert.equal(headline(html), 'castle');
    assert.equal(second(html), 'kâsâw, kâsâwpi');
    assert.match(html, /<p class="wotd-translation" lang="mrh">/);
    assert.match(html, /class="wotd-open" data-word="castle" data-lang="en"/);
  });

  test('in Mara -> English the Mara word is the headline, the English word follows and the button opens the Mara word', () => {
    const html = _wotdHtml(word, 'mrh');
    assert.equal(headline(html), 'kâsâw, kâsâwpi');
    assert.match(html, /<h2 class="wotd-word" lang="mrh">/);
    assert.equal(second(html), 'castle');
    assert.match(html, /<p class="wotd-translation" lang="en">/);
    assert.match(html, /class="wotd-open" data-word="kâsâw, kâsâwpi" data-lang="mrh"/);
    assert.match(html, /a large fortified building/, 'the English definition stays');
    assert.match(html, /data-initial="K"/);
  });

  test('a word of the day without a Mara word is shown English-first even in Mara mode, and everything is escaped', () => {
    const html = _wotdHtml({ ...word, mara_word: '', english_word: '<b>x</b>' }, 'mrh');
    assert.equal(headline(html), '&lt;b&gt;x&lt;/b&gt;');
    assert.match(html, /data-lang="en"/);
    assert.ok(!/<p class="wotd-translation"/.test(html));
  });

  test('the welcome hint talks about the language of the mode', () => {
    assert.match(_welcomeHint('en'), /Type an English word above to find its Mara translation/);
    assert.match(_welcomeHint('mrh'), /Type a Mara word above to find its English translation/);
  });

  test('the direction is changed in ONE place (_setMode), which updates title, buttons, alphabet, search box and the page attribute', () => {
    const setMode = grab('_setMode');
    for (const part of ['_currentLang =', 'dataset.mode', '$langLabel.textContent', 'aria-pressed', '_buildAlphabetBar()', 'placeholder', "setAttribute('lang'", '$browseResults']) {
      assert.ok(setMode.includes(part), `_setMode does not handle ${part}`);
    }
    // every other assignment of the mode or of the title was a copy of this block
    assert.equal((script.match(/_currentLang\s*=[^=]/g) || []).length, 2, '_currentLang is declared once and assigned only in _setMode');
    assert.equal((script.match(/\$langLabel\.textContent\s*=/g) || []).length, 1);
    assert.equal((script.match(/_setMode\(/g) || []).length >= 5, true, 'the switch, recent, back/forward, start-up and View word all use it');
  });

  test('switching the direction with an empty search box redraws the word of the day instead of leaving the old one', () => {
    const onSwitch = grab('_onLangSwitch');
    assert.match(onSwitch, /_setMode\(/);
    assert.match(onSwitch, /_renderWelcome\(\)/);
  });

  test('"View word" switches to the direction of the word it shows instead of forcing English', () => {
    assert.ok(!/the word of the day is an English word/.test(script));
    assert.match(script, /_setMode\(open\.dataset\.lang\)/);
  });

  test('the word of the day keeps one translation style for both languages', () => {
    assert.match(CSS, /\.wotd-translation\s*\{/);
    assert.ok(!/\.wotd-mara\b/.test(CSS), 'the old class name is gone');
  });
});

describe('the pages carry no stray characters and share one footer', () => {
  const markup = (html) => html.replace(/<script\b[\s\S]*?<\/script>/gi, '').replace(/<style\b[\s\S]*?<\/style>/gi, '');
  test('no backslash, placeholder or doubled entity is left in any page (a "\\" once sat after the footer logo of the links page)', () => {
    for (const p of PAGES) {
      const html = markup(read(p));
      assert.ok(!/\\/.test(html), `${p} has a backslash`);
      assert.ok(!/\bundefined\b|\[object Object\]|\{\{|&amp;amp;|lorem ipsum/i.test(html), `${p} has placeholder text`);
    }
  });

  test('the footer, the phone navigation and the top bar are the same on every inner page', () => {
    const norm = (s) => s.replace(/\s+/g, ' ').replace(/> </g, '><').replace(/ aria-current="page"/g, '').replace(/ (is-)?active/g, '').trim();
    const part = (html, open, close) => { const a = html.indexOf(open); const b = html.indexOf(close, a); assert.ok(a >= 0 && b > a, `${open} missing`); return html.slice(a, b + close.length); };
    for (const [name, open, close] of [['footer', '<footer', '</footer>'], ['phone navigation', '<nav class="bottomnav"', '</nav>']]) {
      const [first, ...rest] = PAGES.slice(1).map((p) => norm(part(read(p), open, close)));
      rest.forEach((v, i) => assert.equal(v, first, `${name} of ${PAGES[i + 2]} differs from ${PAGES[1]}`));
    }
  });
});

describe('public pages and scripts remain free of advertising integrations', () => {
  test('no public page carries ad tags, scripts, frames or seller identifiers', () => {
    for (const file of [...PAGES,'dictionary/help-translate.html','dictionary/404.html']) assertNoAdIntegration(read(file),file);
  });
  test('page and rendering scripts cannot add advertising integrations', () => {
    for (const file of ['dictionary/script.js','dictionary/chrome.js','dictionary/help-translate.js','dictionary/credits.js','functions/word/[lang]/[term].js','functions/_lib/browse.js']) assertNoAdIntegration(read(file),file);
  });
  test('the seller file is absent and legitimate indexing remains allowed', () => {
    assert.ok(!fs.existsSync(path.join(ROOT,'dictionary/ads.txt')));
    assert.match(read('dictionary/robots.txt'), /User-agent: \*\s+Allow: \//);
  });
});

describe('the pre-rendered word page decodes its URL (phrases, slashes and punctuation were 404s)', () => {
  // The path segment reaches a Pages Function still percent-encoded ("go%20out"), so looking it up as it came found nothing for every
  // headword with a space, a slash or a question mark in it: all the phrasal verbs and idioms.
  async function render(rawTerm, { found = true } = {}) {
    const mod = await import(new URL('../../functions/word/[lang]/[term].js', import.meta.url).href);
    const asked = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      asked.push(String(url));
      const q = new URL(String(url)).searchParams.get('q');
      const word = { id: 1, english_word: q, mara_word: 'ka', part_of_speech: 'verb', definition: 'a phrase', example_sentence: null, meanings: [] };
      return new Response(JSON.stringify({ query: q, lang: 'en', count: found ? 1 : 0, results: found ? [word] : [], related: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    try {
      const env = { API: { fetch: request => globalThis.fetch(request.url) }, ASSETS: { fetch: async () => new Response(read('dictionary/index.html'), { status: 200 }) } };
      const res = await mod.onRequestGet({ params: { lang: 'en', term: rawTerm }, request: new Request(`https://dic.example.invalid/word/en/${rawTerm}`), env });
      return { res, page: await res.text(), asked };
    } finally { globalThis.fetch = realFetch; }
  }

  test('a phrase with spaces is looked up by its real words and its page is a 200 with the right title and canonical link', async () => {
    const { res, page, asked } = await render('go%20out%20with%20sb');
    assert.equal(res.status, 200);
    assert.match(asked[0], /[?&]q=go%20out%20with%20sb&/, 'encoded once, not twice');
    assert.match(page, /<title>go out with sb in Mara: ka \| Haolei Mara Dictionary<\/title>/);
    assert.ok(page.includes('<link rel="canonical" href="https://dic.example.invalid/word/en/go%20out%20with%20sb">'));
    assert.ok(page.includes('value="go out with sb"'), 'the search box is filled with the phrase');
  });

  test('a pre-rendered word page carries no ad tag, script or slot (it is built from index.html)', async () => {
    const { page } = await render('go');
    assertNoAdIntegration(page,'pre-rendered word page');
  });

  test('slashes, brackets, question marks and percent signs survive', async () => {
    for (const [raw, word] of [['be%2Fgo%20bananas', 'be/go bananas'], ['(all)%20in%20all', '(all) in all'], ['what%3F', 'what?'], ['50%25', '50%'], ['a%26b', 'a&b']]) {
      const { res, page, asked } = await render(raw);
      assert.equal(res.status, 200, raw);
      assert.equal(new URL(asked[0]).searchParams.get('q'), word);
      assert.ok(page.includes(`href="https://dic.example.invalid/word/en/${encodeURIComponent(word)}"`), `canonical of ${raw}`);
    }
  });

  test('a word that is not there is a 404 that names the decoded word; a broken escape is simply not found', async () => {
    const missing = await render('no%20such%20phrase', { found: false });
    assert.equal(missing.res.status, 404);
    assert.match(missing.page, /No results for “no such phrase”/);
    const broken = await render('%E0%A4%A', { found: false });
    assert.equal(broken.res.status, 404);
  });
});

describe('Listen in English (browser text to speech) and Listen in Mara (coming soon), as in the app', () => {
  const script = read('dictionary/script.js');
  const grab = (name) => {
    const m = script.match(new RegExp(`function ${name}\\([^)]*\\) \\{[\\s\\S]*?\\r?\\n  \\}\\r?\\n`));
    assert.ok(m, `${name} is missing from script.js`);
    return m[0];
  };
  /** The helpers, lifted out of the page script and run against a fake speech engine. */
  function engine({ voices = [] } = {}) {
    const spoken = [];
    const synth = { getVoices: () => voices, cancel() { if (this.current) { const u = this.current; this.current = null; if (u.onend) u.onend(); } }, speak(u) { spoken.push(u); this.current = u; } };
    class Utterance { constructor(text) { this.text = text; } }
    const code = `${grab('_speakableText')}${grab('_englishVoice')}${grab('_toggleSpeech')} return { _speakableText, _toggleSpeech };`;
    const api = new Function('window', 'SpeechSynthesisUtterance', code)({ speechSynthesis: synth }, Utterance);
    return { ...api, synth, spoken };
  }
  const button = () => {
    const cls = new Set();
    const attrs = {};
    return { classList: { contains: (c) => cls.has(c), add: (c) => cls.add(c), remove: (c) => cls.delete(c) }, setAttribute: (k, v) => { attrs[k] = v; }, attrs, cls };
  };

  /** The Listen row of a word page, lifted out of the page script. */
  const esc = (s) => (s ? String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#039;') : '');
  const listenRow = (canSpeak = true) => new Function('_escapeHtml', '_SPEAKER_ICON', '_canSpeak', `${grab('_listenButtonsHtml')} return _listenButtonsHtml;`)(esc, '<svg></svg>', canSpeak);
  const buttonsIn = (html) => (html.match(/<button\b/g) || []).length;

  test('English -> Mara shows only "Listen in English", which reads the English headword; Mara is not offered there', () => {
    const html = listenRow()('en', 'go out');
    assert.equal(buttonsIn(html), 1);
    assert.match(html, /<button type="button" class="dict-listen-btn" data-action="listen-english" data-text="go out" aria-pressed="false">[^]*Listen in English<\/span><\/button>/);
    assert.doesNotMatch(html, /Listen in Mara|coming soon|disabled/);
  });

  test('Mara -> English shows only "Listen in Mara · coming soon", disabled; English is not offered there', () => {
    const html = listenRow()('mrh', 'kal');
    assert.equal(buttonsIn(html), 1);
    assert.match(html, /<button type="button" class="dict-listen-btn" disabled>[^]*Listen in Mara (?:·|\\u00b7) coming soon<\/span><\/button>/);
    assert.doesNotMatch(html, /Listen in English|listen-english|data-text/);
  });

  test('the row is a single group in both directions, and the word is escaped', () => {
    for (const lang of ['en', 'mrh']) assert.equal((listenRow()(lang, 'x').match(/<div class="dict-listen">/g) || []).length, 1);
    assert.doesNotMatch(listenRow()('en', '<img src=x onerror=alert(1)>'), /<img/);
    assert.match(listenRow()('en', 'a "b" & c'), /data-text="a &quot;b&quot; &amp; c"/);
  });

  test('the page asks for exactly one row per word, in the direction of the word, and the label of the other language is written once', () => {
    assert.equal((script.match(/_listenButtonsHtml\(lang, sourceWord\)/g) || []).length, 1);
    assert.equal((script.match(/<span>Listen in Mara/g) || []).length, 1);      // the button labels, written once each (comments aside)
    assert.equal((script.match(/<span>Listen in English<\/span>/g) || []).length, 1);
    for (const c of ['dict-listen', 'dict-listen-btn', 'is-speaking']) assert.match(CSS, new RegExp(`\\.${c}\\b`), c);
    assert.match(CSS, /\.dict-listen-btn:disabled\s*\{/);
  });

  test('a browser without speech support gets the English button disabled instead of a button that does nothing', () => {
    const html = listenRow(false)('en', 'go');
    assert.match(html, /data-action="listen-english"[^>]* disabled title="This browser cannot read text aloud"/);
    assert.equal(buttonsIn(listenRow(false)('mrh', 'kal')), 1);
    assert.match(script, /if \(_canSpeak\) btn\.addEventListener\('click'/);
  });

  test('a headword is spoken the way a person says it', () => {
    const { _speakableText } = engine();
    assert.equal(_speakableText('(all) in good time'), 'all in good time');
    assert.equal(_speakableText('be/go bananas'), 'be or go bananas');
    assert.equal(_speakableText('blow sb up'), 'blow somebody up');
    assert.equal(_speakableText("take sth off sb's hands"), "take something off somebody's hands");
    assert.equal(_speakableText('  go   '), 'go');
    assert.equal(_speakableText(null), '');
  });

  test("pressing the button speaks the word in an English voice (the device's own, US first); pressing again stops it", () => {
    const voices = [{ lang: 'fr-FR', localService: true, name: 'fr' }, { lang: 'en-GB', localService: false, name: 'net-gb' }, { lang: 'en-GB', localService: true, name: 'local-gb' }, { lang: 'en-US', localService: true, name: 'local-us' }];
    const e = engine({ voices });
    const btn = button();
    e._toggleSpeech(btn, 'go');
    assert.equal(e.spoken.length, 1);
    assert.equal(e.spoken[0].text, 'go');
    assert.equal(e.spoken[0].voice.name, 'local-us');
    assert.equal(e.spoken[0].lang, 'en-US');
    assert.ok(btn.cls.has('is-speaking') && btn.attrs['aria-pressed'] === 'true');
    e._toggleSpeech(btn, 'go');                                   // second press: stop, do not speak again
    assert.equal(e.spoken.length, 1);
    assert.ok(!btn.cls.has('is-speaking'));
  });

  test('with no English voice listed it still speaks, asking the engine for en-US', () => {
    const e = engine({ voices: [{ lang: 'de-DE', localService: true }] });
    e._toggleSpeech(button(), 'quickly');
    assert.equal(e.spoken[0].lang, 'en-US');
    assert.equal(e.spoken[0].voice, undefined);
  });

  test('a new word page stops whatever was being read', () => {
    assert.match(script, /if \(_canSpeak\) window\.speechSynthesis\.cancel\(\);[^\n]*\r?\n\r?\n\s*const isEnToMara/);
  });
});

describe('the look of the app: backdrop, glass, type', () => {
  test('the page sits on a gradient backdrop with two glows, not a flat fill', () => {
    assert.match(CSS, /body::before\s*\{[^}]*position:\s*fixed[^}]*radial-gradient[^}]*radial-gradient[^}]*linear-gradient/s);
  });
  test('headwords use Newsreader and the interface uses Inter (both loaded on every page)', () => {
    assert.match(CSS, /--font-serif:\s*'Newsreader'/);
    assert.match(CSS, /--font:\s*'Inter'/);
    for (const f of PAGES) assert.match(read(f), /family=Newsreader/, f);
    for (const f of PAGES) assert.doesNotMatch(read(f), /Source\+Serif/, f);
  });
  test('cards are glass: translucent fill and a fine edge, with no drop shadow on a card', () => {
    assert.match(CSS, /--glass-a:/);
    assert.match(CSS, /\.dict-entry\s*\{[^}]*var\(--glass-a\)/s);
    assert.doesNotMatch(/\.dict-entry\s*\{[^}]*\}/s.exec(CSS)[0], /box-shadow/);
  });
  test('the radii follow the app: cards 24, search 28, chips 12', () => {
    assert.match(CSS, /--r-card:\s*24px/);
    assert.match(CSS, /--r-search:\s*28px/);
    assert.match(CSS, /--r-chip:\s*12px/);
  });
});

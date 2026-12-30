// The donation page (/donate): one clear Donate button, honest words, and every "Support" road leads to it.
//
//   node --import ./test/helpers/register.mjs --test test/website-donate.test.mjs
//
// Advertising and the ads-only Support page are gone (website-no-ads.test.mjs keeps them gone). This page is where /support and the
// footer's Donate link lead. It is a plain link to Buy Me a Coffee: no script of theirs, no cookie, no payment form on Haolei.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');
const plain = (html) => html.replace(/<script\b[\s\S]*?<\/script>/gi, ' ').replace(/<[^>]*>/g, ' ').replace(/&rsquo;/g, "'").replace(/&amp;/g, '&').replace(/&#\d+;|&#x[0-9a-f]+;/gi, ' ').replace(/\s+/g, ' ').trim();
const BMC = 'https://example.invalid/donate';
const PAGE = read('dictionary/donate.html');
const CSS = read('dictionary/style.css');
const STATIC_PAGES = fs.readdirSync(path.join(ROOT, 'dictionary')).filter((f) => f.endsWith('.html'));

describe('the donation page', () => {
  test('it has its own title and description, and one main heading', () => {
    assert.match(PAGE, /<title>Support Haolei — Donate<\/title>/);
    assert.match(PAGE, /<meta name="description" content="Help keep Haolei[^"]*Buy Me a Coffee[^"]*">/);
    assert.equal((PAGE.match(/<h1\b/g) || []).length, 1);
    assert.match(PAGE, /<h1 class="dp-title"[^>]*>Help keep Haolei free for everyone<\/h1>/);
  });

  test('it has exactly one Donate button: a link to Buy Me a Coffee, in a new tab, with rel="noopener noreferrer"', () => {
    const buttons = [...PAGE.matchAll(/<a\b[^>]*class="dp-btn"[^>]*>/g)].map((m) => m[0]);
    assert.equal(buttons.length, 1);
    assert.ok(buttons[0].includes(`href="${BMC}"`));
    assert.match(buttons[0], /target="_blank"/);
    assert.match(buttons[0], /rel="noopener noreferrer"/);
  });

  test('it only links to Buy Me a Coffee off the site (apart from the header heart and the footer, which carry the same link)', () => {
    const main = PAGE.slice(PAGE.indexOf('<main'), PAGE.indexOf('</main>'));
    const outside = [...main.matchAll(/href="(https?:\/\/[^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(outside, [BMC]);
  });

  test('it loads only its own scripts, and has no frame, form or input: the payment happens on Buy Me a Coffee', () => {
    const scripts = [...PAGE.matchAll(/<script\b[^>]*\bsrc="([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(scripts, ['/chrome.js']);
    assert.doesNotMatch(PAGE.replace(/<script\b[\s\S]*?<\/script>/gi, ''), /<iframe|<form|<input|<textarea/i);
    assert.doesNotMatch(PAGE, /cdnjs\.buymeacoffee|widget\.prod|bmc-widget/i);
  });

  test('its words are true and promise nothing nobody can check', () => {
    const t = plain(PAGE.slice(PAGE.indexOf('<main'), PAGE.indexOf('</main>')));
    assert.match(t, /no ads and no paywall/);
    assert.match(t, /Haolei never sees your card or payment details/);
    assert.match(t, /Opens Buy Me a Coffee in a new tab/);
    assert.doesNotMatch(t, /tax[- ]deductible|100%|every (cent|penny|dollar)|\bgoal\b|\$\d/i);
  });

  test('it shares the header, footer, phone navigation and look of every other page', () => {
    assert.match(PAGE, /<link rel="stylesheet" href="style\.css">/);
    assert.match(PAGE, /family=Newsreader/);
    assert.match(PAGE, /<nav class="topnav"/);
    assert.match(PAGE, /<nav class="bottomnav"/);
    assert.match(PAGE, /<footer class="footer"/);
    assert.doesNotMatch(PAGE, /aria-current="page"/, 'the donation page is not one of the four phone-navigation items');
  });
});

describe('every Support road leads to it', () => {
  test('/support redirects to /donate', () => {
    assert.match(read('dictionary/_redirects'), /^\/support\s+\/donate\s+302\s*$/m);
  });

  test('every page of the site has the Donate link in the footer (and none still has the old direct "Donate Now" link there)', () => {
    for (const f of STATIC_PAGES) {
      const html = read(`dictionary/${f}`);
      const footer = html.slice(html.indexOf('<footer'), html.indexOf('</footer>'));
      assert.ok(footer.includes('<li><a href="/donate">Donate</a></li>'), `${f}: footer Donate link`);
      assert.ok(!footer.includes('Donate Now'), `${f}: no old footer link`);
    }
  });

  test('the header heart and the home page banner still go straight to Buy Me a Coffee', () => {
    for (const f of STATIC_PAGES) assert.ok(read(`dictionary/${f}`).includes(`href="${BMC}" class="topnav-donate"`), `${f}: header heart`);
    assert.ok(read('dictionary/index.html').includes(`class="donate-btn" href="${BMC}"`));
  });

  test('the sitemap lists /donate, and the links page names Buy Me a Coffee among the outside services', async () => {
    const mod = await import(new URL('../../functions/sitemap-pages.xml.js', import.meta.url).href);
    const xml = await (await mod.onRequestGet({ request: new Request('https://dic.example.invalid/sitemap-pages.xml') })).text();
    assert.ok(xml.includes('<loc>https://dic.example.invalid/donate</loc>'));
    const links = plain(read('dictionary/links-disclaimer.html'));
    assert.match(links, /Buy Me a Coffee — donations/);
    assert.match(links, /Haolei does not see your card details/);
  });
});

describe('the look', () => {
  test('the page has its styles, a keyboard focus ring, and no motion for visitors who ask for less', () => {
    for (const sel of ['.dp-hero', '.dp-btn', '.dp-card-icon', '.dp-other']) assert.ok(CSS.includes(`${sel} {`) || CSS.includes(`${sel},`), sel);
    assert.match(CSS, /\.dp-btn:focus-visible \{[^}]*outline/);
    assert.match(CSS.replace(/\n/g, ' '), /prefers-reduced-motion: reduce\) \{[^}]*\.dp-badge/);
  });

  test('white text on both ends of the Donate button\'s rose gradient passes WCAG AA (4.5:1)', () => {
    const lum = (hex) => { const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)); return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]; };
    const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
    const m = /\.dp-btn \{[^}]*linear-gradient\(135deg, (#[0-9a-f]{6}) 0%, (#[0-9a-f]{6}) 100%\)/.exec(CSS.replace(/\n/g, ' '));
    assert.ok(m, 'gradient found');
    assert.ok(ratio('#ffffff', m[1]) >= 4.5 && ratio('#ffffff', m[2]) >= 4.5, `${ratio('#ffffff', m[1])} / ${ratio('#ffffff', m[2])}`);
  });
});

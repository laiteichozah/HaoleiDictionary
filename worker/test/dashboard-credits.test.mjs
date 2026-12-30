// The Credits tab of the Developer Dashboard (dashboard/public/index.html): manage Credits, Contributors and Partners, each with
// optional links and an optional logo / profile picture. Written BEFORE the screen:
//
//   node --import ./test/helpers/register.mjs --test test/dashboard-credits.test.mjs
//
// The page is one static HTML file, so these tests read it as text, lift its small pure functions out and run them, and check that
// everything a person typed is escaped before it is drawn.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const HTML = fs.readFileSync(path.join(ROOT, 'dashboard/public/index.html'), 'utf8').replace(/^﻿/, '').replace(/\r\n/g, '\n');

/** A function declared at the page's script indentation, run on its own with the named helpers injected. */
function lift(names, helpers = {}) {
  const parts = names.map((name) => {
    const m = HTML.match(new RegExp(`\\n  (?:async )?function ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n  \\}\\n`));
    assert.ok(m, `function ${name} is missing from the dashboard`);
    return m[0];
  });
  const keys = Object.keys(helpers);
  return new Function(...keys, `${parts.join('\n')}\nreturn { ${names.join(', ')} };`)(...keys.map((k) => helpers[k]));
}
const escHtml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

describe('the tab and who sees it', () => {
  test('a Credits tab exists, hidden until the person may manage credits', () => {
    assert.match(HTML, /<button class="page-tab" data-section="credits" id="tab-section-credits" style="display:none">Credits<\/button>/);
    assert.match(HTML, /document\.getElementById\('tab-section-credits'\)\.style\.display\s*=\s*can\(state\.role, 'credits\.manage'\)/);
  });

  test('the page knows the same permission as the server: admin (everything) and manager', () => {
    const manager = HTML.match(/manager: \[([\s\S]*?)\],/)[1];
    assert.ok(manager.includes("'credits.manage'"), 'manager is missing credits.manage');
    const editor = HTML.match(/editor: \[([^\]]*)\]/)[1];
    assert.ok(!editor.includes('credits.manage'));
  });

  test('opening the tab loads the list', () => {
    assert.match(HTML, /if \(name === 'credits'\)\s*loadCredits\(\);/);
  });
});

describe('the screen', () => {
  test('has the three groups, an Add button for each, and a place for the list', () => {
    assert.match(HTML, /<div id="section-credits" class="page-section">/);
    assert.match(HTML, /id="credits-groups"/);
    for (const [key, title] of [['credit', 'Credits'], ['contributor', 'Contributors'], ['partner', 'Partners']]) {
      assert.ok(HTML.includes(`key: '${key}', title: '${title}'`), `group ${key}`);
    }
    assert.match(HTML, /data-action="add"/);
  });

  test('says where these names appear and that changes reach the app and the website', () => {
    const section = HTML.slice(HTML.indexOf('id="section-credits"'), HTML.indexOf('id="section-developers"'));
    assert.match(section, /About screen/i);
    assert.match(section, /website/i);
    assert.match(section, /app/i);
  });

  test('the editor has every field: group, name, role, links, visibility and an optional picture', () => {
    const modal = HTML.slice(HTML.indexOf('id="credit-modal"'), HTML.indexOf('id="profile-modal"'));
    for (const id of ['cf-category', 'cf-name', 'cf-role', 'cf-links', 'cf-add-link', 'cf-visible', 'cf-image-input', 'cf-image-preview', 'cf-image-remove', 'credit-modal-save', 'credit-modal-cancel', 'credit-form-error']) {
      assert.ok(modal.includes(`id="${id}"`), `#${id} is missing from the editor`);
    }
    assert.match(modal, /optional/i, 'the picture is marked optional');
    assert.match(modal, /accept="image\/png,image\/jpeg,image\/webp"/);
  });
});

describe('what goes to the server', () => {
  test('uses the credits endpoints: list, create, update, delete, reorder and the picture', () => {
    assert.ok(HTML.includes("api('/api/admin/credits')"));
    assert.match(HTML, /api\('\/api\/admin\/credits', \{ method: 'POST'/);
    assert.match(HTML, /api\(`\/api\/admin\/credits\/\$\{[^}]+\}`, \{ method: 'PUT'/);
    assert.match(HTML, /api\(`\/api\/admin\/credits\/\$\{[^}]+\}`, \{ method: 'DELETE'/);
    assert.match(HTML, /api\('\/api\/admin\/credits\/reorder', \{ method: 'POST'/);
    assert.match(HTML, /api\(`\/api\/admin\/credits\/\$\{[^}]+\}\/image`, \{ method: 'PUT'[\s\S]{0,200}'Content-Type': [^}]+type/);
    assert.match(HTML, /api\(`\/api\/admin\/credits\/\$\{[^}]+\}\/image`, \{ method: 'DELETE'/);
  });

  test('a picture that cannot be loaded falls back to the letter, not a broken-image icon', () => {
    assert.match(HTML, /getElementById\('credits-groups'\)\.addEventListener\('error', [\s\S]{0,700}credit-avatar-fallback[\s\S]{0,300}\}, true\);/);
  });

  test('a person is asked before an entry is deleted', () => {
    const del = HTML.match(/async function deleteCredit\([^)]*\) \{[\s\S]*?\n  \}\n/)[0];
    assert.match(del, /showDialog\(/);
    assert.ok(del.indexOf('showDialog(') < del.indexOf("method: 'DELETE'"));
  });

  test('pictures are shrunk to 512 px and kept under the 1 MB the server accepts, before they are uploaded', () => {
    assert.match(HTML, /const CREDIT_IMAGE_MAX_PX = 512;/);
    assert.match(HTML, /const CREDIT_IMAGE_MAX_BYTES = 1000000;/);
    assert.match(HTML, /createImageBitmap\(/);
  });
});

describe('helpers', () => {
  const { creditInitial, normalizeUrlInput, fitWithin, safeHttpsUrl } = lift(['creditInitial', 'normalizeUrlInput', 'fitWithin', 'safeHttpsUrl']);

  test('the picture placeholder shows the first letter or digit, in capitals, in any script', () => {
    assert.equal(creditInitial('laitei'), 'L');
    assert.equal(creditInitial('  ñandú'), 'Ñ');
    assert.equal(creditInitial('(MLP)'), 'M');
    assert.equal(creditInitial('ပညာ'), 'ပ');
    assert.equal(creditInitial('!!!'), '?');
    assert.equal(creditInitial(''), '?');
  });

  test('a link typed without a scheme gets https://, others are left for the server to judge', () => {
    assert.equal(normalizeUrlInput('developer.example.invalid'), 'https://developer.example.invalid');
    assert.equal(normalizeUrlInput('  project.example.invalid/about  '), 'https://project.example.invalid/about');
    assert.equal(normalizeUrlInput('https://facebook.com/x'), 'https://facebook.com/x');
    assert.equal(normalizeUrlInput('http://insecure.org'), 'http://insecure.org');
    assert.equal(normalizeUrlInput('javascript:alert(1)'), 'javascript:alert(1)');
    assert.equal(normalizeUrlInput('   '), '');
  });

  test('a picture is fitted inside the limit keeping its shape, and never enlarged', () => {
    assert.deepEqual(fitWithin(2000, 1000, 512), { width: 512, height: 256 });
    assert.deepEqual(fitWithin(600, 1200, 512), { width: 256, height: 512 });
    assert.deepEqual(fitWithin(100, 80, 512), { width: 100, height: 80 });
    assert.deepEqual(fitWithin(5000, 1, 512), { width: 512, height: 1 });
  });

  test('only https addresses are ever made into clickable links', () => {
    assert.equal(safeHttpsUrl('https://developer.example.invalid'), 'https://developer.example.invalid');
    assert.equal(safeHttpsUrl('http://x.org'), null);
    assert.equal(safeHttpsUrl('javascript:alert(1)'), null);
    assert.equal(safeHttpsUrl('data:text/html,<script>'), null);
    assert.equal(safeHttpsUrl('not a url'), null);
    assert.equal(safeHttpsUrl(null), null);
  });
});

describe('drawing an entry', () => {
  const { creditRowHtml } = lift(['creditInitial', 'safeHttpsUrl', 'creditRowHtml'], { escHtml });
  const item = (extra = {}) => ({ id: 7, category: 'contributor', name: 'Pu Lalhmangaiha', role: 'Mara reviewer', links: [{ label: 'Facebook', url: 'https://facebook.com/x' }], is_visible: true, image_path: null, image_version: 0, ...extra });

  test('shows the name, the role and each link, and a letter when there is no picture', () => {
    const html = creditRowHtml(item());
    assert.match(html, /Pu Lalhmangaiha/);
    assert.match(html, /Mara reviewer/);
    assert.match(html, /<a class="credit-link" href="https:\/\/facebook\.com\/x" target="_blank" rel="noopener noreferrer">Facebook<\/a>/);
    assert.match(html, /credit-avatar-fallback[^>]*>P</);
  });

  test('shows the picture (through the admin route, so hidden entries preview too) when there is one', () => {
    const html = creditRowHtml(item({ image_path: '/api/credits/images/7?v=3', image_version: 3 }));
    assert.match(html, /<img class="credit-avatar" src="\/api\/admin\/credits\/7\/image\?v=3"/);
  });

  test('marks a hidden entry', () => {
    assert.match(creditRowHtml(item({ is_visible: false })), /credit-row hidden-entry/);
    assert.match(creditRowHtml(item({ is_visible: false })), /Hidden/);
    assert.doesNotMatch(creditRowHtml(item()), /hidden-entry/);
  });

  test('has the buttons that move, edit and delete it, carrying the entry id', () => {
    const html = creditRowHtml(item());
    for (const action of ['up', 'down', 'edit', 'delete']) assert.match(html, new RegExp(`data-action="${action}" data-id="7"`), action);
  });

  test('everything typed is escaped: a name, a role and a label with markup are drawn as text', () => {
    const html = creditRowHtml(item({ name: '<img src=x onerror=alert(1)>', role: '<b>role</b>', links: [{ label: '"><script>x</script>', url: 'https://ok.org' }] }));
    assert.ok(!html.includes('<img src=x'));
    assert.ok(!html.includes('<script>'));
    assert.ok(!html.includes('<b>role'));
    assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  });

  test('a link that is not https is shown as plain text, never as a link', () => {
    const html = creditRowHtml(item({ links: [{ label: 'Evil', url: 'javascript:alert(1)' }] }));
    assert.ok(!html.includes('href="javascript'));
    assert.ok(!/<a [^>]*javascript/.test(html));
  });
});

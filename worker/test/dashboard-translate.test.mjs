// The Help translate tab of the Developer Dashboard (dashboard/public/index.html): editors review the Mara words app users proposed.
// Nothing here publishes: Accept saves a PENDING Mara entry. Server side: src/translate.mjs, test/translate.test.mjs.
//
//   node --import ./test/helpers/register.mjs --test test/dashboard-translate.test.mjs
//
// The page is one static HTML file, so these tests read it as text, lift its small functions out and run them. The words come from
// anonymous app users, so above all: everything is escaped before it is drawn.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const HTML = fs.readFileSync(path.join(ROOT, 'dashboard/public/index.html'), 'utf8').replace(/^﻿/, '').replace(/\r\n/g, '\n');
const WORKER = fs.readFileSync(path.join(ROOT, 'worker/src/worker.js'), 'utf8');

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

/** role -> permissions, read from a PERMISSIONS literal (the worker's or the page's). */
function permissions(source) {
  const block = source.match(/const PERMISSIONS = \{([\s\S]*?)\n\s*\};/)[1];
  const out = {};
  for (const [, role, list] of block.matchAll(/(\w+): \[([\s\S]*?)\]/g)) out[role] = [...list.matchAll(/'([^']+)'/g)].map((m) => m[1]);
  return out;
}

describe('the tab and who sees it', () => {
  test('a Help translate tab exists, hidden until the person may review', () => {
    assert.match(HTML, /<button class="page-tab" data-section="translate" id="tab-section-translate" style="display:none">Help translate<\/button>/);
    assert.match(HTML, /document\.getElementById\('tab-section-translate'\)\.style\.display\s*=\s*can\(state\.role, 'translate\.review'\)/);
  });

  test('the page knows exactly the server\'s translate permissions, role by role', () => {
    const server = permissions(WORKER), page = permissions(HTML);
    for (const role of ['admin', 'manager', 'editor', 'reviewer', 'translator', 'viewer']) {
      for (const perm of ['translate.review', 'translate.manage']) {
        const has = (p) => (p[role] || []).includes('*') || (p[role] || []).includes(perm);
        assert.equal(has(page), has(server), `${role} ${perm}`);
      }
    }
    assert.ok(server.editor.includes('translate.review') && !server.editor.includes('translate.manage'));
    assert.ok(!server.translator.includes('translate.review'));
  });

  test('opening the tab loads it; only translate.manage sees "Fill the queue"', () => {
    assert.match(HTML, /if \(name === 'translate'\)\s*loadTranslate\(\);/);
    assert.match(HTML, /getElementById\('translate-seed-btn'\)\.style\.display = can\(state\.role, 'translate\.manage'\)/);
  });

  test('the screen says that nothing here is published and that publishing is the Dictionary tab\'s job', () => {
    const section = HTML.match(/<div id="section-translate" class="page-section">[\s\S]*?<\/div>\n\n/)[0];
    assert.match(section, /Nothing here is published/);
    assert.match(section, /pending/);
    assert.match(section, /Dictionary tab/);
  });
});

describe('what goes to the server', () => {
  test('uses the translate endpoints: stats, queue, concept details, accept, reject, hold, seed', () => {
    for (const re of [/api\('\/api\/admin\/translate\/stats'\)/, /\/api\/admin\/translate\/queue\?state=/, /\/api\/admin\/translate\/concepts\/\$\{conceptId\}`/,
      /\/api\/admin\/translate\/proposals\/\$\{id\}\/accept/, /\/api\/admin\/translate\/proposals\/\$\{id\}\/reject/,
      /\/api\/admin\/translate\/concepts\/\$\{conceptId\}\/hold/, /api\('\/api\/admin\/translate\/seed'/]) assert.match(HTML, re);
  });

  test('rejecting asks for a reason, and sends nothing when there is none', async () => {
    const calls = [];
    const run = (answer) => lift(['rejectProposal'], {
      prompt: () => answer, api: async (...a) => { calls.push(a); return {}; }, toast: () => {}, loadTranslate: () => {},
    }).rejectProposal(7);
    for (const nothing of [null, '', '   ']) await run(nothing);
    assert.equal(calls.length, 0);
    await run('  Not a Mara word  ');
    assert.deepEqual(calls, [['/api/admin/translate/proposals/7/reject', { method: 'POST', body: JSON.stringify({ reason: 'Not a Mara word' }) }]]);
  });

  test('accepting sends the corrected word only when the editor typed one', async () => {
    const calls = [];
    const { acceptProposal } = lift(['acceptProposal'], { api: async (...a) => { calls.push(a); return {}; }, toast: () => {}, loadTranslate: () => {} });
    await acceptProposal(3);
    await acceptProposal(4, 'kâsa');
    assert.deepEqual(calls.map((c) => [c[0], c[1].body]), [['/api/admin/translate/proposals/3/accept', '{}'], ['/api/admin/translate/proposals/4/accept', '{"text":"kâsa"}']]);
  });

  test('a failed accept is shown and the list reloads (another editor may have been first)', async () => {
    const toasts = []; let reloads = 0;
    const { acceptProposal } = lift(['acceptProposal'], {
      api: async () => { throw new Error('This word was translated or reviewed meanwhile. Reload it.'); }, toast: (m, t) => toasts.push([m, t]), loadTranslate: () => { reloads++; },
    });
    await acceptProposal(1);
    assert.deepEqual(toasts, [['This word was translated or reviewed meanwhile. Reload it.', 'error']]);
    assert.equal(reloads, 1);
  });

  test('putting a word on hold and filling the queue both ask first', () => {
    assert.match(HTML.match(/\n  async function holdConcept[\s\S]*?\n  \}\n/)[0], /if \(!confirm\(/);
    const seed = HTML.match(/\n  async function seedTranslateQueue[\s\S]*?\n  \}\n/)[0];
    assert.match(seed, /if \(!confirm\(/);
    assert.match(seed, /if \(r\.done\) break;/, 'it walks the chunks until the server says done');
    assert.match(seed, /after = r\.next_after;/);
  });
});

describe('drawing a proposal', () => {
  const { translateRowHtml } = lift(['translateRowHtml'], { escHtml });
  const item = (extra = {}) => ({ id: 12, concept_id: 500, english_word: 'tomorrow', part_of_speech: 'noun', definition: 'The day after today.', text: 'pathaihna', key: 'pathaihna', support: 2, flags: [], state: 'agreed', agreed_at: '2026-11-23 10:00:00', same_network: false, ...extra });

  test('shows the English word, its sense, the Mara word, and how many phones gave it', () => {
    const html = translateRowHtml(item());
    assert.match(html, /translate-english">tomorrow</);
    assert.match(html, /The day after today\./);
    assert.match(html, /translate-mara" lang="mrh">pathaihna</);
    assert.match(html, />2 phones</);
    assert.match(translateRowHtml(item({ support: 1 })), />1 phone</);
  });

  test('an open proposal has Accept, Edit & accept, Reject and Hold, carrying its ids; a closed one shows its state instead', () => {
    const html = translateRowHtml(item());
    for (const a of ['accept', 'edit', 'reject']) assert.match(html, new RegExp(`data-action="${a}" data-id="12"`), a);
    assert.match(html, /data-action="hold" data-concept="500"/);
    assert.match(html, /data-action="details" data-concept="500"/);
    const closed = translateRowHtml(item({ state: 'accepted' }));
    assert.doesNotMatch(closed, /data-action="accept"/);
    assert.match(closed, /status-badge">accepted</);
  });

  test('flags are spelled out for the editor, including a same-network pair', () => {
    const html = translateRowHtml(item({ flags: ['same_as_english', 'list'], same_network: true }));
    assert.match(html, /Same as the English word/);
    assert.match(html, /Several words/);
    assert.match(html, /Same network/);
    assert.doesNotMatch(translateRowHtml(item()), /translate-flag/);
  });

  test('everything is escaped: markup in the Mara word, the English word, the sense, the part of speech or a flag is drawn as text', () => {
    const html = translateRowHtml(item({ text: '<img src=x onerror=alert(1)>', english_word: '<b>w</b>', definition: '"><script>x</script>', part_of_speech: '<i>', flags: ['<svg onload=1>'] }));
    for (const bad of ['<img src=x', '<b>w</b>', '<script>', '<i>', '<svg']) assert.ok(!html.includes(bad), bad);
    assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  });

  test('ids that are not numbers cannot inject attributes', () => {
    const html = translateRowHtml(item({ id: '1" onclick="x', concept_id: '2"><script>' }));
    assert.ok(!html.includes('onclick') && !html.includes('<script>'));
  });
});

describe('the counts and the details', () => {
  const { translateStatsHtml, translateDetailHtml } = lift(['translateStatsHtml', 'translateDetailHtml'], { escHtml });
  const stats = (extra = {}) => ({ enabled: true, queue: { open: 90000, agreed: 3, done: 12, hold: 4 }, proposals: {}, submissions: { answers: 250, skips: 9, installs: 31 }, backlog: 3, acceptance_rate: 0.8, ...extra });

  test('the counts editors need, and the share of reviewed words that were accepted', () => {
    const html = translateStatsHtml(stats());
    for (const t of ['>3<', 'waiting for review', '>90000<', '>12<', 'translated', '>4<', 'on hold', '>250<', '>31<', 'phones that helped', '>80%<']) assert.ok(html.includes(t), t);
    assert.match(translateStatsHtml(stats({ acceptance_rate: null })), />—</);
    assert.doesNotMatch(html, /switched off/);
  });

  test('when the feature is off, the tab says so, and that what was sent can still be reviewed', () => {
    assert.match(translateStatsHtml(stats({ enabled: false })), /switched off[\s\S]*can still be reviewed/);
  });

  test('the details list every sense with its examples and every answer, escaped', () => {
    const html = translateDetailHtml({
      english: { headword: 'tomorrow', status: 'pending', meanings: [{ part_of_speech: 'noun', definition: 'The day after today.', examples: ['See you <tomorrow>.'] }] },
      proposals: [{ text: 'pathaihna', support: 2, state: 'agreed' }, { text: '<b>x</b>', support: 1, state: 'collecting' }],
    });
    assert.match(html, /tomorrow/); assert.match(html, /\(pending\)/);
    assert.match(html, /The day after today\./); assert.match(html, /See you &lt;tomorrow&gt;\./);
    assert.match(html, /pathaihna<\/b> · 2 · agreed/);
    assert.ok(!html.includes('<b>x</b>'));
  });

  test('a word with no definition and no answers says so instead of showing an empty list', () => {
    const html = translateDetailHtml({ english: { headword: 'w', status: 'pending', meanings: [] }, proposals: [] });
    assert.match(html, /No definition yet\./); assert.match(html, /None\./);
  });
});

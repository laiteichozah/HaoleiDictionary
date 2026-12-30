// Help translate on the website (dictionary/help-translate.html + help-translate.js) and the 404 page (dictionary/404.html).
//
//   node --import ./test/helpers/register.mjs --test test/website-help-translate.test.mjs
//
// help-translate.js is a plain browser script, so it is run here as it is, against a small fake page and a scripted fake API:
// what the visitor sees for every answer the server can give, and exactly what is sent. The HTML is checked against the script
// (every element it needs exists), against the other pages (same top bar, phone navigation and footer) and against the rules of
// the site (no ads on an error page or a form, not indexed, absolute asset paths so the 404 page works at any address).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { assertNoAdIntegration } from './helpers/no-ads.mjs';
import { CONSENT_VERSION as SERVER_CONSENT_VERSION, DIGRAPHS, SINGLES } from '../src/translate-rules.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/^﻿/, '').replace(/\r\n/g, '\n');
const JS = read('dictionary/help-translate.js');
const PAGE = read('dictionary/help-translate.html');
const NOT_FOUND = read('dictionary/404.html');
const FEEDBACK = read('dictionary/feedback.html');
const CSS = read('dictionary/style.css');

// ── loading the script ──────────────────────────────────────────────────────────────

function loadScript(extra = {}) {
  const sandbox = { btoa: (s) => Buffer.from(s, 'latin1').toString('base64'), Uint8Array, Number, isFinite, JSON, Math, Object, String, Array, Error, Promise, setTimeout, ...extra };
  vm.runInNewContext(JS, sandbox, { filename: 'help-translate.js' });
  return sandbox.HelpTranslate;
}
const HT = loadScript();

// ── a small fake page and a scripted fake API ───────────────────────────────────────

const plain = (x) => JSON.parse(JSON.stringify(x));   // objects made inside the script's own realm: compared as plain data
const settle = async () => { for (let i = 0; i < 12; i++) await new Promise((r) => setImmediate(r)); };

function makeDom() {
  const els = {};
  const el = (id, attrs = {}) => ({
    id, textContent: '', value: '', className: '', disabled: new RegExp(`id="${id}"[^>]*\\bdisabled\\b`).test(PAGE), checked: false, selectionStart: 0, selectionEnd: 0, focused: 0, _l: {}, _a: attrs,
    classList: {
      s: new Set(),
      toggle(c, on) { const want = on === undefined ? !this.s.has(c) : Boolean(on); if (want) this.s.add(c); else this.s.delete(c); return want; },
      contains(c) { return this.s.has(c); },
    },
    addEventListener(type, fn) { (this._l[type] ||= []).push(fn); },
    getAttribute(k) { return this._a[k]; },
    focus() { this.focused += 1; },
    setSelectionRange(a, b) { this.selectionStart = a; this.selectionEnd = b; },
    fire(type) { for (const fn of this._l[type] || []) fn({ preventDefault() {} }); },
  });
  for (const id of new Set([...PAGE.matchAll(/id="(ht-[a-z-]+)"/g)].map((m) => m[1]))) els[id] = el(id);
  const letters = [...PAGE.matchAll(/data-letter="([^"]+)"/g)].map((m) => el(`letter-${m[1]}`, { 'data-letter': m[1] }));
  const doc = {
    getElementById: (id) => els[id] || null,
    querySelectorAll: (sel) => (sel === '[data-letter]' ? letters : []),
  };
  const screens = ['loading', 'off', 'consent', 'task', 'empty', 'error'];
  const visible = () => screens.filter((n) => !els[`ht-${n}`].classList.contains('hidden'));
  return { doc, els, letters, visible };
}

function makeStorage(initial = {}) {
  const data = { ...initial };
  return { data, getItem: (k) => (k in data ? data[k] : null), setItem: (k, v) => { data[k] = String(v); }, removeItem: (k) => { delete data[k]; } };
}

/** `handler({method, path, headers, body})` returns {status, data, retryAfter?}; every call is recorded in `calls`. */
function makeWin(handler, storage = makeStorage()) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    const u = new URL(url,'https://dic.example.invalid');
    const call = { method: init.method || 'GET', path: u.pathname.replace(/^\/web-api/,'') + u.search, headers: init.headers || {}, body: init.body ? JSON.parse(init.body) : undefined };
    calls.push(call);
    const r = await handler(call, calls);
    if (r instanceof Error) throw r;
    return { status: r.status, headers: { get: (h) => (h.toLowerCase() === 'retry-after' && r.retryAfter ? String(r.retryAfter) : null) }, json: async () => r.data };
  };
  return { win: { fetch, crypto: webcrypto, localStorage: storage }, calls, storage };
}

const TASKS = [
  { task: 't1', headword: 'castle', part_of_speech: 'noun', definition: 'a large fortified building', example: 'The king lived in a castle.' },
  { task: 't2', headword: 'river', part_of_speech: null, definition: null, example: null },
];
const ok = (data) => ({ status: 200, data });
const ENABLED = { help_translate: true, turnstile_site_key: 'x' };

/** The normal server: enabled, two words, every answer received. */
function normalServer(over = {}) {
  return (call) => {
    if (call.path === '/api/public-config') return ok(over.config || ENABLED);
    if (call.path.startsWith('/api/app/translate/tasks')) return over.tasks ? over.tasks(call) : ok({ tasks: TASKS.map((t) => ({ ...t })) });
    if (call.path === '/api/app/translate/answers') return over.answers ? over.answers(call) : { status: 202, data: { status: 'received' } };
    return { status: 404, data: { error: 'Not found' } };
  };
}

async function open(handler, storage) {
  const dom = makeDom();
  const world = makeWin(handler, storage);
  const lib = loadScript();
  lib.start(dom.doc, world.win);
  await settle();
  return { ...dom, ...world, lib };
}
const withConsent = () => makeStorage({ mara_help_translate_consent: 'v1' });

// ── the pieces that need no page ────────────────────────────────────────────────────

describe('the install code (one random code per browser, like the app\'s install token)', () => {
  test('is 32 URL-safe characters from the secure random source, and different every time', () => {
    const a = HT.newInstallId(webcrypto), b = HT.newInstallId(webcrypto);
    assert.match(a, /^[A-Za-z0-9_-]{32}$/);
    assert.ok(HT.INSTALL_ID.test(a) && a !== b);
  });

  test('refuses to make one without a secure random source (never Math.random)', () => {
    assert.throws(() => HT.newInstallId(undefined), /secure random/);
    assert.throws(() => HT.newInstallId({}), /secure random/);
    assert.doesNotMatch(JS, /Math\.random\(/);
  });

  test('is made once and kept; a damaged stored value is replaced', () => {
    const store = HT.makeStore(makeStorage());
    const first = HT.getInstallId(store, webcrypto);
    assert.equal(HT.getInstallId(store, webcrypto), first);
    store.set(HT.KEYS.install, 'short');
    const second = HT.getInstallId(store, webcrypto);
    assert.notEqual(second, 'short');
    assert.match(second, HT.INSTALL_ID);
  });

  test('works when storage is blocked: the code lasts for the visit and nothing throws', () => {
    const blocked = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); }, removeItem() { throw new Error('denied'); } };
    const store = HT.makeStore(blocked);
    const id = HT.getInstallId(store, webcrypto);
    assert.equal(HT.getInstallId(store, webcrypto), id);
    store.remove(HT.KEYS.install);
    assert.equal(store.get(HT.KEYS.install), null);
    assert.equal(HT.makeStore(null).get('x'), null);
  });
});

describe('what the page does about each answer of the API (by code, never by wording)', () => {
  const cases = [
    [503, { code: 'feature_disabled' }, 'off'], [503, { code: 'migration_required' }, 'off'], [503, { code: 'not_configured' }, 'off'],
    [429, { code: 'rate_limited' }, 'rate'], [429, {}, 'rate'],
    [404, { code: 'unknown_task' }, 'stale'], [409, { code: 'already_answered' }, 'answered'],
    [400, { code: 'validation_failed', fields: { consent_version: 'is required' } }, 'consent'],
    [400, { code: 'validation_failed', fields: { text: 'x' }, details: { invalid_characters: ['j'] } }, 'text'],
    [400, { code: 'invalid_json' }, 'other'], [500, {}, 'other'], [404, { error: 'Not found' }, 'other'], [503, {}, 'other'],
  ];
  for (const [status, data, expected] of cases) test(`${status} ${JSON.stringify(data)} → ${expected}`, () => assert.equal(HT.classify(status, data), expected));

  test('a refused word is explained in the server\'s words (it names the letters), with a plain fallback', () => {
    assert.equal(HT.textProblem({ fields: { text: 'These characters are not used in Mara spelling: "j"' } }), 'These characters are not used in Mara spelling: "j"');
    assert.match(HT.textProblem({}), /Mara word/);
    assert.match(HT.textProblem(null), /Mara word/);
  });

  test('an empty list is a backlog only when the server says so', () => {
    assert.equal(HT.emptyReason('review_backlog'), 'backlog');
    assert.equal(HT.emptyReason('none_left'), 'none');
    assert.equal(HT.emptyReason(undefined), 'none');
  });
});

describe('inserting â and ô at the cursor', () => {
  test('at the cursor, over a selection, at the end and with no cursor information', () => {
    const put = (...args) => plain(HT.insertAtCursor(...args));
    assert.deepEqual(put('kasa', 2, 2, 'â'), { value: 'kaâsa', caret: 3 });
    assert.deepEqual(put('kasa', 1, 3, 'ô'), { value: 'kôa', caret: 2 });
    assert.deepEqual(put('kas', 3, 3, 'â'), { value: 'kasâ', caret: 4 });
    assert.deepEqual(put('kas', undefined, undefined, 'â'), { value: 'kasâ', caret: 4 });
    assert.deepEqual(put('', 0, 0, 'ô'), { value: 'ô', caret: 1 });
    assert.deepEqual(put('ab', 9, 1, 'â'), { value: 'abâ', caret: 3 });
  });
});

describe('the request the page sends', () => {
  test('GET carries only the install code; POST adds the JSON type; nothing else identifies the visitor', async () => {
    const seen = [];
    const fetchFn = async (url, init) => { seen.push({ url, init }); return { status: 200, headers: { get: () => '30' }, json: async () => ({ ok: true }) }; };
    const get = await HT.call(fetchFn, 'GET', '/api/app/translate/tasks?count=5', 'ID'.repeat(11));
    await HT.call(fetchFn, 'POST', '/api/app/translate/answers', 'ID'.repeat(11), { task: 'a', action: 'skip' });
    await HT.call(fetchFn, 'GET', '/api/public-config', null);
    assert.equal(seen[0].url, '/web-api/api/app/translate/tasks?count=5');
    assert.deepEqual(plain(seen[0].init.headers), { 'X-Install-Id': 'ID'.repeat(11) });
    assert.equal(seen[0].init.cache, 'no-store');
    assert.equal(seen[1].init.headers['Content-Type'], 'application/json');
    assert.equal(seen[1].init.body, '{"task":"a","action":"skip"}');
    assert.deepEqual(plain(seen[2].init.headers), {}, 'public-config is asked for without the code');
    assert.equal(get.retryAfter, 30);
  });

  test('a body that is not JSON does not break it, and a network failure rejects', async () => {
    const r = await HT.call(async () => ({ status: 502, headers: { get: () => null }, json: async () => { throw new Error('html'); } }), 'GET', '/x', null);
    assert.deepEqual(plain(r), { status: 502, data: {}, retryAfter: null });
    await assert.rejects(HT.call(async () => { throw new TypeError('Failed to fetch'); }, 'GET', '/x', null));
  });
});

// ── the whole page against a scripted server ────────────────────────────────────────

describe('the visitor\'s path through the page', () => {
  test('switched off: says so, and asks for nothing else', async () => {
    const p = await open(normalServer({ config: { help_translate: false } }));
    assert.deepEqual(p.visible(), ['off']);
    assert.deepEqual(p.calls.map((c) => c.path), ['/api/public-config']);
    assert.equal(p.calls[0].headers['X-Install-Id'], undefined);
  });

  test('switched on, first visit: the agreement comes first; Start needs the tick; then the first word', async () => {
    const p = await open(normalServer());
    assert.deepEqual(p.visible(), ['consent']);
    assert.equal(p.els['ht-begin'].disabled, true);
    assert.equal(p.calls.length, 1, 'no words are asked for before the agreement');
    assert.ok(!p.els['ht-root'].classList.contains('ht-working'), 'the introduction is shown until a word is');
    p.els['ht-begin'].fire('click');
    await settle();
    assert.deepEqual(p.visible(), ['consent'], 'clicking Start without the tick does nothing');
    p.els['ht-agree'].checked = true; p.els['ht-agree'].fire('change');
    assert.equal(p.els['ht-begin'].disabled, false);
    p.els['ht-begin'].fire('click');
    await settle();
    assert.equal(p.storage.data.mara_help_translate_consent, 'v1');
    assert.deepEqual(p.visible(), ['task']);
    assert.ok(p.els['ht-root'].classList.contains('ht-working'), 'with a word on screen the introduction gives way to it');
    const tasks = p.calls.find((c) => c.path.startsWith('/api/app/translate/tasks'));
    assert.equal(tasks.path, '/api/app/translate/tasks?count=5');
    assert.match(tasks.headers['X-Install-Id'], HT.INSTALL_ID);
    assert.equal(p.els['ht-headword'].textContent, 'castle');
    assert.equal(p.els['ht-pos'].textContent, 'noun');
    assert.equal(p.els['ht-def'].textContent, 'a large fortified building');
    assert.equal(p.els['ht-example'].textContent, '“The king lived in a castle.”');
    assert.equal(p.els['ht-count'].textContent, '0 words sent in this visit');
  });

  test('a returning visitor who agreed goes straight to the words; missing details are hidden', async () => {
    const p = await open(normalServer({ tasks: () => ok({ tasks: [TASKS[1]] }) }), withConsent());
    assert.deepEqual(p.visible(), ['task']);
    assert.equal(p.els['ht-headword'].textContent, 'river');
    for (const id of ['ht-pos', 'ht-def', 'ht-example']) assert.ok(p.els[id].classList.contains('hidden'), id);
  });

  test('sending a word: exactly the answer the API expects, then the next word, a thank you and the count', async () => {
    const p = await open(normalServer(), withConsent());
    p.els['ht-input'].value = '  kâsa  ';
    p.els['ht-form'].fire('submit');
    await settle();
    const post = p.calls.find((c) => c.path === '/api/app/translate/answers');
    assert.deepEqual(post.body, { task: 't1', action: 'answer', text: 'kâsa', consent_version: SERVER_CONSENT_VERSION });
    assert.match(post.headers['X-Install-Id'], HT.INSTALL_ID);
    assert.equal(p.els['ht-headword'].textContent, 'river');
    assert.equal(p.els['ht-input'].value, '');
    assert.equal(p.els['ht-count'].textContent, '1 word sent in this visit');
    assert.match(p.els['ht-message'].textContent, /Thank you/);
    assert.equal(p.els['ht-message'].className, 'suggest-success');
    assert.equal(p.els['ht-send'].disabled, false);
  });

  test('"I don\'t know" sends a skip with no word and no agreement, and does not count as a word sent', async () => {
    const p = await open(normalServer(), withConsent());
    p.els['ht-input'].value = 'ignored';
    p.els['ht-skip'].fire('click');
    await settle();
    const post = p.calls.find((c) => c.path === '/api/app/translate/answers');
    assert.deepEqual(post.body, { task: 't1', action: 'skip' });
    assert.equal(p.els['ht-headword'].textContent, 'river');
    assert.equal(p.els['ht-count'].textContent, '0 words sent in this visit');
  });

  test('an empty answer is not sent; the visitor is told what to do', async () => {
    const p = await open(normalServer(), withConsent());
    p.els['ht-input'].value = '   ';
    p.els['ht-form'].fire('submit');
    await settle();
    assert.equal(p.calls.filter((c) => c.path === '/api/app/translate/answers').length, 0);
    assert.match(p.els['ht-message'].textContent, /Type the Mara word/);
    assert.equal(p.els['ht-message'].className, 'suggest-error');
  });

  test('a word with a letter Mara does not have: the server\'s message is shown, the word stays, the visitor can fix it', async () => {
    const msg = 'These characters are not used in Mara spelling: "j"';
    const p = await open(normalServer({ answers: () => ({ status: 400, data: { error: 'Validation failed', code: 'validation_failed', fields: { text: msg }, details: { invalid_characters: ['j'] } } }) }), withConsent());
    p.els['ht-input'].value = 'jesus';
    p.els['ht-form'].fire('submit');
    await settle();
    assert.equal(p.els['ht-message'].textContent, msg);
    assert.equal(p.els['ht-headword'].textContent, 'castle', 'still the same word');
    assert.equal(p.els['ht-input'].value, 'jesus', 'what was typed is kept');
    assert.equal(p.els['ht-send'].disabled, false);
    assert.equal(p.els['ht-skip'].disabled, false);
  });

  test('the server wants the agreement again (its text changed): back to the agreement, the old one forgotten', async () => {
    const p = await open(normalServer({ answers: () => ({ status: 400, data: { code: 'validation_failed', fields: { consent_version: 'must be "v2"' } } }) }), withConsent());
    p.els['ht-input'].value = 'kâsa';
    p.els['ht-form'].fire('submit');
    await settle();
    assert.deepEqual(p.visible(), ['consent']);
    assert.equal(p.storage.data.mara_help_translate_consent, undefined);
  });

  test('a word that is no longer available: new words are fetched; one already answered is skipped quietly', async () => {
    let n = 0;
    const p = await open(normalServer({ answers: () => (++n === 1 ? { status: 404, data: { code: 'unknown_task' } } : { status: 409, data: { code: 'already_answered' } }) }), withConsent());
    p.els['ht-input'].value = 'a';
    p.els['ht-form'].fire('submit');
    await settle();
    assert.equal(p.calls.filter((c) => c.path.startsWith('/api/app/translate/tasks')).length, 2, 'asked for new words');
    assert.deepEqual(p.visible(), ['task']);
    p.els['ht-input'].value = 'b';
    p.els['ht-form'].fire('submit');
    await settle();
    assert.equal(p.els['ht-headword'].textContent, 'river', 'moved on without an error');
    assert.ok(!/could not be sent/.test(p.els['ht-message'].textContent));
  });

  test('too many words from this device or network: a friendly message, the word stays', async () => {
    const p = await open(normalServer({ answers: () => ({ status: 429, data: { code: 'rate_limited' }, retryAfter: 3600 }) }), withConsent());
    p.els['ht-input'].value = 'kâsa';
    p.els['ht-form'].fire('submit');
    await settle();
    assert.match(p.els['ht-message'].textContent, /come back a little later/);
    assert.equal(p.els['ht-headword'].textContent, 'castle');
  });

  test('switched off while the visitor was typing: the "not open" screen', async () => {
    const p = await open(normalServer({ answers: () => ({ status: 503, data: { code: 'feature_disabled' } }) }), withConsent());
    p.els['ht-input'].value = 'kâsa';
    p.els['ht-form'].fire('submit');
    await settle();
    assert.deepEqual(p.visible(), ['off']);
  });

  test('a lost connection while sending: the word is kept and the buttons work again', async () => {
    let first = true;
    const p = await open((call) => (call.path === '/api/app/translate/answers' && first ? ((first = false), new TypeError('Failed to fetch')) : normalServer()(call)), withConsent());
    p.els['ht-input'].value = 'kâsa';
    p.els['ht-form'].fire('submit');
    await settle();
    assert.match(p.els['ht-message'].textContent, /Check your connection/);
    assert.equal(p.els['ht-input'].value, 'kâsa');
    assert.equal(p.els['ht-send'].disabled, false);
  });

  test('when the five words are used up, five more are asked for; a double press sends one request', async () => {
    const batches = [[TASKS[0]], [{ ...TASKS[1], task: 't9' }]];
    const p = await open(normalServer({ tasks: () => ok({ tasks: batches.shift() || [] }) }), withConsent());
    p.els['ht-input'].value = 'kâsa';
    p.els['ht-form'].fire('submit'); p.els['ht-form'].fire('submit'); p.els['ht-skip'].fire('click');
    await settle();
    assert.equal(p.calls.filter((c) => c.path === '/api/app/translate/answers').length, 1, 'one request while the first is in flight');
    assert.equal(p.els['ht-headword'].textContent, 'river');
    assert.equal(p.calls.filter((c) => c.path.startsWith('/api/app/translate/tasks')).length, 2);
  });

  test('nothing left to translate for this visitor, or the reviewers are behind: each says so', async () => {
    const none = await open(normalServer({ tasks: () => ok({ tasks: [], reason: 'none_left' }) }), withConsent());
    assert.deepEqual(none.visible(), ['empty']);
    assert.match(none.els['ht-empty-text'].textContent, /no more words/);
    const behind = await open(normalServer({ tasks: () => ok({ tasks: [], reason: 'review_backlog' }) }), withConsent());
    assert.match(behind.els['ht-empty-text'].textContent, /reviewers are catching up/);
  });

  test('cannot reach the server: an error screen with Try again, which asks again', async () => {
    let up = false;
    const p = await open((call) => (up ? normalServer()(call) : new TypeError('Failed to fetch')), withConsent());
    assert.deepEqual(p.visible(), ['error']);
    assert.match(p.els['ht-error-text'].textContent, /could not be reached/);
    up = true;
    p.els['ht-retry'].fire('click');
    await settle();
    assert.deepEqual(p.visible(), ['task']);
  });

  test('Forget this browser: the code and the agreement are removed and the agreement is asked for again', async () => {
    const p = await open(normalServer(), withConsent());
    const firstId = p.storage.data.mara_help_translate_install;
    assert.match(firstId, HT.INSTALL_ID);
    p.els['ht-forget'].fire('click');
    await settle();
    assert.deepEqual(p.visible(), ['consent']);
    assert.equal(p.storage.data.mara_help_translate_consent, undefined);
    assert.notEqual(p.storage.data.mara_help_translate_install, firstId, 'a new code, not the old one');
  });

  test('the letter buttons put â and ô where the cursor is', async () => {
    const p = await open(normalServer(), withConsent());
    p.els['ht-input'].value = 'kasa'; p.els['ht-input'].selectionStart = 1; p.els['ht-input'].selectionEnd = 1;
    p.letters.find((b) => b.getAttribute('data-letter') === 'â').fire('click');
    assert.equal(p.els['ht-input'].value, 'kâasa');
    assert.equal(p.els['ht-input'].selectionStart, 2);
    assert.equal(p.letters.length, 2);
  });

  test('a word from the server is shown as text, never as markup', async () => {
    const evil = '<img src=x onerror=alert(1)>';
    const p = await open(normalServer({ tasks: () => ok({ tasks: [{ task: 'z', headword: evil, part_of_speech: evil, definition: evil, example: evil }] }) }), withConsent());
    assert.equal(p.els['ht-headword'].textContent, evil);
    assert.doesNotMatch(JS, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function/);
  });
});

// ── the pages ───────────────────────────────────────────────────────────────────────

const markup = (html) => html.replace(/<script\b[\s\S]*?<\/script>/gi, '').replace(/<style\b[\s\S]*?<\/style>/gi, '');
const norm = (s) => s.replace(/\s+/g, ' ').replace(/> </g, '><').replace(/ aria-current="page"/g, '').replace(/ (is-)?active/g, '').trim();
const part = (html, open, close) => { const a = html.indexOf(open); const b = html.indexOf(close, a); assert.ok(a >= 0 && b > a, `${open} missing`); return html.slice(a, b + close.length); };

describe('help-translate.html goes with help-translate.js', () => {
  test('every element the script looks for is in the page', () => {
    const wanted = new Set([...JS.matchAll(/\$\('(ht-[a-z-]+)'\)/g)].map((m) => m[1]));
    for (const n of JS.match(/\['loading'[^\]]*\]/)[0].match(/'([a-z]+)'/g)) wanted.add(`ht-${n.replace(/'/g, '')}`);
    assert.ok(wanted.size >= 18, `found ${wanted.size} ids in the script`);
    for (const id of wanted) assert.ok(PAGE.includes(`id="${id}"`), `help-translate.html has no id="${id}"`);
    assert.ok(PAGE.includes('data-letter="â"') && PAGE.includes('data-letter="ô"'));
  });

  test('the page shows the loading screen first and every other screen is hidden until the script chooses', () => {
    assert.match(PAGE, /<section[^>]*id="ht-loading"/);
    assert.doesNotMatch(PAGE, /<section[^>]*id="ht-loading"[^>]*class="[^"]*hidden/);
    for (const n of ['off', 'consent', 'task', 'empty', 'error']) assert.match(PAGE, new RegExp(`<section class="[^"]*\\bhidden\\b[^"]*" id="ht-${n}"`), n);
  });

  test('the agreement version in the page script is the one the server asks for', () => {
    assert.equal(HT.CONSENT_VERSION, SERVER_CONSENT_VERSION);
  });

  test('the script talks to the production API and to nothing else', () => {
    assert.equal(HT.API_BASE, '/web-api');
    const urls = [...JS.matchAll(/https?:\/\/[^'"\s)]+/g)].map((m) => m[0]).filter((u) => !u.includes('github.com'));
    assert.deepEqual([...new Set(urls)], []);
    assert.doesNotMatch(JS, /workers\.dev/i);
  });

  test('the Mara input is marked as Mara, takes up to 120 characters and is not auto-corrected', () => {
    const input = /<input id="ht-input"[^>]*>/.exec(PAGE)[0];
    for (const a of ['lang="mrh"', 'maxlength="120"', 'autocapitalize="none"', 'autocorrect="off"', 'spellcheck="false"']) assert.ok(input.includes(a), a);
  });

  test('the letters listed on the page are exactly the ones the server accepts (no âw; aw, ch, ng are letters), in the Mara order', () => {
    const help = /Mara letters: ([^.]+)\./.exec(PAGE)[1].trim().replace(/\s+/g, ' ');
    assert.equal(help, 'a, â, aw, y, b, ch, d, e, f, h, i, k, l, m, n, ng, o, ô, p, r, s, t, u, v, z');
    const listed = help.split(', ');
    assert.equal(new Set(listed).size, listed.length, 'no letter is listed twice');
    assert.deepEqual([...listed].sort(), [...DIGRAPHS, ...SINGLES].sort(), 'the page lists exactly the server\'s alphabet');
    assert.doesNotMatch(markup(PAGE), /âw/);
  });

  test('the agreement says what the Terms say (section 4) and links to them, and the page says what is kept', () => {
    const text = /id="ht-consent-text">([\s\S]*?)<\/div>/.exec(PAGE)[1].replace(/\s+/g, ' ');
    assert.match(text, /non-exclusive, royalty-free licence to use, edit, and publish what I send as part of the dictionary/);
    assert.match(text, /href="\/terms\.html"/);
    assert.match(text, /without payment/);
    assert.match(PAGE, /one-way fingerprint/);
    assert.match(PAGE, /href="\/privacy\.html"/);
    assert.match(read('dictionary/terms.html').replace(/\s+/g, ' '), /non-exclusive, royalty-free licence to use, edit, and publish that contribution as part of the dictionary/);
  });
});

for (const [name, html] of [['help-translate.html', PAGE], ['404.html', NOT_FOUND]]) {
  describe(`${name} follows the rules of the site`, () => {
    test('is not indexed, and carries no ads (an error page and a form have no publisher content)', () => {
      assert.match(html, /<meta name="robots" content="noindex">/);
      assertNoAdIntegration(html,name);
    });

    test('uses absolute paths for its files, so it looks the same at any address', () => {
      const refs = [...html.matchAll(/(?:href|src)="([^"#][^"]*)"/g)].map((m) => m[1]).filter((u) => !/^(https?:|mailto:|data:)/.test(u));
      assert.ok(refs.length > 10);
      for (const r of refs) assert.ok(r.startsWith('/'), `${name}: "${r}" is relative`);
      assert.match(html, /<link rel="stylesheet" href="\/style\.css">/);
      assert.equal((html.match(/<script src="\/chrome\.js"><\/script>/g) || []).length, 1);
    });

    test('has the same top bar, phone navigation and footer as the other pages, and no page marked as current', () => {
      for (const [label, open, close] of [['top bar', '<nav class="topnav"', '</nav>'], ['phone navigation', '<nav class="bottomnav"', '</nav>'], ['footer', '<footer', '</footer>']]) {
        assert.equal(norm(part(html, open, close)), norm(part(FEEDBACK, open, close)), `${name}: ${label}`);
      }
      assert.doesNotMatch(markup(html), /aria-current="page"/);
    });

    test('has its own title and description, one h1, and no stray characters', () => {
      assert.equal((html.match(/<h1\b/g) || []).length, 1);
      assert.match(html, /<title>[^<]+ — Haolei<\/title>/);
      assert.notEqual(/<title>([^<]+)<\/title>/.exec(html)[1], /<title>([^<]+)<\/title>/.exec(FEEDBACK)[1]);
      assert.ok(!/\\/.test(markup(html)), 'backslash');
      assert.ok(!/\bundefined\b|\[object Object\]|\{\{|&amp;amp;/i.test(markup(html)), 'placeholder text');
    });
  });
}

describe('help-translate.html', () => {
  test('is loaded by its own script, then by the shared chrome', () => {
    const tags = [...PAGE.matchAll(/<script src="([^"]+)"><\/script>/g)].map((m) => m[1]);
    assert.deepEqual(tags, ['/help-translate.js', '/chrome.js']);
  });
});

describe('404.html', () => {
  test('tells the visitor what to do: search, browse both lists, or report the broken link', () => {
    for (const href of ['/', '/browse/en', '/browse/mrh', '/feedback.html']) assert.ok(NOT_FOUND.includes(`href="${href}"`), href);
    assert.match(markup(NOT_FOUND), /<h1 class="about-heading">This page is not here<\/h1>/);
  });

  test('is a plain 404 page; maintenance routes intentionally supersede it until reopening', () => {
    assert.deepEqual([...NOT_FOUND.matchAll(/<script src="([^"]+)"/g)].map((m) => m[1]), ['/chrome.js']);
    const routes = path.join(ROOT, 'dictionary/_routes.json');
    assert.match(fs.readFileSync(path.join(ROOT,'functions/_middleware.js'),'utf8'), /isBlockedMetaCrawler/);
    const normalRoutes=JSON.parse(fs.readFileSync(routes,'utf8')).include;
    assert.deepEqual(normalRoutes.slice(0,6), ['/web-api/*','/word/*','/browse/*','/sitemap.xml','/sitemap/*','/sitemap-pages.xml']);
    assert.ok(normalRoutes.includes('/') && normalRoutes.includes('/about.html') && !normalRoutes.includes('/*'));
  });

  test('no redirect rule turns an unknown address into the home page (that would hide the 404)', () => {
    for (const l of read('dictionary/_redirects').split('\n').map((x) => x.trim()).filter((x) => x && !x.startsWith('#'))) {
      const [from, to, code] = l.split(/\s+/);
      assert.ok(!/\*/.test(from) || code !== '200', `"${l}" would answer unknown addresses with 200`);
      assert.notEqual(to, '/index.html');
    }
  });
});

describe('Help translate can be found from every page', () => {
  const ALL = ['index', 'about', 'feedback', 'privacy', 'terms', 'app-privacy', 'links-disclaimer', 'help-translate', '404'];
  const page = (n) => read(`dictionary/${n}.html`);

  test('every page has it in the top bar (before Feedback), in the footer list and as a footer button', () => {
    for (const n of ALL) {
      const html = page(n);
      const bar = part(html, '<nav class="topnav"', '</nav>');
      assert.equal((bar.match(/href="\/help-translate" class="topnav-link[^"]*">Help translate</g) || []).length, 1, `${n}: top bar`);
      assert.ok(bar.indexOf('href="/help-translate"') < bar.indexOf('href="/feedback.html"'), `${n}: before Feedback`);
      const foot = part(html, '<footer', '</footer>');
      assert.equal((foot.match(/<li><a href="\/help-translate">Help translate<\/a><\/li>/g) || []).length, 1, `${n}: footer list`);
      assert.equal((foot.match(/<a href="\/help-translate" class="footer-feedback-btn">/g) || []).length, 1, `${n}: footer button`);
    }
  });

  test('the home page also offers it, next to the A–Z lists', () => {
    assert.ok(page('index').includes('<p class="browse-all-link">Know Mara? <a href="/help-translate">Help translate English words</a></p>'));
  });

  test('only its own page marks it as the current page in the top bar', () => {
    for (const n of ALL) {
      const active = /<a href="\/help-translate" class="topnav-link active">/.test(page(n));
      assert.equal(active, n === 'help-translate', n);
    }
  });

  test('the phone navigation keeps its five items (the pill has no room for a sixth); the footer button and the home page are the way in on a phone', () => {
    for (const n of ALL) {
      const bar = part(page(n), '<nav class="bottomnav"', '</nav>');
      assert.equal((bar.match(/class="bottomnav-link/g) || []).length, 5, n);
      assert.ok(!bar.includes('/help-translate'), n);
    }
  });
});

describe('the stylesheet has what the two pages use', () => {
  test('every class the pages introduce is styled', () => {
    for (const cls of ['ht-panel', 'ht-working', 'ht-kicker', 'ht-headword', 'ht-pos', 'ht-def', 'ht-example', 'ht-small', 'ht-list', 'ht-consent', 'ht-check', 'ht-letters', 'ht-letter', 'ht-link', 'ht-forget', 'notfound-code', 'notfound-note']) {
      assert.match(CSS, new RegExp(`\\.${cls}\\b`), `.${cls}`);
    }
  });

  test('the letter buttons and the checkbox are comfortable to tap (at least 44px)', () => {
    assert.match(CSS, /\.ht-letter\s*\{[^}]*min-height:\s*(4[4-9]|[5-9]\d)px/);
    assert.match(CSS, /\.ht-letter\s*\{[^}]*min-width:\s*(4[4-9]|[5-9]\d)px/);
    assert.match(CSS, /\.ht-check\s*\{[^}]*min-height:\s*(4[4-9]|[5-9]\d)px/);
  });
});

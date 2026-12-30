import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { dailyQuotaResponse, isDailyD1QuotaError } from '../src/database-availability.mjs';
import { call, makeEnv } from './helpers/app.mjs';
import worker from '../src/worker.js';
import { onRequestGet as wordPage } from '../../functions/word/[lang]/[term].js';
import { renderIndex as browsePage } from '../../functions/_lib/browse.js';
import { onRequest as gateway } from '../../functions/web-api/[[path]].js';
import '../../dictionary/service-status.js';

const docError = (operation = 'read') => new Error(`D1_ERROR: Your account has exceeded D1's free tier daily row ${operation} limit. Upgrade to a paid plan or wait until tomorrow (midnight UTC) to continue.`);
const fixed = Date.parse('2026-12-29T10:30:00Z');
const resetAt = '2026-12-30T00:00:00.000Z';
const origin = 'https://dic.example.invalid';
const service = globalThis.HaoleiServiceStatus;
const index = fs.readFileSync(new URL('../../dictionary/index.html', import.meta.url), 'utf8');

test('documented read and write errors, wrapped causes, and UTC midnight reset are exact', async () => {
  for (const value of [docError(), docError('write'), new Error('D1_ERROR', { cause: docError() })]) {
    const res = dailyQuotaResponse(value, { 'X-Test': 'retained' }, fixed);
    assert.equal(res.status, 503);
    assert.equal(res.headers.get('Cache-Control'), 'no-store');
    assert.equal(res.headers.get('Retry-After'), '48600');
    assert.equal(res.headers.get('X-Test'), 'retained');
    assert.deepEqual(await res.json(), {
      error:'The dictionary has reached its daily database usage limit.',
      code:'d1_daily_quota_exceeded', reset_at:resetAt,
    });
  }
  assert.equal((await dailyQuotaResponse(docError(), {}, Date.parse(resetAt)).json()).reset_at, '2026-12-31T00:00:00.000Z');
});

test('other database/rate/schema errors never claim that the account daily quota is exhausted', () => {
  const cyclic = new Error('busy'); cyclic.cause = cyclic;
  for (const value of [new Error('D1 quota exceeded'), new Error('D1_ERROR: overloaded'), new Error('no such table: entries_fts'), null, cyclic]) {
    assert.equal(isDailyD1QuotaError(value), false);
    assert.equal(dailyQuotaResponse(value), null);
  }
});

test('real Worker endpoints classify verified quota; one DB attempt each, no retry storm', async () => {
  for (const path of ['/api/search?q=water&lang=en','/api/word?q=water&lang=en','/api/browse?letter=w&lang=en','/api/suggest?q=wa&lang=en','/api/nearest?q=water&lang=en','/api/sitemap-words?lang=en','/api/stats','/api/health?deep=1','/api/word-of-the-day']) {
    let attempts = 0;
    const db = { prepare() { attempts++; throw new Error('D1_ERROR', { cause: docError() }); } };
    const response = await call(makeEnv(db), path);
    assert.equal(response.status, 503, path);
    assert.equal(response.json.code, 'd1_daily_quota_exceeded', path);
    assert.match(response.json.reset_at, /T00:00:00\.000Z$/);
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    assert.equal(attempts, 1, path);
  }
});

test('generic search outage keeps failure status without a false quota code', async () => {
  let attempts = 0;
  const db = { prepare(){ attempts++; throw new Error('D1_ERROR: overloaded'); } };
  const response = await call(makeEnv(db), '/api/search?q=water&lang=en');
  assert.equal(response.status, 500);
  assert.equal(response.json.code, undefined);
  assert.equal(attempts, 1);
});

const quotaResponse = () => dailyQuotaResponse(docError(), {}, fixed);
const context = (url, api) => ({ request: new Request(origin + url), env: {
  API: { fetch: api }, ASSETS: { fetch: async () => new Response(index) },
} });

test('same-origin Pages gateway passes through the verified quota response untouched', async () => {
  const ctx = context('/web-api/api/search?q=water&lang=en', async () => quotaResponse());
  const res = await gateway(ctx);
  assert.equal(res.status, 503);
  assert.equal(res.headers.get('Cache-Control'), 'no-store');
  assert.equal((await res.json()).reset_at, resetAt);
});

test('direct word URL returns actual 503 HTML, noindex/no-store, and boot context with next reset, no second D1 request', async () => {
  let queries = 0;
  const ctx = context('/word/en/water', async () => { queries++; return quotaResponse(); });
  const res = await wordPage({ ...ctx, params: { lang: 'en', term: 'water' } });
  assert.equal(res.status, 503);
  assert.equal(res.headers.get('Cache-Control'), 'no-store');
  assert.equal(res.headers.get('X-Robots-Tag'), 'noindex');
  const html = await res.text();
  assert.match(html, /Daily limit reached/);
  assert.match(html, /06:30/);
  assert.match(html, /05:30/);
  assert.match(html, /id="initial-service-issue"/);
  assert.match(html, /https:\/\/example\.invalid\/donate/);
  assert.doesNotMatch(html, /No results for/);
  assert.equal(queries, 1);
});

test('direct browse URL has matching full HTML error page; generic outage is not marked quota', async () => {
  let calls = 0;
  const res = await browsePage('en', context('/browse/en', async () => { calls++; return quotaResponse(); }));
  assert.equal(res.status, 503);
  assert.match(await res.text(), /Daily limit reached/);
  assert.equal(calls, 1);
  const generic = await browsePage('en', context('/browse/en', async () => new Response('upstream error', {status:503})));
  const page = await generic.text();
  assert.equal(generic.status, 503);
  assert.match(page, /Dictionary temporarily unavailable/);
  assert.doesNotMatch(page, /Daily limit reached|Next quota reset|Help keep Haolei available 24\/7/);
});

test('presentation uses real time zones with no recovery promise; no raw errors or injection', async () => {
  const quota = await service.fromResponse(quotaResponse());
  const html = service.render(quota, { now: fixed });
  assert.match(html, /13:30:00/);
  assert.match(html, /00:00 UTC daily/);
  assert.match(html, /not a guarantee of service recovery/);
  assert.match(html, /06:30/);
  assert.match(html, /05:30/);
  assert.match(html, /optional contribution/);
  assert.equal(service.remaining(resetAt, Date.parse(resetAt)), '00:00:00');
  const bad = await service.fromResponse(new Response(JSON.stringify({code:'d1_daily_quota_exceeded',reset_at:'<script>'}), {status:503}));
  assert.equal(bad.kind, 'unavailable');
  assert.doesNotMatch(service.render(bad), /<script>|Next quota reset/);
});

function frontend(fetch, saved = null, online = true) {
  const context = vm.createContext({
    console, fetch, AbortController, AbortSignal, Response, Intl, setInterval, clearInterval,
    navigator: { onLine: online }, window: {},
    document: { readyState:'loading', addEventListener(){}, getElementById(){ return null; }, querySelectorAll(){ return []; } },
  });
  vm.runInContext(fs.readFileSync(new URL('../../dictionary/service-status.js', import.meta.url), 'utf8'), context);
  vm.runInContext(fs.readFileSync(new URL('../../dictionary/script.js', import.meta.url), 'utf8'), context);
  context.saved = saved;
  vm.runInContext('Cache.get = async () => saved; Cache.put = async () => {};', context);
  return source => vm.runInContext(source, context);
}

test('browser API preserves positive cached results during quota outage and does not fabricate an empty result', async () => {
  const cached = { data: [{ english_word:'water', mara_word:'ti' }] };
  const run = frontend(async () => dailyQuotaResponse(docError()), cached);
  const result = await run("API.search('water','en')");
  assert.equal(result.fromCache, true);
  assert.equal(result.results[0].mara_word, 'ti');
  const empty = frontend(async () => dailyQuotaResponse(docError()), { data: [] });
  assert.equal((await empty("API.search('water','en')")).error.kind, 'quota');
});

test('known quota suppresses keystroke search and suggestions, explicit retry still checks once; exact lookup does not swallow error', async () => {
  let calls = 0;
  const run = frontend(async () => { calls++; return dailyQuotaResponse(docError()); });
  assert.equal((await run("API.search('water','en')")).error.kind, 'quota');
  assert.equal(calls, 1);
  assert.equal((await run("API.search('wate','en')")).error.kind, 'quota');
  await run("API.suggest('wat','en')");
  assert.equal(calls, 1);
  assert.equal((await run("API.word('water','en')")).error.kind, 'quota');
  assert.equal(calls, 2);
  assert.equal((await run("API.search('water','en',true)")).error.kind, 'quota');
  assert.equal(calls, 3);
});

test('offline cache and genuine empty successful results are distinct from outages', async () => {
  let calls = 0;
  const run = frontend(async () => { calls++; return new Response(JSON.stringify({results:[]})); });
  const result = await run("API.search('nonexistent','en')");
  assert.equal(result.results.length, 0); assert.equal(result.error, undefined); assert.equal(calls,1);
  const offline = frontend(async () => { throw new Error('must not call network'); }, null, false);
  assert.equal((await offline("API.search('water','en')")).offline, true);
  assert.equal((await offline("API.word('water','en')")).error.kind, 'offline');
  const found = frontend(async () => { throw new Error('must not call network'); }, {data:[{english_word:'water'}]}, false);
  assert.equal((await found("API.search('water','en')")).fromCache, true);
});

test('status is English and optionally approved Mara text (mrh), not Myanmar-language text', () => {
  const issue = {kind:'quota',resetAt};
  const fallback = service.render(issue, {now:fixed});
  assert.doesNotMatch(fallback, /lang="my"|[\u1000-\u109F]/u);
  // An artificial test token proves escaping, not a proposed Mara translation.
  const paired = service.render(issue, {now:fixed,maraCopy:{quotaTitle:'<approved translation>', resetReached:'approved reset label'}});
  assert.match(paired, /Daily limit reached/);
  assert.match(paired, /lang="mrh">&lt;approved translation&gt;/);
  assert.doesNotMatch(paired, /<approved translation>/);
  assert.match(paired, /data-service-reset-reached aria-live="polite" hidden/);
  assert.match(paired, /lang="mrh">approved reset label/);
  assert.match(paired, /Next quota reset/);
});

const withTimezone = (req, timezone) => {
  Object.defineProperty(req, 'cf', {value:{timezone}, configurable:true});
  return req;
};

test('trusted visitor timezone is propagated by Worker and original Pages gateway, with no IP', async () => {
  const db = {prepare(){throw docError();}};
  for (const zone of ['Asia/Yangon','Asia/Kolkata','Asia/Bangkok']) {
    const req = withTimezone(new Request(origin+'/api/search?q=water&lang=en'), zone);
    const direct = await worker.fetch(req, makeEnv(db), {waitUntil(){}});
    const body = await direct.json();
    assert.equal(body.timezone,zone);
    assert.equal(body.code,'d1_daily_quota_exceeded');
    assert.equal(body.ip,undefined);
    const ctx = context('/web-api/api/search?q=water',async()=>new Response(JSON.stringify({
      ...body, timezone:'Pacific/Honolulu'
    }),{status:503,headers:{'Cache-Control':'no-store'}}));
    withTimezone(ctx.request, zone);
    const proxied = await gateway(ctx);
    assert.equal((await proxied.json()).timezone,zone);
    assert.equal(proxied.headers.get('Cache-Control'),'no-store');
  }
  const invalid = context('/web-api/api/search?q=water', async()=>new Response(JSON.stringify({
    code:'d1_daily_quota_exceeded', reset_at:resetAt, timezone:'Pacific/Honolulu'
  }), {status:503}));
  withTimezone(invalid.request, '<invalid>');
  assert.equal((await (await gateway(invalid)).json()).timezone,undefined,'do not substitute the upstream proxy timezone');
});

test('approved Mara sentence substitutes actual visitor time and explicit zone, with Myanmar and India rows', async () => {
  const expected = new Map([['Asia/Yangon',/6:30\s+AM/],['Asia/Kolkata',/5:30\s+AM/],['Asia/Bangkok',/7:00\s+AM/]]);
  for (const [zone,time] of expected) {
    const ctx = context('/word/en/water',async()=>quotaResponse());
    withTimezone(ctx.request,zone);
    const page = await (await wordPage({...ctx, params:{lang:'en',term:'water'}})).text();
    const mara = page.match(/Asaipa nohto dictionary hmâ theipa pasaina a thloh haw chy\. A daihti (<time[^>]+>[^<]+<\/time>) liata a pha heih aw\. Vaw charei heih mah y\./);
    assert.ok(mara, 'preserve the exact owner-approved text');
    assert.match(mara[1],time);
    assert.ok(mara[1].includes(zone), mara[1]);
    assert.ok(page.includes('data-visitor-timezone="'+zone+'"'));
    assert.ok(page.includes('"timeZone":"'+zone+'"'));
    assert.match(page,/<dt>Myanmar<\/dt>/);
    assert.match(page,/<dt>India<\/dt>/);
    assert.match(page,/<dt>Your local time<\/dt>/);
    assert.doesNotMatch(page,/<dt>Thailand<\/dt>/);
    assert.match(page,/06:30/);
    assert.match(page,/05:30/);
  }
  assert.equal(service.validTimeZone('<script>'),null);
  assert.equal(service.validTimeZone('Not/AZone'),null);
  assert.equal(service.visitorTimeZone('Not/AZone'),'UTC','server fallback is UTC, not a guessed country');
  assert.match(service.render({kind:'quota',resetAt,timeZone:'Not/AZone'}, {now:fixed}),/12:00\s+AM.*\(UTC\)/);
});

test('missing or invalid server timezone falls back to browser timezone, never a fixed Myanmar value', () => {
  const code = fs.readFileSync(new URL('../../dictionary/service-status.js', import.meta.url), 'utf8');
  const fakeIntl = {
    DateTimeFormat: function(locale, options) {
      if (!options) return {resolvedOptions:()=>({timeZone:'Asia/Kolkata'})};
      return new Intl.DateTimeFormat(locale, options);
    },
  };
  const browser = vm.createContext({Intl:fakeIntl,document:{readyState:'loading',addEventListener(){}},setInterval,clearInterval});
  vm.runInContext(code,browser);
  const html = vm.runInContext(`HaoleiServiceStatus.render({kind:'quota',resetAt:'${resetAt}'})`,browser);
  assert.match(html,/data-service-mara-time[^>]+>[^<]*5:30\s+AM[^<]*Asia\/Kolkata/);
  assert.doesNotMatch(html,/lang="my"|[\u1000-\u109F]/u);
});

test('timer updates once per second, reaches 00:00:00, shows retry note, stops; only click calls retry', () => {
  const code=fs.readFileSync(new URL('../../dictionary/service-status.js', import.meta.url),'utf8');
  const end=Date.parse(resetAt);
  let now=end-2000, callback, interval, cleared=0, retries=0, click;
  class TestDate extends Date { static now(){return now;} }
  const local={textContent:''}, mara={textContent:''}, countdown={textContent:''}, reached={hidden:true};
  const button={disabled:false,addEventListener(type,cb){assert.equal(type,'click');click=cb;}};
  const card={dataset:{resetAt,visitorTimezone:'Asia/Kolkata'},isConnected:true,
    querySelector(sel){return ({'[data-service-local]':local,'[data-service-countdown]':countdown,'[data-service-reset-reached]':reached,'[data-service-retry]':button})[sel];},
    querySelectorAll(sel){assert.equal(sel,'[data-service-mara-time]');return [mara];},
  };
  const browser=vm.createContext({Date:TestDate,Intl,setInterval:(fn,ms)=>{callback=fn;interval=ms;return 1;},clearInterval:id=>{assert.equal(id,1);cleared++;}});
  vm.runInContext(code,browser);
  browser.HaoleiServiceStatus.wire({querySelector:()=>card},()=>{retries++;});
  assert.equal(interval,1000);
  assert.equal(countdown.textContent,'00:00:02');
  assert.equal(local.textContent,mara.textContent);
  assert.match(local.textContent,/Asia\/Kolkata/);
  now+=1000;callback();
  assert.equal(countdown.textContent,'00:00:01');assert.equal(reached.hidden,true);
  now+=1000;callback();
  assert.equal(countdown.textContent,'00:00:00');assert.equal(reached.hidden,false);assert.equal(cleared,1);
  assert.equal(retries,0);assert.equal(button.disabled,false);
  click({preventDefault(){}});
  assert.equal(retries,1);
});

test('uses existing Haolei brand assets for both themes, a distinct optional support box, exact Donate label', () => {
  const css=fs.readFileSync(new URL('../../dictionary/service-status.css',import.meta.url),'utf8');
  const html=service.render({kind:'quota',resetAt});
  assert.match(html, /Check again/);
  assert.doesNotMatch(html, /Back to dictionary/);
  assert.match(service.render({kind:'offline'}), /Back to dictionary/);
  assert.match(html,/class="service-status-emblem haolei-status-logo"/);
  assert.match(css,/url\('\/favicon_light\.svg'\)/);
  assert.match(css,/url\('\/favicon_dark\.svg'\)/);
  assert.match(css,/background-size: contain/);
  assert.match(css,/\.service-support \{ border: 1\.5px solid/);
  assert.match(html,/Help keep Haolei available 24\/7/);
  assert.match(html,/optional contribution/);
  assert.match(html,/href="https:\/\/example\.invalid\/donate" class="service-donate"[^>]*>Donate<\/a>/);
});

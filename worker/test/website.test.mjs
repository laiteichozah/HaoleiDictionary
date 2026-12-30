// The two websites (users: dictionary/ + functions/, admin: dashboard/) and the API they call.
// Written BEFORE the change:
//
//   node --import ./test/helpers/register.mjs --test test/website.test.mjs
//
// Three decisions are pinned here so they cannot drift back unnoticed:
//   1. Code that runs in a visitor's BROWSER talks to the stable hostname api.example.invalid.
//   2. Code that runs on Cloudflare (Pages Functions) keeps the workers.dev address. A Worker that fetches
//      another Worker on the SAME ZONE is Cloudflare error 1042 (https://developers.cloudflare.com/workers/observability/errors/),
//      and dic.example.invalid and api.example.invalid are both in the project.example.invalid zone. (The admin dashboard proxy does not
//      use a hostname at all: it calls the API through a Service Binding.)
//   3. The browser must not make requests nobody asked for: no timer polling /api/health while online, and no
//      background download of the dictionary.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const NEW_HOST = 'https://api.example.invalid';

function filesUnder(dir, ext) {
  const out = [];
  for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    const rel = `${dir}/${e.name}`;
    if (e.isDirectory()) out.push(...filesUnder(rel, ext));
    else if (ext.some((x) => e.name.endsWith(x))) out.push(rel);
  }
  return out;
}

describe('which API host each caller uses', () => {
  const browserCallers = [
    ['dictionary/script.js', /API_BASE:\s*'([^']+)'/],
    ['dictionary/feedback.html', /const API_BASE = '([^']+)'/],
    ['dictionary/about.html', /fetch\('(\/web-api)\/api\/stats'\)/],
    ['dictionary/credits.js', /var API_BASE = '([^']+)'/],
    ['dictionary/help-translate.js', /var API_BASE = '([^']+)'/],
    ['dashboard/public/gate.html', /var API_BASE = '([^']+)'/],
  ];
  for (const [file, re] of browserCallers) {
    test(`${file} (runs in the browser) uses ${NEW_HOST}`, () => {
      const m = re.exec(read(file));
      assert.ok(m, `no API host found in ${file}`);
      assert.equal(m[1], file.startsWith('dashboard/') ? NEW_HOST : '/web-api');
    });
  }

  test('no page or script delivered to a browser mentions workers.dev', () => {
    const files = [...filesUnder('dictionary', ['.html', '.js']), ...filesUnder('dashboard/public', ['.html', '.js'])];
    assert.ok(files.length >= 8, `expected to scan the site, found ${files.length} files`);
    const offenders = files.filter((f) => /workers\.dev/i.test(read(f)));
    assert.deepEqual(offenders, []);
  });

  test('Pages Functions (run on Cloudflare) keep the workers.dev address: a same-zone Worker fetch is error 1042', () => {
    const callers = filesUnder('functions', ['.js']).filter((f) => read(f).includes('API_BASE'));
    assert.ok(callers.length >= 3, `expected the sitemap and word functions, found ${callers.length}`);
    for (const f of callers) {
      const text = read(f);
      assert.match(text, /api-worker\.example\.invalid/i, f);
      assert.doesNotMatch(text, /api\.example\.invalid/i, `${f}: switch only after proving a Pages Function can reach it (error 1042)`);
    }
  });

  test('the admin dashboard proxy reaches the API through the service binding, not the network', () => {
    const text = read('dashboard/worker.js');
    assert.match(text, /env\.API\.fetch\(/);
  });
});

describe('the browser makes no requests nobody asked for', () => {
  test('no background download of the dictionary (the IndexedDB "words" store was written and never read)', () => {
    const text = read('dictionary/script.js');
    assert.doesNotMatch(text, /\/api\/updates/);
    assert.doesNotMatch(text, /\bSync\.(init|run)\b/);
  });

  // Runs the real Network module out of dictionary/script.js with stubbed browser globals.
  function loadNetwork(fetchImpl) {
    const src = read('dictionary/script.js');
    const config = /const Config = Object\.freeze\(\{[\s\S]*?\n\}\);/.exec(src);
    const network = /const Network = \(\(\) => \{[\s\S]*?\n\}\)\(\);/.exec(src);
    assert.ok(config && network, 'could not find Config / Network in script.js');
    const listeners = {};
    const sandbox = {
      navigator: { onLine: true },
      window: { addEventListener: (ev, fn) => { listeners[ev] = fn; } },
      setInterval: (fn) => { sandbox.tick = fn; return 1; },
      fetch: fetchImpl,
      AbortSignal: { timeout: () => undefined },
    };
    const mod = vm.runInNewContext(`${config[0]}\n${network[0]}\n({ Network, Config });`, sandbox);
    return { ...mod, sandbox, listeners };
  }

  test('while online, the 10-second timer sends nothing to the server', async () => {
    const calls = [];
    const { Network, sandbox } = loadNetwork(async (...a) => { calls.push(a); return { ok: true }; });
    Network.init();
    for (let i = 0; i < 30; i++) await sandbox.tick();
    assert.equal(calls.length, 0, `a tab left open sent ${calls.length} requests in 5 minutes`);
  });

  test('while offline, the timer checks /api/health and flips back online when it answers', async () => {
    const calls = [];
    const { Network, Config, sandbox, listeners } = loadNetwork(async (url, opts) => { calls.push({ url, opts }); return { ok: true }; });
    const seen = [];
    Network.onChange((v) => seen.push(v));
    Network.init();
    listeners.offline();
    assert.equal(Network.isOnline(), false);
    await sandbox.tick();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, `${Config.API_BASE}/api/health`);
    assert.equal(calls[0].opts.method, 'HEAD');
    assert.equal(Network.isOnline(), true);
    assert.deepEqual(seen, [false, true]);
  });

  test('while offline and the server does not answer, it stays offline and does not throw', async () => {
    const { Network, sandbox, listeners } = loadNetwork(async () => { throw new TypeError('Failed to fetch'); });
    Network.init();
    listeners.offline();
    await sandbox.tick();
    assert.equal(Network.isOnline(), false);
  });

  test("the browser's own 'online' event still switches back immediately", () => {
    const { Network, listeners } = loadNetwork(async () => ({ ok: true }));
    Network.init();
    listeners.offline();
    listeners.online();
    assert.equal(Network.isOnline(), true);
  });
});

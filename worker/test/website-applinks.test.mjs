// Android App Links: a tap on https://dic.example.invalid/word/... (for example from a Google search result) opens the word in the
// Haolei app when it is installed. Android allows that only if the website vouches for the app in
// https://dic.example.invalid/.well-known/assetlinks.json, so that file, and nothing that could hide it, is pinned here.
//
//   node --import ./test/helpers/register.mjs --test test/website-applinks.test.mjs
//
// The fingerprint is the SHA-256 of the app's SIGNING certificate (Google Play Console, "App signing key certificate"). It is
// public by design: it identifies the certificate, it is not the key. If the signing key ever changes, add the new fingerprint
// to the list (keep the old one while old versions are still installed).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const PACKAGE = 'org.example.haolei';

describe('Android association template is safe until configured', () => {
  const statements = JSON.parse(read('examples/assetlinks.example.json'));

  test('it is a list with exactly one statement: handle_all_urls for the Android app', () => {
    assert.ok(Array.isArray(statements));
    assert.equal(statements.length, 1);
    assert.deepEqual(statements[0].relation, ['delegate_permission/common.handle_all_urls']);
    assert.equal(statements[0].target.namespace, 'android_app');
  });

  test('the package is the one the app privacy page names', () => {
    assert.equal(statements[0].target.package_name, PACKAGE);
    assert.ok(read('dictionary/app-privacy.html').includes(`>${PACKAGE}</code>`), 'the privacy page and this file name different packages');
  });

  test('certificate fingerprint remains an explicit non-valid placeholder', () => {
    assert.deepEqual(statements[0].target.sha256_cert_fingerprints,['REPLACE_WITH_YOUR_SIGNING_CERTIFICATE_SHA256']);
    assert.ok(!fs.existsSync(path.join(ROOT,'dictionary/.well-known/assetlinks.json')));

  });
});

describe('nothing can hide the file from Android\'s verifier', () => {
  // Android (through Google) must fetch the file with a plain GET: no redirect, no page in front of it, not blocked for robots.
  const WELL_KNOWN = '/.well-known/assetlinks.json';

  test('no Pages Function route covers it', () => {
    const files = [];
    const walk = (dir) => { for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) { const p = `${dir}/${e.name}`; if (e.isDirectory()) walk(p); else files.push(p); } };
    walk('functions');
    assert.ok(files.length >= 4, 'found the Functions');
    for (const f of files) assert.doesNotMatch(f, /^functions\/\[\[|\.well-known/, `${f} could answer ${WELL_KNOWN}`);
  });

  test('no redirect rule starts at the root or at /.well-known', () => {
    const rules = read('dictionary/_redirects').split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
    assert.ok(rules.length >= 1);
    for (const r of rules) {
      const from = r.split(/\s+/)[0];
      assert.ok(!/^\/(\*|\.well-known)/.test(from) && from !== '/', `redirect "${r}" could catch ${WELL_KNOWN}`);
    }
  });

  test('robots.txt does not block it', () => {
    for (const line of read('dictionary/robots.txt').split(/User-agent:\s*\*/i).at(-1).split(/\r?\n/)) {
      const m = /^\s*Disallow:\s*(\S*)/i.exec(line);
      if (m && m[1]) assert.ok(!WELL_KNOWN.startsWith(m[1]), `robots.txt disallows ${m[1]}`);
    }
  });

  test('git does not ignore the folder, so it is deployed with the site', () => {
    for (const line of read('.gitignore').split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'))) {
      assert.ok(!/well-known|^\.\*|^\*\*\/\.\*|^\.\*\//.test(line), `.gitignore line "${line}" would drop the folder`);
    }
  });
});

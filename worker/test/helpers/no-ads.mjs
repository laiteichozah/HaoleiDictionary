import assert from 'node:assert/strict';

// Generic structural checks, with no ad vendor account, host, or publisher literal.
// Local scripts and the existing first-party-approved anti-abuse challenge are allowed.
const AD_INTEGRATION = /\b(?:ad[-_](?:slot|frame|script|unit|client|container|publisher|server|network)|data[-_]ad(?:[-_][\w-]+)?(?=\s*=)|adsby[\w-]+|(?:ca-)?pub-\d{6,}|[\w-]+-ad[\w-]*-account|ad(?:slot|frame|unit|server|network|exchange))\b/i;
const ALLOWED_EXTERNAL_SCRIPT = /^https:\/\/challenges\.cloudflare\.com\/turnstile\/v0\/api\.js(?:\?render=explicit)?$/;
export function assertNoAdIntegration(source,label='public source') {
  assert.doesNotMatch(source,AD_INTEGRATION,label);
  assert.doesNotMatch(source,/<(?:iframe|frame)\b|(?:createElement\s*\(\s*['"](?:script|iframe|frame)['"])|document\.write\s*\(/i,label);
  for (const match of source.matchAll(/<script\b[^>]*?\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/gi)) {
    const src=match[1]||match[2]||match[3];
    assert.ok(/^(?:https?:)?\/\//i.test(src)?ALLOWED_EXTERNAL_SCRIPT.test(src):!/^[a-z][a-z0-9+.-]*:/i.test(src), `${label}: unexpected script source ${src}`);
  }
}

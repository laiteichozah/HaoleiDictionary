import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const html=readFileSync(new URL('../../dictionary/index.html',import.meta.url),'utf8');
test('Haolei Android promotion links directly to the supplied Play listing without popups or tracking',()=>{
 const a=html.match(/<a class="promo-card app-promo-card"[\s\S]*?<\/a>/)?.[0];
 assert.ok(a);assert.ok(a.includes('href="https://play.google.com/store/apps/details?id=org.example.haolei"'));
 assert.match(a,/Beta/);assert.match(a,/offline after the first download/);
 assert.doesNotMatch(a,/<script|onclick=|iframe|data-tracking/);
});

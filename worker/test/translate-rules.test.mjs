// F3 "Help translate": the rules that need no database (src/translate-rules.mjs).
//
//   node --import ./test/helpers/register.mjs --test test/translate-rules.test.mjs
//
// Which Mara text an app user may submit, how two answers are compared, what an editor is warned about, and the signed task token.
// The endpoints that use these rules are tested in test/translate.test.mjs.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  checkMaraText, checkEditorText, agreementKey, alternativesOf, cleanText, flagsFor, signTask, verifyTask, taskSecret,
  MAX_TEXT, MAX_ALTERNATIVES, TASK_TTL_SECONDS,
} from '../src/translate-rules.mjs';

const ok = (s) => checkMaraText(s).ok;
const reason = (s) => checkMaraText(s).reason;

describe('the Mara alphabet an app user may type', () => {
  test('ordinary Mara words are accepted, in any case', () => {
    for (const w of ['kal', 'ti', 'pahno', 'Pathaihna', 'ei tlâh', 'Chhawng', 'ang', 'sâ', 'ô', 'lôh', 'vâ', 'zuh', 'yâ', 'fâ', 'dâ', 'bâ', 'eipa', 'ngâi']) {
      assert.ok(ok(w), w);
    }
  });

  test('"âw" is not a Mara letter (confirmed by a native speaker): a word with it is refused and the w is named; â and aw are letters on their own', () => {
    for (const w of ['âw', 'kâsâw', 'kâsâw, kâsâwpi']) {
      const r = checkMaraText(w);
      assert.equal(r.ok, false, w);
      assert.equal(r.reason, 'characters', w);
      assert.deepEqual(r.invalid, ['w'], w);
    }
    for (const w of ['kâsa', 'kâsaw', 'kâsa, kâsawpi']) assert.ok(ok(w), w);
  });

  test('a two-character letter (aw, ch, ng) is valid only as that letter: a lone w, c or g is not', () => {
    for (const w of ['aw', 'ch', 'ng', 'kaw', 'bach', 'sang', 'kâsaw']) assert.ok(ok(w), w);
    for (const w of ['w', 'c', 'g', 'wan', 'cat', 'gal', 'ew', 'ow', 'ôw', 'kc', 'ag']) {
      const r = checkMaraText(w);
      assert.equal(r.ok, false, w);
      assert.equal(r.reason, 'characters', w);
    }
  });

  test('letters the alphabet does not have are named in the error, once each', () => {
    const r = checkMaraText('jesus xxqq');
    assert.equal(r.ok, false);
    assert.deepEqual(r.invalid.sort(), ['j', 'q', 'x']);
    assert.match(r.message, /"j"/);
    assert.deepEqual(checkMaraText('kal2').invalid, ['2']);
    assert.deepEqual(checkMaraText('kal!').invalid, ['!']);
    assert.deepEqual(checkMaraText('ê').invalid, ['ê']);
  });

  test('space, hyphen, apostrophe, comma and brackets are allowed; other punctuation, digits, emoji and markup are not', () => {
    for (const w of ["a-ra", "o'chhia", 'ei tlâh', 'kal, cha']) assert.ok(ok(w), w);
    for (const w of ['kal.', 'kal;cha', 'kal/cha', '<b>kal</b>', 'kal😀', '१२', 'kal\u0000', 'kal​']) assert.equal(ok(w), false, JSON.stringify(w));
  });

  test('text is composed to NFC first, so an accent typed as a letter plus a combining mark is the same letter', () => {
    assert.ok(ok('kâsa'), 'a + combining circumflex');
    assert.equal(checkMaraText('kâsa').text, 'kâsa');
    assert.equal(ok('kê'), false, 'e + circumflex is not a Mara letter');
  });

  test('white space is collapsed and trimmed; the text keeps the case it was typed in', () => {
    assert.equal(checkMaraText('  Ei   tlâh \n').text, 'Ei tlâh');
    assert.equal(cleanText('a\t\tb'), 'a b');
  });

  test('empty, only separators, only marks, and a non-string are refused with their own reasons', () => {
    assert.equal(reason(''), 'required');
    assert.equal(reason('   '), 'required');
    assert.equal(reason(undefined), 'required');
    assert.equal(reason(42), 'required');
    assert.equal(reason(null), 'required');
    assert.equal(reason('-'), 'no_word');
    assert.equal(reason(", ,"), 'no_word');
    assert.equal(reason(", kal"), 'no_word');
    assert.ok(ok('kal, ,cha'), 'a stray empty alternative is simply ignored');
    assert.deepEqual(alternativesOf('kal, ,cha'), ['kal', 'cha']);
  });

  test(`the length limit is ${MAX_TEXT} characters, counted as characters`, () => {
    assert.ok(ok('k'.repeat(MAX_TEXT)));
    assert.equal(reason('k'.repeat(MAX_TEXT + 1)), 'too_long');
    assert.ok(ok('â'.repeat(MAX_TEXT)), 'accented letters count once');
  });

  test(`at most ${MAX_ALTERNATIVES} words separated by commas`, () => {
    const many = (n) => Array.from({ length: n }, (_, i) => 'k' + 'a'.repeat(i + 1)).join(', ');
    assert.ok(ok(many(MAX_ALTERNATIVES)));
    assert.equal(reason(many(MAX_ALTERNATIVES + 1)), 'too_many');
  });
});

describe('agreement compares the first word, normalised', () => {
  test('case, spaces and edge marks do not matter', () => {
    const k = agreementKey('kal');
    for (const w of ['Kal', 'KAL', ' kal ', 'kal,', 'kal , cha', "-kal-", "'kal'", 'kal, cha, ti']) assert.equal(agreementKey(w), k, w);
  });

  test('different words do not agree; a long list does not agree with its alternatives', () => {
    assert.notEqual(agreementKey('kal'), agreementKey('cha'));
    assert.notEqual(agreementKey('kal'), agreementKey('cha, kal'), 'only the FIRST word counts');
    assert.equal(agreementKey('kal, cha'), agreementKey('kal, ti'));
  });

  test('inner spaces are single, and an accent is never folded', () => {
    assert.equal(agreementKey('ei   tlâh'), 'ei tlâh');
    assert.notEqual(agreementKey('kâsa'), agreementKey('kasa'));
  });

  test('alternativesOf lists the words as typed', () => {
    assert.deepEqual(alternativesOf('kal,  cha ,, Ti'), ['kal', 'cha', 'Ti']);
  });

  test('the answer carries the key and whether it is a list', () => {
    assert.deepEqual({ key: checkMaraText('Kal, cha').key, list: checkMaraText('Kal, cha').list }, { key: 'kal', list: true });
    assert.equal(checkMaraText('kal').list, false);
  });
});

describe('flags are for the editor and never block', () => {
  test('a Mara word equal to the English word is flagged, whatever the case', () => {
    assert.deepEqual(flagsFor(checkMaraText('radio'), 'Radio'), ['same_as_english']);
    assert.deepEqual(flagsFor(checkMaraText('kal'), 'go'), []);
  });
  test('a list is flagged', () => {
    assert.deepEqual(flagsFor(checkMaraText('kal, cha'), 'go'), ['list']);
    assert.deepEqual(flagsFor(checkMaraText('radio, kal'), 'radio'), ['same_as_english', 'list']);
  });
  test('the answer is accepted either way (the check above says ok)', () => {
    assert.ok(ok('radio') && ok('radio, kal'));
  });
});

describe('an editor correcting a word is trusted: no alphabet check, only sanity', () => {
  test('a loanword with letters the alphabet lacks is fine; empty and over-long are not', () => {
    assert.deepEqual(checkEditorText('  Jesus  '), { ok: true, text: 'Jesus', key: 'jesus' });
    assert.equal(checkEditorText('   ').ok, false);
    assert.equal(checkEditorText('k'.repeat(MAX_TEXT + 1)).ok, false);
  });
});

describe('the signed task token', () => {
  const env = { RATE_LIMIT_SALT: 'salt', TURNSTILE_SECRET: 'turnstile' };
  const hash = 'a'.repeat(64);
  const other = 'b'.repeat(64);

  test('a token verifies for the install it was issued to, and gives back the concept', async () => {
    const t = await signTask(env, 123, hash);
    assert.match(t, /^123\.\d+\.[A-Za-z0-9_-]{16,32}$/);
    assert.equal(await verifyTask(env, t, hash), 123);
  });

  test('another install, a changed concept, a changed expiry and a changed signature are all refused', async () => {
    const t = await signTask(env, 123, hash);
    const [c, e, s] = t.split('.');
    assert.equal(await verifyTask(env, t, other), null, 'someone else\'s token');
    assert.equal(await verifyTask(env, `124.${e}.${s}`, hash), null, 'another concept');
    assert.equal(await verifyTask(env, `${c}.${Number(e) + 1}.${s}`, hash), null, 'a longer life');
    assert.equal(await verifyTask(env, `${c}.${e}.${s.slice(0, -1)}${s.endsWith('A') ? 'B' : 'A'}`, hash), null, 'a forged signature');
  });

  test('it expires after 24 hours', async () => {
    const issued = Date.parse('2026-11-23T00:00:00Z');
    const t = await signTask(env, 7, hash, issued);
    assert.equal(await verifyTask(env, t, hash, issued + (TASK_TTL_SECONDS - 5) * 1000), 7);
    assert.equal(await verifyTask(env, t, hash, issued + (TASK_TTL_SECONDS + 5) * 1000), null);
  });

  test('garbage is refused without throwing', async () => {
    for (const g of [undefined, null, '', 'abc', '1.2', '1.2.3', '1.2.' + 'x'.repeat(40), 12345, {}, '1.99999999999999.AAAAAAAAAAAAAAAAAAAAAA']) {
      assert.equal(await verifyTask(env, g, hash), null, String(g));
    }
  });

  test('a different secret does not verify; with no secret at all nothing is issued', async () => {
    const t = await signTask({ TRANSLATE_TASK_SECRET: 'one' }, 5, hash);
    assert.equal(await verifyTask({ TRANSLATE_TASK_SECRET: 'two' }, t, hash), null);
    assert.equal(await verifyTask({ TRANSLATE_TASK_SECRET: 'one' }, t, hash), 5);
    assert.equal(await signTask({}, 5, hash), null);
    assert.equal(await verifyTask({}, t, hash), null);
  });

  test('a dedicated secret is preferred; the rate-limit salt and the Turnstile secret are fallbacks', () => {
    assert.equal(taskSecret({ TRANSLATE_TASK_SECRET: 'x', RATE_LIMIT_SALT: 'y' }), 'translate:v1:x');
    assert.match(taskSecret({ RATE_LIMIT_SALT: 'y' }), /derived:y$/);
    assert.match(taskSecret({ TURNSTILE_SECRET: 'z' }), /derived:z$/);
    assert.equal(taskSecret({}), null);
  });
});

describe('a note in brackets is part of the word', () => {
  test('brackets are allowed, as in the Mara words of the dictionary itself (a real answer that was refused: "ti hnei hluh tna (pôh chô liata)")', () => {
    for (const w of ['ti hnei hluh tna (pôh chô liata)', '(ti) âsy', 'kal (cha)', 'kal (cha, ti), ng', 'kal ()']) assert.ok(ok(w), w);
  });

  test('every bracket is closed: a lone ( or ) is explained, not named as a bad letter', () => {
    for (const w of ['kal (cha', 'kal cha)', ')kal(', '((kal)', 'kal) (cha']) {
      const r = checkMaraText(w);
      assert.equal(r.ok, false, w);
      assert.equal(r.reason, 'brackets', w);
      assert.match(r.message, /bracket/i, w);
    }
    assert.ok(ok('kal ((cha) ti)'), 'brackets inside brackets are fine when they all close');
  });

  test('brackets alone are not a word; the letters of a refused word are still named, never the brackets', () => {
    assert.equal(reason('()'), 'no_word');
    assert.equal(reason('( )'), 'no_word');
    assert.deepEqual(checkMaraText('kal(!)').invalid, ['!']);
    assert.deepEqual(checkMaraText('jesus (kal)').invalid, ['j']);
  });

  test('a comma inside brackets does not split the word: only the commas outside count', () => {
    assert.deepEqual(alternativesOf('kal (cha, ti), ng'), ['kal (cha, ti)', 'ng']);
    assert.deepEqual(alternativesOf('kal, cha (ti, ng)'), ['kal', 'cha (ti, ng)']);
    assert.equal(agreementKey('kal (cha, ti), ng'), agreementKey('Kal  (cha, ti)'));
    assert.notEqual(agreementKey('kal (cha, ti)'), agreementKey('kal (cha)'), 'the note is part of what two people must agree on');
  });

  test('two people who type the same phrase agree, whatever case and spacing; the alternatives are counted outside the brackets only', () => {
    assert.equal(agreementKey('ti hnei hluh tna (pôh chô liata)'), agreementKey('Ti  hnei hluh tna (pôh chô liata), ti'));
    assert.equal(checkMaraText('ti (a, b, d, e, f, h, k)').list, false, 'one word with a long note is not a list');
    assert.equal(checkMaraText('a, b, d, e, f, h').reason, 'too_many');
  });
});

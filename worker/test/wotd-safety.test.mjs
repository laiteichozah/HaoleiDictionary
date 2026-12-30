// The Word of the Day must never be an offensive or distressing word (src/wotd-safety.mjs).
//
//   node --import ./test/helpers/register.mjs --test test/wotd-safety.test.mjs
//
// The rules are pure text matching, so they are pinned here word by word; the picker that uses them is tested against a real
// database in test/content.test.mjs ("the word of the day is never an offensive or distressing word").
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { unsuitableReason, screenConcepts } from '../src/wotd-safety.mjs';

const blocked = (headword, extra = {}) => unsuitableReason({ headword, ...extra }) !== null;

describe('a word on the list is kept out, in any spelling of its case and in its common forms', () => {
  test('profanity, vulgar words, sexual terms, slurs', () => {
    for (const w of ['fuck', 'Fucking', 'SHIT', 'bullshit', 'bitchy', 'asshole', 'ass', 'asses', 'bastard', 'cunt', 'piss', 'prick', 'dick', 'whore', 'slut',
      'sex', 'sexual', 'sexy', 'porn', 'pornography', 'penis', 'vagina', 'genitals', 'orgasm', 'nudity', 'rape', 'raped', 'raping', 'rapist', 'molest',
      'nigger', 'faggot', 'retard', 'retarded', 'spastic', 'kike', 'chink', 'wetback', 'tranny', 'cripple', 'midget']) {
      assert.ok(blocked(w), w);
    }
  });

  test('the most distressing subjects: killing, torture, abuse, suicide, terror, hatred', () => {
    for (const w of ['kill', 'killed', 'killer', 'killing', 'murder', 'murderous', 'torture', 'tortured', 'massacre', 'genocide', 'suicide', 'suicidal',
      'abuse', 'abused', 'abusing', 'abusive', 'terrorist', 'terrorism', 'bomb', 'bombing', 'hate', 'hatred', 'corpse', 'behead', 'overdose']) {
      assert.ok(blocked(w), w);
    }
  });

  test('a phrase or a sentence is searched for whole words', () => {
    assert.ok(blocked('son of a bitch'));
    assert.ok(blocked('hello', { texts: ['A greeting. Not to be used when you want to kill the mood.'] }));
    assert.ok(blocked('x', { texts: ['They say: “go to hell and damn you.”'] }));
  });

  test('the headword, and the definition, usage note or example of ANY sense, are all read', () => {
    assert.match(unsuitableReason({ headword: 'bastard' }), /bastard/);
    assert.match(unsuitableReason({ headword: 'friend', texts: ['a person you like', 'a vulgar word for a fucker'] }), /fucker/);
    assert.match(unsuitableReason({ headword: 'friend', texts: [null, '', 'nothing', 'He was murdered.'] }), /murder/);
    assert.equal(unsuitableReason({ headword: 'friend', texts: ['a person you like', 'a companion'] }), null);
  });

  test('accents and compatibility forms do not hide a word', () => {
    assert.ok(blocked('ｆｕｃｋ'));                       // full-width letters
  });
});

describe('a usage label that marks a sense as offensive keeps the word out', () => {
  test('offensive, derogatory, vulgar, obscene, taboo, ... in any case and inside a longer label', () => {
    for (const l of ['offensive', 'Offensive', 'DEROGATORY', 'vulgar', 'Vulgar slang', 'obscene', 'taboo', 'rude', 'insulting', 'racist', 'sexist', 'pejorative', 'offensive slang']) {
      assert.match(unsuitableReason({ headword: 'harmless', labels: [l] }), /^label /, l);
    }
  });

  test('ordinary labels do not: informal, slang, British, jocular, archaic, formal, medicine', () => {
    for (const l of ['informal', 'slang', 'British', 'jocular', 'archaic', 'formal', 'medicine', 'technical', 'dated', 'rhetorical']) {
      assert.equal(unsuitableReason({ headword: 'harmless', labels: [l] }), null, l);
    }
  });

  test('one offensive label among several is enough', () => {
    assert.ok(blocked('harmless', { labels: ['informal', 'British', 'offensive'] }));
  });
});

describe('whole words only: ordinary words that merely contain a listed one are never kept out', () => {
  test('class, assess, grape, cocktail, skill, therapist, Sussex, sextant, ... are fine', () => {
    for (const w of ['class', 'classic', 'assess', 'assist', 'grape', 'drape', 'scrape', 'cocktail', 'peacock', 'cockpit', 'skill', 'skilful', 'therapist', 'Sussex', 'Essex',
      'sextant', 'analysis', 'bombard', 'hater', 'passage', 'massage', 'hello', 'water', 'tomorrow', 'waterfall',
      'Scunthorpe', 'shiitake', 'document', 'compass', 'glass', 'grass', 'brass', 'bass', 'pass', 'mass', 'embarrass', 'harass', 'cassette', 'Dickensian', 'dickey']) {
      assert.equal(unsuitableReason({ headword: w }), null, w);
    }
  });

  test('ordinary sentences are fine', () => {
    for (const s of ['The children learn to read and write in class.', 'He will assess the grape harvest.', 'Pass the glass of water, please.', 'A kind person and a good friend.',
      'See you tomorrow.', 'She works as a therapist in Sussex.']) {
      assert.equal(unsuitableReason({ headword: 'x', texts: [s] }), null, s);
    }
  });

  test('a listed word inside a longer word of ANY script is not a match (letters and digits count)', () => {
    assert.equal(unsuitableReason({ headword: 'kill2' }), null);
    assert.equal(unsuitableReason({ headword: 'killé' }), null);
    assert.ok(blocked('kill 2'), 'a space ends the word');
    assert.ok(blocked('kill-joy'), 'a hyphen ends the word');
  });
});

describe('screenConcepts reads the headword, senses, examples and labels of a set of concepts in one query', () => {
  /** A fake D1: records the query and answers with the given rows. */
  const fakeDb = (rows) => {
    const calls = [];
    return { calls, prepare: (sql) => ({ bind: (...args) => ({ all: async () => { calls.push({ sql, args }); return { results: rows }; } }) }) };
  };

  test('one query for all the ids, and a verdict for each: null when fine, the reason when not', async () => {
    const db = fakeDb([
      { id: 1, kind: 'headword', text: 'hello' }, { id: 1, kind: 'text', text: 'a greeting' },
      { id: 2, kind: 'headword', text: 'water' }, { id: 2, kind: 'label', text: 'Offensive' },
      { id: 3, kind: 'headword', text: 'bird' }, { id: 3, kind: 'text', text: 'He wanted to murder it.' },
      { id: 4, kind: 'headword', text: 'tree' }, { id: 4, kind: 'text', text: null },
    ]);
    const v = await screenConcepts(db, [1, 2, 3, 4, 5]);
    assert.equal(db.calls.length, 1);
    assert.deepEqual(JSON.parse(db.calls[0].args[0]), [1, 2, 3, 4, 5]);
    assert.equal(v.get(1), null);
    assert.match(v.get(2), /label "Offensive"/);
    assert.match(v.get(3), /word "murder"/);
    assert.equal(v.get(4), null, 'a sense without text is fine');
    assert.equal(v.get(5), null, 'a concept the query found nothing for is not blocked');
  });

  test('no ids, no query', async () => {
    const db = fakeDb([]);
    assert.equal((await screenConcepts(db, [])).size, 0);
    assert.equal(db.calls.length, 0);
  });
});

// Words that are never the Word of the Day.
//
// The Word of the Day is the one word every visitor and every app user is shown first, whether they asked for it or not. A
// vulgar, hateful or distressing word there is read by people who only wanted to learn something, so such words are kept out
// of the pick. Being strict costs nothing: a skipped word is still in the dictionary and is found by search as always, and with
// tens of thousands of words to choose from the pick simply moves on to the next candidate.
//
// A word is unsuitable when
//   * one of its senses carries a usage label that marks it as offensive (derogatory, vulgar, obscene, taboo, ...). The imported
//     dictionary tags such words ("offens.", "derog.") and the editors can add labels in the dashboard; or
//   * its headword, or the definition, usage note or example sentence of any sense, contains a listed word
//     (profanity, slurs, sexual terms, and the most distressing subjects: killing, torture, abuse, suicide, terror, hatred).
//
// Whole words only, so "class" and "assess" never match "ass" and "grape" never matches "rape". To change what is kept out, edit
// the two lists below; test/wotd-safety.test.mjs shows what each rule does.

/** stem + each ending: w('kill', '', 's', 'ing') -> kill(?:|s|ing). An empty ending is the bare stem. */
const w = (stem, ...endings) => (endings.length ? `${stem}(?:${endings.join('|')})` : stem);

/** Profanity, vulgar words, sexual terms and slurs. */
const OFFENSIVE = [
  w('fuck', '', 's', 'ed', 'ing', 'er', 'ers'), 'fuckin', 'motherfucker', 'motherfuckers',
  w('shit', '', 's', 'ty', 'ting', 'ted', 'head'), 'bullshit', w('bitch', '', 'es', 'y', 'ing', 'ed'),
  w('bastard', '', 's'), w('asshole', '', 's'), w('arsehole', '', 's'), w('ass', '', 'es'), 'jackass', 'dumbass', 'arse',
  'bollocks', w('bugger', '', 's', 'ed', 'ing'), w('crap', '', 's', 'py', 'ped', 'ping'), w('damn', '', 'ed', 'ing', 'it'), 'dammit',
  'goddamn', 'goddamned', w('piss', '', 'es', 'ed', 'ing'), w('prick', '', 's'), w('dick', '', 's', 'head', 'heads'),
  w('cock', '', 's'), w('cunt', '', 's'), w('twat', '', 's'), w('wank', '', 's', 'er', 'ers', 'ed', 'ing'), w('pussy', '', 'ies'),
  'tits', 'boob', 'boobs', w('slut', '', 's', 'ty'), w('whore', '', 's'), 'douche', 'douchebag', 'turd', w('fart', '', 's', 'ed', 'ing'),
  // sexual
  w('sex', '', 'es', 'ed', 'y', 'ual', 'ually', 'uality'), 'intercourse', w('orgasm', '', 's'), 'erotic', 'eroticism',
  'porn', 'porno', 'pornography', 'pornographic', w('masturbat', 'e', 'es', 'ed', 'ing', 'ion'), w('penis', '', 'es'), w('vagina', '', 's'),
  'vulva', 'genital', 'genitals', 'genitalia', 'nude', 'nudity', 'semen', w('prostitut', 'e', 'es', 'ion'), 'brothel',
  w('fornicat', 'e', 'es', 'ed', 'ing', 'ion'), w('rap', 'e', 'es', 'ed', 'ing'), 'rapist', 'rapists',
  w('molest', '', 's', 'ed', 'ing', 'ation'), 'incest', 'pedophile', 'paedophile', 'pedophilia', 'bestiality',
  // slurs and demeaning words
  'nigger', 'niggers', 'nigga', 'niggas', 'negro', 'negroes', 'faggot', 'faggots', 'fag', 'fags', 'dyke', 'dykes',
  w('retard', '', 's', 'ed'), 'spastic', 'spaz', 'kike', 'kikes', 'chink', 'chinks', 'gook', 'gooks', 'wetback', 'wetbacks',
  'coon', 'coons', 'tranny', 'trannies', 'dago', 'dagos', 'wop', 'wops', 'spic', 'spics', 'redskin', 'redskins', 'towelhead',
  'raghead', w('cripple', '', 's', 'd'), 'midget', 'midgets', 'mongoloid', 'paki', 'pakis', 'honky',
];

/** Subjects that are distressing to be greeted with: violence, abuse, self-harm, terror, hatred. */
const DISTRESSING = [
  w('kill', '', 's', 'ed', 'ing', 'er', 'ers'), w('murder', '', 's', 'ed', 'ing', 'er', 'ers', 'ous'), w('suicid', 'e', 'es', 'al'),
  w('torture', '', 's', 'd'), 'torturing', 'torturer', 'torturers', w('massacre', '', 's', 'd'), w('genocide', '', 's'),
  w('slaughter', '', 's', 'ed', 'ing'), w('assassin', '', 's', 'ate', 'ated', 'ation'), w('lynch', '', 'ed', 'ing'),
  w('mutilat', 'e', 'es', 'ed', 'ing', 'ion'), w('behead', '', 's', 'ed', 'ing'), w('decapitat', 'e', 'es', 'ed', 'ing'),
  w('abus', 'e', 'es', 'ed', 'ing', 'ive'), w('terror', '', 's', 'ism', 'ist', 'ists'), w('bomb', '', 's', 'ed', 'ing'),
  w('hate', '', 's', 'd'), 'hatred', w('corpse', '', 's'), 'cannibal', 'cannibalism', 'overdose',
];

// Letters and digits of any script on both sides: a match is a whole word, never part of a longer one.
const BLOCKED_WORD = new RegExp(`(?<![\\p{L}\\p{N}])(?:${[...OFFENSIVE, ...DISTRESSING].join('|')})(?![\\p{L}\\p{N}])`, 'iu');

/** Usage labels that mark a sense as offensive. Matched on whole words, case-insensitive: "Vulgar slang" and "offensive" both count. */
const BLOCKED_LABEL = /(?<![\p{L}\p{N}])(?:offensive|derogatory|vulgar|obscene|profane|profanity|taboo|rude|insulting|abusive|racist|sexist|discriminatory|pejorative|disparaging|slur|swearing)(?![\p{L}\p{N}])/iu;

/**
 * Why a word must not be the Word of the Day, or null when it may be.
 * @param {{ headword?: string, texts?: string[], labels?: string[] }} entry text = definitions, usage notes and examples of every sense
 */
export function unsuitableReason({ headword = '', texts = [], labels = [] }) {
  for (const label of labels) {
    if (label && BLOCKED_LABEL.test(label)) return `label "${label}"`;
  }
  for (const text of [headword, ...texts]) {
    if (!text) continue;
    const hit = BLOCKED_WORD.exec(String(text).normalize('NFKC'));
    if (hit) return `word "${hit[0].toLowerCase()}"`;
  }
  return null;
}

// Everything the check reads about a set of concepts (English side), in one round trip. ?1 is a JSON array of concept ids.
const SCREEN_SQL = `
  SELECT e.concept_id AS id, 'headword' AS kind, e.headword AS text
    FROM entries e WHERE e.language_id = 1 AND e.concept_id IN (SELECT value FROM json_each(?1))
  UNION ALL
  SELECT e.concept_id, 'text', m.definition
    FROM entries e JOIN meanings m ON m.entry_id = e.id
    WHERE e.language_id = 1 AND e.concept_id IN (SELECT value FROM json_each(?1))
  UNION ALL
  SELECT e.concept_id, 'text', m.usage_note
    FROM entries e JOIN meanings m ON m.entry_id = e.id
    WHERE e.language_id = 1 AND e.concept_id IN (SELECT value FROM json_each(?1))
  UNION ALL
  SELECT e.concept_id, 'text', x.sentence
    FROM entries e JOIN meanings m ON m.entry_id = e.id JOIN examples x ON x.meaning_id = m.id
    WHERE e.language_id = 1 AND e.concept_id IN (SELECT value FROM json_each(?1))
  UNION ALL
  SELECT e.concept_id, 'label', l.name
    FROM entries e JOIN meanings m ON m.entry_id = e.id JOIN meaning_labels ml ON ml.meaning_id = m.id JOIN labels l ON l.id = ml.label_id
    WHERE e.language_id = 1 AND e.concept_id IN (SELECT value FROM json_each(?1))`;

/** concept id -> why it is unsuitable, or null when it may be the Word of the Day. */
export async function screenConcepts(db, conceptIds) {
  const verdicts = new Map(conceptIds.map((id) => [id, null]));
  if (!verdicts.size) return verdicts;
  const { results } = await db.prepare(SCREEN_SQL).bind(JSON.stringify([...verdicts.keys()])).all();
  const entries = new Map(conceptIds.map((id) => [id, { headword: '', texts: [], labels: [] }]));
  for (const row of results) {
    const entry = entries.get(row.id);
    if (!entry || row.text == null) continue;
    if (row.kind === 'headword') entry.headword = row.text;
    else if (row.kind === 'label') entry.labels.push(row.text);
    else entry.texts.push(row.text);
  }
  for (const [id, entry] of entries) verdicts.set(id, unsuitableReason(entry));
  return verdicts;
}

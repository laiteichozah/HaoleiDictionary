/**
 * SSR word-detail page for SEO — /word/<en|mrh>/<term>
 *
 * Cloudflare Pages Function (dynamic route). Fetches the word from the
 * existing public Worker API, then takes the static index.html (via the
 * ASSETS binding, so nav/footer/modals/CSS/JS never drift out of sync with
 * the real homepage) and injects:
 *   - a real <title>/<meta description>/canonical/Open Graph/JSON-LD block
 *   - a server-rendered word-detail card in #results-container, so crawlers
 *     (and users with JS disabled) see real definition text immediately
 *   - the search input pre-filled with the term
 * script.js then boots normally and re-renders the full interactive detail
 * view on top of this (same code path as any client-side exact search).
 *
 * Words that don't exist return HTTP 404 (with a friendly page) so search
 * engines don't index empty/error content as if it were a real definition.
 *
 * Search phrasing. People search "tomorrow in Mara" and "Pathaihna in English", so the title, the meta
 * description and the page's own <h1> say exactly that, and carry the translation, so the answer is
 * readable in the search result itself. A word without a translation yet never claims one: it is titled
 * as a meaning instead. dictionary/script.js builds the same title (_wordPageTitle) when a word is opened
 * inside the page; a test keeps the two identical.
 *
 * One address per word. The stored headword decides the canonical URL, and a request that differs from it
 * only in letter case (/word/en/Tomorrow for "tomorrow") is a 301 to it, so Google sees one page, not two.
 */

import { edgeCached, pageCacheKey } from '../../_lib/edge-cache.js';
import { upstreamApi } from '../../_lib/private-api.js';
import { serviceIssueFromResponse, servicePage } from '../../_lib/service-status.js';

const API_BASE = 'https://api-worker.example.invalid';
const SITE_NAME = 'Haolei Mara Dictionary';
const TARGET_LANGUAGE = { en: 'Mara', mrh: 'English' };

function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

/** A string for a <script type="application/ld+json"> block: "<" is escaped so no text can close the tag early. */
function jsonForScript(value) {
  return JSON.stringify(value).replace(/</g, '\\u003c');
}

/** The headword a result row is filed under, in the language that was asked for. */
function headwordOf(row, lang) {
  return String((lang === 'en' ? row.english_word : row.mara_word) || '');
}

/** The words a page can honestly offer as the answer: Mara words for an English headword, English words for a Mara one. Each once, in order. */
function translationsOf(results, lang) {
  const seen = new Set();
  const out = [];
  const add = (w) => {
    const t = String(w == null ? '' : w).trim();
    const k = t.toLowerCase();
    if (t && !seen.has(k)) { seen.add(k); out.push(t); }
  };
  for (const r of results) {
    if (lang === 'en') {
      add(r.mara_word);
      for (const m of r.meanings || []) for (const t of m.translations || []) add(t);
    } else {
      add(r.english_word);
    }
  }
  return out;
}

/** "tomorrow in Mara: ti | Haolei Mara Dictionary", or, with no translation yet, "tomorrow — meaning & definition | ...". */
function buildTitle(word, lang, translations) {
  const head = translations.length
    ? `${word} in ${TARGET_LANGUAGE[lang]}: ${translations.slice(0, 2).join(', ')}`
    : `${word} \u2014 meaning & definition`;
  return `${head} | ${SITE_NAME}`;
}

function clip(text, max) {
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  return cut.slice(0, Math.max(cut.lastIndexOf(' '), max >> 1)).replace(/[\s,;:.\u2014-]+$/, '') + '\u2026';
}

/** The sentence a search result shows under the title: the answer first, then the definition. */
function buildDescription(word, lang, translations, firstDef) {
  const answer = translations.length
    ? `${word} in ${TARGET_LANGUAGE[lang]}: ${translations.slice(0, 3).join(', ')}.`
    : `Meaning of ${word} in the Haolei English \u21C4 Mara Dictionary.`;
  const tail = firstDef ? ` ${firstDef}` : ' Translation, definition and example sentences.';
  return clip(answer + tail, 158);
}

function renderWordDetailHtml(data, lang) {
  const isEnToMara = lang === 'en';
  const results = data.results;
  const sourceWord = isEnToMara ? results[0].english_word : results[0].mara_word;

  // Group meanings by part-of-speech across all matching entries, same
  // grouping approach as the client-side _renderWordDetail.
  const order = [];
  const byPos = new Map();
  for (const entry of results) {
    const list = (entry.meanings && entry.meanings.length)
      ? entry.meanings
      : [{
          part_of_speech: entry.part_of_speech,
          definition: entry.definition,
          examples: entry.example_sentence ? [entry.example_sentence] : [],
        }];
    for (const m of list) {
      const pos = m.part_of_speech || entry.part_of_speech || 'other';
      if (!byPos.has(pos)) { byPos.set(pos, { entry, items: [] }); order.push(pos); }
      byPos.get(pos).items.push(m);
    }
  }

  let html = `<div class="dict-entry dict-entry-detail">`;
  html += `<div class="dict-entry-header"><h1 class="dict-word dict-word-lg">${escapeHtml(sourceWord)}</h1></div>`;

  for (const pos of order) {
    const { entry, items } = byPos.get(pos);
    const translation = isEnToMara ? entry.mara_word : entry.english_word;
    html += `<div class="dict-pos-section">`;
    html += `<h2 class="dict-pos-heading">${escapeHtml(pos)}</h2>`;
    html += `<div class="dict-translation-block">`;
    html += `<div class="dict-translation-label">${isEnToMara ? 'Mara' : 'English'}</div>`;
    html += `<div class="dict-translation">${escapeHtml(translation || '—')}</div>`;
    html += `</div>`;
    for (const m of items) {
      if (m.definition) html += `<div class="dict-definition">${escapeHtml(m.definition)}</div>`;
      if (Array.isArray(m.translations) && m.translations.length) {
        html += `<div class="dict-meaning-mara"><span class="dict-meaning-mara-label">Mara</span>`
          + m.translations.map(w => `<span class="dict-meaning-mara-word">${escapeHtml(w)}</span>`).join('')
          + `</div>`;
      }
      if (m.examples && m.examples[0]) html += `<div class="dict-example">“${escapeHtml(m.examples[0])}”</div>`;
    }
    html += `</div>`;
  }

  html += `</div>`;

  const firstDef = results.map(r => r.definition).find(Boolean) || '';
  return { html, sourceWord, firstDef };
}

function renderNotFoundHtml(term) {
  return `<div class="empty-state">
    <div class="empty-state-icon">🔍</div>
    <div class="empty-state-text">No results for “${escapeHtml(term)}”</div>
    <div class="empty-state-hint">Check your spelling or try searching in the other direction.</div>
  </div>`;
}

/**
 * A word page is the same for every visitor, so it is built once per data centre and then served from that data centre's cache:
 * 15 minutes for a word, 2 minutes for a genuine miss, 5 minutes for a letter-case redirect.
 * Every build is a call to the Worker and so a D1 query; a crawler that walks the sitemap would otherwise cause one per page, every time.
 */
export function onRequestGet(context) {
  if (/\b(GPTBot|ClaudeBot|CCBot|Meta-ExternalAgent|Meta-WebIndexer|Bytespider|PerplexityBot)\b/i.test(context.request.headers.get('User-Agent')||'')) return new Response('Automated collection is not authorized',{status:403,headers:{'Cache-Control':'no-store'}});
  const cacheRequest=context.env?.DICTIONARY_INTERNAL_TOKEN ? new Request(context.request.url) : context.request;
  return edgeCached(cacheRequest, context, () => renderWordPage(context), {
    report: true,
    key: pageCacheKey(context.request, context.env?.DICTIONARY_CACHE_EPOCH),
    statuses: [200, 301, 404],
    ttl: (res) => res.status === 200 ? 900 : res.status === 404 ? 120 : 300,
  });
}

async function renderWordPage(context) {
  const { params, request, env } = context;
  const lang = String(params.lang || '').toLowerCase();
  // The path segment arrives still percent-encoded ("go%20out%20with%20sb", "be%2Fgo%20bananas"): decode it, or every phrase,
  // phrasal verb and idiom is looked up under a name that does not exist and gets a 404 with a wrong title.
  let term = String(params.term || '').trim();
  try { term = decodeURIComponent(term).trim(); } catch (_) { /* a broken escape: use the text as it came */ }

  if ((lang !== 'en' && lang !== 'mrh') || !term || term.length > 100) {
    return new Response('Not found', { status: 404 });
  }

  const apiUrl = `${API_BASE}/api/word?q=${encodeURIComponent(term)}&lang=${lang}`;
  let data;
  let cacheable;
  try {
    const res = await upstreamApi(context,new URL(apiUrl).pathname+new URL(apiUrl).search,request);
    if (!res.ok) return unavailable(context, await serviceIssueFromResponse(res, context.request), term, lang);
    data = await res.json();
    if (!Array.isArray(data.results)) return unavailable(context, { kind: 'unavailable' }, term, lang);
    cacheable = !/no-store|private/i.test(res.headers.get('Cache-Control') || '');
  } catch (_) {
    return unavailable(context, { kind: 'unavailable' }, term, lang);
  }

  const found = data.results.length > 0;

  const pageUrl = new URL(request.url);

  // One address per word: the headword as it is stored decides the URL. Looking a word up ignores letter case, so
  // /word/en/Tomorrow and /word/en/tomorrow both find it; the one that is not the stored spelling is a permanent redirect.
  let canonicalTerm = term;
  if (found) {
    const stored = headwordOf(data.results[0], lang);
    if (stored && stored.toLowerCase() === term.toLowerCase()) canonicalTerm = stored;
  }
  const wordUrl = `${pageUrl.origin}/word/${lang}/${encodeURIComponent(canonicalTerm)}`;
  if (found && canonicalTerm !== term) {
    return new Response(null, { status: 301, headers: { Location: wordUrl, 'Cache-Control': cacheable ? 'public, max-age=60' : 'no-store' } });
  }

  // Pull the real homepage so nav/footer/modals/CSS/JS always match it exactly.
  const assetUrl = new URL('/', request.url);
  let html;
  try {
    const baseRes = await env.ASSETS.fetch(new Request(assetUrl));
    if (!baseRes.ok) return unavailable(context, { kind: 'unavailable' }, term, lang);
    html = await baseRes.text();
  } catch (_) {
    return unavailable(context, { kind: 'unavailable' }, term, lang);
  }

  let title, description, bodyHtml, sourceWord, jsonLd = [];
  if (found) {
    let firstDef;
    ({ html: bodyHtml, sourceWord, firstDef } = renderWordDetailHtml(data, lang));
    const translations = translationsOf(data.results, lang);
    title = buildTitle(sourceWord, lang, translations);
    description = buildDescription(sourceWord, lang, translations, firstDef);
    jsonLd = [
      {
        '@context': 'https://schema.org',
        '@type': 'DefinedTerm',
        name: sourceWord,
        url: wordUrl,
        inLanguage: lang,
        description: firstDef || description,
        inDefinedTermSet: {
          '@type': 'DefinedTermSet',
          name: 'Haolei \u2014 English \u21C4 Mara Dictionary',
          url: pageUrl.origin + '/',
        },
      },
      {
        '@context': 'https://schema.org',
        '@type': 'BreadcrumbList',
        itemListElement: [
          { '@type': 'ListItem', position: 1, name: 'Haolei Dictionary', item: pageUrl.origin + '/' },
          { '@type': 'ListItem', position: 2, name: `${sourceWord} in ${TARGET_LANGUAGE[lang]}`, item: wordUrl },
        ],
      },
    ];
  } else {
    sourceWord = term;
    title = `${term} \u2014 ${SITE_NAME}`;
    description = `No definition found for "${term}" yet in the English \u21C4 Mara Dictionary.`;
    bodyHtml = renderNotFoundHtml(term);
  }

  // index.html references style.css/script.js with relative paths (fine at
  // "/", broken two segments deep at "/word/<lang>/<term>") — rewrite to
  // absolute so they still resolve correctly from this nested route.
  html = html
    .replace('href="style.css"', 'href="/style.css"')
    .replace('src="script.js"', 'src="/script.js"');

  // ── Head injections ──
  html = html.replace(/<title>[\s\S]*?<\/title>/, () => `<title>${escapeHtml(title)}</title>`);
  html = html.replace(
    /<meta name="description" content="[^"]*">/,
    () => `<meta name="description" content="${escapeHtml(description)}">`
  );
  // A word that is not there is a 404 and says so ("noindex"); it gets no canonical link or social card.
  const headExtras = (found ? [
    `<link rel="canonical" href="${wordUrl}">`,
    `<meta property="og:type" content="website">`,
    `<meta property="og:site_name" content="${escapeHtml(SITE_NAME)}">`,
    `<meta property="og:title" content="${escapeHtml(title)}">`,
    `<meta property="og:description" content="${escapeHtml(description)}">`,
    `<meta property="og:url" content="${wordUrl}">`,
    ...jsonLd.map(block => `<script type="application/ld+json">${jsonForScript(block)}</script>`),
  ] : [
    `<meta name="robots" content="noindex">`,
  ]).join('\n  ');
  html = html.replace('</head>', () => `  ${headExtras}\n</head>`);

  // ── Body injections ──
  html = html.replace(
    '<div id="results-container" class="results-area"></div>',
    () => `<div id="results-container" class="results-area">${bodyHtml}</div>`
  );
  if (found) {
    html = html.replace(
      '<div id="results-count" class="results-meta hidden"></div>',
      () => `<div id="results-count" class="results-meta">Definition of “${escapeHtml(sourceWord)}”</div>`
    );
  }
  html = html.replace(
    /(<input\s+id="search-input"[^>]*?)>/,
    (_, input) => `${input} value="${escapeHtml(term)}">`
  );
  if (lang === 'mrh') {
    html = html
      .replace('class="lang-btn active" data-lang="en"', 'class="lang-btn" data-lang="en"')
      .replace('class="lang-btn" data-lang="mrh"', 'class="lang-btn active" data-lang="mrh"');
  }

  // Reuse the API response on initial page load, including an empty exact lookup. Subsequent
  // searches still use the normal API and offline paths. Escape this non-executable JSON as well.
  html = html.replace('</body>', () =>
    `<script type="application/json" id="initial-word-data">${jsonForScript({ query: term, lang, data })}</script>\n</body>`);

  return new Response(html, {
    status: found ? 200 : 404,
    headers: { 'Content-Type': 'text/html;charset=UTF-8', 'Cache-Control': cacheable ? 'public, max-age=60' : 'no-store' },
  });
}

// Keep the normal search shell so previously saved browser results remain usable.
async function unavailable(context, issue, term, lang) {
  // Fetch static assets only. Never retry the failed D1 read.
  try {
    const base = await context.env.ASSETS.fetch(new Request(new URL('/', context.request.url)));
    if (!base.ok) return servicePage(issue, context.request);
    let html = await base.text();
    const service = globalThis.HaoleiServiceStatus;
    const safeIssue = service.normalize(issue);
    const reset = safeIssue.kind === 'quota' ? Date.parse(safeIssue.resetAt) : 0;
    const retryAfter = reset ? Math.max(1, Math.ceil((reset - Date.now()) / 1000)) : 60;
    html = html.replace('href="style.css"', 'href="/style.css"').replace('src="script.js"', 'src="/script.js"');
    html = html.replace(/<title>[\s\S]*?<\/title>/, '<title>Dictionary temporarily unavailable — Haolei</title>');
    html = html.replace('</head>', '<meta name="robots" content="noindex">\n</head>');
    const retryHref = '/' + new URL(context.request.url).pathname.replace(/^\/+/, '');
    html = html.replace('<div id="results-container" class="results-area"></div>',
      () => '<div id="results-container" class="results-area">' + service.render(safeIssue, { retryHref }) + '</div>');
    html = html.replace(/(<input\s+id="search-input"[^>]*?)>/, (_, input) => input + ' value="' + escapeHtml(term) + '">');
    html = html.replace('</body>', () => '<script type="application/json" id="initial-service-issue">' +
      jsonForScript({ query: term, lang, issue: safeIssue }) + '</script>\n</body>');
    return new Response(html, { status: 503, headers: {
      'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
      'Retry-After': String(retryAfter), 'X-Robots-Tag': 'noindex',
    } });
  } catch (_) { return servicePage(issue, context.request); }
}

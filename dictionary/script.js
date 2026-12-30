/**
 * English ⇄ Mara Dictionary — Frontend Application
 *
 * Features:
 *  - Instant search with debounce
 *  - Autocomplete suggestions dropdown
 *  - URL routing (?q=word&lang=en) for shareable/bookmarkable links
 *  - Exact word lookup with grouped POS + related words
 *  - Alphabet browse (A–Z)
 *  - Share button per entry
 *  - Keyboard shortcut: / to focus search
 *  - Cookie notice (shown once)
 *  - Offline-first caching (IndexedDB)
 *  - Recent search history
 *
 * Modules:
 *  - Config, Cache, Network, API, RecentSearches, CookieConsent, UI, App
 */

'use strict';

// ─── Config ──────────────────────────────────────────────────────────
const Config = Object.freeze({
  API_BASE: '/web-api',

  DEBOUNCE_MS:        300,
  SUGGEST_DEBOUNCE:   150,
  CACHE_TTL_MS:       24 * 60 * 60 * 1000,
  MAX_RECENT:         20,
  MIN_QUERY_LENGTH:   1,
  DB_NAME:            'HaoleiCache',
  DB_VERSION:         2,
  STORE_NAME:         'searches',
  RECENT_KEY:         'mara_dict_recent',
  COOKIE_ACCEPTED:    'mara_dict_cookie_ok',
  ONLINE_CHECK_INTERVAL: 10_000,
});


// ─── Cache (IndexedDB) ──────────────────────────────────────────────
const Cache = (() => {
  let db = null;

  function open() {
    return new Promise((resolve, reject) => {
      if (db) return resolve(db);
      const req = indexedDB.open(Config.DB_NAME, Config.DB_VERSION);
      req.onupgradeneeded = (e) => {
        const idb = e.target.result;
        // v1: searches store — per-query cache
        if (!idb.objectStoreNames.contains(Config.STORE_NAME)) {
          const store = idb.createObjectStore(Config.STORE_NAME, { keyPath: 'cacheKey' });
          store.createIndex('timestamp', 'timestamp', { unique: false });
        }
        // v2: words store. Nothing writes or reads it any more (the background delta sync that filled it was removed);
        // it stays only so DB_VERSION does not change and browsers that already have it need no upgrade.
        if (!idb.objectStoreNames.contains('words')) {
          const wStore = idb.createObjectStore('words', { keyPath: 'id' });
          wStore.createIndex('english_word', 'english_word', { unique: false });
          wStore.createIndex('mara_word', 'mara_word', { unique: false });
          wStore.createIndex('updated_at', 'updated_at', { unique: false });
        }
      };
      req.onsuccess = (e) => { db = e.target.result; resolve(db); };
      req.onerror = (e) => reject(e.target.error);
    });
  }

  function buildKey(query, lang) {
    return `${lang}:${query.toLowerCase().trim()}`;
  }

  async function put(query, lang, data) {
    try {
      const store = (await open())
        .transaction(Config.STORE_NAME, 'readwrite')
        .objectStore(Config.STORE_NAME);
      store.put({
        cacheKey:  buildKey(query, lang),
        query:     query.toLowerCase().trim(),
        lang, data,
        timestamp: Date.now(),
      });
    } catch { /* ignore */ }
  }

  async function get(query, lang) {
    try {
      const store = (await open())
        .transaction(Config.STORE_NAME, 'readonly')
        .objectStore(Config.STORE_NAME);
      return new Promise((resolve) => {
        const req = store.get(buildKey(query, lang));
        req.onsuccess = () => {
          const record = req.result;
          if (!record) return resolve(null);
          if (Date.now() - record.timestamp > Config.CACHE_TTL_MS) {
            _deleteKey(record.cacheKey);
            return resolve(null);
          }
          resolve(record);
        };
        req.onerror = () => resolve(null);
      });
    } catch { return null; }
  }

  async function _deleteKey(key) {
    try {
      const store = (await open())
        .transaction(Config.STORE_NAME, 'readwrite')
        .objectStore(Config.STORE_NAME);
      store.delete(key);
    } catch { /* ignore */ }
  }

  async function purgeExpired() {
    try {
      const store = (await open())
        .transaction(Config.STORE_NAME, 'readwrite')
        .objectStore(Config.STORE_NAME);
      const req = store.openCursor();
      req.onsuccess = (e) => {
        const cursor = e.target.result;
        if (!cursor) return;
        if (Date.now() - cursor.value.timestamp > Config.CACHE_TTL_MS) cursor.delete();
        cursor.continue();
      };
    } catch { /* ignore */ }
  }

  return { open, put, get, purgeExpired };
})();


// ─── Network ─────────────────────────────────────────────────────────
const Network = (() => {
  let _online = navigator.onLine;
  const _listeners = [];

  function isOnline() { return _online; }
  function onChange(fn) { _listeners.push(fn); }
  function _notify() { _listeners.forEach((fn) => fn(_online)); }

  function init() {
    window.addEventListener('online',  () => { _online = true;  _notify(); });
    window.addEventListener('offline', () => { _online = false; _notify(); });
    setInterval(async () => {
      // Ask the server only while we believe we are OFFLINE, to notice the connection coming back. While online the
      // browser's own 'online'/'offline' events are enough; polling regardless cost every open tab ~8,600 requests a day
      // against the Worker's shared daily request quota.
      if (_online) return;
      try {
        const r = await fetch(`${Config.API_BASE}/api/health`, {
          method: 'HEAD', cache: 'no-store', signal: AbortSignal.timeout(4000),
        });
        if (!_online && r.ok) { _online = true; _notify(); }
      } catch {
        if (_online && !navigator.onLine) { _online = false; _notify(); }
      }
    }, Config.ONLINE_CHECK_INTERVAL);
  }

  return { isOnline, onChange, init };
})();


// ─── API ─────────────────────────────────────────────────────────────
const API = (() => {
  let _controller = null;
  let _quotaIssue = null;

  function rememberIssue(issue) {
    if (issue?.kind === 'quota' && Date.parse(issue.resetAt) > Date.now()) _quotaIssue = issue;
    return issue;
  }

  function knownQuota() {
    if (_quotaIssue && Date.parse(_quotaIssue.resetAt) <= Date.now()) _quotaIssue = null;
    return _quotaIssue;
  }

  async function readIssue(res) {
    return rememberIssue(globalThis.HaoleiServiceStatus
      ? await globalThis.HaoleiServiceStatus.fromResponse(res)
      : { kind: res.status === 429 ? 'rate' : 'unavailable' });
  }

  function cachedResults(record) {
    return Array.isArray(record?.data) && record.data.length ? record.data : null;
  }

  async function search(query, lang, explicit = false) {
    query = query.trim();
    if (query.length < Config.MIN_QUERY_LENGTH) return { results: [], fromCache: false };

    if (_controller) _controller.abort();
    _controller = new AbortController();

    const cached = cachedResults(await Cache.get(query, lang));

    if (!Network.isOnline()) {
      return cached
        ? { results: cached, fromCache: true }
        : { results: [], fromCache: false, offline: true };
    }

    // While a verified quota lock is known, do not hammer D1 on every
    // keystroke. A deliberate search submission still checks once (e.g.
    // the answer may already exist in the Workers edge cache).
    if (!explicit && knownQuota()) {
      return cached ? { results: cached, fromCache: true }
        : { results: [], fromCache: false, error: knownQuota() };
    }

    try {
      const url = `${Config.API_BASE}/api/search?q=${encodeURIComponent(query)}&lang=${lang}`;
      const res = await fetch(url, {
        signal: _controller.signal,
        headers: { 'Accept': 'application/json' },
      });
      if (!res.ok) {
        const issue = await readIssue(res);
        return cached ? { results: cached, fromCache: true }
          : { results: [], fromCache: false, error: issue };
      }
      const json = await res.json();
      const results = json.results || json.data || json;
      if (!Array.isArray(results) || json.error) throw new Error('Invalid dictionary response');
      Cache.put(query, lang, results);
      return { results, fromCache: false };
    } catch (err) {
      if (err.name === 'AbortError') throw err;
      if (cached) return { results: cached, fromCache: true };
      return { results: [], fromCache: false, error: { kind: Network.isOnline() ? 'unavailable' : 'offline' } };
    }
  }

  // One metadata-only headword list for both languages, per tab. Do not
  // persist old approved words beyond this five-minute freshness window.
  let headwordIndex = null, headwordExpires = 0, headwordRetry = 0, headwordPending = null, headwordUnavailableUntil = 0;
  const headwordFold = word => word.replace(/[A-Z]/g, c=>c.toLowerCase());
  function headwordBinary(a,b) {
    if(a===b)return 0;
    const A=Array.from(a),B=Array.from(b);
    for(let i=0;i<Math.min(A.length,B.length);i++){const d=A[i].codePointAt(0)-B[i].codePointAt(0);if(d)return d;}
    return A.length-B.length;
  }
  async function loadHeadwords() {
    if(Date.now()<headwordExpires && headwordIndex)return headwordIndex;
    // A previously loaded static index remains useful during quota lock,
    // but do not issue another revision/asset request until reset.
    if(knownQuota() || !Network.isOnline())return null;
    if(headwordPending)return headwordPending;
    if(Date.now()<headwordRetry)return null;
    headwordPending=(async()=>{
      try{
        const res=await fetch(`${Config.API_BASE}/api/headword-index`,{signal:AbortSignal.timeout(5000),cache:'no-store'});
        if(!res.ok){if(res.status===503)headwordUnavailableUntil=Date.now()+60000;await readIssue(res);return null;}
        const data=await res.json();
        if(data.schema!==1 || !/^[a-f0-9]{32}$/.test(data.revision||'') ||
          !Array.isArray(data.en)||!Array.isArray(data.mrh) ||
          ![...data.en,...data.mrh].every(w=>typeof w==='string' && w.length>0))return null;
        const prepare=words=>Array.from(new Set(words)).map(word=>({word,key:headwordFold(word)})).sort((a,b)=>headwordBinary(a.key,b.key)||headwordBinary(a.word,b.word));
        headwordIndex={en:prepare(data.en),mrh:prepare(data.mrh)};
        headwordExpires=Date.now()+300000;
        headwordUnavailableUntil=0;
        return headwordIndex;
      }catch{return null;}
      finally{headwordPending=null;headwordRetry=Date.now()+60000;}
    })();
    return headwordPending;
  }
  /** Fetch autocomplete suggestions */
  async function suggest(query, lang) {
    query = query.trim();
    if (query.length < 1 || !['en','mrh'].includes(lang)) return [];
    const index=await loadHeadwords();
    if(index){
      const prefix=headwordFold(query), upper=prefix+String.fromCodePoint(0x10ffff);
      const words=index[lang], matches=[];
      let lo=0,hi=words.length;
      while(lo<hi){const mid=(lo+hi)>>>1;if(headwordBinary(words[mid].key,prefix)<0)lo=mid+1;else hi=mid;}
      for(let i=lo;i<words.length&&words[i].key.startsWith(prefix)&&headwordBinary(words[i].key,upper)<0;i++)matches.push(words[i].word);
      return matches.sort((a,b)=>Array.from(a).length-Array.from(b).length||headwordBinary(a,b)).slice(0,8);
    }
    // Backward-compatible fallback if the index is not deployed or is stale.
    try {
      if (knownQuota() || !Network.isOnline() || Date.now()<headwordUnavailableUntil) return [];
      const url = `${Config.API_BASE}/api/suggest?q=${encodeURIComponent(query)}&lang=${lang}`;
      const res = await fetch(url, { signal: AbortSignal.timeout(3000) });
      if (!res.ok) { await readIssue(res); return []; }
      const json = await res.json();
      return json.suggestions || [];
    } catch { return []; }
  }

  /** Fetch nearest ("did you mean") headwords when a search comes up empty */
  async function nearest(query, lang, limit = 3) {
    query = query.trim();
    if (!query) return [];
    try {
      if (knownQuota() || !Network.isOnline()) return [];
      const url = `${Config.API_BASE}/api/nearest?q=${encodeURIComponent(query)}&lang=${lang}&limit=${limit}`;
      const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
      if (!res.ok) { await readIssue(res); return []; }
      const json = await res.json();
      return json.nearest || [];
    } catch { return []; }
  }

  /** Fetch exact word data (definition page style) */
  async function word(query, lang) {
    query = query.trim();
    if (!query) return null;
    if (!Network.isOnline()) return { error: { kind: 'offline' } };
    try {
      const url = `${Config.API_BASE}/api/word?q=${encodeURIComponent(query)}&lang=${lang}`;
      const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
      if (!res.ok) return { error: await readIssue(res) };
      const json = await res.json();
      if (!Array.isArray(json?.results) || json.error) return { error: { kind: 'unavailable' } };
      return json;
    } catch { return { error: { kind: Network.isOnline() ? 'unavailable' : 'offline' } }; }
  }

  /** Browse words by letter */
  async function browse(letter, lang, page = 1, exclude = '') {
    if (!Network.isOnline()) return { error: { kind: 'offline' } };
    try {
      let url = `${Config.API_BASE}/api/browse?letter=${encodeURIComponent(letter)}&lang=${lang}&page=${page}`;
      if (exclude) url += `&exclude=${encodeURIComponent(exclude)}`;
      const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
      if (!res.ok) return { error: await readIssue(res) };
      const json = await res.json();
      return Array.isArray(json?.words) && !json.error ? json : { error: { kind: 'unavailable' } };
    } catch { return { error: { kind: Network.isOnline() ? 'unavailable' : 'offline' } }; }
  }

  /** Submit improvement suggestion */
  async function submitSuggestion(payload) {
    const res = await fetch(`${Config.API_BASE}/api/suggestions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
      },
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    return data;
  }

  async function publicConfig() {
    const res = await fetch(`${Config.API_BASE}/api/public-config`, {
      headers: { 'Accept': 'application/json' },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return {};
    return await res.json();
  }

  /** The word of the day: the same word the Android app shows on its home screen. null when unavailable. */
  async function wordOfTheDay(explicit = false) {
    if (!explicit && knownQuota()) return { error: knownQuota() };
    try {
      const res = await fetch(`${Config.API_BASE}/api/word-of-the-day`, {
        headers: { 'Accept': 'application/json' },
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) {
        const issue = await readIssue(res);
        return issue.kind === 'quota' ? { error: issue } : null;
      }
      const data = await res.json();
      return data && data.english_word ? data : null;
    } catch { return null; }
  }

  return { search, suggest, nearest, word, browse, submitSuggestion, publicConfig, wordOfTheDay, rememberIssue };
})();


// ─── Recent Searches ─────────────────────────────────────────────────
const RecentSearches = (() => {
  function _load() {
    try { return JSON.parse(localStorage.getItem(Config.RECENT_KEY)) || []; } catch { return []; }
  }
  function _save(list) {
    try { localStorage.setItem(Config.RECENT_KEY, JSON.stringify(list)); } catch { /* ignore */ }
  }
  function add(query, lang) {
    const q = query.trim().toLowerCase();
    if (!q) return;
    let list = _load().filter((item) => !(item.q === q && item.lang === lang));
    list.unshift({ q, lang, ts: Date.now() });
    if (list.length > Config.MAX_RECENT) list = list.slice(0, Config.MAX_RECENT);
    _save(list);
  }
  function getAll() { return _load(); }
  function clear() { _save([]); }
  return { add, getAll, clear };
})();


// ─── Cookie notice ───────────────────────────────────────────────────
// An information notice, shown once: the site keeps only what it needs (cached searches, the theme) in this browser. The site shows no ads.
// Whatever an older version of the notice stored under Config.COOKIE_ACCEPTED ('1', 'all' or 'essential') counts as seen.
const CookieConsent = (() => {
  function seen() {
    try { return !!localStorage.getItem(Config.COOKIE_ACCEPTED); } catch { return false; }
  }

  function init() {
    if (seen()) return;
    const banner = document.getElementById('cookie-banner');
    if (!banner) return;
    banner.classList.remove('hidden');
    document.getElementById('cookie-accept').addEventListener('click', () => {
      try { localStorage.setItem(Config.COOKIE_ACCEPTED, 'ok'); } catch { /* storage blocked: the notice stays away until the page closes */ }
      banner.classList.add('hidden');
    });
  }
  return { init };
})();


// ─── UI ──────────────────────────────────────────────────────────────
const UI = (() => {
  // DOM refs
  const $searchInput      = document.getElementById('search-input');
  const $searchClearBtn   = document.getElementById('search-clear-btn');
  const $searchForm       = document.getElementById('search-form');
  const $resultsContainer = document.getElementById('results-container');
  const $resultsCount     = document.getElementById('results-count');
  const $statusMessage    = document.getElementById('status-message');
  const $offlineBadge     = document.getElementById('offline-badge');
  const $recentSection    = document.getElementById('recent-section');
  const $recentList       = document.getElementById('recent-list');
  const $langBtns         = document.querySelectorAll('.lang-btn');
  const $langLabel        = document.getElementById('lang-label');
  const $suggestList      = document.getElementById('suggestions-list');
  const $alphabetBar      = document.getElementById('alphabet-bar');
  const $browseResults    = document.getElementById('browse-results');
  const $alphabetSection  = document.getElementById('alphabet-browser');
  const $suggestModal     = document.getElementById('suggest-modal');
  const $footerSuggest    = document.getElementById('footer-suggest-link');

  let _currentLang    = 'en';
  let _debounceTimer  = null;
  let _suggestTimer   = null;
  let _lastQuery      = '';
  let _searchToken = 0;
  let _browseToken = 0;
  let _suggestIdx     = -1;
  let _suggestContext = null;
  let _turnstileToken = '';
  let _turnstileWidgetId = null;
  let _turnstileSiteKey = '';

  // ── Helpers ──

  function _escapeHtml(str) {
    if (!str) return '';
    return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
              .replace(/"/g, '&quot;').replace(/'/g, '&#039;');
  }

  // The Mara words recorded for ONE sense of a word ("meanings[].translations").
  // A word with several senses can have a different Mara word for each, so this
  // is shown under every definition. When a single-sense word only repeats the
  // headline translation shown above it (skipRepeat), the line is left out.
  function _renderMeaningMara(list, headline, skipRepeat) {
    if (!Array.isArray(list) || list.length === 0) return '';
    if (skipRepeat && list.length === 1 && String(list[0]).trim().toLowerCase() === String(headline || '').trim().toLowerCase()) return '';
    return `<div class="dict-meaning-mara"><span class="dict-meaning-mara-label">Mara</span>${list.map(w => `<span class="dict-meaning-mara-word">${_escapeHtml(w)}</span>`).join('')}</div>`;
  }

  // ── Listen (text to speech) ──
  // The browser's own speech engine reads the English headword aloud. Mara has no voice yet, so its button is shown disabled
  // ("coming soon"), as in the Android app.
  const _canSpeak = typeof window !== 'undefined' && 'speechSynthesis' in window && typeof window.SpeechSynthesisUtterance === 'function';
  const _SPEAKER_ICON = '<svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M3 10v4h4l5 4V6L7 10H3zm13.5 2a4.5 4.5 0 0 0-2.5-4v8a4.5 4.5 0 0 0 2.5-4zM14 3.2v2.1a7 7 0 0 1 0 13.4v2.1a9 9 0 0 0 0-17.6z"/></svg>';

  /** A headword the way a person says it: "sth" / "sb" spelled out, brackets dropped and a slash read as "or". */
  function _speakableText(text) {
    return String(text || '')
      .replace(/\bsth\b/gi, 'something').replace(/\bsb\b/gi, 'somebody')
      .replace(/[()]/g, ' ').replace(/\s*\/\s*/g, ' or ').replace(/\s+/g, ' ').trim();
  }

  /** An installed English voice, the device's own (offline) ones first, then US, then UK. */
  function _englishVoice() {
    const voices = (window.speechSynthesis.getVoices && window.speechSynthesis.getVoices()) || [];
    const rank = (v) => (v.localService ? 0 : 10) + (/^en[-_]US$/i.test(v.lang) ? 0 : /^en[-_]GB$/i.test(v.lang) ? 1 : 2);
    return voices.filter((v) => /^en([-_]|$)/i.test(v.lang)).sort((a, b) => rank(a) - rank(b))[0] || null;
  }

  /** Reads the text aloud; pressing the button again while it speaks stops it. */
  function _toggleSpeech(btn, text) {
    const synth = window.speechSynthesis;
    if (btn.classList.contains('is-speaking')) { synth.cancel(); return; }
    synth.cancel();
    const utterance = new SpeechSynthesisUtterance(_speakableText(text));
    utterance.lang = 'en-US';
    const voice = _englishVoice();
    if (voice) { utterance.voice = voice; utterance.lang = voice.lang; }
    utterance.rate = 0.9;
    const done = () => { btn.classList.remove('is-speaking'); btn.setAttribute('aria-pressed', 'false'); };
    utterance.onend = done;
    utterance.onerror = done;
    btn.classList.add('is-speaking');
    btn.setAttribute('aria-pressed', 'true');
    synth.speak(utterance);
  }

  /**
   * The Listen row of a word page: ONE button, for the language of the headword. English -> Mara shows the English button (read by the
   * browser's speech engine); Mara -> English shows the Mara button, disabled and marked coming soon (there is no Mara voice yet). The two
   * are never shown together, as in the Android app.
   */
  function _listenButtonsHtml(lang, word) {
    const button = lang === 'en'
      ? `<button type="button" class="dict-listen-btn" data-action="listen-english" data-text="${_escapeHtml(word)}" aria-pressed="false"${_canSpeak ? '' : ' disabled title="This browser cannot read text aloud"'}>${_SPEAKER_ICON}<span>Listen in English</span></button>`
      : `<button type="button" class="dict-listen-btn" disabled>${_SPEAKER_ICON}<span>Listen in Mara \u00b7 coming soon</span></button>`;
    return `<div class="dict-listen">${button}</div>`;
  }

  function _setStatus(text, type = 'info') {
    $statusMessage.textContent = text;
    $statusMessage.className = `alert ${type}`;
    $statusMessage.classList.remove('hidden');
  }

  function _clearStatus() {
    $statusMessage.classList.add('hidden');
    $statusMessage.textContent = '';
    $resultsCount.classList.add('hidden');
  }

  function _showLoading() {
    $resultsContainer.innerHTML = `<div class="loading-spinner"><div class="spinner"></div></div>`;
  }

  function _renderServiceProblem(container, issue, retry) {
    const service = globalThis.HaoleiServiceStatus;
    if (container === $resultsContainer) {
      _clearStatus();
      if ($resultsCount) $resultsCount.classList.add('hidden');
    }
    if (service) {
      container.innerHTML = service.render(issue, { id: container === $resultsContainer ? 'search-service-heading' : 'browse-service-heading' });
      service.wire(container, retry);
    } else {
      // When an old cached shell lacks the new renderer, still never claim
      // that a failed request proves the dictionary has no matching word.
      container.innerHTML = '<div class="empty-state"><p>Dictionary temporarily unavailable.</p><button type="button" data-service-retry>Try again</button></div>';
      container.querySelector('[data-service-retry]')?.addEventListener('click', retry);
    }
  }

  function _renderSearchProblem(query, issue) {
    _renderServiceProblem($resultsContainer, issue, () => {
      _lastQuery = '';
      _executeSearch(query, true);
    });
  }

  // The SSR word page has already made the failed request. Display locally
  // saved results if available, otherwise the status page. Never fetch again on boot.
  async function _recoverWithoutRequest(query, lang, issue, token) {
    const cached = await Cache.get(query, lang);
    if (token !== _searchToken || query !== _lastQuery || lang !== _currentLang) return;
    if (Array.isArray(cached?.data) && cached.data.length) {
      _renderResults(cached.data, lang, true);
    } else {
      _renderSearchProblem(query, issue);
    }
  }

  function _updateClearButton() {
    if (!$searchClearBtn) return;
    $searchClearBtn.classList.toggle('hidden', $searchInput.value.length === 0);
  }

  function _clearSearch() {
    $searchInput.value = '';
    _updateClearButton();
    _hideSuggestions();
    $searchInput.focus();
    _executeSearch('');
  }

  // ── URL Routing ──
  // Canonical, crawlable form is /word/<lang>/<term> (server-rendered by a
  // Pages Function for SEO); the legacy /?q=<term>&lang=<lang> query-string
  // form is still accepted on read so old shared links keep working.

  function _pushState(query, lang) {
    const url = query ? `/word/${lang}/${encodeURIComponent(query)}` : '/';
    history.pushState({ q: query, lang }, '', url);
  }

  function _readURL() {
    const pathMatch = window.location.pathname.match(/^\/word\/(en|mrh)\/([^/]+)\/?$/);
    if (pathMatch) {
      return { q: decodeURIComponent(pathMatch[2]), lang: pathMatch[1] };
    }
    const params = new URLSearchParams(window.location.search);
    return {
      q:    params.get('q') || '',
      lang: params.get('lang') || 'en',
    };
  }

  // ── Autocomplete ──

  function _showSuggestions(items) {
    if (!items.length) { _hideSuggestions(); return; }
    _suggestIdx = -1;
    $suggestList.innerHTML = items.map((word, i) =>
      `<li role="option" class="suggestion-item" data-index="${i}" data-word="${_escapeHtml(word)}">${_escapeHtml(word)}</li>`
    ).join('');
    $suggestList.classList.remove('hidden');
  }

  function _hideSuggestions() {
    $suggestList.classList.add('hidden');
    $suggestList.innerHTML = '';
    _suggestIdx = -1;
  }

  function _navigateSuggestions(direction) {
    const items = $suggestList.querySelectorAll('.suggestion-item');
    if (!items.length) return;
    items.forEach(el => el.classList.remove('active'));
    _suggestIdx += direction;
    if (_suggestIdx < 0) _suggestIdx = items.length - 1;
    if (_suggestIdx >= items.length) _suggestIdx = 0;
    items[_suggestIdx].classList.add('active');
    $searchInput.value = items[_suggestIdx].dataset.word;
  }

  // ── Share URL ──

  function _shareURL(word, lang) {
    return `${window.location.origin}/word/${lang}/${encodeURIComponent(word)}`;
  }

  // ── Page title of a word ──
  // The same title the server puts on /word/<lang>/<word> (functions/word/[lang]/[term].js, buildTitle): people search
  // "tomorrow in Mara" and "Pathaihna in English", so the title says that and carries the answer. A word with no
  // translation yet is titled as a meaning, never as a translation it does not have. A test keeps the two identical.

  function _wordPageTitle(results, lang, word) {
    const seen = new Set();
    const translations = [];
    const add = (w) => {
      const t = String(w == null ? '' : w).trim();
      if (t && !seen.has(t.toLowerCase())) { seen.add(t.toLowerCase()); translations.push(t); }
    };
    results.forEach((r) => {
      if (lang === 'en') {
        add(r.mara_word);
        (r.meanings || []).forEach((m) => (m.translations || []).forEach(add));
      } else {
        add(r.english_word);
      }
    });
    const head = translations.length
      ? `${word} in ${lang === 'en' ? 'Mara' : 'English'}: ${translations.slice(0, 2).join(', ')}`
      : `${word} — meaning & definition`;
    return `${head} | Haolei Mara Dictionary`;
  }

  function _copyToClipboard(text) {
    navigator.clipboard.writeText(text).then(() => {
      _setStatus('Link copied to clipboard!', 'info');
      setTimeout(_clearStatus, 2000);
    }).catch(() => {
      prompt('Copy this link:', text);
    });
  }

  function _closeSuggestModal() {
    if (!$suggestModal) return;
    $suggestModal.classList.add('hidden');
    document.body.style.overflow = '';
    if (window.turnstile && _turnstileWidgetId !== null) {
      window.turnstile.reset(_turnstileWidgetId);
      _turnstileToken = '';
    }
  }

  async function _ensureTurnstile() {
    if (!_turnstileSiteKey) {
      try {
        const cfg = await API.publicConfig();
        _turnstileSiteKey = String(cfg.turnstile_site_key || '').trim();
      } catch {
        _turnstileSiteKey = '';
      }
    }

    if (!_turnstileSiteKey) {
      const errEl = document.getElementById('suggest-error');
      if (errEl) {
        errEl.textContent = 'Verification is not configured. Please try again later.';
        errEl.classList.remove('hidden');
      }
      return;
    }

    if (!window.turnstile) return;
    const target = document.getElementById('suggest-turnstile');
    if (!target) return;
    if (_turnstileWidgetId !== null) {
      window.turnstile.reset(_turnstileWidgetId);
      _turnstileToken = '';
      return;
    }

    _turnstileWidgetId = window.turnstile.render('#suggest-turnstile', {
      sitekey: _turnstileSiteKey,
      theme: document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light',
      callback: (token) => {
        _turnstileToken = token || '';
      },
      'expired-callback': () => {
        _turnstileToken = '';
      },
      'error-callback': () => {
        _turnstileToken = '';
      },
    });
  }

  function _openSuggestModal(context) {
    if (!$suggestModal) return;
    _suggestContext = context || null;

    const sourceWordInput = document.getElementById('suggest-source-word');
    const languageInput = document.getElementById('suggest-language');
    const translationInput = document.getElementById('suggest-translation');
    const definitionInput = document.getElementById('suggest-definition');
    const exampleInput = document.getElementById('suggest-example');
    const notesInput = document.getElementById('suggest-notes');
    const nameInput = document.getElementById('suggest-name');
    const emailInput = document.getElementById('suggest-email');
    const errEl = document.getElementById('suggest-error');
    const okEl = document.getElementById('suggest-success');

    sourceWordInput.value = context?.source_word || $searchInput.value.trim() || '';
    languageInput.value = (context?.source_lang || _currentLang) === 'en' ? 'English → Mara' : 'Mara → English';
    translationInput.value = context?.translation || '';

    definitionInput.value = '';
    exampleInput.value = '';
    notesInput.value = '';
    nameInput.value = '';
    emailInput.value = '';
    errEl.classList.add('hidden');
    errEl.textContent = '';
    okEl.classList.add('hidden');
    okEl.textContent = '';

    $suggestModal.classList.remove('hidden');
    document.body.style.overflow = 'hidden';
    void _ensureTurnstile();
    definitionInput.focus();
  }

  async function _submitSuggestion() {
    const errEl = document.getElementById('suggest-error');
    const okEl = document.getElementById('suggest-success');
    const submitBtn = document.getElementById('suggest-submit');

    const payload = {
      source_word: (_suggestContext?.source_word || document.getElementById('suggest-source-word').value || '').trim(),
      source_lang: (_suggestContext?.source_lang || _currentLang).trim(),
      english_word: (_suggestContext?.english_word || '').trim() || null,
      mara_word: (_suggestContext?.mara_word || '').trim() || null,
      suggested_definition: document.getElementById('suggest-definition').value.trim(),
      suggested_example: document.getElementById('suggest-example').value.trim() || null,
      notes: document.getElementById('suggest-notes').value.trim() || null,
      submitter_name: document.getElementById('suggest-name').value.trim() || null,
      submitter_email: document.getElementById('suggest-email').value.trim() || null,
      turnstile_token: _turnstileToken,
    };

    errEl.classList.add('hidden');
    errEl.textContent = '';
    okEl.classList.add('hidden');
    okEl.textContent = '';

    if (!payload.source_word || !payload.suggested_definition) {
      errEl.textContent = 'Word and suggested meaning are required.';
      errEl.classList.remove('hidden');
      return;
    }

    if (!payload.turnstile_token) {
      errEl.textContent = 'Please complete Turnstile verification.';
      errEl.classList.remove('hidden');
      return;
    }

    submitBtn.disabled = true;
    submitBtn.textContent = 'Submitting...';
    try {
      await API.submitSuggestion(payload);
      okEl.textContent = 'Thanks! Your suggestion has been submitted.';
      okEl.classList.remove('hidden');
      document.getElementById('suggest-definition').value = '';
      document.getElementById('suggest-example').value = '';
      document.getElementById('suggest-notes').value = '';
      document.getElementById('suggest-name').value = '';
      document.getElementById('suggest-email').value = '';
      if (window.turnstile && _turnstileWidgetId !== null) {
        window.turnstile.reset(_turnstileWidgetId);
        _turnstileToken = '';
      }
    } catch (err) {
      errEl.textContent = err.message || 'Failed to submit suggestion.';
      errEl.classList.remove('hidden');
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = 'Submit suggestion';
    }
  }

  // ── Rendering ──

  function _renderEmpty(query, nearestWords = []) {
    $resultsCount.classList.add('hidden');

    let html = `
      <div class="empty-state">
        <div class="empty-state-icon">\uD83D\uDD0D</div>
        <div class="empty-state-text">No results for \u201c${_escapeHtml(query)}\u201d</div>
        <div class="empty-state-hint">Check your spelling or try searching in the other direction.</div>
    `;

    if (nearestWords.length) {
      html += `
        <div class="empty-suggestions">
          <p class="empty-suggestions-label">Did you mean:</p>
          <div class="dict-related-list empty-suggestions-list">
            ${nearestWords.map(w => `<button class="dict-related-word" data-word="${_escapeHtml(w)}">${_escapeHtml(w)}</button>`).join('')}
          </div>
        </div>
      `;
    }

    html += `
        <button type="button" class="contribute-link contribute-link-primary empty-submit-btn" data-action="suggest-new-word">
          \u270F\uFE0F Submit \u201c${_escapeHtml(query)}\u201d as a new word
        </button>
      </div>
    `;

    $resultsContainer.innerHTML = html;

    $resultsContainer.querySelectorAll('.empty-suggestions .dict-related-word').forEach(btn => {
      btn.addEventListener('click', () => {
        $searchInput.value = btn.dataset.word;
        _lastQuery = '';
        _executeSearch(btn.dataset.word, true);
      });
    });

    const submitBtn = $resultsContainer.querySelector('[data-action="suggest-new-word"]');
    if (submitBtn) {
      submitBtn.addEventListener('click', () => {
        _openSuggestModal({ source_word: query, source_lang: _currentLang });
      });
    }
  }

  // The home screen's hero is the word of the day, like the app's. It is fetched once per page view; if it cannot be
  // loaded the page simply shows the hint below it. A search started meanwhile is never overwritten.
  let _wotdPromise = null;
  let _welcomeToken = null;
  /** What the empty home screen says to do, in the language of the current direction. */
  function _welcomeHint(lang) {
    return lang === 'mrh'
      ? '<p class="welcome-hint">Type a Mara word above to find its English translation.</p>'
      : '<p class="welcome-hint">Type an English word above to find its Mara translation.</p>';
  }

  /**
   * The word of the day card, oriented like the current direction: English -> Mara shows the English word with its Mara word
   * below it, Mara -> English shows the Mara word first with the English word below. A word without a Mara word is shown
   * English-first in either direction.
   */
  function _wotdHtml(w, lang) {
    const mara = lang === 'mrh' && Boolean(w.mara_word);
    const word = mara ? w.mara_word : w.english_word;
    const other = mara ? w.english_word : w.mara_word;
    const initial = (word.match(/\p{L}/u) || [word[0] || ''])[0].toUpperCase();
    return `
      <article class="wotd" data-initial="${_escapeHtml(initial)}" aria-label="Word of the day">
        <span class="wotd-tag">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 2l1.8 5.2L19 9l-5.2 1.8L12 16l-1.8-5.2L5 9l5.2-1.8L12 2zm7 12l.9 2.6L22.5 17.5l-2.6.9L19 21l-.9-2.6-2.6-.9 2.6-.9L19 14zM5 14l.9 2.6 2.6.9-2.6.9L5 21l-.9-2.6L1.5 17.5l2.6-.9L5 14z"/></svg>
          Word of the day
        </span>
        <h2 class="wotd-word"${mara ? ' lang="mrh"' : ''}>${_escapeHtml(word)}</h2>
        ${w.part_of_speech ? `<p class="wotd-pos">${_escapeHtml(w.part_of_speech)}</p>` : ''}
        ${other ? `<p class="wotd-translation" lang="${mara ? 'en' : 'mrh'}">${_escapeHtml(other)}</p>` : ''}
        ${w.definition ? `<p class="wotd-def">${_escapeHtml(w.definition)}</p>` : ''}
        <button type="button" class="wotd-open" data-word="${_escapeHtml(word)}" data-lang="${mara ? 'mrh' : 'en'}">
          View word
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="5" y1="12" x2="19" y2="12"/><polyline points="12 5 19 12 12 19"/></svg>
        </button>
      </article>`;
  }

  function _renderWelcome(explicit = false) {
    $resultsCount.classList.add('hidden');
    const token = {};
    _welcomeToken = token;
    $resultsContainer.innerHTML = '<div class="wotd wotd-loading" aria-hidden="true"></div>';

    if (!_wotdPromise || explicit) _wotdPromise = API.wordOfTheDay(explicit);
    _wotdPromise.then((w) => {
      // only if this welcome is still on screen (the visitor may have searched meanwhile)
      if (_welcomeToken !== token || !$resultsContainer.querySelector('.wotd-loading')) return;
      if (w?.error?.kind === 'quota') {
        _renderServiceProblem($resultsContainer, w.error, () => _renderWelcome(true));
        return;
      }
      $resultsContainer.innerHTML = (w ? _wotdHtml(w, _currentLang) : '') + _welcomeHint(_currentLang);
      const open = $resultsContainer.querySelector('.wotd-open');
      if (open) {
        open.addEventListener('click', () => {
          _setMode(open.dataset.lang);                                  // the direction of the word the card shows
          $searchInput.value = open.dataset.word;
          _lastQuery = '';
          _executeSearch(open.dataset.word, true);
          window.scrollTo({ top: 0, behavior: 'smooth' });
        });
      }
    });
  }

  /**
   * Render search results — groups entries by source word, deduplicates,
   * and displays each POS as a separate visual section within the card.
   */
  function _renderResults(results, lang, fromCache) {
    if (!results.length) return;

    const isEnToMara = lang === 'en';

    // Group by source word
    const groups = new Map();
    results.forEach((entry) => {
      const sourceWord = isEnToMara ? entry.english_word : entry.mara_word;
      const key = sourceWord.toLowerCase();
      if (!groups.has(key)) groups.set(key, { word: sourceWord, entries: [] });
      groups.get(key).entries.push(entry);
    });

    const groupCount = groups.size;
    const countText = groupCount === 1 ? '1 result' : `${groupCount} results`;
    $resultsCount.textContent = countText;
    $resultsCount.classList.remove('hidden');

    let html = '';
    let cardIndex = 0;
    for (const [, group] of groups) {
      const shareUrl = _shareURL(group.word, lang);

      // Deduplicate entries within the group by (translation + POS + definition)
      const seen = new Set();
      const uniqueEntries = group.entries.filter((entry) => {
        const target = isEnToMara ? entry.mara_word : entry.english_word;
        const sig = `${(target || '').toLowerCase()}|${(entry.part_of_speech || '').toLowerCase()}|${(entry.definition || '').toLowerCase()}`;
        if (seen.has(sig)) return false;
        seen.add(sig);
        return true;
      });

      // Sub-group by POS for a cleaner layout
      const posSections = new Map();
      uniqueEntries.forEach((entry) => {
        const pos = entry.part_of_speech || '';
        if (!posSections.has(pos)) posSections.set(pos, []);
        posSections.get(pos).push(entry);
      });

      html += `<article class="dict-entry dict-entry-clickable" style="animation-delay:${cardIndex * 40}ms">`;

      // Card header
      html += `<div class="dict-entry-header">`;
      html += `  <div class="dict-header-left">`;
      html += `    <button class="dict-word dict-word-link" data-word="${_escapeHtml(group.word)}">${_escapeHtml(group.word)}</button>`;
      // Collect unique POS badges for the header
      const posLabels = [...new Set(uniqueEntries.map(e => e.part_of_speech).filter(Boolean))];
      if (posLabels.length) {
        html += `<div class="dict-pos-badges">`;
        posLabels.forEach(pos => {
          html += `<span class="dict-pos-badge">${_escapeHtml(pos)}</span>`;
        });
        html += `</div>`;
      }
      html += `  </div>`;
      html += `  <button class="share-btn" data-url="${_escapeHtml(shareUrl)}" title="Copy link to this word" aria-label="Share">`;
      html += `    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>`;
      html += `  </button>`;
      html += `</div>`;

      // Translation body — show each POS section
      let sectionIdx = 0;
      for (const [pos, entries] of posSections) {
        html += `<div class="dict-sense${sectionIdx > 0 ? ' dict-sense-divider' : ''}">`;

        // Collect unique translations for this POS
        const translations = [...new Set(entries.map(e => isEnToMara ? e.mara_word : e.english_word).filter(Boolean))];
        const targetLabel = isEnToMara ? 'Mara' : 'English';

        html += `<div class="dict-sense-translations">`;
        html += `  <span class="dict-sense-label">${_escapeHtml(targetLabel)}</span>`;
        html += `  <span class="dict-sense-value">${translations.map(t => _escapeHtml(t)).join(', ')}</span>`;
        html += `</div>`;

        // Show first definition found
        const def = entries.find(e => e.definition);
        if (def) {
          html += `<p class="dict-sense-def">${_escapeHtml(def.definition)}</p>`;
        }

        // Show first example found
        const ex = entries.find(e => e.example_sentence);
        if (ex) {
          html += `<div class="dict-sense-example">\u201c${_escapeHtml(ex.example_sentence)}\u201d</div>`;
        }

        html += `</div>`;
        sectionIdx++;
      }

      html += `</article>`;
      cardIndex++;
    }

    $resultsContainer.innerHTML = html;

    // Wire share buttons
    $resultsContainer.querySelectorAll('.share-btn').forEach(btn => {
      btn.addEventListener('click', (e) => { e.stopPropagation(); _copyToClipboard(btn.dataset.url); });
    });

    // Wire word-heading clicks → open detail view
    $resultsContainer.querySelectorAll('.dict-word-link').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        $searchInput.value = btn.dataset.word;
        _lastQuery = '';
        _executeSearch(btn.dataset.word, true);
        window.scrollTo({ top: 0, behavior: 'smooth' });
      });
    });

    // Wire entire card click → open detail view
    $resultsContainer.querySelectorAll('.dict-entry-clickable').forEach(card => {
      card.addEventListener('click', () => {
        const word = card.querySelector('.dict-word-link')?.dataset?.word;
        if (word) {
          $searchInput.value = word;
          _lastQuery = '';
          _executeSearch(word, true);
          window.scrollTo({ top: 0, behavior: 'smooth' });
        }
      });
    });

    if (fromCache) {
      _setStatus('Showing saved results — live dictionary results may be unavailable.', 'cache-notice');
    } else {
      _clearStatus();
      $resultsCount.classList.remove('hidden');
    }
  }

  /**
   * Render a full word-detail view (definition page) with related words.
   * Like MyOrdbok: word heading, POS sections, translations, examples,
   * related words, contribute prompt.
   */
  function _renderWordDetail(data, lang) {
    if (!data || !data.results || !data.results.length) {
      _renderEmpty(data?.query || '');
      return;
    }

    if (_canSpeak) window.speechSynthesis.cancel();   // a word that was being read must not talk over the next page

    const isEnToMara = lang === 'en';
    const results = data.results;
    const sourceWord = isEnToMara ? results[0].english_word : results[0].mara_word;

    $resultsCount.textContent = `Definition of \u201c${sourceWord}\u201d`;
    $resultsCount.classList.remove('hidden');
    document.title = _wordPageTitle(results, lang, sourceWord);

    const shareUrl = _shareURL(sourceWord, lang);
    let html = `<div class="dict-entry dict-entry-detail">`;

    // Back button
    html += `<button class="detail-back-btn" id="detail-back">\u2190 Back to results</button>`;

    html += `<div class="dict-entry-header">`;
    html += `  <h1 class="dict-word dict-word-lg">${_escapeHtml(sourceWord)}</h1>`;
    html += `  <button class="share-btn" data-url="${_escapeHtml(shareUrl)}" title="Copy link" aria-label="Share">`;
    html += `    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>`;
    html += `  </button>`;
    html += `</div>`;

    // Category tags (schema-enrichment, present only when populated)
    if (results[0].categories && results[0].categories.length) {
      html += `<div class="dict-category-tags">`;
      results[0].categories.forEach(c => { html += `<span class="dict-category-tag">${_escapeHtml(c)}</span>`; });
      html += `</div>`;
    }

    // Pronunciation strip (schema-enrichment, present only when populated)
    if (results[0].pronunciation && results[0].pronunciation.ipa) {
      const pron = results[0].pronunciation;
      html += `<div class="dict-pron-row">`;
      if (pron.audio_url) {
        html += `<button class="dict-pron-play" data-audio="${_escapeHtml(pron.audio_url)}" aria-label="Play pronunciation" title="Play pronunciation">`;
        html += `<svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>`;
        html += `</button>`;
      }
      html += `<span>/${_escapeHtml(pron.ipa)}/</span>`;
      html += `</div>`;
    }

    // Listen: one button, for the language of the headword (English in English -> Mara, Mara "coming soon" in Mara -> English)
    html += _listenButtonsHtml(lang, sourceWord);

    // Build POS sections — meanings-aware or legacy
    const hasMeanings = results.some(r => r.meanings && r.meanings.length > 0);

    if (hasMeanings) {
      // Group meanings across all results by their own POS
      const meaningsByPos = new Map();
      results.forEach(entry => {
        if (entry.meanings && entry.meanings.length > 0) {
          entry.meanings.forEach(m => {
            const pos = m.part_of_speech || entry.part_of_speech || 'other';
            if (!meaningsByPos.has(pos)) meaningsByPos.set(pos, { entry, items: [] });
            meaningsByPos.get(pos).items.push({ definition: m.definition, translations: m.translations || [], examples: m.examples || [], synonyms: m.synonyms || [], antonyms: m.antonyms || [], labels: m.labels || [] });
          });
        } else {
          const pos = entry.part_of_speech || 'other';
          if (!meaningsByPos.has(pos)) meaningsByPos.set(pos, { entry, items: [] });
          meaningsByPos.get(pos).items.push({
            definition: entry.definition,
            examples: entry.example_sentence ? [entry.example_sentence] : [],
          });
        }
      });

      for (const [pos, { entry, items }] of meaningsByPos) {
        const targetWord  = isEnToMara ? entry.mara_word : entry.english_word;
        const targetLabel = isEnToMara ? 'Mara' : 'English';

        html += `<div class="dict-pos-section">`;
        html += `  <h2 class="dict-pos-heading">${_escapeHtml(pos)}</h2>`;

        html += `<div class="dict-translation-block">`;
        html += `  <div class="dict-translation-label">${targetLabel}</div>`;
        html += `  <div class="dict-translation">${_escapeHtml(targetWord)}</div>`;
        html += `</div>`;

        if (items.length === 1) {
          const m = items[0];
          if (m.definition) html += `<div class="dict-definition">${_escapeHtml(m.definition)}</div>`;
          html += _renderMeaningMara(m.translations, targetWord, true);
          if (m.examples && m.examples.length) html += `<div class="dict-example">\u201c${_escapeHtml(m.examples[0])}\u201d</div>`;
          if (m.labels && m.labels.length) {
            m.labels.forEach(l => { html += `<span class="dict-label-tag">${_escapeHtml(l)}</span>`; });
          }
          if (m.synonyms && m.synonyms.length) {
            html += `<div class="dict-syn-row"><span class="dict-syn-label">Similar:</span>`;
            m.synonyms.forEach(s => { html += `<button class="dict-syn-chip" data-word="${_escapeHtml(s)}">${_escapeHtml(s)}</button>`; });
            html += `</div>`;
          }
          if (m.antonyms && m.antonyms.length) {
            html += `<div class="dict-syn-row dict-ant-row"><span class="dict-syn-label">Opposite:</span>`;
            m.antonyms.forEach(s => { html += `<button class="dict-ant-chip" data-word="${_escapeHtml(s)}">${_escapeHtml(s)}</button>`; });
            html += `</div>`;
          }
        } else {
          html += `<ol class="dict-meaning-list">`;
          items.forEach(m => {
            html += `<li class="dict-meaning-item">`;
            html += `<span class="dict-meaning-def">${_escapeHtml(m.definition)}</span>`;
            html += _renderMeaningMara(m.translations, targetWord, false);
            if (m.examples && m.examples.length) {
              html += `<div class="dict-example">\u201c${_escapeHtml(m.examples[0])}\u201d</div>`;
            }
            if (m.labels && m.labels.length) {
              m.labels.forEach(l => { html += `<span class="dict-label-tag">${_escapeHtml(l)}</span>`; });
            }
            if (m.synonyms && m.synonyms.length) {
              html += `<div class="dict-syn-row"><span class="dict-syn-label">Similar:</span>`;
              m.synonyms.forEach(s => { html += `<button class="dict-syn-chip" data-word="${_escapeHtml(s)}">${_escapeHtml(s)}</button>`; });
              html += `</div>`;
            }
            if (m.antonyms && m.antonyms.length) {
              html += `<div class="dict-syn-row dict-ant-row"><span class="dict-syn-label">Opposite:</span>`;
              m.antonyms.forEach(s => { html += `<button class="dict-ant-chip" data-word="${_escapeHtml(s)}">${_escapeHtml(s)}</button>`; });
              html += `</div>`;
            }
            html += `</li>`;
          });
          html += `</ol>`;
        }

        html += `</div>`;
      }
    } else {
      // Legacy: group by entry.part_of_speech (no meanings table data)
      const posSections = new Map();
      results.forEach(entry => {
        const pos = entry.part_of_speech || 'other';
        if (!posSections.has(pos)) posSections.set(pos, []);
        posSections.get(pos).push(entry);
      });

      for (const [pos, entries] of posSections) {
        html += `<div class="dict-pos-section">`;
        html += `  <h2 class="dict-pos-heading">${_escapeHtml(pos)}</h2>`;

        entries.forEach((entry) => {
          const targetWord  = isEnToMara ? entry.mara_word : entry.english_word;
          const targetLabel = isEnToMara ? 'Mara' : 'English';

          html += `<div class="dict-translation-block">`;
          html += `  <div class="dict-translation-label">${targetLabel}</div>`;
          html += `  <div class="dict-translation">${_escapeHtml(targetWord)}</div>`;
          html += `</div>`;

          if (entry.definition) {
            html += `<div class="dict-definition">${_escapeHtml(entry.definition)}</div>`;
          }
          if (entry.example_sentence) {
            html += `<div class="dict-example">\u201c${_escapeHtml(entry.example_sentence)}\u201d</div>`;
          }
        });

        html += `</div>`;
      }
    }

    // Etymology callout (schema-enrichment, present only when populated)
    const etym = results[0].etymology;
    if (etym && (etym.origin_language || etym.origin_word || etym.description)) {
      html += `<div class="dict-etymology">`;
      html += `  <span class="dict-etymology-label">Etymology</span>`;
      const parts = [];
      if (etym.origin_language) parts.push(_escapeHtml(etym.origin_language));
      if (etym.origin_word) parts.push(`<i>${_escapeHtml(etym.origin_word)}</i>`);
      let text = parts.join(', ');
      if (etym.description) text += (text ? ' — ' : '') + _escapeHtml(etym.description);
      html += text;
      html += `</div>`;
    }

    // Word forms (schema-enrichment, present only when populated)
    if (results[0].word_forms && results[0].word_forms.length) {
      html += `<div class="dict-word-forms">`;
      html += `  <div class="dict-word-forms-title">Word forms</div>`;
      results[0].word_forms.forEach(wf => {
        html += `<div class="dict-word-form-row"><span class="dict-word-form-type">${_escapeHtml(wf.form_type)}</span><span class="dict-word-form-value">${_escapeHtml(wf.form)}</span></div>`;
      });
      html += `</div>`;
    }

    // Thesaurus / Related words section — grouped by POS like MyOrdbok
    if (data.related && data.related.length) {
      html += `<div class="dict-related">`;
      html += `  <h3 class="dict-related-title">Thesaurus</h3>`;
      html += `  <p class="dict-related-count">\u2014 ${data.related.length} word${data.related.length !== 1 ? 's' : ''} related to <em>${_escapeHtml(sourceWord)}</em></p>`;
      html += `  <div class="dict-related-list">`;
      data.related.forEach(w => {
        html += `<button class="dict-related-word" data-word="${_escapeHtml(w)}">${_escapeHtml(w)}</button>`;
      });
      html += `  </div>`;
      html += `</div>`;
    }

    // Contribute prompt — simple call-to-action button opening the suggestion form
    html += `<div class="dict-contribute">`;
    html += `  <button type="button" class="contribute-link contribute-link-primary" data-action="suggest-improvement">\u270F\uFE0F Suggest improvement</button>`;
    html += `</div>`;

    html += `</div>`;

    $resultsContainer.innerHTML = html;

    // Wire share buttons
    $resultsContainer.querySelectorAll('.share-btn').forEach(btn => {
      btn.addEventListener('click', () => _copyToClipboard(btn.dataset.url));
    });

    // Wire the Listen in English button
    $resultsContainer.querySelectorAll('[data-action="listen-english"]').forEach(btn => {
      if (_canSpeak) btn.addEventListener('click', () => _toggleSpeech(btn, btn.dataset.text));
    });

    // Wire pronunciation play button
    $resultsContainer.querySelectorAll('.dict-pron-play').forEach(btn => {
      btn.addEventListener('click', () => {
        new Audio(btn.dataset.audio).play().catch(() => {});
      });
    });

    // Wire related word clicks
    $resultsContainer.querySelectorAll('.dict-related-word').forEach(btn => {
      btn.addEventListener('click', () => {
        $searchInput.value = btn.dataset.word;
        _lastQuery = '';
        _executeSearch(btn.dataset.word, true);
      });
    });

    // Wire synonym / antonym chip clicks
    $resultsContainer.querySelectorAll('.dict-syn-chip, .dict-ant-chip').forEach(btn => {
      btn.addEventListener('click', () => {
        $searchInput.value = btn.dataset.word;
        _lastQuery = '';
        _executeSearch(btn.dataset.word, true);
      });
    });

    $resultsContainer.querySelectorAll('[data-action="suggest-improvement"]').forEach(btn => {
      btn.addEventListener('click', () => {
        const primary = results[0] || {};
        _openSuggestModal({
          source_word: sourceWord,
          source_lang: isEnToMara ? 'en' : 'mrh',
          english_word: primary.english_word || (isEnToMara ? sourceWord : ''),
          mara_word: primary.mara_word || (isEnToMara ? '' : sourceWord),
          translation: isEnToMara ? (primary.mara_word || '') : (primary.english_word || ''),
        });
      });
    });

    // Wire back button
    const backBtn = document.getElementById('detail-back');
    if (backBtn) {
      backBtn.addEventListener('click', () => {
        history.back();
      });
    }

    _clearStatus();
    $resultsCount.classList.remove('hidden');
  }

  // ── Alphabet Browse ──

  // Mara (Lakher) alphabetical order, including digraphs treated as single
  // units. Where a shorter unit is itself a prefix of a longer one (a/aw,
  // n/ng), `exclude` tells the browse query to carve the longer unit's
  // words back out of the shorter unit's bucket.
  const ALPHABETS = {
    en: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('').map(letter => ({ letter, exclude: [] })),
    mrh: [
      { letter: 'â', exclude: [] },
      { letter: 'a', exclude: ['aw'] },
      { letter: 'aw', exclude: [] },
      { letter: 'y', exclude: [] },
      { letter: 'b', exclude: [] },
      { letter: 'ch', exclude: [] },
      { letter: 'd', exclude: [] },
      { letter: 'e', exclude: [] },
      { letter: 'f', exclude: [] },
      { letter: 'h', exclude: [] },
      { letter: 'i', exclude: [] },
      { letter: 'k', exclude: [] },
      { letter: 'l', exclude: [] },
      { letter: 'm', exclude: [] },
      { letter: 'n', exclude: ['ng'] },
      { letter: 'ng', exclude: [] },
      { letter: 'o', exclude: [] },
      { letter: 'ô', exclude: [] },
      { letter: 'p', exclude: [] },
      { letter: 'r', exclude: [] },
      { letter: 's', exclude: [] },
      { letter: 't', exclude: [] },
      { letter: 'u', exclude: [] },
      { letter: 'v', exclude: [] },
      { letter: 'z', exclude: [] },
    ],
  };

  /**
   * The ONE place the search direction changes. The whole page follows it: the title and the two direction buttons, the A-Z bar
   * (the Mara alphabet in Mara mode), the search box (its hint, label and language), the browse list of the other direction and
   * a page attribute (html[data-mode]) the stylesheet can use. The word of the day and the welcome hint are drawn by
   * _renderWelcome(), which the callers run when the home screen is showing.
   */
  function _setMode(lang) {
    _currentLang = lang === 'mrh' ? 'mrh' : 'en';
    const isMara = _currentLang === 'mrh';
    document.documentElement.dataset.mode = _currentLang;
    $langBtns.forEach((b) => {
      const isActive = b.dataset.lang === _currentLang;
      b.classList.toggle('active', isActive);
      b.setAttribute('aria-pressed', String(isActive));
    });
    if ($langLabel) $langLabel.textContent = isMara ? 'Mara — English' : 'English — Mara';
    $searchInput.placeholder = isMara ? 'Search a Mara word…' : 'Search an English word…';
    $searchInput.setAttribute('aria-label', isMara ? 'Search for a Mara word' : 'Search for an English word');
    $searchInput.setAttribute('lang', isMara ? 'mrh' : 'en');
    $browseResults.classList.add('hidden');                          // a list of the other direction's words no longer fits
    _buildAlphabetBar();
  }

  function _buildAlphabetBar() {
    const alphabet = ALPHABETS[_currentLang] || ALPHABETS.en;
    $alphabetBar.innerHTML = alphabet.map(({ letter, exclude }) =>
      `<button class="alpha-btn" data-letter="${letter}" data-exclude="${exclude.join(',')}">${letter}</button>`
    ).join('');
  }

  async function _browseLetter(letter, page = 1, exclude = '') {
    // Highlight active letter
    $alphabetBar.querySelectorAll('.alpha-btn').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.letter === letter);
    });

    $browseResults.classList.remove('hidden');
    $browseResults.innerHTML = `<div class="loading-spinner"><div class="spinner"></div></div>`;

    const token = ++_browseToken;
    const lang = _currentLang;
    const data = await API.browse(letter.toLowerCase(), lang, page, exclude);
    if (token !== _browseToken || lang !== _currentLang) return;
    if (data?.error) {
      _renderServiceProblem($browseResults, data.error, () => _browseLetter(letter, page, exclude));
      return;
    }
    if (!data || !data.words || !data.words.length) {
      $browseResults.innerHTML = `<p class="browse-empty">No words starting with \u201c${letter}\u201d.</p>`;
      return;
    }

    let html = `<div class="browse-header">`;
    html += `  <span class="browse-label">Words starting with <strong>${letter}</strong></span>`;
    html += `  <span class="browse-count">${data.total} word${data.total !== 1 ? 's' : ''}</span>`;
    html += `</div>`;
    html += `<div class="browse-word-grid">`;
    data.words.forEach(w => {
      html += `<button class="browse-word" data-word="${_escapeHtml(w.word)}">`;
      html += `  <span class="browse-word-text">${_escapeHtml(w.word)}</span>`;
      if (w.part_of_speech) html += `<span class="browse-word-pos">${_escapeHtml(w.part_of_speech)}</span>`;
      html += `</button>`;
    });
    html += `</div>`;

    // Pagination
    if (data.totalPages > 1) {
      html += `<div class="browse-pagination">`;
      if (page > 1) {
        html += `<button class="browse-page-btn" data-letter="${letter}" data-page="${page - 1}" data-exclude="${_escapeHtml(exclude)}">\u2190 Previous</button>`;
      }
      html += `<span class="browse-page-info">Page ${page} of ${data.totalPages}</span>`;
      if (page < data.totalPages) {
        html += `<button class="browse-page-btn" data-letter="${letter}" data-page="${page + 1}" data-exclude="${_escapeHtml(exclude)}">Next \u2192</button>`;
      }
      html += `</div>`;
    }

    $browseResults.innerHTML = html;

    // Wire word clicks
    $browseResults.querySelectorAll('.browse-word').forEach(btn => {
      btn.addEventListener('click', () => {
        $searchInput.value = btn.dataset.word;
        _lastQuery = '';
        _executeSearch(btn.dataset.word, true);
        window.scrollTo({ top: 0, behavior: 'smooth' });
      });
    });

    // Wire pagination
    $browseResults.querySelectorAll('.browse-page-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        _browseLetter(btn.dataset.letter, parseInt(btn.dataset.page, 10), btn.dataset.exclude || '');
      });
    });
  }

  // ── Recent ──

  function _renderRecent() {
    const recent = RecentSearches.getAll();
    if (!recent.length) {
      $recentSection.classList.add('hidden');
      return;
    }
    $recentSection.classList.remove('hidden');
    $recentList.innerHTML = recent.map((item) => `
      <li>
        <button class="recent-item" data-query="${_escapeHtml(item.q)}" data-lang="${item.lang}">
          <span class="recent-item-lang">${item.lang === 'en' ? 'EN' : 'MRH'}</span>
          ${_escapeHtml(item.q)}
        </button>
      </li>
    `).join('');
  }

  // ── Offline ──

  function _updateOfflineBadge(online) {
    if (online) {
      $offlineBadge.classList.add('hidden');
    } else {
      $offlineBadge.classList.remove('hidden');
    }
  }

  // ── Search Execution ──

  async function _executeSearch(query, exactLookup = false, initialWord = null) {
    query = query.trim();
    _updateClearButton();
    if (query.length < Config.MIN_QUERY_LENGTH) {
      _searchToken++;
      _clearStatus();
      _renderWelcome();
      _lastQuery = '';
      _pushState('', _currentLang);
      return;
    }

    if (query === _lastQuery && !exactLookup) return;
    _lastQuery = query;
    const token = ++_searchToken;
    const lang = _currentLang;
    const isCurrent = () => token === _searchToken && query === _lastQuery && lang === _currentLang;

    _hideSuggestions();
    _showLoading();
    _clearStatus();
    _pushState(query, _currentLang);

    // An exact lookup is a word page: it sets its own title once the word is known (_renderWordDetail), so the title the
    // server wrote ("tomorrow in Mara: ...") is never replaced by a plainer one while the word loads.
    if (!exactLookup) document.title = `${query} \u2014 Haolei`;

    try {
      if (exactLookup) {
        // Use the word endpoint for grouped definition view
        const data = initialWord ?? await API.word(query, lang);
        if (!isCurrent()) return;
        if (data?.error) {
          await _recoverWithoutRequest(query, lang, data.error, token);
          return;
        }
        if (data && data.results && data.results.length) {
          _renderWordDetail(data, _currentLang);
          RecentSearches.add(query, _currentLang);
          _renderRecent();
          return;
        }
        // If no exact match, fall through to regular search
        document.title = `${query} — Haolei`;
      }

      const { results, fromCache, offline, error } = await API.search(query, lang, exactLookup);

      if (!isCurrent()) return;

      if (error && !results.length) {
        _renderSearchProblem(query, error);
        return;
      }

      if (offline && !results.length) {
        _renderSearchProblem(query, { kind: 'offline' });
        return;
      }

      if (!results.length) {
        const nearestWords = await API.nearest(query, lang);
        if (!isCurrent()) return;
        _renderEmpty(query, nearestWords);
        return;
      }

      _renderResults(results, _currentLang, fromCache);
      RecentSearches.add(query, _currentLang);
      _renderRecent();
    } catch (err) {
      if (err.name === 'AbortError' || !isCurrent()) return;
      _renderSearchProblem(query, { kind: 'unavailable' });
    }
  }

  // ── Event Handlers ──

  function _onInput() {
    clearTimeout(_debounceTimer);
    _updateClearButton();
    const query = $searchInput.value;
    if (!query.trim()) {
      _searchToken++;
      _clearStatus();
      _renderWelcome();
      _lastQuery = '';
      _renderRecent();
      _hideSuggestions();
      return;
    }
    // Fetch suggestions
    clearTimeout(_suggestTimer);
    _suggestTimer = setTimeout(async () => {
      const language = _currentLang;
      const suggestions = await API.suggest(query, language);
      if ($searchInput.value.trim() === query.trim() && _currentLang === language) {
        _showSuggestions(suggestions);
      }
    }, Config.SUGGEST_DEBOUNCE);

    // Debounced search
    _debounceTimer = setTimeout(() => _executeSearch(query), Config.DEBOUNCE_MS);
  }

  function _onSubmit(e) {
    e.preventDefault();
    clearTimeout(_debounceTimer);
    _hideSuggestions();
    _lastQuery = '';
    _executeSearch($searchInput.value, true); // exact lookup on Enter
  }

  function _onLangSwitch(e) {
    const btn = e.target.closest('.lang-btn');
    if (!btn) return;
    _setMode(btn.dataset.lang);
    if ($searchInput.value.trim()) {
      _lastQuery = '';
      _executeSearch($searchInput.value);
    } else {
      _renderWelcome();                                              // the word of the day, in the new direction
    }
  }

  function _onRecentClick(e) {
    const btn = e.target.closest('.recent-item');
    if (!btn) return;
    const query = btn.dataset.query;
    _setMode(btn.dataset.lang);
    $searchInput.value = query;
    _lastQuery = '';
    _executeSearch(query, true);
  }

  function _onSuggestionClick(e) {
    const item = e.target.closest('.suggestion-item');
    if (!item) return;
    $searchInput.value = item.dataset.word;
    _hideSuggestions();
    _lastQuery = '';
    _executeSearch(item.dataset.word, true);
  }

  function _onKeyDown(e) {
    if (!$suggestList.classList.contains('hidden')) {
      if (e.key === 'ArrowDown') { e.preventDefault(); _navigateSuggestions(1); return; }
      if (e.key === 'ArrowUp')   { e.preventDefault(); _navigateSuggestions(-1); return; }
      if (e.key === 'Escape')    { _hideSuggestions(); return; }
      if (e.key === 'Enter' && _suggestIdx >= 0) {
        e.preventDefault();
        const items = $suggestList.querySelectorAll('.suggestion-item');
        if (items[_suggestIdx]) {
          $searchInput.value = items[_suggestIdx].dataset.word;
          _hideSuggestions();
          _lastQuery = '';
          _executeSearch($searchInput.value, true);
        }
        return;
      }
    }
  }

  /** Global keyboard shortcut: "/" to focus search */
  function _onGlobalKeyDown(e) {
    if (e.key === '/' && document.activeElement !== $searchInput &&
        !['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) {
      e.preventDefault();
      $searchInput.focus();
      $searchInput.select();
    }
  }

  function _onAlphabetClick(e) {
    const btn = e.target.closest('.alpha-btn');
    if (!btn) return;
    _browseLetter(btn.dataset.letter, 1, btn.dataset.exclude || '');
  }

  function _onNetworkChange(online) {
    _updateOfflineBadge(online);
    if (online && _lastQuery) _executeSearch(_lastQuery);
  }

  /** Handle browser back/forward */
  function _onPopState() {
    const { q, lang } = _readURL();
    if (lang && lang !== _currentLang) _setMode(lang);
    if (q) {
      $searchInput.value = q;
      _lastQuery = '';
      _executeSearch(q, true);
    } else {
      $searchInput.value = '';
      _lastQuery = '';
      _clearStatus();
      _renderWelcome();
      _renderRecent();
      document.title = 'English \u21C4 Mara Dictionary';
    }
    _updateClearButton();
  }

  // Close suggestions on outside click
  function _onDocClick(e) {
    if (!e.target.closest('.search-bar-wrap')) {
      _hideSuggestions();
    }
  }

  // ── Init ──

  function init() {
    _buildAlphabetBar();

    $searchInput.addEventListener('input', _onInput);
    $searchInput.addEventListener('keydown', _onKeyDown);
    if ($searchClearBtn) $searchClearBtn.addEventListener('click', _clearSearch);
    $searchForm.addEventListener('submit', _onSubmit);
    $langBtns.forEach((btn) => btn.addEventListener('click', _onLangSwitch));
    $recentList.addEventListener('click', _onRecentClick);
    $suggestList.addEventListener('click', _onSuggestionClick);
    $alphabetBar.addEventListener('click', _onAlphabetClick);
    document.addEventListener('keydown', _onGlobalKeyDown);
    document.addEventListener('click', _onDocClick);
    window.addEventListener('popstate', _onPopState);

    if ($footerSuggest) {
      $footerSuggest.addEventListener('click', (e) => {
        e.preventDefault();
        _openSuggestModal({
          source_word: $searchInput.value.trim() || '',
          source_lang: _currentLang,
          english_word: _currentLang === 'en' ? $searchInput.value.trim() : '',
          mara_word: _currentLang === 'mrh' ? $searchInput.value.trim() : '',
          translation: '',
        });
      });
    }

    const suggestClose = document.getElementById('suggest-close');
    const suggestCancel = document.getElementById('suggest-cancel');
    const suggestSubmit = document.getElementById('suggest-submit');

    if (suggestClose) suggestClose.addEventListener('click', _closeSuggestModal);
    if (suggestCancel) suggestCancel.addEventListener('click', _closeSuggestModal);
    if (suggestSubmit) suggestSubmit.addEventListener('click', _submitSuggestion);

    if ($suggestModal) {
      $suggestModal.addEventListener('click', (e) => {
        if (e.target === $suggestModal) _closeSuggestModal();
      });
    }

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && $suggestModal && !$suggestModal.classList.contains('hidden')) {
        _closeSuggestModal();
      }
    });

    Network.onChange(_onNetworkChange);
    _updateOfflineBadge(Network.isOnline());

    // Check URL for initial query (shareable links / bookmarks)
    const { q, lang } = _readURL();
    _setMode(lang === 'mrh' ? 'mrh' : 'en');
    if (q) {
      $searchInput.value = q;
      let initialWord;
      const serviceIssue = document.getElementById('initial-service-issue');
      if (serviceIssue) {
        try {
          const embedded = JSON.parse(serviceIssue.textContent);
          if (embedded.query === q.trim() && embedded.lang === _currentLang && embedded.issue) {
            const issue = globalThis.HaoleiServiceStatus?.normalize(embedded.issue) || { kind: 'unavailable' };
            API.rememberIssue(issue);
            _lastQuery = q.trim();
            const token = ++_searchToken;
            _updateClearButton();
            void _recoverWithoutRequest(q.trim(), _currentLang, issue, token);
            _renderRecent();
            return;
          }
        } catch (_) { /* malformed embedded status: regular initial lookup */ }
      }
      const embedded = document.getElementById('initial-word-data');
      if (embedded) {
        try {
          const { query, lang: embeddedLang, data } = JSON.parse(embedded.textContent);
          if (query === q.trim() && embeddedLang === _currentLang) initialWord = data;
        } catch (_) { /* an older or malformed page can still fetch the exact word */ }
      }
      _executeSearch(q, true, initialWord);
    } else {
      _renderWelcome();
    }

    _renderRecent();
  }

  return { init };
})();


// ─── App (Bootstrap) ─────────────────────────────────────────────────
const App = (() => {
  async function init() {
    try {
      await Cache.open();
      Cache.purgeExpired();
    } catch {
      console.warn('IndexedDB unavailable \u2014 cache disabled.');
    }

    Network.init();
    UI.init();
    CookieConsent.init();
  }

  return { init };
})();

// Start when DOM is ready
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => App.init());
} else {
  App.init();
}

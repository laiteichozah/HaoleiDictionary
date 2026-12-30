// Help translate (F3) on the website: a visitor is shown English words that have no Mara word yet and types the Mara word, or skips.
//
// It talks to the same two endpoints as the Android app (GET /api/app/translate/tasks, POST /api/app/translate/answers; API.md,
// "Help translate", and docs/F3-help-translate-design.md). What counts as a valid Mara word, how two answers agree and what an
// editor sees all stay on the server: this file only asks, shows what the server says (as plain text, never as HTML), and keeps a
// random code for this browser, the way the app keeps one per installation. The page is "off" until the API says
// `help_translate: true` in /api/public-config, and nothing is ever published from here: editors review every word.
(function (root) {
  'use strict';

  var API_BASE = '/web-api';
  // The version of the consent text on the page (help-translate.html, #ht-consent-text). The server refuses an answer that does not
  // carry the current version; change the text and the version together, and the server's CONSENT_VERSION with them.
  var CONSENT_VERSION = 'v1';
  var KEYS = { install: 'mara_help_translate_install', consent: 'mara_help_translate_consent' };
  var TASKS_PER_REQUEST = 5;
  var INSTALL_ID = /^[A-Za-z0-9_-]{22,64}$/;

  // ── pieces that need no page (tested in Node) ────────────────────────────────────

  /** localStorage with a memory fallback: private mode or blocked storage must not break the page, it only forgets sooner. */
  function makeStore(ls) {
    var mem = {};
    var has = function (k) { return Object.prototype.hasOwnProperty.call(mem, k); };
    return {
      get: function (k) {
        try { if (ls) { var v = ls.getItem(k); if (v !== null && v !== undefined) return v; } } catch (e) { /* fall through to memory */ }
        return has(k) ? mem[k] : null;
      },
      set: function (k, v) { mem[k] = String(v); try { if (ls) ls.setItem(k, String(v)); } catch (e) { /* kept in memory */ } },
      remove: function (k) { delete mem[k]; try { if (ls) ls.removeItem(k); } catch (e) { /* nothing to do */ } },
    };
  }

  /** 24 random bytes as 32 URL-safe characters: the API asks for 22-64 of A-Za-z0-9_-. Only the browser's secure random source is used. */
  function newInstallId(cryptoObj) {
    if (!cryptoObj || typeof cryptoObj.getRandomValues !== 'function') throw new Error('no secure random source');
    var bytes = new Uint8Array(24);
    cryptoObj.getRandomValues(bytes);
    var s = '';
    for (var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return root.btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  /** The code kept for this browser (made once, then reused); a damaged value is replaced. */
  function getInstallId(store, cryptoObj) {
    var id = store.get(KEYS.install);
    if (id && INSTALL_ID.test(id)) return id;
    id = newInstallId(cryptoObj);
    store.set(KEYS.install, id);
    return id;
  }

  /** What the page does about an API answer. The server's code decides, never the wording of its message. */
  function classify(status, data) {
    var code = data && data.code;
    var fields = (data && data.fields) || {};
    if (status === 503 && (code === 'feature_disabled' || code === 'migration_required' || code === 'not_configured')) return 'off';
    if (status === 429) return 'rate';
    if (status === 404 && code === 'unknown_task') return 'stale';
    if (status === 409 && code === 'already_answered') return 'answered';
    if (status === 400 && fields.consent_version) return 'consent';
    if (status === 400 && fields.text) return 'text';
    return 'other';
  }

  /** The Mara word with the letter put where the cursor is (or over the selection); the caret goes after it. */
  function insertAtCursor(value, start, end, text) {
    var len = value.length;
    var a = Math.max(0, Math.min(typeof start === 'number' ? start : len, len));
    var b = Math.max(a, Math.min(typeof end === 'number' ? end : a, len));
    return { value: value.slice(0, a) + text + value.slice(b), caret: a + text.length };
  }

  /** The message for a refused word: the server's own wording (it names the letters it does not accept), else a plain one. */
  function textProblem(data) {
    var m = data && data.fields && data.fields.text;
    return typeof m === 'string' && m ? m : 'That does not look like a Mara word. Check the letters and try again.';
  }

  /** What an empty list of words means (the server says why). */
  function emptyReason(reason) {
    return reason === 'review_backlog' ? 'backlog' : 'none';
  }

  /** One call to the API: resolves {status, data, retryAfter}; rejects only when the network itself fails. */
  function call(fetchFn, method, path, installId, body) {
    var headers = {};
    if (installId) headers['X-Install-Id'] = installId;
    var init = { method: method, headers: headers, cache: 'no-store' };
    if (body !== undefined) { headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(body); }
    return fetchFn(API_BASE + path, init).then(function (res) {
      var retry = res.headers && res.headers.get ? Number(res.headers.get('Retry-After')) : NaN;
      return res.json().catch(function () { return {}; }).then(function (data) {
        return { status: res.status, data: data || {}, retryAfter: isFinite(retry) && retry > 0 ? retry : null };
      });
    });
  }

  // ── the page ─────────────────────────────────────────────────────────────────────

  function start(doc, win) {
    var $ = function (id) { return doc.getElementById(id); };
    var screens = ['loading', 'off', 'consent', 'task', 'empty', 'error'].map(function (n) { return { name: n, el: $('ht-' + n) }; });
    if (!screens.every(function (s) { return s.el; })) return;

    var store = makeStore((function () { try { return win.localStorage; } catch (e) { return null; } })());
    var fetchFn = win.fetch.bind(win);
    var form = $('ht-form'), input = $('ht-input'), sendBtn = $('ht-send'), skipBtn = $('ht-skip'), message = $('ht-message');
    var state = { id: null, tasks: [], current: null, sent: 0, busy: false };

    var rootEl = $('ht-root');
    // While a word is on screen the introduction is hidden, so the box and the buttons are higher up on a small phone.
    function show(name) {
      screens.forEach(function (s) { s.el.classList.toggle('hidden', s.name !== name); });
      if (rootEl) rootEl.classList.toggle('ht-working', name === 'task');
    }
    function say(kind, text) {
      message.textContent = text || '';
      message.className = text ? (kind === 'ok' ? 'suggest-success' : 'suggest-error') : 'hidden';
    }
    function setBusy(b) { state.busy = b; sendBtn.disabled = b; skipBtn.disabled = b; }
    function showEmpty(kind) {
      $('ht-empty-text').textContent = kind === 'backlog'
        ? 'The reviewers are catching up on the words already sent. Please come back soon: thank you for your help.'
        : 'There are no more words for you right now. Thank you for your help! Please come back another day.';
      show('empty');
    }
    function showError(text) { $('ht-error-text').textContent = text; show('error'); }

    function render(task) {
      state.current = task;
      $('ht-headword').textContent = task.headword || '';
      var pos = $('ht-pos'), def = $('ht-def'), ex = $('ht-example');
      pos.textContent = task.part_of_speech || ''; pos.classList.toggle('hidden', !task.part_of_speech);
      def.textContent = task.definition || ''; def.classList.toggle('hidden', !task.definition);
      ex.textContent = task.example ? '“' + task.example + '”' : ''; ex.classList.toggle('hidden', !task.example);
      input.value = '';
      $('ht-count').textContent = state.sent === 1 ? '1 word sent in this visit' : state.sent + ' words sent in this visit';
      show('task');
      setBusy(false);
      try { input.focus(); } catch (e) { /* not focusable yet */ }
    }

    function next() {
      var task = state.tasks.shift();
      if (task) { render(task); return; }
      state.current = null;
      loadTasks();
    }

    function loadTasks() {
      show('loading');
      call(fetchFn, 'GET', '/api/app/translate/tasks?count=' + TASKS_PER_REQUEST, state.id).then(function (res) {
        if (res.status === 200) {
          state.tasks = Array.isArray(res.data.tasks) ? res.data.tasks.slice() : [];
          if (state.tasks.length) next(); else showEmpty(emptyReason(res.data.reason));
          return;
        }
        var kind = classify(res.status, res.data);
        if (kind === 'off') show('off');
        else if (kind === 'rate') showError('Many words were sent from this device or network today. Thank you! Please come back a little later.');
        else showError('The words could not be loaded. Please try again.');
      }).catch(function () { showError('The words could not be loaded. Check your connection and try again.'); });
    }

    function send(action) {
      if (state.busy || !state.current) return;
      var text = input.value.trim();
      if (action === 'answer' && !text) { say('error', 'Type the Mara word, or press “I don’t know”.'); input.focus(); return; }
      say('', '');
      setBusy(true);
      var body = { task: state.current.task, action: action };
      if (action === 'answer') { body.text = text; body.consent_version = CONSENT_VERSION; }
      call(fetchFn, 'POST', '/api/app/translate/answers', state.id, body).then(function (res) {
        if (res.status === 202) {
          if (action === 'answer') state.sent += 1;
          next();
          if (action === 'answer') say('ok', 'Thank you! Your word was sent to the reviewers.');
          return;
        }
        setBusy(false);
        var kind = classify(res.status, res.data);
        if (kind === 'text') { say('error', textProblem(res.data)); input.focus(); }
        else if (kind === 'answered') next();
        else if (kind === 'stale') { state.tasks = []; loadTasks(); }
        else if (kind === 'consent') { store.remove(KEYS.consent); show('consent'); }
        else if (kind === 'off') show('off');
        else if (kind === 'rate') say('error', 'Many words were sent from this device or network today. Thank you! Please come back a little later.');
        else say('error', 'Your word could not be sent. Please try again.');
      }).catch(function () {
        setBusy(false);
        say('error', 'Your word could not be sent. Check your connection and try again.');
      });
    }

    form.addEventListener('submit', function (e) { e.preventDefault(); send('answer'); });
    skipBtn.addEventListener('click', function () { send('skip'); });
    Array.prototype.forEach.call(doc.querySelectorAll('[data-letter]'), function (b) {
      b.addEventListener('click', function () {
        var r = insertAtCursor(input.value, input.selectionStart, input.selectionEnd, b.getAttribute('data-letter'));
        input.value = r.value;
        input.focus();
        try { input.setSelectionRange(r.caret, r.caret); } catch (e) { /* not supported: the caret stays at the end */ }
      });
    });

    var agree = $('ht-agree'), begin = $('ht-begin');
    agree.addEventListener('change', function () { begin.disabled = !agree.checked; });
    begin.addEventListener('click', function () {
      if (!agree.checked) return;
      store.set(KEYS.consent, CONSENT_VERSION);
      loadTasks();
    });
    $('ht-retry').addEventListener('click', boot);
    $('ht-forget').addEventListener('click', function () {
      store.remove(KEYS.install); store.remove(KEYS.consent);
      state.id = null; state.tasks = []; state.current = null; state.sent = 0;
      agree.checked = false; begin.disabled = true;
      say('', '');
      boot();
    });

    function boot() {
      show('loading');
      try { state.id = state.id || getInstallId(store, win.crypto); }
      catch (e) { showError('This browser cannot take part (it has no secure random numbers). Please try another browser.'); return; }
      call(fetchFn, 'GET', '/api/public-config', null).then(function (res) {
        if (res.status !== 200) { showError('Help translate could not be reached. Please try again.'); return; }
        if (res.data.help_translate !== true) { show('off'); return; }
        if (store.get(KEYS.consent) === CONSENT_VERSION) loadTasks(); else show('consent');
      }).catch(function () { showError('Help translate could not be reached. Check your connection and try again.'); });
    }

    boot();
  }

  root.HelpTranslate = {
    API_BASE: API_BASE, CONSENT_VERSION: CONSENT_VERSION, KEYS: KEYS, INSTALL_ID: INSTALL_ID,
    makeStore: makeStore, newInstallId: newInstallId, getInstallId: getInstallId, classify: classify,
    insertAtCursor: insertAtCursor, textProblem: textProblem, emptyReason: emptyReason, call: call, start: start,
  };

  if (typeof document !== 'undefined' && document.getElementById && document.getElementById('ht-form')) start(document, root);
})(typeof window !== 'undefined' ? window : globalThis);

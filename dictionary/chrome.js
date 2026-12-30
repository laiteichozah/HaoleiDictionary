// Shared page chrome for every page of the website: light/dark mode, the colour theme, and the appearance panel
// (opened from the top bar on larger screens and from the floating navigation on phones).
//
// This used to be copied into every page (six inline copies and one more in script.js, each with its own theme list).
// One file means the pages cannot drift apart. The themes are the Android app's (scripts/website-themes.mjs generates
// their colours); the head of every page applies the saved choice before the first paint, this file wires the buttons.
(function () {
  'use strict';

  var MODE_KEY = 'mara_dict_theme';
  var COLOR_KEY = 'mara_dict_color_theme';
  const VALID_THEMES = ['midnight', 'abyss', 'slate', 'forest', 'paper', 'arctic'];
  const DEFAULT_THEME = 'midnight';
  // Themes from before the redesign map to the nearest new one, so a returning visitor keeps the feel they chose.
  const LEGACY_THEMES = {
    'highland-earth': 'forest', 'ink-brass': 'slate', 'refined-blue': 'midnight', 'monsoon-slate': 'slate',
    'sunrise-textile': 'paper', 'midnight-jade': 'forest', 'paper-ink': 'paper',
  };

  var root = document.documentElement;
  var store = {
    get: function (k) { try { return localStorage.getItem(k); } catch (e) { return null; } },
    set: function (k, v) { try { localStorage.setItem(k, v); } catch (e) { /* private mode: the choice lasts for this page only */ } },
  };

  // ── mode: light / dark ──
  function preferredMode() {
    var stored = store.get(MODE_KEY);
    if (stored === 'light' || stored === 'dark') return stored;
    return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }

  function updateMeta() {
    // The browser's address-bar colour follows the page colour of the active theme: nothing to keep in sync.
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.content = getComputedStyle(root).getPropertyValue('--bg').trim() || meta.content;
  }

  function applyMode(mode) {
    root.setAttribute('data-theme', mode);
    var suffix = mode === 'dark' ? 'dark' : 'light';
    var ico = document.getElementById('favicon-ico');
    var svg = document.getElementById('favicon-svg');
    if (ico) ico.href = '/favicon_' + suffix + '.svg';
    if (svg) svg.href = '/favicon_' + suffix + '.svg';
    ['nav-logo-img', 'footer-logo-img'].forEach(function (id) {
      var img = document.getElementById(id);
      if (img) img.src = '/favicon_' + suffix + '.svg';
    });
    document.querySelectorAll('[data-theme-toggle]').forEach(function (b) { b.setAttribute('aria-checked', String(mode === 'dark')); });
    updateMeta();
  }

  function toggleMode() {
    var next = root.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
    applyMode(next);
    store.set(MODE_KEY, next);
  }

  // ── colour theme ──
  function currentTheme() {
    var stored = store.get(COLOR_KEY);
    if (LEGACY_THEMES[stored]) stored = LEGACY_THEMES[stored];
    return VALID_THEMES.indexOf(stored) === -1 ? DEFAULT_THEME : stored;
  }

  function applyTheme(theme) {
    if (VALID_THEMES.indexOf(theme) === -1) theme = DEFAULT_THEME;
    root.setAttribute('data-color-theme', theme);
    document.querySelectorAll('.theme-swatch-btn').forEach(function (b) {
      var active = b.getAttribute('data-color-theme') === theme;
      b.classList.toggle('active', active);
      b.setAttribute('aria-checked', String(active));
    });
    updateMeta();
  }

  // ── the appearance panel ──
  var panel = document.getElementById('theme-picker-panel');
  var openers = [document.getElementById('theme-picker-btn'), document.getElementById('bottomnav-look')].filter(Boolean);

  function setPanel(open) {
    if (!panel) return;
    panel.classList.toggle('hidden', !open);
    openers.forEach(function (b) { b.setAttribute('aria-expanded', String(open)); });
  }

  function init() {
    applyMode(preferredMode());
    applyTheme(currentTheme());

    document.querySelectorAll('[data-theme-toggle]').forEach(function (b) { b.addEventListener('click', toggleMode); });

    // Follow the system setting until the visitor chooses
    if (window.matchMedia) {
      window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', function (e) {
        var stored = store.get(MODE_KEY);
        if (stored !== 'light' && stored !== 'dark') applyMode(e.matches ? 'dark' : 'light');
      });
    }

    // Donation banner: the close button hides it until the tab is closed (index.html hides it before first paint when already dismissed)
    var donate = document.getElementById('donate-banner');
    var donateClose = document.getElementById('donate-close');
    if (donate && donateClose) {
      donateClose.addEventListener('click', function () {
        donate.hidden = true;
        try { sessionStorage.setItem('mara_dict_donate_dismissed', '1'); } catch (e) { /* blocked: hidden for this page only */ }
      });
    }

    // Back to top: only offered once the page has been scrolled
    var toTop = document.querySelector('.back-to-top');
    if (toTop) {
      var onScroll = function () { toTop.classList.toggle('show', window.scrollY > 480); };
      window.addEventListener('scroll', onScroll, { passive: true });
      onScroll();
    }

    if (!panel) return;
    openers.forEach(function (b) {
      b.addEventListener('click', function (e) {
        e.stopPropagation();
        setPanel(panel.classList.contains('hidden'));
      });
    });
    panel.querySelectorAll('.theme-swatch-btn').forEach(function (b) {
      b.addEventListener('click', function () {
        var theme = b.getAttribute('data-color-theme');
        store.set(COLOR_KEY, theme);
        applyTheme(theme);
        setPanel(false);
      });
    });
    document.addEventListener('click', function (e) { if (!e.target.closest('.theme-picker')) setPanel(false); });
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape') setPanel(false); });
  }

  init();
})();

// Credits, Contributors and Partners on the About page.
//
// The list is managed in the developer dashboard, stored in the database and served by GET /api/credits. This script loads it
// in the BACKGROUND: the page is complete without it, the list this browser last saw is drawn at once, and the new one replaces
// it only if the server's list changed (its updated_at is different). One plain request per visit to the About page, no timers,
// no identifiers, nothing about the visitor. Anything the server sends is treated as text, and only https addresses become links.
(function () {
  'use strict';

  var API_BASE = '/web-api';
  var CACHE_KEY = 'mara_dict_credits';
  var CACHE_VERSION = 1;
  var MAX_LINKS = 6;

  function _escapeHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  }

  /** The first letter or digit of a name, in capitals, for someone without a picture. */
  function _creditInitial(name) {
    var m = /[\p{L}\p{N}]/u.exec(String(name == null ? '' : name));
    return m ? Array.from(m[0].toUpperCase())[0] : '?';
  }

  /** The address itself when it is a plain https address without a login; otherwise null. Nothing else is ever a link or a picture. */
  function _httpsUrl(url) {
    if (typeof url !== 'string') return null;
    try {
      var text = url.trim();
      var parsed = new URL(text);
      return parsed.protocol === 'https:' && !parsed.username && !parsed.password ? text : null;
    } catch (e) {
      return null;
    }
  }

  /** What the server sent, tidied into the shape this page draws; null when it is not the credits list at all. */
  function _normalizeCredits(data) {
    if (!data || typeof data !== 'object') return null;
    if (!Array.isArray(data.credits) && !Array.isArray(data.contributors) && !Array.isArray(data.partners)) return null;
    function list(value) {
      if (!Array.isArray(value)) return [];
      return value
        .filter(function (it) { return it && typeof it === 'object' && typeof it.name === 'string' && it.name.trim(); })
        .map(function (it) {
          var links = (Array.isArray(it.links) ? it.links : [])
            .filter(function (l) { return l && typeof l === 'object' && typeof l.url === 'string'; })
            .slice(0, MAX_LINKS)
            .map(function (l) { return { label: typeof l.label === 'string' ? l.label.trim() : '', url: l.url.trim() }; });
          return {
            name: it.name.trim(),
            role: typeof it.role === 'string' && it.role.trim() ? it.role.trim() : null,
            image_url: typeof it.image_url === 'string' ? it.image_url : null,
            links: links,
          };
        });
    }
    return {
      updated_at: typeof data.updated_at === 'string' ? data.updated_at : '',
      credits: list(data.credits),
      contributors: list(data.contributors),
      partners: list(data.partners),
    };
  }

  function _creditCardHtml(item) {
    var picture = _httpsUrl(item.image_url);
    var avatar = picture
      ? '<img class="credit-avatar" src="' + _escapeHtml(picture) + '" alt="" width="56" height="56" loading="lazy" decoding="async" referrerpolicy="no-referrer">'
      : '<span class="credit-avatar credit-avatar-fallback" aria-hidden="true">' + _escapeHtml(_creditInitial(item.name)) + '</span>';
    var links = '';
    (item.links || []).forEach(function (link) {
      var href = _httpsUrl(link.url);
      if (!href) return;
      var label = link.label || new URL(href).hostname;
      links += '<li><a class="credit-link" href="' + _escapeHtml(href) + '" target="_blank" rel="noopener noreferrer">' + _escapeHtml(label) + '</a></li>';
    });
    return '<li class="credit-card">' + avatar +
      '<div class="credit-body">' +
      '<p class="credit-name">' + _escapeHtml(item.name) + '</p>' +
      (item.role ? '<p class="credit-role">' + _escapeHtml(item.role) + '</p>' : '') +
      (links ? '<ul class="credit-links">' + links + '</ul>' : '') +
      '</div></li>';
  }

  /**
   * The groups that have someone in them, in order, each opening with a line that says what the group is (the same wording as the
   * Android app's About screen); an empty string when no group has anyone. A group with nobody in it shows neither heading nor line.
   */
  function _creditsHtml(data) {
    var groups = [
      ['Credits', 'With sincere appreciation for the people and teams whose work brought Haolei to life.', data.credits],
      ['Contributors', 'With gratitude to those who generously shared their knowledge, time and care to enrich the Mara dictionary.', data.contributors],
      ['Partners', 'In proud collaboration with the organisations that support the preservation and promotion of the Mara language.', data.partners]
    ];
    return groups
      .filter(function (g) { return g[2] && g[2].length; })
      .map(function (g) {
        return '<section class="credits-group"><h3 class="credits-group-title">' + g[0] + '</h3>' +
          '<p class="credits-group-intro">' + g[1] + '</p>' +
          '<ul class="credits-grid">' + g[2].map(_creditCardHtml).join('') + '</ul></section>';
      })
      .join('');
  }

  function _renderCredits(root, body, data) {
    var html = _creditsHtml(data);
    body.innerHTML = html;
    root.hidden = !html;
  }

  /** The list this browser last saw, or null (nothing saved, saved by another version, damaged, or storage is not available). */
  function _readCached(storage) {
    try {
      var raw = storage.getItem(CACHE_KEY);
      if (!raw) return null;
      var saved = JSON.parse(raw);
      return saved && saved.v === CACHE_VERSION ? _normalizeCredits(saved.data) : null;
    } catch (e) {
      return null;
    }
  }

  function _writeCached(storage, data) {
    try {
      storage.setItem(CACHE_KEY, JSON.stringify({ v: CACHE_VERSION, data: data }));
    } catch (e) { /* private mode or full: the page works without a saved copy */ }
  }

  /** Shows the saved list at once, asks the server, and shows its list only if it is a different one. Never throws. */
  async function _loadCredits(fetchFn, storage, show) {
    var cached = _readCached(storage);
    if (cached) show(cached);
    var fresh = null;
    try {
      var res = await fetchFn(API_BASE + '/api/credits', { headers: { Accept: 'application/json' } });
      if (res && res.ok) fresh = _normalizeCredits(await res.json());
    } catch (e) {
      fresh = null;
    }
    if (!fresh) return;
    if (cached && cached.updated_at && cached.updated_at === fresh.updated_at) return;
    _writeCached(storage, fresh);
    show(fresh);
  }

  var root = document.getElementById('about-credits');
  var body = document.getElementById('about-credits-body');
  if (!root || !body) return;

  // A picture that cannot be loaded falls back to the letter instead of a broken-image icon.
  body.addEventListener('error', function (e) {
    var img = e.target;
    if (!img || img.tagName !== 'IMG' || !img.classList.contains('credit-avatar')) return;
    var card = img.closest('.credit-card');
    var name = card && card.querySelector('.credit-name');
    var fallback = document.createElement('span');
    fallback.className = 'credit-avatar credit-avatar-fallback';
    fallback.setAttribute('aria-hidden', 'true');
    fallback.textContent = _creditInitial(name ? name.textContent : '');
    img.replaceWith(fallback);
  }, true);

  var storage = null;
  try { storage = window.localStorage; } catch (e) { storage = null; }
  _loadCredits(window.fetch.bind(window), storage, function (data) { _renderCredits(root, body, data); });
})();

// Shared, dependency-free, escaped HTML renderer for the web app and Pages
// Functions. No API polling, cookies, tracking, or external UI assets.
(() => {
  'use strict';
  const escape = value => String(value ?? '').replace(/[&<>"']/g, c =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const QUOTA = 'd1_daily_quota_exceeded';
  const SUPPORT_URL = 'https://example.invalid/donate';
  const ENGLISH_COPY = Object.freeze({
    quotaBadge: 'DAILY USAGE LIMIT',
    offlineBadge: 'OFFLINE',
    rateBadge: 'REQUEST LIMIT',
    unavailableBadge: 'TEMPORARY INTERRUPTION',
    brand: 'HAOLEI · ENGLISH ⇄ MARA DICTIONARY',
    quotaTitle: 'Daily limit reached',
    offlineTitle: 'You’re offline',
    rateTitle: 'Please slow down for a moment',
    unavailableTitle: 'Dictionary temporarily unavailable',
    quotaExplanation: 'Haolei is a free community dictionary. Our Cloudflare D1 free-tier database has reached its daily usage limit, so new lookups may be temporarily unavailable.',
    offlineExplanation: 'This word could not be found in your saved results. Connect to the internet to look up a new word.',
    rateExplanation: 'The dictionary is receiving requests too quickly. Please wait a little before trying again.',
    unavailableExplanation: 'We couldn’t complete your request right now. The database or network may be temporarily unavailable. Please try again shortly.',
    nextReset: 'Next quota reset',
    dailyUTC: '00:00 UTC daily',
    resetReached: 'Reset time reached',
    resetNote: 'Expected quota reset time, not a guarantee of service recovery.',
    myanmar: 'Myanmar',
    india: 'India',
    localTime: 'Your local time',
    savedNote: 'Previously saved words and the installed offline dictionary may still work.',
    storedNote: 'The daily quota limit does not delete stored dictionary data.',
    tryAgain: 'Try again',
    checkAgain: 'Check again',
    back: 'Back to dictionary',
    supportTitle: 'Help keep Haolei available 24/7',
    supportExplanation: 'Our goal is to keep Haolei, a free community dictionary, available 24 hours a day, 7 days a week. Because our infrastructure budget is limited, we currently rely on the free tier, which can cause temporary interruptions. We’re working toward more reliable access. If you’d like to help sustain the dictionary, please consider making an optional contribution. It is never required to use Haolei.',
    donate: 'Donate',
  });

  // Mara is ISO 639-3 mrh. Populate only with approved wording supplied
  // by the language community; untranslated keys retain English, never
  // substitute Myanmar-language text. The search-direction control is
  // independent of interface language.
  const MARA_COPY = Object.freeze({
    quotaExplanation: 'Asaipa nohto dictionary hmâ theipa pasaina a thloh haw chy. A daihti {{time}} liata a pha heih aw. Vaw charei heih mah y.',
  });

  function translatedMarkup(key, maraCopy = MARA_COPY, resetAt = null, timeZone = 'UTC') {
    const en = escape(ENGLISH_COPY[key] || '');
    const mara = typeof maraCopy?.[key] === 'string' ? maraCopy[key].trim() : '';
    if (!mara) return en;
    // The owner's exact approved sentence has one {{time}} token. Substitute
    // a safe time element, not executable HTML or a new translation.
    const translated = resetAt && key === 'quotaExplanation'
      ? mara.split('{{time}}').map(escape).join(
        `<time data-service-mara-time datetime="${resetAt}">${escape(visitorClock(new Date(resetAt), timeZone))}</time>`)
      : escape(mara);
    return `<span class="service-copy-pair"><span lang="en">${en}</span><span class="service-copy-mrh" lang="mrh">${translated}</span></span>`;
  }

  // Cloudflare supplies IANA names in request.cf.timezone. No client IP,
  // arbitrary request-header values, or external geolocation lookup required.
  function validTimeZone(value) {
    if (typeof value !== 'string' || value.length > 100 ||
        !/^(?:UTC|GMT|[A-Za-z_][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)+)$/.test(value)) return null;
    try { new Intl.DateTimeFormat('en-US', { timeZone: value }); return value; }
    catch (_) { return null; }
  }

  function browserTimeZone() {
    if (typeof document === 'undefined') return null;
    try { return validTimeZone(Intl.DateTimeFormat().resolvedOptions().timeZone); }
    catch (_) { return null; }
  }

  function visitorTimeZone(value) {
    return validTimeZone(value) || browserTimeZone() || 'UTC';
  }

  function visitorClock(date, timeZone) {
    const zone = validTimeZone(timeZone) || 'UTC';
    try {
      return new Intl.DateTimeFormat('en-US', {
        timeZone: zone, day: 'numeric', month: 'short', year: 'numeric',
        hour: 'numeric', minute: '2-digit', hour12: true, timeZoneName: 'short',
      }).format(date) + ` (${zone})`;
    } catch (_) { return date.toISOString() + ' (UTC)'; }
  }

  function validReset(value) {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T00:00:00(?:\.000)?Z$/.test(value)) return null;
    const date = new Date(value);
    return Number.isFinite(date.getTime()) ? date.toISOString() : null;
  }

  async function fromResponse(response) {
    if (response?.status === 503) {
      const body = await response.json().catch(() => ({}));
      const reset = validReset(body?.reset_at);
      if (body?.code === QUOTA && reset) return normalize({ kind: 'quota', resetAt: reset, timeZone: body.timezone });
    }
    if (response?.status === 429) return { kind: 'rate' };
    return { kind: 'unavailable' };
  }

  function normalize(issue) {
    const reset = validReset(issue?.resetAt);
    if (issue?.kind === 'quota' && reset) {
      const zone = validTimeZone(issue.timeZone);
      return { kind: 'quota', resetAt: reset, ...(zone ? { timeZone: zone } : {}) };
    }
    if (issue?.kind === 'offline' || issue?.kind === 'rate') return { kind: issue.kind };
    return { kind: 'unavailable' };
  }

  function clock(date, timeZone) {
    try {
      return new Intl.DateTimeFormat('en-GB', {
        timeZone, day: 'numeric', month: 'short', year: 'numeric',
        hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
        timeZoneName: 'short',
      }).format(date);
    } catch (_) { return date.toISOString(); }
  }

  function remaining(resetAt, now = Date.now()) {
    const seconds = Math.max(0, Math.ceil((Date.parse(resetAt) - now) / 1000));
    const pad = value => String(value).padStart(2, '0');
    return `${pad(Math.floor(seconds / 3600))}:${pad(Math.floor(seconds % 3600 / 60))}:${pad(seconds % 60)}`;
  }

  function render(issue, { retryHref, heading = 'h2', id = 'service-status-heading', now = Date.now(), maraCopy = MARA_COPY } = {}) {
    issue = normalize(issue);
    const quota = issue.kind === 'quota';
    const offline = issue.kind === 'offline';
    const rate = issue.kind === 'rate';
    const zone = visitorTimeZone(issue.timeZone);
    const text = key => translatedMarkup(key, maraCopy, quota ? issue.resetAt : null, zone);
    const title = text(issue.kind + 'Title');
    const explanation = text(issue.kind + 'Explanation');
    const reset = quota ? new Date(issue.resetAt) : null;
    const retry = retryHref
      ? `<a class="service-primary" data-service-retry href="${escape(retryHref)}">${text(offline ? 'tryAgain' : 'checkAgain')}</a>`
      : `<button class="service-primary" type="button" data-service-retry>${text(offline ? 'tryAgain' : 'checkAgain')}</button>`;
    const tag = heading === 'h1' ? 'h1' : 'h2';
    return `<section class="service-status-card" data-service-status="${issue.kind}"${quota ? ` data-reset-at="${issue.resetAt}"${issue.timeZone ? ` data-visitor-timezone="${escape(issue.timeZone)}"` : ''}` : ''} aria-labelledby="${escape(id)}">
      <div class="service-status-masthead">
        <span class="service-status-emblem haolei-status-logo" role="img" aria-label="Haolei Dictionary logo"></span>
        <span class="service-status-badge"><span aria-hidden="true"></span>${text(issue.kind + 'Badge')}</span>
      </div>
      <p class="service-status-brand">${text('brand')}</p>
      <${tag} id="${escape(id)}">${title}</${tag}>
      <p class="service-status-explanation">${explanation}</p>
      ${quota ? `
        <div class="service-reset">
          <div class="service-reset-top"><span>${text('nextReset')}</span><span>${text('dailyUTC')}</span></div>
          <div class="service-countdown" data-service-countdown aria-live="off">${remaining(issue.resetAt, now)}</div>
          <span class="service-reset-reached" data-service-reset-reached aria-live="polite"${now < Date.parse(issue.resetAt) ? ' hidden' : ''}>${text('resetReached')}</span>
          <span class="service-reset-time">${text('resetNote')}</span>
          <dl class="service-zones">
            <div><dt>${text('myanmar')}</dt><dd><time datetime="${issue.resetAt}">${escape(clock(reset, 'Asia/Yangon'))}</time></dd></div>
            <div><dt>${text('india')}</dt><dd><time datetime="${issue.resetAt}">${escape(clock(reset, 'Asia/Kolkata'))}</time></dd></div>
            <div><dt>${text('localTime')}</dt><dd><time data-service-local datetime="${issue.resetAt}">${escape(visitorClock(reset, zone))}</time></dd></div>
          </dl>
        </div>
      ` : ''}
      <p class="service-cached-note">${text('savedNote')} ${quota ? text('storedNote') : ''}</p>
      <div class="service-actions">${retry}${quota ? '' : `<a class="service-secondary" href="/">${text('back')}</a>`}</div>
      ${quota ? `
        <aside class="service-support">
          <h3>${text('supportTitle')}</h3>
          <p>${text('supportExplanation')}</p>
          <a href="${SUPPORT_URL}" class="service-donate" target="_blank" rel="noopener noreferrer">${text('donate')}</a>
        </aside>
      ` : ''}
    </section>`;
  }


  // One local timer while this card exists. No automatic reload, retry or server call.
  function wire(container, onRetry) {
    const card = container.querySelector('[data-service-status]');
    if (!card || card.dataset.wired) return;
    card.dataset.wired = 'true';
    const button = card.querySelector('[data-service-retry]');
    if (button && onRetry) button.addEventListener('click', event => {
      event.preventDefault();
      if (!button.disabled) { button.disabled = true; onRetry(); }
    });
    const resetAt = validReset(card.dataset.resetAt);
    if (!resetAt) return;
    const zone = visitorTimeZone(card.dataset.visitorTimezone);
    const localText = visitorClock(new Date(resetAt), zone);
    const local = card.querySelector('[data-service-local]');
    if (local) local.textContent = localText;
    card.querySelectorAll('[data-service-mara-time]').forEach(element => { element.textContent = localText; });
    const countdown = card.querySelector('[data-service-countdown]');
    if (!countdown) return;
    const tick = () => {
      if (!card.isConnected) return false;
      countdown.textContent = remaining(resetAt);
      const beforeReset = Date.now() < Date.parse(resetAt);
      const reached = card.querySelector('[data-service-reset-reached]');
      if (reached) reached.hidden = beforeReset;
      return beforeReset;
    };
    if (tick()) {
      const timer = setInterval(() => { if (!tick()) clearInterval(timer); }, 1000);
    }
  }

  globalThis.HaoleiServiceStatus = Object.freeze({ fromResponse, normalize, render, wire, remaining, clock, validTimeZone, visitorClock, visitorTimeZone });
  if (typeof document !== 'undefined') {
    // Standalone server-rendered error pages need no application bootstrap.
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => {
      if (document.body?.classList.contains('service-status-page')) wire(document);
    });
    else if (document.body?.classList.contains('service-status-page')) wire(document);
  }
})();

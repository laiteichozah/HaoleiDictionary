// Pages Functions share the exact same UI as the browser (no extra D1 calls).
import '../../dictionary/service-status.js';
const service = globalThis.HaoleiServiceStatus;

// Pages sees the original visitor's metadata; ignore any proxy/worker zone
// if the Pages request does not have a valid visitor zone.
export async function serviceIssueFromResponse(response, request) {
  const issue = await service.fromResponse(response);
  if (issue.kind !== 'quota') return issue;
  const zone = service.validTimeZone(request?.cf?.timezone);
  return { kind: 'quota', resetAt: issue.resetAt, ...(zone ? { timeZone: zone } : {}) };
}

// Only a verified quota response is touched. No IP is stored or returned.
export async function attachWebQuotaTimezone(response, request) {
  if (response.status !== 503 || request.method === 'HEAD') return response;
  const body = await response.clone().json().catch(() => null);
  if (body?.code !== 'd1_daily_quota_exceeded') return response;
  const { timezone: _ignored, ...quota } = body;
  const zone = service.validTimeZone(request.cf?.timezone);
  if (zone) quota.timezone = zone;
  const headers = new Headers(response.headers);
  headers.delete('Content-Length');
  return new Response(JSON.stringify(quota), { status: 503, headers });
}

export function servicePage(issue, request) {
  issue = service.normalize(issue);
  const quota = issue.kind === 'quota';
  const now = Date.now();
  const retryAfter = quota ? Math.max(1, Math.ceil((Date.parse(issue.resetAt) - now) / 1000)) : 60;
  const url = new URL(request.url);
  // A root-relative link on our own host; only the path/query are used.
  const retryHref = '/' + url.pathname.replace(/^\/+/, '') + url.search;
  const title = quota ? 'Daily limit reached — Haolei' : 'Dictionary temporarily unavailable — Haolei';
  const card = service.render(issue, { heading: 'h1', retryHref, now });
  const html = `<!doctype html><html lang="en" data-theme="light" data-color-theme="midnight">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow"><title>${title}</title>
<link rel="icon" href="/favicon_light.svg" type="image/svg+xml">
<link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/service-status.css?v=quota-focus-20261229">
<script>(function(){try{var r=document.documentElement,t=localStorage.getItem('mara_dict_theme');if(t==='dark'||(!t&&matchMedia('(prefers-color-scheme: dark)').matches))r.dataset.theme='dark';var c=localStorage.getItem('mara_dict_color_theme');if(['midnight','abyss','slate','forest','paper','arctic'].indexOf(c)>=0)r.dataset.colorTheme=c;}catch(e){}}());</script>
<script defer src="/service-status.js?v=quota-check-20261229"></script></head>
<body class="service-status-page"><main class="service-page-layout">
<a class="service-page-brand" href="/"><span class="service-page-brand-logo haolei-status-logo" aria-hidden="true"></span>Haolei</a>
${card}</main></body></html>`;
  return new Response(html, { status: 503, headers: {
    'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
    'Retry-After': String(retryAfter), 'X-Robots-Tag': 'noindex',
  } });
}

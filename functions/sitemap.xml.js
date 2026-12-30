/**
 * Sitemap index at /sitemap.xml — references /sitemap-pages.xml (static
 * pages) plus one /sitemap/<lang>/<page> entry per chunk of headwords in
 * each language, sized from a cheap total-count probe against the Worker's
 * /api/sitemap-words endpoint.
 */

import { edgeCached, pageCacheKey } from './_lib/edge-cache.js';
import { upstreamApi } from './_lib/private-api.js';

const API_BASE = 'https://api-worker.example.invalid';
const SITEMAP_PAGE_SIZE = 45000;

async function countFor(lang, context) {
  try {
    const res = await upstreamApi(context,`/api/sitemap-words?lang=${lang}&offset=0&limit=1`);
    if (!res.ok) return null;
    const data = await res.json();
    return Number.isSafeInteger(data.total) && data.total >= 0 ? data.total : null;
  } catch (_) {
    return null;   // unknown: the index below is then not kept in the cache
  }
}

/** The index needs two counts from D1; it is kept 6 hours in the data centre's cache. */
export function onRequestGet(context) {
  return edgeCached(context.request, context, () => renderSitemapIndex(context), {
    report: true, ttl: 6 * 3600, key: pageCacheKey(context.request, context.env?.DICTIONARY_CACHE_EPOCH),
  });
}

async function renderSitemapIndex(context) {
  const origin = new URL(context.request.url).origin;
  const [enCount, mrhCount] = await Promise.all([countFor('en',context), countFor('mrh',context)]);
  if(context.env?.DICTIONARY_INTERNAL_TOKEN && (enCount===null || mrhCount===null)) return new Response('Sitemap temporarily unavailable',{status:503,headers:{'Cache-Control':'no-store','Retry-After':'3600'}});
  const enTotal = enCount || 0;
  const mrhTotal = mrhCount || 0;

  const entries = [`${origin}/sitemap-pages.xml`];
  const enPages = Math.max(1, Math.ceil(enTotal / SITEMAP_PAGE_SIZE));
  const mrhPages = Math.max(1, Math.ceil(mrhTotal / SITEMAP_PAGE_SIZE));
  for (let i = 1; i <= enPages; i++) entries.push(`${origin}/sitemap/en/${i}`);
  for (let i = 1; i <= mrhPages; i++) entries.push(`${origin}/sitemap/mrh/${i}`);

  const sitemaps = entries.map(loc => `<sitemap><loc>${loc}</loc></sitemap>`).join('');
  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${sitemaps}</sitemapindex>`;

  return new Response(xml, {
    // A count the Worker could not give is not kept: the next request asks again, instead of repeating a short index for 6 hours.
    headers: { 'Content-Type': 'application/xml;charset=UTF-8', 'Cache-Control': enCount === null || mrhCount === null ? 'no-store' : 'public, max-age=3600' },
  });
}

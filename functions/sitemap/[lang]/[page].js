/**
 * Word sitemap chunk — /sitemap/<en|mrh>/<page> (served as application/xml;
 * no .xml suffix needed in the URL — the sitemap protocol only cares about
 * content-type and valid XML, and Pages Functions dynamic routes can't mix
 * a bracketed segment with a literal suffix in one filename).
 * Each chunk covers up to SITEMAP_PAGE_SIZE headwords (well under the
 * 50,000-URL sitemap protocol limit), pulled from the Worker's bulk
 * /api/sitemap-words endpoint. Referenced from the sitemap index at
 * /sitemap.xml, which knows how many pages exist per language.
 */

import { edgeCached, pageCacheKey } from '../../_lib/edge-cache.js';
import { upstreamApi } from '../../_lib/private-api.js';

const API_BASE = 'https://api-worker.example.invalid';
const SITEMAP_PAGE_SIZE = 45000;

function isoDate(v) {
  const d = v ? new Date(v.replace(' ', 'T') + (v.includes('Z') ? '' : 'Z')) : null;
  return d && !isNaN(d) ? d.toISOString().slice(0, 10) : undefined;
}

/** A chunk is up to 45,000 rows of D1 and changes only when words are approved: it is kept 6 hours in the data centre's cache. */
export function onRequestGet(context) {
  return edgeCached(context.request, context, () => renderSitemapChunk(context), {
    report: true, ttl: 6 * 3600, key: pageCacheKey(context.request, context.env?.DICTIONARY_CACHE_EPOCH),
  });
}

async function renderSitemapChunk(context) {
  const { params, request } = context;
  const lang = String(params.lang || '').toLowerCase();
  const pageNum = parseInt(String(params.page || '1'), 10);

  if ((lang !== 'en' && lang !== 'mrh') || !Number.isSafeInteger(pageNum) || pageNum < 1 || pageNum > 6) {
    return new Response('Not found', { status: 404 });
  }

  const offset = (pageNum - 1) * SITEMAP_PAGE_SIZE;
  const apiUrl = `${API_BASE}/api/sitemap-words?lang=${lang}&offset=${offset}&limit=${SITEMAP_PAGE_SIZE}`;

  let data;
  try {
    const res = await upstreamApi(context,new URL(apiUrl).pathname+new URL(apiUrl).search);
    if (!res.ok) throw new Error(`upstream ${res.status}`);
    data = await res.json();
    if (!Array.isArray(data.words)) throw new Error('unexpected word list');
  } catch (err) {
    return new Response('Sitemap temporarily unavailable',{status: context.env?.DICTIONARY_INTERNAL_TOKEN ? 503 : 502,headers:{'Cache-Control':'no-store','Retry-After':'3600'}});
  }

  const origin = new URL(request.url).origin;
  const urls = data.words.map(w => {
    const loc = `${origin}/word/${lang}/${encodeURIComponent(w.word)}`;
    const lastmod = isoDate(w.lastmod);
    return `<url><loc>${loc}</loc>${lastmod ? `<lastmod>${lastmod}</lastmod>` : ''}</url>`;
  }).join('');

  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls}</urlset>`;

  return new Response(xml, {
    headers: { 'Content-Type': 'application/xml;charset=UTF-8', 'Cache-Control': 'public, max-age=3600' },
  });
}

/**
 * Sitemap of the static pages (home + legal/contact). Word-detail pages are
 * listed separately via /sitemap/<lang>/<page>.xml, referenced together with
 * this file from the sitemap index at /sitemap.xml.
 */
const STATIC_PATHS = [
  { path: '/', priority: '1.0', changefreq: 'daily' },
  { path: '/about.html', priority: '0.6', changefreq: 'weekly' },
  { path: '/browse/en', priority: '0.6', changefreq: 'weekly' },
  { path: '/browse/mrh', priority: '0.6', changefreq: 'weekly' },
  { path: '/feedback.html', priority: '0.4', changefreq: 'monthly' },
  { path: '/donate', priority: '0.4', changefreq: 'monthly' },
  { path: '/privacy.html', priority: '0.3', changefreq: 'yearly' },
  { path: '/app-privacy.html', priority: '0.3', changefreq: 'yearly' },
  { path: '/terms.html', priority: '0.3', changefreq: 'yearly' },
  { path: '/links-disclaimer.html', priority: '0.3', changefreq: 'yearly' },
];

export async function onRequestGet(context) {
  const origin = new URL(context.request.url).origin;
  const urls = STATIC_PATHS.map(p =>
    `<url><loc>${origin}${p.path}</loc><changefreq>${p.changefreq}</changefreq><priority>${p.priority}</priority></url>`
  ).join('');

  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls}</urlset>`;

  return new Response(xml, {
    headers: { 'Content-Type': 'application/xml;charset=UTF-8', 'Cache-Control': 'public, max-age=3600' },
  });
}

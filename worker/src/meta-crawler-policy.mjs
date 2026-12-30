// Owner policy: block named Meta AI collection agents, not social link previews.
// Check before auth, any database/asset lookup, and shared cache.
export function isBlockedMetaCrawler(request) {
  return /\b(?:meta-webindexer|meta-externalagent)\b/i.test(request.headers.get('User-Agent')||'');
}
export function blockedMetaResponse(){
  return new Response(JSON.stringify({error:'Automated collection is not authorized',code:'forbidden'}),{status:403,headers:{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Robots-Tag':'noindex'}});
}

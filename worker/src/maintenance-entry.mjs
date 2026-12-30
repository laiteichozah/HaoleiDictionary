// Temporary maintenance entry point. The original API Worker stays intact in
// src/worker.js. This standalone module never reads env.DB, caches, R2 or other
// bindings, and pauses snapshot cron while the dictionary is unavailable.
const RETRY_AFTER = '3600';

export default {
  async fetch(request) {
    // Actual requests and preflight requests alike stop here: no public,
    // app, health, auth, or admin route can reach the regular Worker.
    const headers = {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store, max-age=0',
      'Retry-After': RETRY_AFTER,
      'X-Content-Type-Options': 'nosniff',
      'X-Request-Id': crypto.randomUUID(),
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, If-None-Match, X-Install-Id',
      'Access-Control-Expose-Headers': 'Retry-After, X-Request-Id',
    };
    const body = JSON.stringify({
      error: 'Service temporarily unavailable',
      code: 'maintenance',
      message: 'Haolei Dictionary is temporarily under maintenance. Please try again later.',
    });
    return new Response(request.method === 'HEAD' ? null : body, { status: 503, headers });
  },

  async scheduled() {
    // No snapshot ticks while the service is paused.
  },
};

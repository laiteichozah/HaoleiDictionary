/**
 * Dashboard Proxy Worker
 *
 * Static assets (index.html) are served by [assets].
 * All /api/* requests are proxied to the API worker via a Service Binding
 * (Worker-to-Worker, no public network hop). Authentication is handled
 * entirely by the API worker via a session cookie — this proxy just needs
 * to forward the Cookie request header through and the Set-Cookie response
 * header back, since building a fresh Request object (below) does not
 * automatically carry them over.
 *
 * In front of all of that sits a site-wide Turnstile entry gate (see the
 * GATE_* helpers below): every request must carry a signed "gate_pass"
 * cookie, obtained by solving a Turnstile challenge at /gate.html, before
 * it can reach the login page, the SPA, or any /api/* route. This is a
 * separate concern from the login session cookie — passing the gate does
 * not log you in, it just proves you're not a bot before you even see the
 * sign-in screen.
 */

// ═══════════════════════════════════════════════════════════════
// TURNSTILE ENTRY GATE
// ═══════════════════════════════════════════════════════════════

const GATE_COOKIE_NAME = 'gate_pass';
const GATE_DURATION_MS = 24 * 60 * 60 * 1000; // 24 hours
// Both forms must be exempt: Workers static assets may serve /gate.html at
// its clean-URL form too, and that redirected request re-enters this same
// gate check — an unexempted form would loop. The favicon files are also
// exempt since gate.html itself references them (as its <link rel="icon">
// and logo <img>) before the visitor has a gate_pass cookie — without this,
// those requests get redirected to /gate?dest=... and render as broken
// images/icons on the gate page itself.
const GATE_ALLOW_PATHS = new Set([
  '/gate.html', '/gate', '/api/gate-verify',
  '/favicon_light.svg', '/favicon_light.svg', '/favicon_dark.svg', '/favicon_dark.svg',
]);

function toHex(bytes) {
  return Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join('');
}

async function hmacHex(keyBytes, message) {
  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message));
  return toHex(new Uint8Array(sig));
}

async function deriveGateKey(turnstileSecret) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${turnstileSecret}:gate-cookie-v1`));
  return new Uint8Array(digest);
}

async function signGateValue(turnstileSecret, expiresAt) {
  const key = await deriveGateKey(turnstileSecret);
  const sig = await hmacHex(key, String(expiresAt));
  return `${expiresAt}.${sig}`;
}

async function isValidGateCookie(cookieValue, turnstileSecret) {
  if (!cookieValue) return false;
  const dotIdx = cookieValue.indexOf('.');
  if (dotIdx === -1) return false;
  const expiresStr = cookieValue.slice(0, dotIdx);
  const sig = cookieValue.slice(dotIdx + 1);
  const expiresAt = parseInt(expiresStr, 10);
  if (!Number.isFinite(expiresAt) || Date.now() > expiresAt) return false;
  const key = await deriveGateKey(turnstileSecret);
  const expected = await hmacHex(key, expiresStr);
  return expected === sig;
}

function getCookie(request, name) {
  const header = request.headers.get('Cookie') || '';
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    if (part.slice(0, idx).trim() === name) {
      try { return decodeURIComponent(part.slice(idx + 1).trim()); }
      catch { return null; }
    }
  }
  return null;
}

function gateCookieHeader(value, maxAgeSeconds) {
  return `${GATE_COOKIE_NAME}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAgeSeconds}`;
}

async function handleGateVerify(request, env) {
  const secret = env.TURNSTILE_SECRET;
  if (!secret) {
    return new Response(JSON.stringify({ error: 'Verification is not configured' }), {
      status: 503, headers: { 'Content-Type': 'application/json' },
    });
  }

  let body;
  try { body = await request.json(); } catch {
    return new Response(JSON.stringify({ error: 'Invalid JSON body' }), {
      status: 400, headers: { 'Content-Type': 'application/json' },
    });
  }
  const token = String(body.token || '').trim();
  if (!token) {
    return new Response(JSON.stringify({ error: 'Missing token' }), {
      status: 400, headers: { 'Content-Type': 'application/json' },
    });
  }

  const ip = request.headers.get('CF-Connecting-IP') || undefined;
  const form = new URLSearchParams();
  form.set('secret', secret);
  form.set('response', token);
  if (ip) form.set('remoteip', ip);

  let verifyData;
  try {
    const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
    });
    verifyData = await res.json();
  } catch {
    return new Response(JSON.stringify({ error: 'Verification service unavailable' }), {
      status: 502, headers: { 'Content-Type': 'application/json' },
    });
  }

  if (!verifyData.success) {
    return new Response(JSON.stringify({ error: 'Verification failed', 'error-codes': verifyData['error-codes'] || [] }), {
      status: 400, headers: { 'Content-Type': 'application/json' },
    });
  }

  const expiresAt = Date.now() + GATE_DURATION_MS;
  const cookieValue = await signGateValue(secret, expiresAt);

  return new Response(JSON.stringify({ success: true }), {
    status: 200,
    headers: {
      'Content-Type': 'application/json',
      'Set-Cookie': gateCookieHeader(cookieValue, Math.floor(GATE_DURATION_MS / 1000)),
    },
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // ── Turnstile entry gate — checked before anything else ──
    if (!GATE_ALLOW_PATHS.has(url.pathname)) {
      const secret = env.TURNSTILE_SECRET;
      if (!secret) return new Response(JSON.stringify({error:'gate_not_configured'}), {status:503,headers:{'Content-Type':'application/json','Cache-Control':'no-store','Retry-After':'60'}});
      if (secret) {
        const cookieValue = getCookie(request, GATE_COOKIE_NAME);
        const valid = await isValidGateCookie(cookieValue, secret);
        if (!valid) {
          // fetch() rewrites POST->GET on a 302, so a JSON 403 (rather than a
          // redirect) is what lets the SPA's API calls fail predictably if the
          // gate cookie expires mid-session; the frontend sends the browser to
          // /gate itself on seeing this. Full page navigations get a real redirect.
          if (url.pathname.startsWith('/api/')) {
            return new Response(JSON.stringify({ error: 'gate_required', gate_url: `/gate?dest=${encodeURIComponent(url.pathname + url.search)}` }), {
              status: 403, headers: { 'Content-Type': 'application/json' },
            });
          }
          const dest = url.pathname + url.search;
          const gateUrl = new URL('/gate', url.origin);
          gateUrl.searchParams.set('dest', dest);
          return Response.redirect(gateUrl.toString(), 302);
        }
      }
    } else if (url.pathname === '/api/gate-verify') {
      if (request.method !== 'POST') {
        return new Response(JSON.stringify({ error: 'Method not allowed' }), {
          status: 405, headers: { 'Content-Type': 'application/json' },
        });
      }
      return handleGateVerify(request, env);
    }

    // ── Proxy /api/* to the API worker via Service Binding ──
    if (url.pathname.startsWith('/api/')) {
      // Build a clean set of headers for the proxied request
      // Device logout is a cookie-authenticated state change. Reject cross-origin or missing browser Origin.
      if (url.pathname.startsWith('/api/admin/me/sessions') && request.method === 'DELETE' &&
          request.headers.get('Origin') !== url.origin)
        return new Response(JSON.stringify({error:'Invalid origin'}),{status:403,headers:{'Content-Type':'application/json','Cache-Control':'no-store'}});
      if ((url.pathname.startsWith('/api/admin/me/mfa/') || url.pathname==='/api/auth/mfa') &&
          request.method==='POST' && request.headers.get('Origin')!==url.origin)
        return new Response(JSON.stringify({error:'Invalid origin'}),{status:403,headers:{'Content-Type':'application/json','Cache-Control':'no-store'}});
      const proxyHeaders = new Headers();
      // Never turn the dashboard into a credentialed public API proxy.
      if(!url.pathname.startsWith('/api/admin/')&&!url.pathname.startsWith('/api/auth/')&&url.pathname!=='/api/public-config')return new Response(JSON.stringify({error:'Not found'}),{status:404,headers:{'Content-Type':'application/json','Cache-Control':'no-store'}});
      proxyHeaders.set('Content-Type', request.headers.get('Content-Type') || 'application/json');
      const cookie = request.headers.get('Cookie');
      if (cookie) proxyHeaders.set('Cookie', cookie);
      const ip = request.headers.get('CF-Connecting-IP');
      if (ip) proxyHeaders.set('CF-Connecting-IP', ip);
      const ua = request.headers.get('User-Agent');
      if (ua) proxyHeaders.set('User-Agent', ua);

      // Construct the URL the API worker expects (its own origin)
      const apiUrl = new URL(url.pathname + url.search, 'https://api-worker.example.invalid');

      const proxyRequest = new Request(apiUrl.toString(), {
        method: request.method,
        // Only the platform-provided country can be passed to the bound Worker.
        // Never forward city, coordinates, or client-supplied location headers.
        ...(request.cf?.country && /^[A-Z]{2}$/.test(request.cf.country) ? {cf:{country:request.cf.country}} : {}),
        headers: proxyHeaders,
        body: request.method !== 'GET' && request.method !== 'HEAD' ? request.body : null,
      });

      try {
        // Use the Service Binding — direct Worker-to-Worker call, no network hop
        const response = await env.API.fetch(proxyRequest);

        // Re-wrap response so we can add CORS headers for the browser, while
        // preserving Set-Cookie (login/logout) untouched.
        const newHeaders = new Headers(response.headers);
        newHeaders.set('Access-Control-Allow-Origin', url.origin);
        newHeaders.set('Access-Control-Allow-Credentials', 'true');

        return new Response(response.body, {
          status: response.status,
          statusText: response.statusText,
          headers: newHeaders,
        });
      } catch (err) {
        console.error(`[proxy] CATCH ${url.pathname}: ${err.name}: ${err.message}`, err.stack || '');
        return new Response(JSON.stringify({ error: 'Proxy error', details: err.message, name: err.name }), {
          status: 502,
          headers: { 'Content-Type': 'application/json' },
        });
      }
    }

    // Everything else → static assets (index.html)
    return env.ASSETS.fetch(request);
  },
};

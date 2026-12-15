// Cloudflare Worker: holds the Lobstr API key server-side and fetches
// real Pinterest pin data (title, description, full-size image) for the
// "add a pin" page, via Lobstr's pinterest/pins/get operation.
//
// WHY THIS EXISTS: add.html runs in a random visitor's browser. A secret
// API key (the Lobstr key) can never go into that page's JavaScript —
// anyone can open dev tools or view-source and read it out, then spend
// your Lobstr credits. This Worker is the only place the key lives.
//
// This is NOT full security — see the README in this folder for what it
// does and doesn't protect against. It's sized for a personal, low-
// traffic board, not a public multi-user product.
//
// ---- Required Worker secrets/vars (set in the Cloudflare dashboard,
// Workers & Pages -> this worker -> Settings -> Variables) ----
//   LOBSTR_API_KEY       (Encrypted)  your Lobstr API key
//   APP_TOKEN            (Encrypted)  a long random string add.html also
//                                      sends back (see fetchPinterestPreview())
//   SOCIALFETCH_API_KEY  (Encrypted)  your Social Fetch API key (sfk_...),
//                                      from socialfetch.dev — used for the
//                                      "connect a board" feature, which
//                                      lists the pins on a whole Pinterest
//                                      board (Lobstr has no such operation)
//
// None of these values live in this file — they're injected at runtime as
// `env.LOBSTR_API_KEY` / `env.APP_TOKEN` / `env.SOCIALFETCH_API_KEY`.

// Add every origin add.html is actually served from. Keep this list
// tight — it's the main thing standing between this endpoint and the
// open internet.
const ALLOWED_ORIGINS = [
  'https://vinotoyo24.github.io'
];

// Also allow local testing — opening add.html directly as a file (the
// browser sends Origin: null for file:// pages) or from a local dev
// server (Live Server, `python -m http.server`, etc. on localhost/
// 127.0.0.1, any port) — so the CORS check doesn't silently swallow
// the Worker's response while you're testing before this is deployed
// to the real github.io URL.
function isAllowedOrigin(origin) {
  if (ALLOWED_ORIGINS.includes(origin)) return true;
  if (origin === 'null') return true; // file:// pages
  if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return true;
  return false;
}

function corsHeaders(origin) {
  const allow = isAllowedOrigin(origin) ? origin : ALLOWED_ORIGINS[0];
  return {
    'Access-Control-Allow-Origin': allow,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-App-Token',
    'Vary': 'Origin'
  };
}

function json(body, status, origin) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...corsHeaders(origin) }
  });
}

// Pins on a whole Pinterest board, via Social Fetch's board-pins endpoint
// (GET /v1/pinterest/boards/pins?url=...). Lobstr has no equivalent — it
// can look up one pin or run a keyword search, but can't list a specific
// board's contents, so this is a second provider used only for this one
// feature.
async function handleBoard(body, env, origin) {
  const board = (body.board || '').trim();
  if (!board) {
    return json({ error: 'Missing "board" (a Pinterest board URL, e.g. pinterest.com/username/board-name/)' }, 400, origin);
  }
  if (!env.SOCIALFETCH_API_KEY) {
    return json({ error: 'Worker is missing SOCIALFETCH_API_KEY — add it in the Cloudflare dashboard' }, 500, origin);
  }

  const params = new URLSearchParams({ url: board });
  if (body.cursor) params.set('cursor', String(body.cursor));

  let sfRes;
  try {
    sfRes = await fetch(`https://api.socialfetch.dev/v1/pinterest/boards/pins?${params.toString()}`, {
      headers: { 'x-api-key': env.SOCIALFETCH_API_KEY }
    });
  } catch (err) {
    return json({ error: 'Could not reach Social Fetch: ' + err.message }, 502, origin);
  }

  if (!sfRes.ok) {
    const detail = await sfRes.text().catch(() => '');
    return json({ error: `Social Fetch returned ${sfRes.status}`, detail: detail.slice(0, 500) }, 502, origin);
  }

  const data = await sfRes.json();
  const pins = (data.data && data.data.pins) || [];
  const page = (data.data && data.data.page) || {};

  const trimmed = pins.map((p) => ({
    title: p.title || p.description || board,
    image: (p.image && p.image.url) || '',
    link: p.link || p.url || board,
    domain: p.domain || ''
  }));

  return json({
    pins: trimmed,
    nextCursor: page.nextCursor || null,
    hasMore: Boolean(page.hasMore)
  }, 200, origin);
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';

    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: corsHeaders(origin) });
    }
    if (request.method !== 'POST') {
      return json({ error: 'POST only' }, 405, origin);
    }

    // Lightweight gate, not real security: this token is visible in
    // add.html's own JS, same as any client-side value has to be. Its
    // job is to stop this URL looking like an open, free-for-all way to
    // spend your Lobstr credits to anyone who stumbles on it or scans
    // for bare Cloudflare Worker URLs — not to stop a determined visitor
    // who reads add.html's source. See the README for what that means
    // for you in practice.
    if (request.headers.get('X-App-Token') !== env.APP_TOKEN) {
      return json({ error: 'Unauthorized' }, 401, origin);
    }

    let body;
    try {
      body = await request.json();
    } catch {
      return json({ error: 'Invalid JSON body' }, 400, origin);
    }

    const action = body.action || (body.board ? 'board' : 'pin');

    if (action === 'board') {
      return handleBoard(body, env, origin);
    }

    const pin = (body.pin || '').trim();
    if (!pin) {
      return json({ error: 'Missing "pin" (a pin.it link, pinterest.com/pin/... link, or pin number)' }, 400, origin);
    }

    // Lobstr occasionally answers a perfectly valid pin with a 404 (or
    // a 5xx) that isn't "this pin doesn't exist" so much as a transient
    // hiccup on its own crawl/cache — retrying the exact same request a
    // couple of seconds later usually goes through. Only retry on
    // status codes that are plausibly transient; a 401/403 (bad key) or
    // 400 (bad input) will never succeed on retry, so don't burn extra
    // credits re-trying those.
    const RETRYABLE_STATUSES = new Set([404, 429, 500, 502, 503, 504]);
    const MAX_ATTEMPTS = 3;

    let lobstrRes;
    let lastErrText = '';
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      try {
        lobstrRes = await fetch('https://api.lobstr.io/v2/run', {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${env.LOBSTR_API_KEY}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({ source: 'pinterest', operation: 'pins/get', options: { pin } })
        });
      } catch (err) {
        return json({ error: 'Could not reach Lobstr: ' + err.message }, 502, origin);
      }

      if (lobstrRes.ok) break;

      lastErrText = await lobstrRes.text().catch(() => '');
      const shouldRetry = RETRYABLE_STATUSES.has(lobstrRes.status) && attempt < MAX_ATTEMPTS;
      if (!shouldRetry) {
        return json({
          error: `Lobstr returned ${lobstrRes.status}`,
          detail: lastErrText.slice(0, 500),
          attempts: attempt
        }, 502, origin);
      }
      // short backoff before retrying: 1s, then 2s
      await new Promise((resolve) => setTimeout(resolve, attempt * 1000));
    }

    const data = await lobstrRes.json();
    const record = (data.results && data.results[0]) || null;
    if (!record) {
      return json({ error: 'Lobstr found no data for that pin' }, 404, origin);
    }

    // Trim to only what add.html needs — not the full Lobstr record
    // (engagement counts, pinner/creator profiles, ad targeting, etc.)
    return json({
      title: record.title || record.description || pin,
      description: record.description || '',
      image: (record.image && record.image.url) || '',
      link: record.link || record.url || pin,
      domain: record.domain || ''
    }, 200, origin);
  }
};

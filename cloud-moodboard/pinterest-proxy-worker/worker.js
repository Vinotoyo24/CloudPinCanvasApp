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
//   LOBSTR_API_KEY  (Encrypted)  your Lobstr API key
//   APP_TOKEN       (Encrypted)  a long random string add.html also sends
//                                 back (see fetchPinterestPreview() there)
//
// Neither value lives in this file — they're injected at runtime as
// `env.LOBSTR_API_KEY` / `env.APP_TOKEN`.

// Add every origin add.html is actually served from. Keep this list
// tight — it's the main thing standing between this endpoint and the
// open internet.
const ALLOWED_ORIGINS = [
  'https://pincanvas.site',
  'https://www.pincanvas.site'
];

function corsHeaders(origin) {
  const allow = ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];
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

    const pin = (body.pin || '').trim();
    if (!pin) {
      return json({ error: 'Missing "pin" (a pin.it link, pinterest.com/pin/... link, or pin number)' }, 400, origin);
    }

    let lobstrRes;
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

    if (!lobstrRes.ok) {
      const detail = await lobstrRes.text().catch(() => '');
      return json({ error: `Lobstr returned ${lobstrRes.status}`, detail: detail.slice(0, 500) }, 502, origin);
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

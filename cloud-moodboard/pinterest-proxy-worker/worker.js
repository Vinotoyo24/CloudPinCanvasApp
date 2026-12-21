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
//   PINTEREST_CLIENT_SECRET (Encrypted) your Pinterest app's Client Secret —
//                                      used only to exchange an OAuth
//                                      authorization code for an access
//                                      token (viewer.html's real "connect
//                                      to Pinterest" sign-in). The Client
//                                      ID itself isn't secret (Pinterest
//                                      expects it in a public URL), so
//                                      it's a plain constant below instead.
//
//
//   ---- for the Android "share a pin straight onto the board" shortcut ----
//   QUICK_ADD_KEY        (Encrypted)  a long random string; the HTTP
//                                      Shortcuts app sends it in the
//                                      X-Quick-Add-Key header. Separate
//                                      from APP_TOKEN on purpose: that one
//                                      is visible in the pages' JS, this
//                                      one only ever lives on your phone.
//   ADMIN_EMAIL          (Encrypted)  the board admin's Firebase email
//   ADMIN_PASSWORD       (Encrypted)  the board admin's Firebase password
//                                      (the Worker signs in as admin so
//                                      the existing Firestore rules —
//                                      pins are admin-write only — still
//                                      apply; nothing is loosened)
//   FIREBASE_API_KEY     (Plaintext)  apiKey from firebase-config.js
//   FIREBASE_PROJECT_ID  (Plaintext)  projectId from firebase-config.js
//
// None of these values live in this file — they're injected at runtime as
// `env.LOBSTR_API_KEY` / `env.APP_TOKEN` / `env.SOCIALFETCH_API_KEY` /
// `env.PINTEREST_CLIENT_SECRET`.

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

// ---- Native Pinterest OAuth (v5) ----
// Powers viewer.html's real "connect to Pinterest board" button: sign
// in with your own Pinterest account, list your boards, and one-time
// import a board's pins. This is separate from (and doesn't replace)
// the Lobstr/Social-Fetch workarounds above, which exist for the
// public "add a pin" page where a random visitor has no Pinterest
// login of their own.
const PINTEREST_CLIENT_ID = '1654587'; // not secret — sent in the public authorize URL
const PINTEREST_API = 'https://api.pinterest.com/v5';

// Step 2 of OAuth: exchange the one-use authorization code (from the
// redirect Pinterest sent the browser to) for an access token. This is
// the one call that needs the Client Secret, so it has to happen here,
// never in oauth-callback.html's own JS.
async function handlePinterestOAuthToken(body, env, origin) {
  const code = (body.code || '').trim();
  const redirectUri = (body.redirect_uri || '').trim();
  if (!code || !redirectUri) {
    return json({ error: 'Missing "code" or "redirect_uri"' }, 400, origin);
  }
  if (!env.PINTEREST_CLIENT_SECRET) {
    return json({ error: 'Worker is missing PINTEREST_CLIENT_SECRET — add it in the Cloudflare dashboard' }, 500, origin);
  }

  const basic = btoa(`${PINTEREST_CLIENT_ID}:${env.PINTEREST_CLIENT_SECRET}`);
  const form = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri
  });

  let tokenRes;
  try {
    tokenRes = await fetch(`${PINTEREST_API}/oauth/token`, {
      method: 'POST',
      headers: {
        'Authorization': `Basic ${basic}`,
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: form.toString()
    });
  } catch (err) {
    return json({ error: 'Could not reach Pinterest: ' + err.message }, 502, origin);
  }

  const data = await tokenRes.json().catch(() => ({}));
  if (!tokenRes.ok) {
    return json({ error: data.message || `Pinterest returned ${tokenRes.status}`, detail: data }, 502, origin);
  }

  return json({
    access_token: data.access_token || '',
    refresh_token: data.refresh_token || '',
    expires_in: data.expires_in || null,
    scope: data.scope || ''
  }, 200, origin);
}

// Pinterest's board object nests its cover image differently across
// board/account types — try the common shapes rather than betting on
// one exact path.
function pickBoardImage(b) {
  const media = b.media || {};
  if (media.image_cover_url) return media.image_cover_url;
  if (Array.isArray(media.pin_thumbnail_urls) && media.pin_thumbnail_urls.length) return media.pin_thumbnail_urls[0];
  if (Array.isArray(media.images) && media.images.length) return media.images[0];
  return '';
}

async function handlePinterestListBoards(body, env, origin) {
  const token = (body.access_token || '').trim();
  if (!token) return json({ error: 'Missing "access_token"' }, 400, origin);

  let res;
  try {
    res = await fetch(`${PINTEREST_API}/boards?page_size=100`, {
      headers: { 'Authorization': `Bearer ${token}` }
    });
  } catch (err) {
    return json({ error: 'Could not reach Pinterest: ' + err.message }, 502, origin);
  }

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    return json({ error: data.message || `Pinterest returned ${res.status}`, detail: data }, 502, origin);
  }

  const boards = (data.items || []).map((b) => ({
    id: b.id,
    name: b.name || 'Untitled board',
    pinCount: b.pin_count || 0,
    image: pickBoardImage(b)
  }));

  return json({ boards }, 200, origin);
}

// A pin's image lives under media.images, keyed by size name
// ("150x150", "400x300", "600x", "1200x", ...) — prefer the largest
// known key, but fall back to whatever key is actually present rather
// than assuming the exact set.
function pickPinImage(p) {
  const images = (p.media && p.media.images) || {};
  const order = ['1200x', 'orig', '600x', '400x300', '150x150'];
  for (const key of order) {
    if (images[key] && images[key].url) return images[key].url;
  }
  const any = Object.values(images)[0];
  return (any && any.url) || '';
}

async function handlePinterestBoardPins(body, env, origin) {
  const token = (body.access_token || '').trim();
  const boardId = (body.board_id || '').trim();
  if (!token || !boardId) return json({ error: 'Missing "access_token" or "board_id"' }, 400, origin);

  const params = new URLSearchParams({ page_size: '25' });
  if (body.bookmark) params.set('bookmark', String(body.bookmark));

  let res;
  try {
    res = await fetch(`${PINTEREST_API}/boards/${boardId}/pins?${params.toString()}`, {
      headers: { 'Authorization': `Bearer ${token}` }
    });
  } catch (err) {
    return json({ error: 'Could not reach Pinterest: ' + err.message }, 502, origin);
  }

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    return json({ error: data.message || `Pinterest returned ${res.status}`, detail: data }, 502, origin);
  }

  const pins = (data.items || []).map((p) => ({
    id: p.id,
    title: p.title || p.description || '',
    link: p.link || (p.id ? `https://www.pinterest.com/pin/${p.id}/` : ''),
    image: pickPinImage(p)
  }));

  return json({ pins, bookmark: data.bookmark || null }, 200, origin);
}

// ---------------------------------------------------------------------
// Quick add: share a Pinterest pin from the Android share menu (via the
// HTTP Shortcuts app) and it lands on the board without opening it.
//
// Flow: shared text -> first URL in it -> follow pin.it redirect ->
// pin id -> title/image (free: the pin page's og: tags; fallback:
// Lobstr) -> skip if that pinterestId is already on the board -> sign
// in to Firebase as admin -> write the pin doc via Firestore REST.
// Replies in plain text so HTTP Shortcuts can show it as a toast.
// ---------------------------------------------------------------------

function text(body, status) {
  return new Response(body, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
}

function firstUrl(str) {
  const m = String(str || '').match(/https?:\/\/[^\s"'<>]+/i);
  return m ? m[0] : '';
}

function decodeEntities(str) {
  return String(str || '')
    .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/&#x27;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');
}

function metaContent(html, prop) {
  const re1 = new RegExp(`<meta[^>]+(?:property|name)=["']${prop}["'][^>]*content=["']([^"']*)["']`, 'i');
  const re2 = new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]*(?:property|name)=["']${prop}["']`, 'i');
  const m = html.match(re1) || html.match(re2);
  return m ? decodeEntities(m[1]) : '';
}

// pin.it short links redirect to pinterest.com/pin/<id>/... — fetch()
// follows the redirect and res.url is where it ended up. The page body
// usually carries og:title / og:image too, which saves a paid lookup.
async function resolvePin(sharedUrl) {
  let res;
  try {
    res = await fetch(sharedUrl, {
      redirect: 'follow',
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; facebookexternalhit/1.1)' }
    });
  } catch {
    return { id: '', title: '', image: '' };
  }
  const finalUrl = res.url || sharedUrl;
  const idMatch = finalUrl.match(/\/pin\/(\d+)/) || sharedUrl.match(/\/pin\/(\d+)/);
  const html = res.ok ? await res.text().catch(() => '') : '';
  return {
    id: idMatch ? idMatch[1] : '',
    title: metaContent(html, 'og:title') || metaContent(html, 'og:description'),
    image: metaContent(html, 'og:image')
  };
}

async function lobstrLookup(pin, env) {
  if (!env.LOBSTR_API_KEY) return null;
  try {
    const res = await fetch('https://api.lobstr.io/v2/run', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${env.LOBSTR_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ source: 'pinterest', operation: 'pins/get', options: { pin } })
    });
    if (!res.ok) return null;
    const data = await res.json();
    const r = (data.results && data.results[0]) || null;
    if (!r) return null;
    return { title: r.title || r.description || '', image: (r.image && r.image.url) || '' };
  } catch {
    return null;
  }
}

async function firebaseAdminToken(env) {
  const res = await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${env.FIREBASE_API_KEY}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: env.ADMIN_EMAIL, password: env.ADMIN_PASSWORD, returnSecureToken: true })
    }
  );
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.idToken) {
    throw new Error('Firebase admin sign-in failed' + (data.error && data.error.message ? ` (${data.error.message})` : ''));
  }
  return data.idToken;
}

function firestoreBase(env) {
  return `https://firestore.googleapis.com/v1/projects/${env.FIREBASE_PROJECT_ID}/databases/(default)/documents`;
}

// Which project shared pins go into: the one the admin most recently
// opened (viewer.html writes config/quickAdd). Falls back to the Main
// board if nothing's set yet or that project has since been deleted.
async function quickAddProject(idToken, env) {
  const headers = { 'Authorization': `Bearer ${idToken}` };
  try {
    const res = await fetch(`${firestoreBase(env)}/config/quickAdd`, { headers });
    if (!res.ok) return 'main';
    const data = await res.json();
    const id = data.fields && data.fields.projectId && data.fields.projectId.stringValue;
    if (!id || id === 'main') return 'main';
    const exists = await fetch(`${firestoreBase(env)}/projects/${encodeURIComponent(id)}`, { headers });
    return exists.ok ? id : 'main';
  } catch {
    return 'main';
  }
}

async function pinAlreadyOnBoard(pinterestId, projectId, idToken, env) {
  const eq = (fieldPath, value) => ({ fieldFilter: { field: { fieldPath }, op: 'EQUAL', value: { stringValue: value } } });
  const res = await fetch(`${firestoreBase(env)}:runQuery`, {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${idToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      structuredQuery: {
        from: [{ collectionId: 'pins' }],
        where: { compositeFilter: { op: 'AND', filters: [eq('pinterestId', pinterestId), eq('projectId', projectId)] } },
        limit: 1
      }
    })
  });
  if (!res.ok) return false; // can't tell — better a rare duplicate than a lost pin
  const rows = await res.json().catch(() => []);
  return Array.isArray(rows) && rows.some((r) => r.document);
}

function randomDocId() {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = crypto.getRandomValues(new Uint8Array(20));
  return Array.from(bytes, (b) => chars[b % chars.length]).join('');
}

async function writePin(pin, idToken, env) {
  const docName = `projects/${env.FIREBASE_PROJECT_ID}/databases/(default)/documents/pins/${randomDocId()}`;
  // Same fields (and same scatter area) as add.html's own adds, so the
  // viewer treats it exactly like any other pin; Sort tidies it later.
  const fields = {
    url: { stringValue: pin.url },
    title: { stringValue: pin.title },
    image: { stringValue: pin.image },
    pinterestId: pin.id ? { stringValue: pin.id } : { nullValue: null },
    projectId: { stringValue: pin.projectId },
    x: { integerValue: String(Math.round(340 + Math.random() * 900)) },
    y: { integerValue: String(Math.round(60 + Math.random() * 700)) },
    width: { integerValue: '260' },
    height: { integerValue: '190' },
    expanded: { booleanValue: false }
  };
  const res = await fetch(
    `https://firestore.googleapis.com/v1/projects/${env.FIREBASE_PROJECT_ID}/databases/(default)/documents:commit`,
    {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${idToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        writes: [{
          update: { name: docName, fields },
          updateTransforms: [{ fieldPath: 'createdAt', setToServerValue: 'REQUEST_TIME' }],
          currentDocument: { exists: false }
        }]
      })
    }
  );
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`Firestore write failed (${res.status}) ${detail.slice(0, 200)}`);
  }
}

async function handleQuickAdd(request, env) {
  if (!env.QUICK_ADD_KEY || request.headers.get('X-Quick-Add-Key') !== env.QUICK_ADD_KEY) {
    return text('Not authorized — check the X-Quick-Add-Key header in the shortcut.', 401);
  }
  for (const k of ['ADMIN_EMAIL', 'ADMIN_PASSWORD', 'FIREBASE_API_KEY', 'FIREBASE_PROJECT_ID']) {
    if (!env[k]) return text(`Worker is missing ${k} — add it in the Cloudflare dashboard.`, 500);
  }

  // Accept JSON {"text": "..."} or a raw text body — whatever the
  // shortcut sends, as long as there's a Pinterest link somewhere in it.
  const raw = await request.text().catch(() => '');
  let shared = raw;
  try { const j = JSON.parse(raw); shared = j.text || j.url || raw; } catch { /* raw text */ }

  const url = firstUrl(shared);
  if (!url || !/pinterest\.|pin\.it/i.test(url)) {
    return text('No Pinterest link found in what was shared.', 400);
  }

  const resolved = await resolvePin(url);
  let { title, image } = resolved;
  if (!image) {
    const viaLobstr = await lobstrLookup(resolved.id ? `https://www.pinterest.com/pin/${resolved.id}/` : url, env);
    if (viaLobstr) {
      image = viaLobstr.image;
      title = title || viaLobstr.title;
    }
  }
  if (!image) return text('Couldn\u2019t get an image for that pin — try adding it from the app.', 502);

  try {
    const idToken = await firebaseAdminToken(env);
    const projectId = await quickAddProject(idToken, env);
    if (resolved.id && await pinAlreadyOnBoard(resolved.id, projectId, idToken, env)) {
      return text('Already on your board \u2713', 200);
    }
    await writePin({
      id: resolved.id,
      projectId,
      url: resolved.id ? `https://www.pinterest.com/pin/${resolved.id}/` : url,
      title: (title || 'Pinterest pin').slice(0, 300),
      image
    }, idToken, env);
  } catch (err) {
    return text('Couldn\u2019t add it: ' + err.message, 502);
  }

  return text('Added to your mood board \u2713', 200);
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

    // Phone shortcut, not a browser page — has its own key (header
    // X-Quick-Add-Key), so it's handled before the page APP_TOKEN gate.
    if (new URL(request.url).pathname === '/quick-add') {
      return handleQuickAdd(request, env);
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
    if (action === 'pinterest_oauth_token') {
      return handlePinterestOAuthToken(body, env, origin);
    }
    if (action === 'pinterest_list_boards') {
      return handlePinterestListBoards(body, env, origin);
    }
    if (action === 'pinterest_board_pins') {
      return handlePinterestBoardPins(body, env, origin);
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

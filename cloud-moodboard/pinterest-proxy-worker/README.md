# Pinterest preview proxy (Cloudflare Worker)

Holds your Lobstr API key server-side and fetches real Pinterest pin data
(title, description, full-size image) for `add.html`, instead of the
generic microlink preview. The key never reaches the browser.

## Deploy (dashboard only, no CLI needed)

1. Sign up / log in at https://dash.cloudflare.com (free).
2. **Workers & Pages → Create → Create Worker**. Give it any name, e.g.
   `pin-lobstr-proxy`. Deploy the default "Hello World" first — you'll
   edit it next.
3. Open the worker → **Edit code**. Delete everything and paste in the
   contents of `worker.js` from this folder. Click **Deploy**.
4. Back on the worker's page → **Settings → Variables and Secrets** →
   add three, all as **Secret** (not plain text):
   - `LOBSTR_API_KEY` — your Lobstr API key
   - `APP_TOKEN` — a long random string. A ready-made one for this
     project: `7b0a32560990f9ea99ba1a402f6980966fc032d675b294bd`
     (feel free to swap it for your own; just keep it in sync with the
     `APP_TOKEN` constant in `add.html`)
   - `SOCIALFETCH_API_KEY` — your Social Fetch API key (`sfk_...`) from
     socialfetch.dev, used only for "connect a board" (listing a whole
     Pinterest board's pins — Lobstr can't do this, only single-pin
     lookups and keyword search).
5. Note the worker's URL (shown at the top of its page), something like
   `https://pin-lobstr-proxy.<your-subdomain>.workers.dev`.
6. In `../add.html`, set `WORKER_URL` (search for `REPLACE-ME`) to that
   exact URL.
7. If you ever serve the add page from a domain not already in
   `ALLOWED_ORIGINS` at the top of `worker.js`, add it there and
   redeploy — otherwise the browser's CORS check blocks the request.

## What this does and doesn't protect

- The Lobstr key itself never reaches the browser — it only ever lives
  in this Worker's encrypted variables.
- `APP_TOKEN` is a light gate, not real auth: it's a plain value sitting
  in `add.html`'s own JavaScript, so anyone who reads that page's source
  can read it too and call this Worker directly — but they'd need to
  find and read your page's source first, rather than this being wide
  open to anyone scanning Cloudflare for bare worker URLs. For a
  personal, low-traffic board that's a reasonable trade-off; it is not
  the same as the key itself being safe to publish.
- Real protection against someone deliberately burning through your
  Lobstr credits would need per-visitor accounts and rate limiting —
  worth it if this ever becomes multi-user (see "general security
  hardening" in the project notes), overkill for a single-person board.
- Each successful single-pin call costs 1 Lobstr credit (check your
  balance / plan at lobstr.io). A failed or empty Lobstr response costs
  nothing.
- Each successful page of board-pins results costs 1 Social Fetch
  credit (separate account, separate balance — check it at
  socialfetch.dev). Importing a whole board costs roughly 1 credit per
  page of results it returns, not 1 per pin.

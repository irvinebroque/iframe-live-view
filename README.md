# Browser Run Live View iframe

Minimal Cloudflare Worker that creates a Browser Run session for a URL, embeds the session in a Live View iframe, and generates a native Chrome DevTools URL for the same remote tab.

Deployed app:

```text
https://iframe-live-view.roundtrip.workers.dev
```

## What It Does

- Accepts a normal website URL, such as `cloudflare.com` or `https://example.com`.
- Creates a Browser Run session through the Worker `MYBROWSER` binding.
- Opens a remote Browser Run tab and explicitly navigates it to the requested URL with CDP `Page.navigate`.
- Embeds the remote tab using the hosted Live View UI at `https://live.browser.run/ui/view?mode=tab&wss=...`.
- Generates a native Chrome DevTools URL for the same remote tab.
- Refreshes the DevTools URL before copying/opening so the JWT is fresh.
- Pauses the iframe before handing off to native Chrome DevTools, because the remote target connection is effectively exclusive.

## Usage

1. Open the deployed Worker.
2. Enter a URL, for example `cloudflare.com`.
3. Wait for the iframe to show the remote Browser Run tab.
4. Click `Copy Fresh DevTools URL`.
5. Paste the copied `devtools://...` URL into local Chrome to inspect the remote Browser Run tab.

The native DevTools URL uses Chrome's accepted format:

```text
devtools://devtools/bundled/inspector.html?ws=<percent-encoded-live.browser.run-target>
```

## Why The iframe Pauses

Browser Run Live View and native Chrome DevTools both connect to the target over CDP. If the iframe keeps the Live View connection open while native Chrome DevTools connects, Chrome can show:

```text
Debugging connection was closed
Reason: WebSocket disconnected.
```

To avoid that, the app unloads the iframe before copying or opening the native DevTools URL.

## Local Development

Install dependencies:

```sh
npm install
```

Start local development:

```sh
npm run dev
```

Wrangler uses the configured Browser Run binding in remote mode during local development:

```jsonc
"browser": {
  "binding": "MYBROWSER",
  "remote": true
}
```

## Validation

Useful checks:

```sh
node --check src/index.js
npx wrangler types --check
npm audit
npm run test:browser
npm run deploy:dry-run
```

The browser smoke test launches headless Chrome, loads the Worker, and verifies that a Live View iframe request is made successfully.

## Deploy

```sh
npx wrangler deploy
```

## Security Notes

- No Cloudflare API token is stored in this repo.
- Browser Run access is provided by the Worker Browser binding.
- Browser Run Live View and DevTools URLs contain short-lived JWTs. Do not commit real generated `live.browser.run` URLs or `devtools://...jwt=...` URLs.
- The Cloudflare account ID in generated Browser Run URLs is not considered secret for this project.

## Important Files

- `src/index.js` - Worker implementation and browser UI.
- `wrangler.jsonc` - Worker config and Browser Run binding.
- `scripts/smoke-browser.mjs` - headless Chrome smoke test.
- `worker-configuration.d.ts` - generated Worker runtime and binding types.

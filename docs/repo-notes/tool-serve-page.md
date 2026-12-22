# serve_page tool

Read this on demand: servePage.mjs, serve_page, pages CSP. Moved out of the root AGENTS.md with the text unchanged.

## Serve page — MantaUI-native AI tool (`src/server/servePage.mjs`)

The second **MantaUI-native opencode tool**: the remote AI can publish a standalone
HTML page to a public URL so it's reachable from anywhere (esp. the machine
running the MantaUI UI). Built for design previews / demos / mockups that opencode
generates on the box. Follows the same "MantaUI tools" pattern as the scheduler
(`docs/manta-tools-scheduler.md`). Key facts:

- **OpenCode tool** — the V2 plugin installs automatically. For standalone V1,
  see `docs/opencode-tools/INSTALL.md` (copy, not symlink). Three tools:
  `serve_page`, `stop_page`, `list_pages`.
- **Thin registrar** — `fetch`es manta-server `127.0.0.1:8787/api/serve-page`
  (same box, no SSH hop), returns the public URL immediately. No long-running
  work in `execute`.
- **Server-owned + durable.** Registry in `~/.manta/serve-page.json`
  (atomic writes). Source file is **COPIED** at register time into
  `~/.manta/pages/<subdomain>/index.html` (stable snapshot — survives
  `/tmp` cleanup; updating = re-call `serve_page` with the same subdomain).
- **Served from manta-server itself, on a path, under the box's own
  published hostname.** Public URL shape is
  `https://<gateway_host>/pages/<subdomain>` (e.g.
  `https://0123abc.boxes.mantaui.com/pages/preview`). The hostname is the
  one Caddy already reverse-proxies to `127.0.0.1:8787` for the SPA, with an
  automatic LE cert — nothing new to provision. `gateway_host` is read fresh
  per call from `~/.manta/auth.json` via `publicBaseUrl()` in
   `gatewayRegister.mjs`. **Resolution order (BET-349):** a Tailscale-mode
   box's tailnet `serverUrl` in `~/.manta/ingress.json` wins, because a
   tailnet box still registers with the gateway (for the APNs token) so it
   HAS a `gateway_host` even though nothing listens on it — that hostname is
   not evidence of public reachability; otherwise `gateway_host` from
   `~/.manta/auth.json`; else `registerPage` fails loudly with a clear
   error — never hands back a URL that would silently 404 (BET-343).
- **Sandbox CSP is load-bearing.** Pages now share an origin with the SPA
  (which keeps the box_token in localStorage), so the response carries
  `Content-Security-Policy: sandbox allow-scripts allow-forms allow-popups
  allow-modals` — *without* `allow-same-origin`, so the page lives in an
  opaque origin and its scripts cannot read that storage or send
  credentialed same-origin requests. Response headers also include
  `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, and
  `Cache-Control: no-store`. See `pageResponseHeaders()` in
  `src/server/servePage.mjs` (test pins the absence of `allow-same-origin`).
  `/pages/...` is auth-exempt in `isExemptPath` — the box hostname itself is
  a 128-bit unguessable label, and a visitor by definition holds no token.
- **`isValidSubdomain`** (1-63 lowercase alphanumeric + hyphen, no
  leading/trailing hyphen) is the path-traversal guard: the route handler
  validates the slug against it before touching the filesystem, so a crafted
  `/pages/../etc/passwd` can never escape `~/.manta/pages/`. Sub-paths
  (`/pages/a/b`) → 404 JSON. The validator is also used as the registry
  key, so every persisted subdomain is a safe single path segment.
- **TTL expiry** (default 24h, `ttlHours:0` = never). `startCleanupPoller`
  sweeps every 5 min (`createCleanupSweep`, injectable load/save/now, inFlight
  guard + `timer.unref()`), `rm`-ing expired page dirs. `stop_page` deletes
  immediately. `readPage()` (exported, I/O-injectable) also prunes a registry
  entry whose on-disk file is missing — page dir may have been deleted
  externally or swept — matching the file-server behaviour this replaced.
- **No UI card (v1).** Unlike the scheduler there's no ChatPanel management
  card yet — the AI lists/stops via the tools.
- **No extra port, no separate file server, no Host-header routing, no
  wildcard DNS record.** All of that was the old design (BET-343 replaced
  it). The 127.0.0.1:20080 listener is gone; the `*.pages.<domain>` Caddy
  block, OVH DNS-01 wildcard cert, and wildcard A-record on the prod zone
  are retired out-of-band (manual maintainer step, not part of any PR).
- Tests: `src/server/servePage.test.mjs` (`isValidSubdomain`, `pageUrl`,
  `registerPage` empty-`baseUrl` guard, `readPage` prune-on-missing,
  cleanup-sweep expiry, `pageResponseHeaders` CSP invariant). Pure logic
  only — no live HTTP.


## Pages inside Manta: `deliver` kind `page` (HTML artifacts, step 1)

`serve_page` and `/pages/<sub>` are unchanged (public, 24 h default, today's CSP). Mockups, charts and research write-ups an agent makes for the person now go through `deliver` (`kind: "page"` for HTML, `report` for text), which opens them inside Manta; the `serve_page` description says it is only for when the person asks for a public link. The app's **Share link** on a page is the one new writer of `/pages/<sub>`: the box copies the shown version's own file there through `registerPage` with a 7-day expiry (`src/server/work/pageShare.mjs`). Where pages are stored, served and shown: `src/renderer/work/README.md` § "Pages in Manta". `docs/opencode-tools/GUIDANCE.md` was not edited (the tool descriptions carry the rule; editing it needs the `GUIDANCE.history` regeneration).

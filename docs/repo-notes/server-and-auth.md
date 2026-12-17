# Server modules, auth gate and desktop transport

Read this on demand: a new /api route or opencode tool (Bearer auth), pairing, tunnel. Moved out of the root AGENTS.md with the text unchanged.

**Runtime note (the code hasn't fully caught up to this yet):** once paired,
`src/renderer/main.tsx` swaps `window.api` to `httpApi` (`/rpc` + `/events`), so
EVERY renderer data call goes over HTTP. The Electron IPC path (`src/preload/` +
`src/main/index.ts` handlers) is now vestigial for data — it carries only the
pre-pairing `authClaim`/`authPair` channels plus the OS bridges. A large
dead-surface removal is tracked in **BET-124** (docs/preload cleanup). The
redundant `src/main/{schedule,secrets,webhook,sharedConfigSync}.ts` HTTPS
clients are already deleted and the `Api` type now lives in `src/shared/api.ts`.
Treat any `src/main/*` data client or IPC handler other than pairing + OS
bridges as dead.

## Mobile / web client (`src/server/`) — BET-559: web client retired

Node HTTP+WS server that runs **on the Linux box** (no SSH hop). BET-559
retired the web/PWA client that used to be served from `mobile/www/` (the
React renderer built by `npm run build:mobile`) — the box no longer serves a
web client. The native iOS client lives in `mobile/native` (Swift). The
renderer (`src/renderer/`) is the DESKTOP Electron app only.

**Server modules:**
- `tmux.mjs` — tmux list/CRUD/config (pure, testable; `parseSessions` is
  exported for tests)
- `pty.mjs` — node-pty spawn registry keyed by projectName. `spawnRawPty`
  used by the `/pty` WS path; `spawn` used by the RPC `pty:spawn` channel
- `opencode.mjs` — opencode HTTP proxy to `127.0.0.1:4096` (no SSH layer).
  `subscribeEvents` reconnects silently with 1.5s backoff
- `events.mjs` — in-process `createBus()` + `GET /events` SSE endpoint
- `rpc.mjs` — `POST /rpc/<channel>` dispatch; `buildHandlers({tmux,oc,pty,bus,local})`
  maps all `window.api` channels
- `local.mjs` — git worktrees, fs listing, JSON-file-backed config
  (`~/.manta/config.json`). Desktop-only concepts (Mac clipboard, mosh,
  scp peek) are documented no-ops
- `status.mjs` — ports `src/main/status.ts` activity poller; same BUSY_RE /
  subagent regexes, runs locally, publishes `WindowStatus[]` batches on bus

**`window.api` shim** (`src/renderer/api/httpApi.ts`): implements the full
`Api` contract over `/rpc` + `/events`. Installed in `main.tsx` only when
`window.api` is absent (Electron preload not loaded). Server base read from
`localStorage["manta_server"]`.

**Trust mode (chatAutoAllow)**: the opencode pump in `index.mjs` reads
`configGet()` per `permission.asked` event and auto-replies "always" when
enabled — mirrors `src/main/index.ts` opencodeBusLoop. Config file is
`~/.manta/config.json`; atomic writes (temp-rename pattern).

**Auth (M1, live since 2026-07-02).** manta-server enforces
`Authorization: Bearer <box_token>` on EVERY data route (`/rpc`, `/events`,
`/pty`, `/api/*`, `/push/*`) — `src/server/auth.mjs`, gate wired in
`index.mjs`. Only `/auth/pair` (loopback-only mint that also needs the box token, BET #77), `/auth/claim`, and
`/hook/<token>` are exempt. Token store: `~/.manta/auth.json` (0600).
Devices pair via a 6-digit one-time code (`manta pair` ON the box, from a laptop
`ssh <box> manta pair`, then enter the code in the device's pairing screen).
**Minting needs the box token (BET #77):** `POST /auth/pair` is refused 403 ("Pairing
codes can only be minted by the box owner's `manta pair` command.") unless it carries
`Authorization: Bearer <box_token>` as well as being loopback-direct, so a local agent
command that hasn't read `~/.manta/auth.json` can't mint and claim a token. `manta pair`
reads the file and sends it; minting through an SSH `-L` forward with a bare `curl` no
longer works (`ssh <box> manta pair` replaces it, and the desktop installer already
uses `manta pair --json` on the box); rollout runbook in `docs/auth-enforcement-rollout.md`.
Escape hatch: `MANTA_AUTH_DISABLED=1` (temporary only). **GOTCHA — the
MantaUI-native opencode tools (`docs/opencode-tools/*.ts`) must send this Bearer
header too**: each tool's `boxToken()` reads `~/.manta/auth.json` directly
(same box, same user) per call. When the gate first shipped the tools had no
auth plumbing and EVERY tool call failed "unauthorized" — if you add a new MantaUI
tool, copy the `boxToken()`/`authHeaders()` helpers, or it will 401.
Browsers can't set headers on WS/EventSource, so `/events` + `/pty` (ONLY)
also accept `?token=`. Default bind `127.0.0.1:8787`. Internet access is a
**named Cloudflare tunnel on QUIC**, run by **systemd --user** on the box
(`dev@157.90.224.92`), surviving reboots via `loginctl enable-linger dev`:

- `~/.config/systemd/user/manta-server.service` → `node src/server/index.mjs`
  (`MANTA_MOBILE_HOST=127.0.0.1`, port 8787).
- `~/.config/systemd/user/manta-tunnel.service` (`Wants=manta-server` +
  `After=`, never `Requires=`: a `Requires=` restarts the tunnel with every
  server restart; reference unit `scripts/systemd/manta-tunnel.service`,
  installed boxes are patched by `ensure_tunnel_decoupled`) →
  `cloudflared tunnel --config ~/.cloudflared/config.yml run manta`.
- Permanent URL: **https://app.mantaui.com** (named tunnel
  `6cdca2ea-…`, zone `mantaui.com`). Stable across restarts — the iOS
  PWA install stays valid.
- Manage: `systemctl --user {status,restart} manta-tunnel manta-server`;
  logs `journalctl --user -u manta-tunnel`.
- **Graceful stop (`src/server/drain.mjs`).** On SIGTERM/SIGINT (a deploy's
  `systemctl restart`) the server drains before it flushes and exits (143): a
  request arriving from then on gets `503` + `Retry-After: 2` + the CORS headers
  (listeners stay open for the drain, so it is a readable answer, not a refused
  connection that Cloudflare turns into a CORS-less 502); requests already in
  flight finish, up to 6 s; `/events` SSE streams are ended and every WebSocket
  closes with 1012, up to 1 s (the clients' reconnect controller redials); then
  the listeners close, `settleJsonWrites()` and the pollers' flush run (3 s cap).
  6 + 1 + 3 = 10 s: it fits the old 10 s stop timeout, so a box whose unit was
  never patched (git + restart) still flushes before systemd's SIGKILL.
  Only the signal path drains: a crash (`Restart=on-failure`, `RestartSec=2`)
  exits as before. The unit ships `TimeoutStopSec=20` for margin
  (`ensure_server_stop_timeout` patches installed units before the restart); never
  raise the drain budget past the stop timeout of an unpatched unit (10 s).

**QUIC, not http2.** The old `--protocol http2` quick-tunnel buffered SSE
(`/events` connected but streamed zero bytes → UI never updated). The
named tunnel uses `protocol: quic` in `~/.cloudflared/config.yml`, which
streams SSE correctly (verified 2026-05-17, cloudflared 2026.5.0). The
earlier "QUIC fails on this box" note was stale and is retired — do not
reintroduce `--protocol http2`.

**WS protocol** (`/pty?session=NAME&window=N&cols=&rows=`): unchanged.
Client→server: `{type:"data",data}` or `{type:"resize",cols,rows}`.
Server→client: raw PTY bytes.

**Upload endpoint** (`POST /api/upload?session=NAME`): unchanged layout
(`~/.manta-uploads/<session>/<batch>/<file>`).

**Capacitor wrapper** (`mobile/`): Android APK + iOS scaffold. `npm run apk`
in `mobile/` builds the debug APK. `mobile/sync-web.sh` runs `build:mobile`
to refresh `mobile/www/`.

## Desktop transport (HTTP-only)

The desktop Electron app no longer uses SSH to reach the box. Everything goes
over direct HTTPS to manta-server, authenticated with a `boxToken` obtained during
the pairing flow. No tunnels, no ControlMaster, no mosh.

**Pairing → credentials:**
1. User installs MantaUI on Mac, opens the app → full-screen onboarding modal.
2. Enters the 6-digit pairing code (from `manta-pair` on the box or the
   self-install script output).
3. Desktop POSTs `<serverUrl>/auth/claim { code }` → server validates, returns
   `{ boxId, boxToken }`. Desktop persists `{ serverUrl, boxId, boxToken }` to
   `config.json` (`src/main/auth.ts`, `claimPairing`).
4. All subsequent HTTP calls include `Authorization: Bearer <boxToken>`.

**Transport layer:**
- `src/main/index.ts` owns all IPC handlers. Each channel (`schedule:*`,
  `secrets:*`, `webhook:*`, `sharedConfig:*`, `push:*`, `notify:*`, etc.)
  routes to a `src/main/<module>.ts` client that does a plain `fetch` to
  `<serverUrl>/api/<path>` with the Bearer token.
- `src/renderer/api/httpApi.ts` implements the full `Api` contract for the
  renderer: `/rpc/<channel>` for method calls, `EventSource` to `GET /events`
  for SSE streaming. Same Bearer token auth.
- `window.__mantaPreload` (from `src/preload/`) provides OS-integration bridges:
  `peekRemoteFile` (file peek), `getPathForFile` (drag-drop paths), clipboard
  access, screenshot detection, native file dialogs. These are Electron-only
  and have no mobile equivalent.

**What this replaces:** the old SSH `-L` tunnels (`-L 14096:127.0.0.1:4096` for
opencode, `-L 18787:127.0.0.1:8787` for presence/schedules/secrets). The
ControlMaster socket (`/tmp/bui-cm-*`), `forwardHeal.ts`, `runSshOnce`,
`ensurePresenceForward`, and all scp-based file transfer are gone. The server
IS the box — local execution, no hop.

**Config schema (post-pairing):**
```json
{
  "serverUrl": "https://app.mantaui.com",
  "boxId": "<32-hex-char>",
  "boxToken": "<32-hex-char>",
  "projects": [{ "tmuxSession": "...", "defaultCwd": "..." }]
}
```
Legacy SSH fields (`host`, `user`, `identityFile`, `transport`) are migrated
out on load (`src/main/config.ts`).

**Mode detection:** if `boxToken` is set → HTTP mode (normal). No fallback to
SSH — the old `host`-based mode is fully removed.


# Chat-mode windows: opencode client, config writer, event stream

Read this on demand: opencode.mjs, opencode.jsonc writes, V2 endpoints, event stream. Moved out of the root AGENTS.md with the text unchanged.

## Chat-mode windows

A second window type alongside the claude-TUI window. A tmux window running
`sleep infinity` (holder pane) with MantaUI's own React `ChatPanel` overlaid on
top, talking to an opencode session over HTTP (via manta-server).

**Recognition**: presence of `@manta-session-id` tmux user-option on the window
is THE signal the renderer uses to show `ChatPanel` instead of `Terminal`.

**Conversation search (⌘F, BET-698) is ONE server-side SQLite query** over
opencode's own store (`src/server/messageSearch.mjs` → `opencode:search-messages`),
scoped to exactly the chat windows in the sidebar and covering each one's FULL
history. The renderer (`src/renderer/SearchPalette.tsx`) holds no search logic —
it sends `{ query, sessionIds }` (active session first, then every other chat
window in sidebar order) and renders the flat returned hits grouped by session.
This replaced the old client-side transcript-not download fan-out (which capped
at 5 sessions per keystroke) and fixed the current-conversation tail-only gap. It
requires the **Node 24 box runtime** (`node:sqlite`); on an older box the channel
degrades to `{ supported:false }` and the palette shows "update the box". The DB
handle is read-only, always.

**Architecture** (HTTP-only — opencode session mgmt + SSE live server-side):
- opencode (OpenCode V2, pinned — `scripts/opencode-v2/version.mjs`) runs as a
  `systemd --user` service (`opencode-serve`) on the Linux box, port 4096, bound
  to 127.0.0.1, behind **HTTP Basic auth** (`opencode:<password>`, the password
  in `~/.manta/opencode-password`, 0600). manta-server proxies it over HTTP
  (`src/server/opencode.mjs`) — no SSH tunnel, no `-L` forward. The ONE header
  builder is `opencodeAuthHeader()` in `opencode.mjs` (async; it re-reads the
  password file on every call and caches nothing, so a file created or rotated
  after boot is picked up; `MANTA_OPENCODE_PASSWORD` overrides it in tests).
  Every other module that talks to opencode (`opencodeAdmin.mjs`, …) uses it and
  `apiUrl()` — never a second reader.
- Renderer never talks to opencode directly — only via `window.api.*`, which is
  `httpApi` (`/rpc` + `/events`) on both desktop and mobile.
- **manta-server** owns the ONE opencode event stream (`src/server/opencode.mjs`
  `subscribeEvents` → `GET /api/event`), interprets it (`streamInterp.mjs`) and
  republishes **frames** on its in-process bus; the renderer consumes them via
  `GET /events`. ChatPanel filters by sessionID. (Historical: the desktop main
  process used to own this SSE bus over an SSH forward — deleted.)
- Anthropic auth via the **`manta-claude-max`** V2 plugin
  (`docs/opencode-plugins-v2/manta-claude-max`, installed to
  `~/.config/opencode/plugins/`; Claude Max sub, `~/.claude/.credentials.json`).
  The V1 `opencode-claude-auth` plugin is retired by the upgrade.

**Key files**:

| File | What |
|---|---|
| `src/server/opencode.mjs` | opencode V2 HTTP client (Basic auth), session mgmt, the single global event stream (server-side, the sole owner) |
| `src/server/tmux.mjs` | tmux CRUD, `restampSessionId` (`@manta-session-id`), chat-holder pane, `maybeCreateChatSession` |
| `src/server/rpc.mjs` | `/rpc` channel dispatch — the `window.api` contract, server side; `resolveProjectCwd` |
| `src/server/index.mjs` | manta-server entry: `/rpc`, `/events` SSE, REST `/api/*`, WS `/pty`, auth gate |
| `src/renderer/api/httpApi.ts` | the live `window.api` on desktop + mobile (`/rpc` + `/events`) |
| `src/renderer/ChatPanel.tsx` | entire chat UI (~2285 LoC), intentionally monolithic |
| `src/renderer/App.tsx` | mounts ChatPanels keyed by session id; owns the `onOpencodeEvent` fan-out |

**AppConfig additions**: `opencodePort` (default 14096), `chatAutoAllow`
(auto-reply "always" to all permission requests — like `--dangerously-skip-permissions`).
`chatAutoAllow` does NOT apply to Question tool requests — those always need
explicit user choice. `defaultModel: { providerID, modelID }` — global default
for all new and cleared sessions; settable in Settings. The box sets it once a model can be used and it can't be cleared
(`src/server/defaultModel.mjs`, which also fills a message that names no model). `skillRegistryUrls: string[]` — extra opencode skill
registry URLs (Settings UI), persisted to `~/.manta/config.json` via the generic
`configUpdate` channel.

**opencode.jsonc writes go through exactly ONE writer.** `editConfig` in
`src/server/providers.mjs` edits `~/.config/opencode/opencode.jsonc` surgically
with jsonc-parser (comments preserved) and then asks the running opencode to
re-read it with `POST /api/location/reload` (`reloadOpencodeConfig` in
`src/server/opencodeAdmin.mjs`). Upserts AND removals take the same path, and
neither restarts opencode, so a config change never ends an in-flight turn
(proven on the pinned binary: a turn running during the reload completes).
`reloadOpencodeConfig` never throws: opencode not listening is `ok:true,
reloaded:false` (the edit is on disk and applies at its next start); any error
status is `ok:false`. `restartOpencode` remains only for explicit user action
(Settings restart button) and the upgrade flow. V1-format keys (`provider`,
`agent`, `options.cacheControl`) are still written — V2 accepts and renames
them. There is no `PATCH /global/config` writer, no `removeConfigKeys`, no
"restart to apply" after a config edit. The one-shot V1→V2 provider cutover
(`migrateLegacyWhitelists`: a V1 `whitelist` is inert in V2, so it becomes
`models` + native `disabled` markers) runs from the upgrade's `cutover` step.
The default skill registry
(`https://antoinedc.github.io/manta-skills`) ships in the opencode binary once
the upstream PR (anomalyco/opencode#28068) lands; these are user-added extras.
`cacheTtl: "5m" | "1h"` — Anthropic prompt cache TTL the user chose (absent = never chosen: 1 hour for conversations, 5 minutes
for background work — see `chat-cache-ttl.md`).
Drives the stale-cache threshold on the SessionHeader context
pill (a stale cache tints that pill warn and shows a Clear-session block in
its popover — there is no separate cache pill; see the "Stale prompt-cache"
section below). MantaUI does NOT set `cache_control.ttl` on any request.
**NOT display-only: it changes the real wire TTL** by writing
`options.cacheControl` into opencode's own config. The default is `"5m"`
because that is what opencode sends when the key is absent, measured. Both
directions are a config edit + live reload — nothing restarts and the Settings
control carries no confirm. See "Stale prompt-cache" for the wire evidence and
what the implementation depends on.

**OpenCode V2 endpoints** (all `/api/*`, Basic auth; see
`docs/opencode-v2/spikes/` and `https://opencode.ai/v2/openapi.json`):
- Questions are **forms**: `GET /api/session/{id}/form` lists them; reply is
  `POST /api/session/{id}/form/{formID}/reply` with `{answer:{<key>:value}}`,
  reject is `DELETE`. The box maps one form field → one question
  (`src/shared/opencodeV2.mjs`) so the renderer keeps its current question shape.
- Permissions: `POST /api/session/{id}/permission/{id}/reply {decision}`
  (`always` in trust mode).
- Prompt: `POST /api/session/{id}/prompt`; abort: `POST …/interrupt`.
- `GET /vcs?directory=<cwd>` — `{branch?, default_branch?}` for the session
  cwd. **MantaUI does NOT use this.** opencode caches the branch per-worker and
  its internal watcher misses terminal-side `git checkout`s, so `/vcs`
  returns stale data forever ("main" even when HEAD is on `feature/x`) and
  the `vcs.branch.updated` SSE below never fires for those switches. The
  `opencode:vcs-branch` IPC (`window.api.opencodeVcsBranch(directory)`)
  bypasses opencode entirely: the server spawns
  `git -C <cwd> branch --show-current` locally
  (~30ms); the mobile server uses the same local spawn.
  ChatPanel polls every 5s and on every submit, so terminal-side checkouts
  reflect within one tick. If you ever need branch info elsewhere, use the
  same IPC — never call `/vcs` directly.

<!-- from "## Chat-mode windows" -->

**One global event stream, Basic auth (replaces the V1 per-directory scope).**
V2 session routes take the session id alone — no `?directory=` scope — and ONE
`GET /api/event` stream carries every session of every directory (events carry
`location` when a directory matters). `subscribeEvents` in
`src/server/opencode.mjs` owns it: Basic auth (`opencodeAuthHeader()`), SSE
framing, reconnect after 1.5 s on any drop. The V1 machinery — per-directory
streams, directory listeners, the readiness gate, stream refcounting — is
deleted; do not reintroduce it.

- **No replay.** Every (re)connect calls `onConnect({reconnect})`; on a
  reconnect the pump in `index.mjs` (`resyncAfterReconnect`) re-reads, for
  every session the interpreter knows, whether it is running and what asks are
  pending, and tells clients to refetch — a gap in the stream can't leave a
  stale transcript or a stuck running dot.
- `sessionDirectoryCache` in `opencode.mjs` survives only as a lookup table
  (session → directory, filled by `createSession`/`forkSession`/list calls) for
  callers that want a directory without a round trip
  (`knownSessionDirectories` for the seat-retry sweep, `cachedSessionDirectory`,
  `listSessionStatuses`). It has no listeners and drives no streams.
- Symptom if events stop: the user message shows optimistically, the assistant
  turn stays blank, no JS errors, while the transcript fetch shows the reply was
  persisted. Check manta-server's logs for the pump's reconnect lines and
  `curl -sN -u "opencode:$(cat ~/.manta/opencode-password)" http://127.0.0.1:4096/api/event`
  (heartbeat comments `: heartbeat`, then `data:` frames while a prompt runs).
- Sessions persist FileParts forever. A bad-mime FilePart (e.g. `application/json`)
  in history causes every subsequent Anthropic call to fail. Fix:
  `DELETE /session/{sid}/message/{mid}/part/{pid}` on each offender.
- `opencodeVcsBranch` returns `null` for non-git cwds, detached HEAD,
  empty cwd, or transport failure. The renderer renders nothing for `null`
  (the `⎇ <branch>` indicator is gated on truthy branch). Don't treat
  `null` as an error.


## Agent shells never inherit the live store or the password (unattended-work spec step 1)

- opencode-serve runs with `OPENCODE_DB` (the live store) and `OPENCODE_PASSWORD` in its environment, and OpenCode builds every shell child's environment from it. Any opencode process started from such a shell opens the live store and, as every opencode process does at start, "resumes" the sessions it finds mid-turn (2026-12-17 03:24: a throwaway `opencode run` with a temp HOME failed four live sessions). So the `manta` plugin (`docs/opencode-plugins-v2/manta/lib/shellEnv.ts`, registered first in `index.ts`) removes both names, in place, from the spawn description in the `shell` service's `create.before` hook (`ctx.shell.hook`), for every shell of every session (leads, agents, jobs).
- A different OpenCode with no `ctx.shell.hook` logs `[manta] shell_env_strip_unavailable` (and a throwing registration `shell_env_strip_error`): shells then keep both variables. **Re-run `scripts/opencode-v2/shell-env.e2e.mjs` on every OpenCode pin bump** (not in `npm test`). It runs a child `opencode run` with a temp HOME/XDG from a lead's shell and from another location's, and fails if the live store is opened (a "restart" notice lands in the lead); its positive control, the same child handed `OPENCODE_DB`, must hijack the lead or the probe proves nothing. `opencode run` starts a managed background service on a fixed port that keeps the child's environment: the e2e gives each round its own port and stops it.
- Nothing of Manta reads these names from a shell: manta-server reads the password from `~/.manta/opencode-password`, the plugin's tools call manta-server with the box token (`~/.manta/auth.json`), plugins reach opencode in-process. Not covered: the password FILE is still readable by the same user, and opencode's own PTY API copies the serve's environment (no Manta path uses it).
- Takeover log: `src/server/foreignResume.mjs`. The foreign process publishes on its own bus and writes the store, so **the serve's event stream never shows it** (proved on 2.0.30 by the e2e: the record is in the session's timeline, no event reaches `/api/event`). A 30 s sweep reads the newest 20 `synthetic` records of each session the serve is running; a record with `metadata.notice "restart"` written more than 2 minutes after the serve started (process uptime from the supervisor's MainPID via `ps`; the event stream's last connect when there is no pid) logs ONE `[supervise] foreign-resume session=<id> pid-unchanged serve-up=<s>s source=<process|stream>` line. Log only; the supervision step (spec §4.C) reads this signal later. Not seen: a session the serve stopped running within 30 s of the notice, and a takeover in the serve's first 2 minutes.

## Model request retries (spec `docs/superpowers/specs/2026-12-17-model-retry-backoff.md`)

**opencode owns request retries; Manta never adds another layer** (a second one multiplies attempts: 5 × 11 = 55 requests per failure, then the supervisors' wakes on top). On the pinned 2.0.30 that is: capped, jittered back-off (2, 4, 8, 10, 10 … s, ±20%), at most 10 retries (11 requests, ≈85 s), `Retry-After` honoured up to 15 min, `x-should-retry` respected; 5xx, 529, rate limits and transport errors are retried; 400/401/403/404/422, usage-limit 429s and `x-should-retry: false` are not; a stream that drops after output is continued (the partial text stays, a synthetic "continue" message is added, a tool that already ran is never run again), not replayed.

Manta only watches it: `src/server/modelRetryLog.mjs` (fed the raw V2 events in `pumpRest`) writes one `[model-retry] session=… kind=… provider=… model=… attempt=… status=… type=… wait=…s msg="…"` journal line per retry and ONE outcome line per incident: `recovered` (the step ended normally), `continued` (a new step took over after a drop), `gave-up` (the turn failed with that error) or `interrupted` (a Stop during the wait). It never aborts, resends or wakes anything. Grep the journal for `[model-retry]`.

`scripts/opencode-v2/model-retry.e2e.mjs` pins the policy above on the real binary with a scripted provider (`mock-anthropic.mjs` `setFaults`) and checks the log lines and that the chat supervisor does not wake a chat opencode is still retrying (AC1–AC8). An opencode upgrade that changes the policy fails it: decide, don't paper over it. **Re-run `scripts/opencode-v2/model-retry.e2e.mjs` on every OpenCode pin bump** (not in `npm test`; about 4 min).

## Idle folders are unloaded (`src/server/locationUnload.mjs`)

opencode 2.0.30 keeps every folder it touched loaded for 60 minutes and visits all of them on each event. A poller (every 60 s) unloads the
ones nothing uses; the module header has the rule. What to keep in mind when changing manta-server:

- **A periodic read that loads or names a folder keeps it loaded for ever.** A session's form and permission reads load its folder; its
  record, messages and inbox don't. A sweep asks only about sessions with a turn running (a pending ask holds its turn).
- **Unloading kills what lives only in the folder**: a background command (its result never arrives), an opencode terminal, a pending
  question or approval. Anything new that opencode keeps per folder needs a check in the unloader, proven in
  `scripts/opencode-v2/location-unload.e2e.mjs` (run it and `location-unload-addons.e2e.mjs` on every opencode version bump).
- **A prompt must never overtake an unload**: the last check and the unload go on the fast lane, and manta-server's own writes to that
  folder wait for it (2 s at most). The wait is in `ocFetch`: a write that goes round it isn't held.
- **The add-ons keep what they remember about a chat once per opencode process** (`globalThis`, bounded), never in module or setup
  variables: OpenCode loads them afresh at every folder boot, and a chat that goes on after an unload must send the same bytes
  (`scripts/opencode-v2/location-unload-addons.e2e.mjs`, about 6 min; `addon-memory.test.mjs`).
- **But the box's answered brief and tool list are per add-on copy, on purpose**: a new copy (config reload, unload) asks again, so a changed
  team list or rule reaches an open chat. Unchanged answer = same bytes; no answer = the last one.
- **OpenCode 2.0.30 ends a compaction with `session.compaction.ended`** (there is no `session.compacted` on its stream). Every loaded folder's
  copy hears it: what is shared is cleared, and the briefing reset sent, by the first one only.
- `[location-unload] unloaded N: …` names the folders of a pass; one given up after 2 s has its own line (`givenUp=` on the gauge line).
- The `[latency] gauge` line carries `loaded=` (at the last pass), `unloaded=` and `reloaded=` (in that minute).


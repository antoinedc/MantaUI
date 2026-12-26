# notify tool

Read this on demand: the notify tool, its routing matrix. Moved out of the root AGENTS.md with the text unchanged.

## Notifications + the `notify` tool (`src/server/push.mjs`)

The fourth **MantaUI-native opencode tool** and the first with a **desktop OS
notification leg** alongside the existing mobile Web Push. Full design +
routing matrix + scenarios in `docs/manta-tools-notify.md`. Key facts:

- **manta-server is the SINGLE notification router.** Every notification —
  automatic opencode event (`firePush`) OR an AI `notify` call (`fireNotify`) —
  runs through the pure `routeNotification(payload, presence, now)` in
  `push.mjs`, which decides desktop / mobile / both / escalation knowing BOTH
  device presences. This is what guarantees **no duplicates**: one place sees
  everything. It SUBSUMES the old "suppress mobile done while active on desktop"
  rule (that's now just one row of the matrix).
- **Two transports, one router.** Mobile leg = Web Push (unchanged). Desktop leg
  = `setDesktopSink(fn)` (injected by `index.mjs`) publishes a `desktopNotify`
  bus envelope; the Electron app (`src/main/desktopNotify.ts`) consumes
  manta-server's `GET /events` SSE **over direct HTTPS to manta-server**,
  relays the payload via `IPC.desktopNotify` → the renderer (`App.tsx`
  `onDesktopNotify`) shows it with the `Notification` API. The desktop ignores
  every other bus `kind` (it already gets opencode events from its own :4096
  stream — re-consuming would double).
- **The "am I viewing this session?" suppression is client-side on desktop.**
  The server routes desktop-vs-mobile; the renderer does the final suppression
  (focused AND `activeChatSessionId === payload.sessionId`) because it knows its
  active session locally — no need to plumb it to the server. Mobile's
  equivalent stays server-side (`/push/focus`) because a push can't be unsent.
- **Tiers (Slack/Discord parity).** `notifTier`: **blocking**
  (`notify` with `urgent:true`) → every device now, no delay. **informational**
  (a normal `notify` and the box's decision ping) →
  desktop-first ladder.
- **Cross-device routing (desktop-first, then deferred mobile).** The desktop
  reports raw observations (idle + lock) every 30s; the server merges the idle
  (10 min) and lock (5 min) thresholds into ONE away instant via `computeAwayAt`
  (a single `min()`, not two timers) and classifies `desktopState` as
  present/away/gone (`PRESENCE_TTL_MS` = 90s). Informational tier: `present` →
  desktop now + **defer** mobile (parked in `_deferredMobile`, delivered on a
  30s `flushDeferredMobile` poll once away/gone, dropped stale after 30 min);
  `away` → desktop now + mobile now; `gone` → mobile only. **Cancel** the parked
  push when: a heartbeat reports lower `idleSeconds` (`setDesktopPresence` →
  `cancelAllDeferredMobile`), the session resumes / its ask is answered
  (the reply branch of `firePush` drops that chat's parked pings; `cancelDeferredMobileForTag` drops a card's push), or a same-`tag`
  re-notify supersedes. A chat starting a turn cancels nothing. The phone receives at most ONE delivery
  per notification.
- **Blocking tier is unchanged:** both devices immediately, mobile suppressed
  only when the phone is foregrounded on that same session. (The only
  blocking notification is an urgent `notify`; what the box sends on its own is listed in `web-push.md`.)
- **The chat decides** (spec `docs/superpowers/specs/2026-12-26-notify-by-judgment.md`). `POST /api/notify` (`notifyRoute.mjs`) checks the
  caller and answers `{ok, sent, message}`: a task, routine run or subagent sends nothing (its message becomes news for the project's chat); a
  `card` must be an open Needs-you entry of the project, not yet notified, and makes a decision-shaped push (lock screen answers); nothing
  is sent while the user looks at the project unless `urgent`. A phone send that fails with no desktop reached is not sent: not counted, the card
  stays free. Manta's own and an agent's own conversation may pass any project's card. `fireNotify` itself is not gated (reminders, system notices). Every routed line
  carries `source=` (and `card=`); a refusal logs `[push] not-sent reason=…`.
- **News** (`tracker/news.mjs`): what no chat hears (tracker and recovery holds, questions and files of jobs that post to no chat, refused
  `notify` calls) is a `tracker_note` of kind `news`: free with the chat's next reply, else one post after 5 minutes (a question: at most one
  every 15 minutes; otherwise the tracker's shared one an hour). The news goes to ONE chat of the project (its main chat when open, else the open led chat used last); another chat's reply leaves it waiting. No chat open: the box sends a question itself and keeps the news until the push went out. A card that looks answered sets
  its news aside; the same card open again brings it back (an incomplete read looks like an answer).
- **The `notify` tool** (`docs/opencode-tools/notify.ts`, COPIED to
  `~/.config/opencode/tools/` plus the shared `manta-auth.ts` module it imports,
  restart `opencode-serve`) is a thin registrar →
  `POST /api/notify {message, title?, urgent?, card?, sessionID}` and returns the server's `message`.
  Session-tied: a send without a card carries `context.sessionID` so it deep-links + dedupes
  (`tag:"notify-<sid>"`). The model does NOT pick the device — the router does.
- **No UI card (v1).** No `notify:*` window.api channels — it's AI-facing +
  server-routed. DND/quiet-hours deferred to v2.
- Tests: `src/server/push.test.mjs` — `routeNotification` matrix (present /
  away / gone × blocking / informational), `computeAwayAt`/`desktopState`, and
  deferred flush/cancel/supersede. Pure logic only.


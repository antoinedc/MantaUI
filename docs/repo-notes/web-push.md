# Push notifications (push.mjs): routing, presence

Read this on demand: push, desktop presence, notification routing. Moved out of the root AGENTS.md with the text unchanged.

## Web Push notifications (`src/server/push.mjs`)

Mobile gets native push (APNs via the gateway) for events it can't otherwise
see when backgrounded: `permission.asked`, `question.asked`, `session.error`
(always), and `session.idle` → "done" (only if the session was busy AND not
being watched). The **server** decides whether to surface a notification, so
suppression logic lives in `classifyPushEvent` / `firePush`.

- **EVERY notification title is the session's `workspace / session-name`**
  (tmux session / window name), resolved by `firePush` via
  `buildSessionLabel(projects, sid)` over `tmux.listProjects()`. The lookup
  runs for the four notifying types only (`permission.asked`, `question.asked`,
  `session.error`, `session.idle`) — never for the streaming-event firehose.
  The kind-specific context moves to the BODY, and each kind falls back to its
  old descriptive title when the session isn't found in tmux.

- **One notification per event (BET-1044).** Each opencode event arrives on
  BOTH the global stream and the per-directory scoped one. `firePush` drops an
  event whose id it has already seen via the shared `createSeenIdFilter`
  (`src/server/seenIds.mjs`, the same filter `streamInterp.mjs` uses), so a
  `session.error` notifies once, not twice.

- **Cross-device routing = desktop presence + mobile focus (Discord rule).**
  The desktop Electron app POSTs `/push/desktop-presence` direct HTTPS to
  manta-server (`<serverUrl>/push/desktop-presence`, `Authorization: Bearer
  <boxToken>`) every 30s, forever, while it runs. It reports raw observations
  only — `{idleSeconds, lockedSeconds}` — with **all policy on the server**:
  - **`desktopPresence.ts` only measures.** `idleSeconds` is system-wide input
    idle (`powerMonitor.getSystemIdleTime()`); `lockedSeconds` is how long the
    screen has been locked (null when unlocked). Window **focus is NOT an
    input** — Manta's normal pattern is to start a turn then work in another
    app on the same Mac, and a focus-based rule would call that "away" and buzz
    the phone while the user sits in front of the machine. System-wide input
    idle correctly reports "present" there (Slack/Teams measure system input,
    not their own window's focus). Reporting forever also means "app open but
    user idle" is never mistaken for "app quit" — the server's TTL notices a
    real quit within ~90s.
  - **The server turns those into ONE away instant.** `computeAwayAt` merges
    the idle threshold (`IDLE_AWAY_MS` = 10 min) and the lock threshold
    (`LOCK_AWAY_MS` = 5 min) into a single epoch instant with `min()` — the two
    are one calculation, **not two timers**, so a machine that locks after 2
    minutes crosses at lock+5min and the idle+10min rule doesn't fire
    separately. `desktopState` then answers present / away / gone: *gone* = no
    heartbeat within `PRESENCE_TTL_MS` (90s), *away* = past `awayAt`, *present*
    = otherwise.
  - The informational-tier router: `present` → desktop now + **defer** the
    mobile push (parked until the user leaves the desk or the notification goes
    stale at 30 min — never delivered to a phone in the user's hand); `away` →
    desktop now + mobile now (the Mac is open, so the desktop notification is
    there on return); `gone` → mobile only. The old flat 90s escalation timer is
    replaced by one parked list + one 30s poller (`flushDeferredMobile` /
    `startDeferredMobilePoller`), re-evaluated against the live `awayAt` — no
    rescheduling as that instant moves. A lower incoming `idleSeconds` heartbeat
    means "the user came back" and cancels all parked mobile pushes; a session
    resuming / its ask being answered cancels by session. Invariant: the phone
    receives at most ONE delivery per notification.
  - **Blocking tier (permission/question/error/urgent notify) is unchanged:**
    both devices immediately, mobile suppressed only when the phone is
    foregrounded on that same session. Do not touch it.
  - **EXCEPTION — `MessageAbortedError` never pushes.** `classifyPushEvent`'s
    `session.error` branch returns `null` for `MessageAbortedError` (a user Stop or
    an internal interrupt). Do NOT regress: the name-check is the server's
    only signal. Regression test in `src/server/push.test.mjs`.
  - Observability: the server logs `[push] desktop-presence idle=…s locked=…`
    on each heartbeat and `[push] route kind=… sid=… → desktop=… mobileNow=…
    deferMobile=…` on every decision — the load-bearing way to diagnose routing
    in production. Keep them.


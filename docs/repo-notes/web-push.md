# Push notifications (push.mjs): routing, presence

Read this on demand: push, desktop presence, notification routing. Moved out of the root AGENTS.md with the text unchanged.

## Web Push notifications (`src/server/push.mjs`)

**Work modes S3 (round 9 §3) changed what pings.** Only three things ping, decided by `src/server/work/pings.mjs` and routed here: a **decision** that needs the person
(the project's first pings at once, "<Project> needs you"; ones that follow within 2 min of a ping are one ping, "<Project> · N decisions need you"), an **artifact** they asked for
(held 5 min per request: "Ready: …"), and a **failure** nobody picked up 10 min after it ("<Project>: a check failed"; several of a project in one scan: "<Project> · N checks failed"). "Session done" (`session.idle`) and per-session errors no longer ping at all; `permission.asked` /
`question.asked` are decision candidates (`firePush` hands them to `pingDecision`), and the Needs-you read feeds the rest (`work/pingReads.mjs`). The three kinds take the
informational ladder below (desktop first, phone when away); only an urgent `notify` is blocking. `fireNotify` (the `notify` tool, reminders, system notices) is unchanged. Nothing is
sent while the person is LOOKING at the project (`isViewingProject`: the beacon's `project` is it, the desk is `present`, input within the last 2 min, screen not locked): the ping is
HELD and looked at again every 30 s, and goes out when they stop looking (unless answered, opened or picked up meanwhile). Mobile gets native push (APNs via the gateway) for what it sent.
Replay of the rules over real data: `scripts/work-modes/ping-replay.mjs`.

- **A decision candidate's session is resolved by `buildSessionLabel(projects, sid)`** over `tmux.listProjects()` (`workspace / session-name`). The lookup
  runs for the two asks only (`permission.asked`, `question.asked`) — never for the streaming-event firehose. An ask whose session no tmux window names is a subagent or an orphan and
  pings nothing (`shouldSuppressNotification`); the ping's title is the project's name ("<Project> needs you"), the label only stands in when the project can't be placed.

- **One notification per event (BET-1044).** Each opencode event arrives on
  BOTH the global stream and the per-directory scoped one. `firePush` drops an
  event whose id it has already seen via the shared `createSeenIdFilter`
  (`src/server/seenIds.mjs`, the same filter `streamInterp.mjs` uses), so a
  `permission.asked` notifies once, not twice.

- **Cross-device routing = desktop presence + mobile focus (Discord rule).**
  The desktop Electron app POSTs `/push/desktop-presence` direct HTTPS to
  manta-server (`<serverUrl>/push/desktop-presence`, `Authorization: Bearer
  <boxToken>`) every 30s, forever, while it runs. It reports raw observations
  only — `{idleSeconds, lockedSeconds}` — with **all policy on the server**:
  - **`desktopPresence.ts` only measures.** It also carries `project`, the slug of the project the window shows while it is in front (the renderer tells main through
    `reportViewedProject` → `setPresenceProject`, which sends a beat at once); the server reads it only for "is the founder looking at that project" (S3). `idleSeconds` is system-wide input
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
  - **Blocking tier (an urgent notify) is unchanged:**
    both devices immediately, mobile suppressed only when the phone is
    foregrounded on that same session. Do not touch it.
  - A `session.error` never pushes any more (S3: a failed run pings through the failure rule, so a `MessageAbortedError` — a user Stop — can never reach a phone).
  - Observability: the server logs `[push] desktop-presence idle=…s locked=…`
    on each heartbeat and `[push] route kind=… sid=… → desktop=… mobileNow=…
    deferMobile=…` on every decision — the load-bearing way to diagnose routing
    in production. Keep them.


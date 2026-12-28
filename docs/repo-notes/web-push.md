# Push notifications (push.mjs): routing, presence

Read this on demand: push, desktop presence, notification routing. Moved out of the root AGENTS.md with the text unchanged.

## Web Push notifications (`src/server/push.mjs`)

**The chat decides what is notified** (spec `docs/superpowers/specs/2026-12-26-notify-by-judgment.md`). The box sends on its own only:

1. a turn frozen on a permission or an unstored question (`firePush` → `pingDecision`);
2. a question in a project with no open led chat (`tracker/news.mjs` `boxSend` / `boxSendMessage`); its news stays waiting until the push went out;
3. reminders, forge rules, and routines whose "Ping me" is "On every run" or "Only when a run fails" (under "When there's news": only a routine with no project chat, and a headless run waiting for input is always sent);
4. a provider signed out, out of credit or with its plan used up, at most once per provider and state in 12 hours (`createProviderNotice`);
5. a chat that stopped and can't be revived, and a warning from a box upgrade;
6. the two one-time knowledge disclosures.

No artifact, failure, weekly-summary, new-version or progress push exists. Needs you, Ready and the counts show everything. The box's decision ping (`work/pings.mjs`): a project's
first goes at once ("<Project> needs you"), ones within 2 min are one ("<Project> · N decisions need you"), and it is HELD while the person is looking at the project
(`isViewingProject`: the beacon's `project` is it, the desk is `present`, input within the last 2 min, screen not locked), looked at again every 30 s. It takes the informational
ladder below (desktop first, phone when away); only an urgent `notify` is blocking.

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
    means "the user came back" and cancels all parked mobile pushes; an ask being
    answered cancels that chat's parked ping (a card's push by its tag). A chat
    starting a turn cancels nothing. Invariant: the phone
    receives at most ONE delivery per notification.
  - **Blocking tier (an urgent notify) is unchanged:**
    both devices immediately, mobile suppressed only when the phone is
    foregrounded on that same session. Do not touch it.
  - A `session.error` never pushes (so a `MessageAbortedError` — a user Stop — can never reach a phone).
  - Observability: the server logs `[push] desktop-presence idle=…s locked=…`
    on each heartbeat and `[push] route kind=… sid=… → desktop=… mobileNow=…
    deferMobile=…` on every decision — the load-bearing way to diagnose routing
    in production. Keep them.


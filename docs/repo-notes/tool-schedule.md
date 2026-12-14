# schedule tool

Read this on demand: schedule.mjs, schedule_* tools, cron. Moved out of the root AGENTS.md with the text unchanged.

## Scheduled prompts — MantaUI-native AI tool (`src/server/schedule.mjs`)

The first **MantaUI-native opencode tool**: the remote AI can schedule a prompt to
run later (once or on a recurring cron) in the SAME chat session. Full design +
the reusable "MantaUI tools" pattern (for future tools like `ping`) is in
`docs/manta-tools-scheduler.md`. Key facts:

- **The AI's awareness comes from a GLOBAL opencode custom tool**, not MantaUI code.
  `docs/opencode-tools/schedule.ts` is **COPIED** (not symlinked) into
  `~/.config/opencode/tools/schedule.ts` on the box — **alongside the shared
  `manta-auth.ts` module** it imports
  (`docs/opencode-tools/manta-auth.ts` → `~/.config/opencode/tools/manta-auth.ts`);
  opencode auto-loads it for
  EVERY project/session/model. Multiple named exports → tools `schedule_create`,
  `schedule_list`, `schedule_cancel`. A guidance blurb appended to
  `~/.config/opencode/AGENTS.md` (from `docs/opencode-tools/GUIDANCE.md`) tells the
  model when to reach for it. **DO NOT symlink the tool** — opencode resolves a
  tool's imports relative to the file's REAL path, so a symlink back into the
  repo (no `node_modules`) fails with `Cannot find module '@opencode-ai/plugin'`
  and the tool silently never registers; a real copy resolves the import up the
  tree to `~/.config/opencode/node_modules/`. **Install/update requires
  `systemctl --user restart opencode-serve`** (opencode runs as that systemd
  service, NOT a `manta-opencode` tmux session — that reference is stale) so it
  re-scans `tools/`.
- **The tool is a thin registrar** — it `fetch`es manta-server
  (`127.0.0.1:8787/api/schedule`, same box, no SSH hop) and returns immediately.
  `execute` must NOT sleep; the durable store + firing loop live server-side.
- **Server-owned + durable.** Jobs in `~/.manta/schedule.json` (atomic
  writes). `startSchedulePoller` ticks every 30s (`createScheduler`, outbox-
  poller shape: inFlight guard + `timer.unref()`), fires due jobs via
  `oc.sendPrompt({sessionId, text})` — the scheduled turn streams into the
  user's open ChatPanel. Survives Mac-app-close / session-nav / reboot (systemd
  + linger). Strictly more durable than Claude Code's session-scoped `/loop`.
- **Cron is interpreted in box-LOCAL time.** `cronMatches`/`validateCron` are
  pure (5-field, `* / - ,`, DOW 0/7=Sun, vixie either-match for DOM+DOW). The
  model converts NL→cron itself. `lastFiredMinute` (minute-key) dedups within a
  minute and means **no catch-up** for minutes missed while the box was off
  (fire-once-when-due, like Claude Code). v1 has **no jitter / no 7-day
  expiry** (single-user, one box).
- **Management UI**: `ScheduledTasksCard` in `ChatPanel.tsx` (pinned card above
  the composer, modeled on `PermissionCard` — a card, NOT a footer item, so it
  renders on desktop AND mobile with no mobile-CSS edits). Opened by the
  `⏰ schedules` button in `SessionToolbar` (desktop) or the `Scheduled tasks`
  item in the mobile `⋯` sheet (`SessionScreen.tsx`), which dispatches a
  `manta-open-schedules` window CustomEvent (the sheet is outside ChatPanel —
  mirrors the `manta-scroll-to-question` bridge). **Freshness is refetch-driven**
  (open + 10s open-poll), NOT a bus event: desktop's renderer isn't wired to the
  server's in-process bus, so a `schedule.updated` event would only reach
  mobile. manta-server still publishes `schedule.updated` (cheap) for a future
  mobile optimization, but the UI does not depend on it. `describeCron` in
  `chatUtils.ts` (pure, tested) renders human-readable cadence.
- **Transport: `schedule:*` channels, NOT `opencode:*`** — schedules are a
  MantaUI-SERVER concept. Desktop reaches the server store over direct HTTPS
  (`<serverUrl>/api/schedule`, `src/main/schedule.ts`, mirrors
  `sharedConfigSync`); mobile is in-process (`src/server/rpc.mjs` →
  `schedule.mjs`). If the server is down, list/delete shows an error toast
  but jobs **still fire** (server-owned). `window.api.scheduleList`/
  `scheduleDelete` wired across all 6 sites (types, preload, httpApi, main
  handler, rpc dispatch, impls).
- **A cancelled follow-up never posts afterwards (confirmed cancellations only).** Every read-modify-write of `schedule.json` (create, cancel, the tick's
  write-back) runs under one `createMutex()` lock, and the tick writes back only ITS changes onto a fresh read (a cancel that landed while it ran used to be
  overwritten by its older snapshot: the cancelled job came back and kept firing). `deleteJob` remembers the cancelled id (memory only, bounded; marked before
  the store write, taken back if the write fails). Every firing carries `scheduleId` (the job id). Each place a firing can wait honours it: the tick checks it
  right before each send; `promptDelivery` (dep `isCancelled`) drops a waiting prompt whose schedule was cancelled, at merge time and right before sending
  (logged `dropped a waiting prompt … its schedule … was cancelled`); and the handoff admission journal (`handoff/engine.mjs` `dropHeldForSchedule`, wired by
  `setJobCancelledHook` in `index.mjs`, awaited by `deleteJob`) recalls a firing HELD behind a transition fence — persisted, so a restart cannot bring it back.
  A waiting prompt that stands for several senders (a repeated firing of one schedule, identical prompts of two schedules) keeps each sender's own identity
  (`contribs`, `scheduleIds` in the held args): it is delivered once while ANY of them is still scheduled, and dropped only when every one is cancelled; a
  sender that is not a schedule keeps it alive. NOT recalled: a turn already dispatched to opencode, and a held item the drain has begun posting. Absence from
  the schedule list proves nothing (a fired one-shot is legitimately gone): only `deleteJob` marks a cancellation. If recalling a held firing fails, `deleteJob`
  rejects saying so (the cancel itself is stored). Tests: `scheduleCancel.test.mjs`, `scheduleCancelHeld.test.mjs`, `handoff/engine.cancelHeld.test.mjs`, `promptDelivery.test.mjs`.
- Tests: `src/server/schedule.test.mjs` (cron + tick, 20) and `describeCron` in
  `chatUtils.test.ts` (10). Pure logic only.


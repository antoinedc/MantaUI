# routines

Read this on demand: routines.mjs, routine_* tools. Moved out of the root AGENTS.md with the text unchanged.

## Routines — MantaUI-native AI tool (`src/server/routines.mjs`)

Scheduled work whose every run starts a FRESH opencode session (never a tmux window or a sidebar row); results land on a Routines page as a
structured report. **A routine whose folder belongs to a project runs as a background job of that project's chat** (see "Runs as jobs" below);
one in no project still runs headless.
Spec: `docs/superpowers/specs/2026-10-30-routines-design.md` (behaviour/wire),
`docs/screens/routines/contract.md` (UI). Distinct from "follow-ups" (`schedule.mjs`,
a prompt injected into an existing chat), which keep working unchanged and convert
to/from routines. Key facts:

- **Server-owned, dependency-injected** (`createRoutinesEngine`, like schedule/
  delegate). Store `~/.manta/routines.json` (`{version, routines, runs}`), memory in
  `~/.manta/routines/<id>/memory.md` (≤16 KiB). ONE async lock around every
  read-modify-write; **no opencode/git/tmux I/O under it** (decide + persist → unlock →
  I/O → lock → record). A slot is RESERVED under the lock at dispatch (run flips to
  `running`, session id pre-minted + persisted) before any I/O.
- **Cron via `croner`** (5-part mode, box-local time; `legacyMode` DOM/DOW OR). The
  15-minute floor checks the next 20 occurrences. Catch-up: one run for any number of
  missed slots, `skipped` record outside `catchUpHours`.
- **Own FIFO queue + concurrency** (`routinesConcurrency` in config, 1..5, default 2),
  independent of delegate's cap. One `queued` run per routine. `needs_input` frees its slot;
  answering resumes it immediately even over the cap.
- **Rolling updates** (spec `docs/superpowers/specs/2026-11-08-routine-rolling-updates.md`):
  per-routine `rollUp` (default on; a quiet watch run is born read, so it is never handed on). At reserve the run snapshots the routine's unread
  terminal runs (`unreadAtStart`, prompt text stored as server-only `unreadPrompt` so a
  crash-resend is identical); when it ends `done` with a model-FILED report, the fully
  included ones whose `reportRev` is unchanged are marked read and `foldedInto` it
  (`applyFold`, idempotent; failed/timed-out/synthesized runs never fold). A late report
  on a folded run un-folds it. `done`+`nothing` with folds is a *resolved update*: unread,
  pushed only under `always`. The terminal notification re-reads the run and is sent once
  (`terminalNotified`).
- **The store is trimmed and read once per change** (2026-12-03: 4.7 MB, parsed ~9×/min). `trimEndedRuns` (called by `prune`, the 60 s sweep, and at boot through
  `compactRoutinesStore`; written quietly, no `routines.updated` hint): an ended run drops `openingText` and `unreadPrompt` once its late-report window is over (they only exist so
  a crash-resend sends the IDENTICAL prompt, which only a run that has not started needs); a READ run older than 7 days and beyond its routine's newest 3 also drops
  `memoryAtStart` and keeps 3 lines of `memoryDiff` (an opened old run then reads "Started with no memory yet"). Never trimmed: reports, `unreadAtStart` / `folds` /
  `foldedInto` (the roll-up), unread runs, anything queued / running / waiting. The first rewrite is preceded by the same one-time copy
  (`routines.json.pre-compact-<date>`, `backupStore` dep; no copy → no trim). `readStore` (read-only callers) normalises the SHARED frozen parse
  (`loadShared` = `loadRoutinesStoreShared`); `txn` keeps its own fresh `load`. Stale `routines.json.tmp-*` files are removed at boot. The file is compact JSON.
- **Run sessions are created with the internal marker** (`withInternalMarker`, so the
  delegate reconciler never adopts them) + `metadata.manta.routineId/runId`, a permission
  ruleset that never asks (read: `edit` denied; bash still runs — "read" is not a sandbox),
  and a worktree via `local.gitAddWorktree` for `access:"edit"` (fail-closed; a worktree is
  NEVER force-removed — retention/delete keep a dirty one, checked against `baseSha`).
  Auto-handoff skips sessions carrying `manta.routineId`.
- **Completion** is event-driven (`observeRaw`: `form.*`, `permission.*`,
  `session.execution.*`; `observeLifecycle`: `session.error`, `session.deleted`) with
  `onReconnect()` (also first, at boot, before the first tick) and `sweep()` (60 s:
  30-min timeout with `abortReason`, 7-day needs_input, retention) as the backstop.
  `routine_report` (`POST /api/routines/report`) stores the report + memory; a run that
  ends without one is re-prompted once, then gets a synthesized report.
- **Wire**: `routines:*` rpc channels (`rpc.mjs`), `/api/routines*` for the AI tools
  (class-2 errors), bus `routines.updated` hints (renderer refetches). Server-only run
  fields (`abortReason`, `erroredWith`, `phaseSince`, `submittedAt`, …) are stripped on
  the wire (`runWire`). Notifications go through `push.fireNotify` with `routineRunId`,
  no `sessionID`, tag `routine-<id>`.
- **Runs as jobs of the project chat** (spec `docs/superpowers/specs/2026-12-14-routine-runs-as-project-chat-jobs.md`). `startRun` asks
  `chats.projectOf(directory)` (agents engine `routineProjectOf`); a project → `startJobRun`: the chat is picked now (`routineChat`: the topics live
  chat, else the newest chat Manta leads there, else ONE new Manta chat, reused), ids are minted and written down first (`jobId`, the run's
  `sessionID` IS the job's child via `premint`, so `routine_report` finds the run at once, even while the task waits in the job queue), then
  `jobs.start` (= `startJob`, `queueIfFull`, `routine:{routineId,runId}`, 30 min ceiling, worktree for `edit`). The run stores `via:"job"`; its session's
  events never drive it (`rebuildIndex` skips it); the job's end does (`afterJobEnded` → `settleFromJob` → `settleJobRun`; `reconcileJobRun` is the
  safety net). The routine lane is still `routinesConcurrency` (the run holds it while its task may wait for a box slot). A run's worktree, session and
  branch belong to the job record (`disposeRun` leaves them). No project → the old headless path, unchanged.
- **Runs on a machine** (plan `docs/reviews/2026-12-29-plan-any-task-any-place.md`, step 3). A routine leaves the box only with `onBox: false` stored, on Freestyle and on a server
  of the user's own alike; a read-only run, or one with no agent, also needs `leaveSet`: someone passed that false (it was no default, nor left from an edit + agent routine).
  Every other run's job is stamped `onBox: true`, so later rounds stay too. `routine_create` always stores `onBox` (omitted: false only for edit + agent); a routine without a
  value predates this and stays until `routine_update` sets false. The rules are the box's own (`buildRoutineRuleset` + the "Never" list). A run that may leave is marked (`run.mayLeave`); `createRoutineRemote` (wired in `index.mjs`) puts the mark on the job handed to `deps.remote`, and `runs/placement.mjs` refuses any routine
  task without it, which covers runs queued before the update. The only routine route open to a machine is `POST /api/routines/report` (`workers/tools.mjs`), with the session
  written from the run. Such a run is told (`MAY_LEAVE_PROMPT`) to check before it sends or changes anything, and to report `needsBox` (a reason) rather than "nothing" for what
  it can't check, but not once something has gone out. `needsBox` (refused unless the run's task is off this computer): no report, its memory is undone, the routine is marked
  `onBox`, the run ends `skipped` with the reason as its first note (not listed in the project overview), and one new run is put in line (none if one already waits); it is done
  again whatever the task came to, unless the user stopped it.
- **The findings card** (`decideCard`, inside the run's finishing transaction; `routineResult` is what the job engine asks in `deliverJobResult`):
  needs-action = a filed or synthesized `findings` report (or a task that ended "needs a decision") with at least one NEW item → one card
  (`Routine <name> found: <first> (+N more)`, `resume:true` so Manta's turn starts); otherwise the job ends `completionDelivery:"withheld"` and
  clients drop its card. A failed / stopped / timed-out run posts nothing. **Dedupe**: `routine_report` takes `items` (`{key,title,detail?,status}`);
  the routine keeps `openItems` (server-only): a key not open is new, an open one is "still open" (the report shows the tag; the run's `alreadyOpen`
  makes the line "Already sent · still open"), an open key resolved or unlisted closes, an all-clear closes everything, a report with no `items`
  leaves the list alone and always posts. A card does not mark the report read; roll-up is untouched.
- **Run → chat sends and the "what happened next" line**: `routines:send-to-chat` (`sendToChat`; the rpc layer hands it the box's own `opencode:prompt`
  path, so the message is stamped as the person's, `delivery:"queue"`) posts `buildReportMessage` and records a `sent` entry (`via:"composer"`); the
  card's entry is `via:"auto"` (`afterRoutineCard` records delivered / abandoned). `refreshSent` reads what followed the message (`answerSpanOf` over the
  chat's newest timeline page and the tasks `jobsOf` the chat) on `runGet` and, debounced, when a task starts or ends in that chat (`onJobEvent`).
  Keep-in-sidebar and Follow up are gone (the engine function, the rpc channel and the UI); the `keptInSidebar` field only protects old runs.
- **Schedules delivery (work modes S2, round 9 §2)**: `work/routineReports.mjs`, `work/routineFailures.mjs`. A run that ended `done` with a report it FILED (`reportCount > 0`) whose outcome is `findings` becomes a `report` artifact of its project, "for you"
  (Ready, opens as the summary and body; the body is a file). **One Ready item per routine**: the version key is `routine:<routineId>`, so the newest run's report supersedes the older ones, read or not (the Artifacts tab shows the newest; every run's report stays on the Schedules page);
  the source key is `routine-run:<run>:<report revision>`, so asking twice changes nothing, and the row is dated when its run ended (a late report of an older run never supersedes a newer run's).
  It SITS ALONGSIDE the findings card: the card (decided by `decideCard`, unchanged) is what wakes Manta, the artifact is the document to read. Not made for: `nothing`, a
  report the box synthesized from the run's last message, a failed / stopped run, a report whose problems the chat was already told (`isAlreadyOpen`: `delivery.post === false` with `stillOpen > 0` and nothing sent by the person, the very test of the run's "Already sent · still open" line; a late
  findings report after an "all clear" decision is news), a routine in no project, the team's refresh / check-up routines.
  The artifact row names its run: `runId` and `routineId` on the wire for `source: "routine"` rows (from the record's payload, `artifactBook.mjs` `wire`), so Read opens that run's page (the report page of the renderer, `src/renderer/work/README.md`).
  `afterFinal` asks (`deliverReportOf`, never throws, never holds the end). The project is the one the run recorded when it started (`projectSlug`, server-only; the registry answers "none" when it can't tell); only a run with none recorded is asked, and a lookup that throws leaves
  `artifactRetry` for the 60 s sweep. A late report (grace window) asks again as revision 2. `artifactRev` marks what was handed over, so an older run is never turned into an artifact when the box upgrades. A question of a run reaches Needs you through the existing paths (a job's question is captured by
  `taskQuestions` like any task's; a headless run's by the chat capture; both listed by `agents:needs-you`): nothing new.
  `RoutinesSummary.failedUnpicked` / `failedUnpickedBy` (routine id → count): failed or timed-out runs of the last 24 h of an ACTIVE routine (a paused one has nothing that could pick it up) with no newer run of the routine (a `skipped` slot is not a run), never put in a chat, and that the request store doesn't say were picked up
  (`item_run` → its item closed / held / a newer run / a launch waiting: four point statements by key, `routineFailures.mjs`). Opening a failed run (marking it read) does not count as picking it up. Counts every active routine the page lists, the team's too.
  Replay over the last 7 days of the real store (read-only copies): `scripts/work-modes/routine-delivery-replay.mjs`.
- **Moved into a chat** (`routines:move-to-chat`): the routine becomes a `schedule.mjs`
  job carrying optional `routineId` + a one-shot `preamble` (its memory); moving back
  deletes the job. An orphaned moved routine (follow-up gone/disabled) is disabled by
  `tick` and listed in `RoutinesSummary.orphaned`, never silently re-routed.
- **Marking runs read** (`routine_mark_read`, `POST /api/routines/mark-read`, `routineMarkRead` in `projectScope.mjs`): 1 to 50 run ids, never "all". Manta in a chat it leads only, checked
  against the live call like `project_remove` (`bindRoutineMarkRead`); a project's chat marks its own project's runs, and one run outside it (or whose routine or project can't be
  told) refuses the whole call. It then calls the engine's `markRead`, so Ready stays in step. The answer names the ids marked, already read, not ended (left alone) and not found.
- **Plugin tools** `routine_create/list/update/run/delete/mark_read/report` (create / update take `kind` and `onBox`, report takes `escalate` and `needsBox`) live in
  `docs/opencode-plugins-v2/manta/tools/routines.ts` (V2-only; no V1 twin — listed in
  `V2_ONLY` in `scripts/opencode-v2/plugin-pack.test.mjs`).
- Tests: `src/server/routines.test.mjs` (injected fakes; never live opencode/tmux).
- **Opening a report reads its run (work modes P8, S2 review 5)**: the artifact book calls `onSeen({ id, source, project, payload })` once, when a row first becomes seen (`seen`, which `get {markSeen}` also goes through). `index.mjs` wires it to `readRunOnSeen(markRead)` (`work/routineReports.mjs`): only `source: "routine"` rows, by `payload.runId`. A failure is warned about, never thrown: the person's action has succeeded.

- **Routine kind: digest | watch** (spec: this note). A routine is a *digest* (a recurring report the person reads) or a *watch* (a check that informs a later decision). The store field is `reportKind` (a routine's own `kind` is the agents engine's marker, `agent-refresh` / `fleet-checkup`); on every wire read (`routines:*`, `GET /api/routines`) it is `kind`, additive, and the team's own routines keep their marker there. `normalizeStore` reads a missing or unknown `reportKind` as `digest` (no data migration). `routine_create` / `routines:create` take `kind` (omitted = digest), `routine_update` / `routines:update` switch it (the only `kind` values a public patch accepts). A digest's findings run is Ready as before. A watch run reaches Ready only when its `routine_report` carries `escalate: "threshold" | "conclusion"` (findings reports only; the box refuses it on `nothing`); otherwise it is not an artifact (`artifactVerdict` reason `watch-not-escalated`, `isQuietWatchRun`) and `notifyRun` sends nothing for it, whatever the notify setting. Every kind: a `nothing` run never makes an artifact, and the version key `routine:<id>` leaves at most one Ready item per routine. A watch run is told it is a watch (`WATCH_PROMPT` in `buildRunPrompt`, plus an `escalate` line in "When you are done"; the creating agent is told in `KIND_HELP` to put the threshold and end condition in the routine's prompt). A quiet watch run (no `escalate`, task not ended blocked: `isQuietWatchRun`) is only recorded: marked read when it ends `done`, unless it had replaced unread reports (a late report recomputes it: adding `escalate` makes it unread again; no run whose task ended needing a decision marks itself read), no Ready artifact, no notification, **no findings card in the project chat** (`decideCard` posts nothing and leaves the routine's open problems alone), and it does not roll up (`applyFold` replaces no unread report; the run prompt's replace-wording for a watch says so). A run whose task ended needing a decision (`endedBlocked`, kept server-only on the run) is never quiet: card and artifact as a digest's. With `escalate` the card posts as for a digest. Failed and needs-input runs are unchanged for both kinds.
- **Who is notified.** A findings report's artifact notifies nobody. "When there's news" (`findings`) on a run of the project chat: the box sends nothing; the chat decides from the findings card, which states the setting and whether the box already notified, and a run given up as failed is news for it. With no project chat the box sends. `always`, and `failures` once recovery gives up, are sent by the box; `never` sends nothing. A headless run waiting for input is always sent; a routine run's question is news for the project's chat.
- **The model a run ran on** (`run.model`, `run.modelAuto` on the wire; routine settings page). A run that is a job of the project chat records the model its task ran on when the task ends (`modelOfJob` over `jobModelOf`: `launch.model`, then `requestedModel` / `model`), and `routines:run-get` answers it for a run that is still going. `modelAuto` is true when the launch named none (`requestedModel` absent: the box's routing or default chose), which the report page words as "Sonnet 5.5 (auto)". A run whose task recorded no model, and a headless run, carry neither field and the page says nothing. Every setting of the settings page (`prompt`, `kind`, `cron`, `notify`, `rollUp`, `agent`, `access`, `model`, `memory`) was already accepted by `routines:update`.

- **Pages in a routine's report (HTML artifacts step 2).** A routine run that wants a chart delivers it as a `page` (`deliver` kind `page`) DURING the run, and then files its report with `routine_report` as before (that tool did not change). The box ties the page to the run: `book.pagesOfRun` (`work/artifactBook.mjs`: the project's pages of the run's session or job made between the run's start and its end plus `REPORT_GRACE_MS`; the newest of a title; at most 6) is asked by `runGet` (`pagesOfRun` dep, `routines:run-get` answers `pages: [{ id, title, createdAt, url }]` and, when the read failed, `pages: []` + `pagesError`: additive). A page delivered by a routine run's OWN session is not "for you" (`deliver.mjs` `isRoutineRun` ← `routinesEngine.isRunSession`): the routine's ONE Ready item stays its report. The report page draws each page after the summary with the inline HTML component (`InlineHtml`, variant `report`: cap 330 px, Show all / Show less, ⤢ over the main section), its header saying `numbers as of <HH:MM>` from the page's `createdAt` (when the run delivered it); a page that can't be drawn is said and the report text stands.
  - **The Ronda pulse** (the `ronda-pulse` skill, `~/.claude/skills/ronda-pulse/`, is OUTSIDE this repo and was not edited): a pulse routine's instructions can say "after `pulse.sh`, draw the FUNNEL section as one inline-SVG page (bars per step, the biggest drop in red, numbers baked in, no scripts that fetch), save it as `funnel.html` in the working folder, `deliver` it as kind `page` titled `Signup funnel · <dates>`, then `routine_report` as usual with the text findings". The `deliver` tool's description says the same in general terms, so any routine can do it.

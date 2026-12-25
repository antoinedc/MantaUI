# OpenCode V2 upgrade flow and heavy DB reads

Read this on demand: upgradeV2*.mjs, history DB readers, dbTasks, main-thread work. Moved out of the root AGENTS.md with the text unchanged.

## OpenCode V2 cutover / upgrade (`src/server/upgradeV2*.mjs`)

The box runs the **pinned OpenCode V2** (`scripts/opencode-v2/version.mjs`; `GET
/api/version` reports `opencode: {major: 2, version}`). There is no backend
switch and no V1/V2 dual mode; V1 support was deleted as each area moved. Spec:
`docs/superpowers/specs/2026-10-16-opencode-v2-cutover.md` (contracts K1–K4).
The wire major (K4) is `1`: `DEFAULT_COMPATIBILITY_MATRIX.supportedMajor` — an
old desktop against a new box, or the reverse, is `incompatible`.

**What clients see is unchanged (K2).** Every `/rpc` channel name/response
shape and every `/events` frame is as before the cutover; manta-server
translates V2's wire (`src/shared/opencodeV2.mjs`, `streamInterp.mjs`).

**The upgrade flow (K3) — a durable, resumable state machine**, `upgradeV2.mjs`,
state in `~/.manta/v2-migration.json`, every step idempotent. It starts
automatically on the first boot of a release that finds an un-migrated V1
history DB (`upgradeV2.boot()` in `index.mjs`), and resumes after a manta-server
restart or crash. Steps (K3 ids, in order):

1. `preflight` — free space on the DB's filesystem vs the V1 DB size:
   **≥ 2.4× → copy mode**, **≥ 1.4× → in-place mode**, else fail `retryable`
   with `needBytes`/`haveBytes` (`COPY_MODE_FACTOR` / `IN_PLACE_FACTOR`,
   `decideMode`; the factors are measured growth — 2.34× copy, 1.34× in place —
   plus margin; don't lower them). Nothing is stopped yet.
2. `stop` — wait ≤ 60 s for running turns, stop opencode, pause the
   scheduler/webhooks/delegate pollers, retire the V1 tools/plugins (backed up).
3. `copy` (copy mode only) — sqlite-backup the V1 DB to `opencode-v2.db` next to
   it; progress = bytes. The V1 DB is never written.
4. `migrate` — start V2 on that DB (`OPENCODE_DB`); V2 migrates on startup; poll
   `GET /api/experimental/migration/v1` 1/s; progress = its numerator /
   denominator / label; the ETA is derived from the measured rate.
5. `verify` — plugins active (`GET /api/plugin`), V2 session count ≥ V1's, one
   tiny turn if a Claude login exists.
6. `cutover` — persist `OPENCODE_DB` into the service env, restart opencode
   normally, wait for the migration to report `completed`, run
   `migrateLegacyWhitelists()` once (idempotent; a failure is logged, **never**
   fails the step), leave upgrade mode, resume the background pollers.

API: `GET /api/upgrade` → `{state: idle|running|failed|completed|rolled_back,
steps[], overall, etaSeconds, error}` (every mode, auth required);
`POST /api/upgrade/retry` and `/rollback` → `{ok}`; progress is also published
as `{kind:"upgrade", payload}` on `/events`. **While `state === "running"` the
box is in upgrade mode:** every route except `/auth/*`, `/api/version`,
`/api/upgrade*`, `/events` and `/push/*` answers `503 {"error":"box
upgrading","upgrade":true}` (`isUpgradeExemptPath`; a WS twin guards `/pty`).
Clients show the blocking `UpgradeGate` (desktop) / read-only state (iOS).

**Large archives (measured on a 34 GB DB).** OpenCode 2.0.30's
`GET /api/experimental/migration/v1` blocks for the WHOLE migration, and
restarting opencode discards an in-flight migration. So `migrate` (a) does NOT
restart opencode when it is RESUMING an interrupted migrate step (progress already
published) with an unchanged service definition and opencode already running — a
crash/resume must not throw away hours of work; a fresh run or a retry after a
failure always restarts, since the service may be wedged — (b) holds the status
request for up to 30 min, and (c) runs a time-based ticker that publishes the V2
session count so the UI does not look hung. A status failure that took ≥ 2 s
means opencode is alive and busy and resets the start deadline; only instant
failures (connection refused) mean it never came up.

**Where the readers find the DB on a copy-mode box.** opencode-serve gets
`OPENCODE_DB=<targetDb>` in its own service env; manta-server does not.
`opencodeDb.mjs` `resolveDbPath()` therefore resolves `MANTA_OPENCODE_DB` →
`OPENCODE_DB` → the upgrade state file's `targetDb` (only when `state` is
`completed`, `mode` is `copy` and the file exists) → the XDG/default path. Without
that step every history reader (search, ledger, optimizer) hit the untouched V1
file, failed the V2-schema guard and answered `supported:false`. Every reader goes
through `resolveDbPath()` — never locate the DB independently.

<!-- from "## OpenCode V2 cutover / upgrade (`src/server/upgradeV2*.mjs`)" -->

**Memory on a live box, measured (2026-11-30 follow-up).** manta-server's RSS ramps to 1.5–2.5 GB within ~5 minutes of every start and then
sawtooths between ~2 and ~3 GB for hours (one 11 h process stayed at 1.8–2.0 GB; the 4.2 GB peaks were the eval storm): a working set
plus garbage the 4 GB heap limit lets pile up, not a leak. The main thread is ~65–75% busy from boot, and a large part of the garbage is
three big JSON stores parsed over and over (`delegate-jobs.json` ~25×/min at 7 MB, `routines.json` ~9×/min at 3.6 MB — counted by
`scripts/opencode-v2/session-churn.mjs --idle-seconds N` with `CHURN_TRACE_READS=<file>`, which also names the call sites). The
journal now carries one `[mem]` line a minute (`memoryGauge.mjs`: heap used / limit, native memory, contexts, event-loop delay) — read
that before guessing. The line also says `spawns=<n>/min top=<program subcommand>:<n>,…` (child processes started, top three; never arguments): at ~0.8 GB RSS each spawn costs ~12 ms of the main thread, so a new timer-driven caller shows up there the day it ships (#60; git verdicts are kept against commit tips, not timers: `trackerLanded`, `branchVerdict` in `agents.mjs`). Two things that DO retain per session were fixed: an ended tool no longer keeps its input in the stream
interpreter (`releaseEndedTool`), and the internal-session ids are bounded (below).

**What the box's main thread spent its time on, and what it does now (2026-12-03 profile: 100% busy, p90 of a trivial request 1.3–3.5 s).** Four things, all fixed:
the jobs store (`delegate-jobs.json`, 18% in parses + 9% in strict reads: kept small and shared, see "Background delegation"), a git probe per branch for Needs you / Fleet
(19%: background + cached, see "Fleet summaries"), the compaction poller reading the whole model-ledger session list every minute (9%: `latestBySession` reads the session
metadata inside the db worker for just the candidates, `optimizer/ledgerLatestCache.mjs` remembers each candidate's newest row for 5 minutes, and a switched-off optimizer
lists no candidates at all), and the routines store (3%: see "Routines"). Measure again with `scripts/opencode-v2/store-profile.mjs --stores <dir>` (real server, sandboxed
opencode, copies of the two stores, a polling client + chat turns, an in-process CPU profile of the main thread; summarise with `cpuprofile-summary.mjs`) before assuming it is back.

**The internal-session ids are tombstones with a retirement rule (`internalSessions.mjs`).** An id means "this session is Manta's own,
never reinterpret a late event as human activity". It is dropped only when opencode confirms the session is gone (`readSession` →
`missing`, never `unknown`) on two checks at least 6 h apart; a session found again resets the clock and an existing session is never
forgotten. A 30 s poller checks 100 ids a pass, deletions seen on the event stream are checked first, and registrations that overlap a
running write share one write (group commit) instead of rewriting the list each. Test: `internalSessions.prune.test.mjs`.

**Heavy history reads never run on the main thread (post-cutover perf pass).**
manta-server's event loop is shared by every client (desktop, iOS, push), and
`node:sqlite` is synchronous, so a slow query IS a frozen server (the
2026-10-19 wedge). The real V2 history is ~34 GB and its tables have no index for
text search, tool-call scans or per-message JSON walks, so those reads are written
to be bounded instead of fast:

- `dbTasks.mjs` holds the heavy readers as `(db, args)` functions; `dbOffload.mjs`
  runs them in a `worker_thread` with its own read-only handle (`dbWorker.mjs`).
  A hard timeout abandons a wedged worker and replaces it (a native sqlite call
  cannot be interrupted); at most 2 live + 3 abandoned workers, then jobs fail
  fast and the caller degrades. `runOnHandle` runs inline for any handle that is
  not the shared one (fixtures, tests).
- `scanWindows` walks the message table in ~50-400-message TIME WINDOWS on the
  `time_created` index and stops at a deadline. A reader that runs out of budget
  returns the NEWEST part of the answer plus how to continue (`truncated:true`,
  a resume cursor) — never nothing, never a hang. Callers: ⌘F search
  (`truncated`), `box_read`'s `search_messages`, the search-index sweep, endpoint stats.
- The model ledger cache holds a HORIZON, not the whole history: a read loads
  the recent 48 h first, publishes it, then steps down through 7 d / 14 d / 30 d
  / target (each tier published), reading only the gap. It leans on
  `session.time_updated >= newest message` (measured: lag ≤ 300 ms; skipped
  sessions get a 10-minute slack). Cold wide reads: all-history 120 s in the
  worker (was 5-7 min of main-thread page queries).
- `endpointSummary` is stale-while-revalidate: a fresh reading (≥ 60 s, longer
  after a slow scan) is returned as-is, a stale one (≤ 1 h) is returned while ONE
  background refresh runs, and with nothing cached a caller waits ≤ 8 s then gets
  `{supported:false}` while the scan fills the memo.
- When adding a reader: if its SQL cannot be answered from an index within ~100 ms
  on a 34 GB DB, it belongs in `dbTasks` behind a time budget — measure it against
  the real DB read-only first (`EXPLAIN QUERY PLAN`, and a throwaway process).

A tool call whose input is a plain (non-JSON) string used to abort ANY scan that
reached it ("malformed JSON" from `json(json_extract(...))` in the part view); the
view now uses `->`, which always yields valid JSON.

**The history file gives its free space back once (`historyShrink*.mjs`).** Removing conversations (retention) only frees pages INSIDE opencode's SQLite
file; it never gets smaller. So a box that finds ≥ 25 % and ≥ 1 GB of the file free, enough free disk (in use × 1.1 + 1 GB), 02:00–05:00 local time, nothing running
(turns, tasks, queued prompts, an upgrade) and no attempt in the last 7 days rebuilds it ONCE: Manta's readers let go (`suspendDb`, `closeDbWorkers`) → opencode stops
cleanly (no WAL may be left) → a child process (`historyShrinkRebuild.mjs`, killed at the time budget) runs `VACUUM INTO` on the immutable stopped file, then an integrity
check and per-table row counts → the original is hard-linked to `.pre-shrink`, the new file is renamed over it → opencode starts and must answer → the link is deleted. Any failure
before the rename leaves the original and a running opencode; one after it puts the link back. State is `~/.manta/history-shrink.json` (`boot()` finishes or undoes a rebuild a restart
interrupted). While it runs, `ocFetch` refuses with ONE fixed class-1 sentence (`COMPACTING_MESSAGE`, `holdOpencodeRequests`) and `restartOpencode` refuses too. Rules: no recurring
vacuum, no WAL work, never a plain `VACUUM`, Manta never writes the live file, no setting or control. Spec `docs/superpowers/specs/2026-12-21-history-file-one-time-shrink.md`;
measure with `scripts/opencode-v2/shrink-measure.mjs` on a VM (synthetic file, never the box's own).

**Rollback** (only from `failed`): stop V2 → drop the V2 copy → restore the V1
tools/plugins/config from the backup → start the preserved V1 binary
(`~/.opencode/bin/opencode-v1`) on the untouched V1 DB → re-install the previous
Manta release with `scripts/self-update.sh --to <sha> [--version <v>]`, the sha
coming from `~/.manta/previous-release.json`. That file is captured into the
migration state when the upgrade STARTS, because a later self-update overwrites
it. If it is missing the box is still rolled back to V1 (service, assets, DB)
and the reason is surfaced — only the release re-install is skipped. In-place
mode keeps V1's tables (V2 only adds its own), so the same path works. A failure
before `stop` never touched V1: rollback only puts the previous release back.

**Rehearse it, never on the live box.** The state machine is unit-tested with
injected I/O (`upgradeV2.test.mjs`); real runs use the sandbox harness
(`scripts/opencode-v2/sandbox.mjs`) against a synthetic V1 DB with service
control stubbed. Never point a test at `:4096` / `~/.config/opencode` /
`~/.local/share/opencode`.


## 2.0.30 → 2.6.7 (what a box depends on)

- The config Manta merges (`upgradeV2Prepare.mjs` `mergeV2Config`) sets `experimental.part_rows: false`: without it replies go to a new
  `session_part` table that neither Manta's history readers nor 2.0.30 read. A project config with its own `experimental` block and no
  `part_rows` turns it back on for that project. Recheck it at the next version bump (`scripts/opencode-v2/db-readers.e2e.mjs`).
- Every child session reports into its parent since 2.6.x: a child Manta creates carries the quiet mark (`opencode.mjs` `createSession`,
  `quietChildren.mjs` for older ones; `child-report.e2e.mjs`).
- OpenCode takes that mark for a script worker's: another service opening the history mid-turn closes the session (409). A message to a task
  marks it again first (`opencode.mjs` `reopenClosedTask`; `resume-across-upgrade.e2e.mjs … --other-service`).
- The merged config sets `experimental.subagent_depth: 1` (2.6.7's default is 2): a task starts no subagent of its own. A task is done only
  when its commands are (`task-finishes-once.e2e.mjs`).
- A newer binary replacing an older one needs 1 GB free (`assertRoomToUpgrade`) and keeps the old one as `~/.opencode/bin/opencode-previous`.
  `upgrade-measure.mjs` measures a migration and tries the old binary on the migrated file (run it on a throwaway VM).
  A refused, failed or cut-off preparation leaves `~/.manta/opencode-prepare-unfinished`: the app offers the running version as an update
  again (`serverUpdate.mjs` `lastUpdateUnfinished`), and the next `self-update.sh` run finishes it and restarts both services instead of
  reporting "already at".
- An update cut off while it replaces the release must leave a server that starts: `pack.mjs` lists everything the server
  loads (dependencies, Node, OpenCode, `docs`, `scripts`) before `src`, because the old code runs with the new ones and not the other way
  round. Check that when a release drops or majorly bumps a dependency, or removes a script or export the server loads.
- 2.6.7 writes no `recent` on a compaction record and 2.0.30 cannot open a chat without it. `self-update.sh` fills it just before every
  OpenCode restart (`compactionRecent.mjs`, read before the release swap so a rollback to a release without it still runs it). After a
  rollback the older OpenCode no longer sends the messages kept at compaction to the model (the chat still shows them), and earlier
  thinking is sent as plain text, without its signature.

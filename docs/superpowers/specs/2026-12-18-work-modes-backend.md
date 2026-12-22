# Work modes: backend build spec

Date: 2026-12-18 · Status: **build spec, no code** · Author: @tech-lead · Branch `spec-wm-backend`
Design it serves: rounds 1–8 (`2026-12-18-work-modes-*.md`), approved mockup `work-modes/r7/app.html`. Assumes **phase 0 (stop creating topics) lands first**: no topic is created from a launch, and the topic fields on job records (`topicStampOf`) are no longer read by anything new.

UI is out of scope. Every read below is named and shaped so the renderer and the iOS app can be built against it later.

**Numbers used here** (read-only, this box, 18 Dec 2026 17:10, `sqlite3 -readonly ~/.manta/requests/state.sqlite`, the JSON stores): request store 98.7 MB; `item` 661 rows; `item_event` 15,695 rows, 1,835 in the last 24 h, ~13,600 in 7 days; `item_link` 1,118 (job 914, request 196, routine-run 8); 493 items created in 7 days; `delegate-jobs.json` 3.9 MB (192 records: retention keeps 7 days or 50 finished); `routines.json` 3.3 MB; outbox 19 files and hosted pages 38 created in the last 7 days. Volume per busy project from the round-1 proposal: Envie 486 runs in 7 days (~70/day), 13 real questions open box-wide on 17 Dec (`2026-12-17-needs-you-signal.md`).

---

## 0. Ground rules for every part

1. **One store, one writer.** Everything new lives in the request store (`~/.manta/requests/state.sqlite`, `node:sqlite` `DatabaseSync` on the main thread, `requests/store.mjs:36`), next to the tracker tables, so a run's link, its item event and an artifact commit in one transaction. New code goes in a new folder `src/server/work/` (the request and tracker folders keep their `noWorkflowVocabulary.test.mjs` scan; the new code must pass it too where it touches them).
2. **Forward-only, additive migration.** New tables and indexes are added in the existing idempotent `CREATE TABLE IF NOT EXISTS` block (`requests/store.mjs:114–141`); `user_version` stays 4; no existing table is rebuilt or rewritten. One-time backfills are marked in a `work_meta` row so they run once. Rolling the server back leaves the new tables unread; nothing breaks.
3. **Every new read is cheap:** answered from an index, bounded by a row limit, and cached per project until the store changes. No new read parses `delegate-jobs.json`, `routines.json` or the opencode DB; it uses the engines' in-memory indexes. Section 9 gives the budget and the tests that hold it.
4. **Facts, not words.** No label name, step order or agent name in code. State comes from recorded facts (runs, events, holds). Sentences are built from those facts by one shared pure module on the client side (§7).
5. **Never blocks work.** Item binding, artifact recording and context writing never refuse or delay a launch, a file send or a page. If they fail, a sweep repairs them later. The one exception: a launch that names an item which doesn't exist is refused (A1.3), because otherwise the work would be filed under the wrong thing.
6. **No new user-facing control or workflow step** comes from this spec. Notifications for artifacts (round 7 §3.2) are **not** in scope: round 8 §3 lists notification rules as still to design.

---

## 1. Every run belongs to an item (proposal phase 1)

### 1.1 What exists today

| Launch path | Code | Item today |
|---|---|---|
| `agent_handoff`, new task | `agents.mjs` `launchHandoff` (~2871) → `startSpecialistTask` → `delegate.startJob` (`delegate.mjs:1834`) | Optional `item` arg; stamped as `itemRef` on the record (`agents.mjs:3027`, `delegate.mjs:6225`); linked AFTER launch by `linkNamedItem` (`agents.mjs:3069`) → `tracker.linkWork` (`tracker/engine.mjs:1532`): `item_link(kind='job')`, `item_link(kind='request')`, item → `active`, `work-started` event. A link failure is only logged. An unknown item is not refused. |
| `agent_handoff` with `continueJob` | `delegate.continueJob` (`delegate.mjs:5442`), new record with `continues` | Same `linkNamedItem`, only if `item` is passed again. Otherwise nothing, even though the previous round had an item. |
| `delegate` tool | `/api/delegate` POST → `delegate.startJob` | No `item` parameter. Never linked. |
| `delegate_send` to a finished job | `continueJob` | Never linked. |
| `agent_start_task` (agent's own conversation) | `agents.mjs` → `startJob` | No `item` parameter. Never linked. |
| Tracker dispatcher | `tracker/engine.mjs` `dispatchDue` → `trackerHost.launch` → `startJob` with `premint` + `tracker` ref | Always has its item (`dispatch.item_id`, `dispatch.job_id`); writes `work-started` (`engine.mjs:1231`) and `work-ended` (`engine.mjs:1381`). |
| Routine run in a project | `routines.startJobRun` → `jobs.start` with `routine:{routineId,runId}` | None. A run's filings link `item_link(kind='routine-run')` (`engine.mjs:712,736`), which is the opposite direction. |
| Resume / adopt a session | `resumeJob` (`delegate.mjs:3269`), `adoptExistingSession` (`:1218`), new record with `continues` | None. |
| Queued launch starting later | the same record (`queuedInputOf` / `restoreQueuedInput`) | Whatever the launch had. |
| Capability / plugin job (iOS build…) | `capabilities.mjs`, `cap-jobs.json` | None; separate engine. |
| Architect rounds, agent trials, internal one-shots | `agents.mjs`, `agentTrials.mjs`, `internalSessions.mjs` | None, and none wanted. |

Other facts:
- **Requests** (`request`, `operation`, `attempt`; `requests/delivery.mjs`) bind a launch to the human ask it served. That stays as bookkeeping (README: "plain facts, no built-in workflow"). An item gets `item_link(kind='request')` when its run has one.
- **The item's state.** `linkWork` sets `open → active`, and nothing ever sets it back. An `active` item has a chase deadline (`windowOf`, `engine.mjs:185`). So every handoff-linked item whose run ended without a tracker label is chased and later held `stuck`. Today that's ~25 % of runs. After this phase it would be every run, so §1.4 rule R6 is required, not optional.
- **There is no run table.** `item_link(kind='job')` has no reverse index (PK is `(item_id, kind, ref)`), so "which item is job X on" is a table scan (`fleetView`, `engine.mjs:2514`). A job's model, agent, status and times live only in `delegate-jobs.json`, which is pruned after 7 days or 50 finished records (`jobRetention.mjs`). So history rows lose their model after a week.

### 1.2 Design

**The tracker item is the only unit of work.** Every delegate job of a project (a "run") has exactly one item. Requests stay invisible bookkeeping; topics are retired (phase 0); routines and capability jobs show up through their runs.

**Resolution order** (deterministic, no model, never the user's message). The box applies it, whatever the caller passed:

| # | Rule | Source of the fact | `how` |
|---|---|---|---|
| R0 | **Tracker dispatch:** the dispatch's item | `dispatch.item_id` by `job_id` | `dispatch` |
| R1 | **Named:** the item the launch names (`item` on `agent_handoff`, and new on `delegate` and `agent_start_task`; `itemId` of a routine, §1.5) | `find()` in the run's project | `named` |
| R2 | **Continues:** the item of the run it continues (`continueJob`, `delegate_send` round, resume, adopt) | `item_run` row of `record.continues` | `continues` |
| R3a | **Same code version:** the launch starts from a recorded code version (`inputEvidenceIds`) → the item of the run that recorded it | request evidence `code-version` → its attempt's job → `item_run` | `code-version` |
| R3b | **Same branch:** the branch checked out in the folder the run starts from (the lead chat sits in a finished job's worktree, a task's own folder) equals the branch of an earlier run of this project → that run's item (newest) | `git symbolic-ref --short HEAD` of `parentDirectory`, read once at launch; skipped for a detached HEAD, no repository, or the repository's default branch (`origin/HEAD`, else the only local `main`/`master`, as `squashLanded` already decides) | `branch` |
| R4 | **File one:** a new item from the run's **own title**, deduped | `tracker.file` with `dedupeKey = "run:" + normalise(title)` in the project; an open/active item with that key is reused (`seen-again`) | `filed` |

- **The run's title** is the title the launch gives: `agent_handoff` `title`, else `initialTitle(input, prompt)` (`delegate.mjs`, the record's first title). It is never the launching message, never the excerpt, and never the one-shot title written later.
- **R4 filing:** `filer_kind = 'box'`, `filer_id = 'launch'`, `why = "Filed for a task started without an item (<agent name>)"`. It is exempt from `FILE_CAP_PER_JOB` and `FILE_CAP_PER_PROJECT_DAY` (those caps stop an agent flooding the tracker; launch filings are bounded by the box's job cap and are counted separately in the gate, §1.7).
- **No project:** a run in Manta's own folders, an Architect round, a trial, an internal session or an observed session (`origin:"observed"`) gets no item and no `item_run` row. "Every run" means every run of a project.
- **A routine run** uses R1 with the routine's `itemId`. Without one, R4 uses `dedupeKey = "routine:" + routineId` and title = the routine's name, so all runs of one routine share one item.
- **A capability job** started from a job's session takes that job's item (session → `item_run.session_id`). One started from a chat Manta leads has no item and appears only in the project feed as its own row (§3). It is not a delegate run.

### 1.3 Where it runs: one chokepoint

A new dependency `bindRun` of the delegate engine, implemented in `src/server/work/runItem.mjs`, is called at **every place a record is created**: `startJobV2` (new and queued), `continueJobRecord`, `resumeJob`, `adoptExistingSession`. It runs **after the record is persisted and before the first network call**, outside the jobs lock (it reads git and SQLite).

1. **Plan (reads only):** apply R0–R4 and return `{itemId, how}` or `{file:{title, why, dedupeKey}}`.
2. **Commit (one SQLite transaction):** file if needed; insert the `item_run` row; insert `item_link(kind='job')` (kept because `fleetView` and the topics floor still read it); add `item_link(kind='request')` when the record carries `requestTracking`; set `open → active`; write `work-started {jobId, agent, model, how}`. The tracker dispatch already writes its own `work-started`, so it is not written twice for R0.
3. **Stamp the record** with `item: {id, number, project, how}` (small; rides `delegate:list`). `itemRef` stays for the readers that still use it.
4. **If the commit fails** (store unavailable): the launch goes on. The record carries `itemPending: true`; the 60 s sweep (`reconcileV2Jobs`) re-runs the binding for pending records. A record pending for more than 10 minutes is logged once.

**`agent_handoff` named item check.** Before any launch, `launchHandoff` resolves `item` in the run's project. If it is unknown, the launch is refused: `No item #N in this project. Pass an existing item, or none and the box will file one.` `linkNamedItem` goes away, because the binding covers it.

**Run end.** `afterJobEnded` (`index.mjs:1468`) calls `work.runEnded(job)`:
- update `item_run` (`status` done | failed | stopped, `ended_at`, `end_reason`, `model` = `jobModelOf(job)`, `code_version` = `endHead` when `endHead !== baseSha`);
- write `work-ended {jobId, status, agent, model}` for runs that aren't tracker dispatches (the tracker still writes its own);
- apply R6.

Starting a queued record sets `status='running'`, `started_at`. The reconcile sweep settles any `queued`/`running` row whose record is terminal (from the record) or gone (`status='lost'`).

### 1.4 State rules for an item that only runs made active

- **R5.** An item made `active` by a run link (not by a tracker label) stays `active` while any of its runs is `queued` or `running`.
- **R6.** When a run ends, the item goes back to `open` if it has no other live run, no open label and no waiting/claimed dispatch. This is one `state-set` event, actor `{kind:"system", id:"runs"}`, `data.reason = "nothing running"`. Items with labels keep the tracker's own semantics. Existing items are not touched retroactively.
- **Why:** without R6, every auto-filed item turns into a chase, then a `stuck` hold, then a post to the lead (§1.1), which is the topic explosion moved into the tracker.

### 1.5 Routine items

- `routines.json` routine records gain an optional `itemId`; `routine_create` / `routine_update` gain an optional `item` (id or `#n`, verified like R1).
- The run uses R1, else the per-routine R4 key.
- No other routine change.

### 1.6 Data model and migration

```sql
CREATE TABLE IF NOT EXISTS item_run (
  job_id TEXT PRIMARY KEY,               -- the delegate record id (one run = one record)
  item_id TEXT REFERENCES item(id),      -- NULL only while itemPending
  project_slug TEXT NOT NULL,
  kind TEXT NOT NULL,                    -- task | tracker | routine
  how TEXT NOT NULL,                     -- dispatch|named|continues|code-version|branch|filed|backfill|pending
  continues TEXT,                        -- job_id of the run it continues
  agent TEXT, agent_name TEXT, model TEXT, title TEXT NOT NULL,
  branch TEXT, from_branch TEXT,         -- own branch; branch of the folder it started from
  session_id TEXT, parent_session_id TEXT, routine_id TEXT, run_id TEXT,
  status TEXT NOT NULL,                  -- queued|running|done|failed|stopped|lost
  created_at INTEGER NOT NULL, started_at INTEGER, ended_at INTEGER, end_reason TEXT, code_version TEXT);
CREATE INDEX IF NOT EXISTS item_run_item    ON item_run(item_id, created_at);
CREATE INDEX IF NOT EXISTS item_run_live    ON item_run(project_slug, status) WHERE status IN ('queued','running');
CREATE INDEX IF NOT EXISTS item_run_ended   ON item_run(project_slug, ended_at);
CREATE INDEX IF NOT EXISTS item_run_branch  ON item_run(project_slug, branch) WHERE branch IS NOT NULL;
CREATE INDEX IF NOT EXISTS item_run_session ON item_run(session_id);
CREATE INDEX IF NOT EXISTS item_link_ref    ON item_link(kind, ref);
CREATE TABLE IF NOT EXISTS work_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, at INTEGER NOT NULL);
```

**Backfill (once, marker `work_meta.item_run_backfill`):** one `item_run` row (`how='backfill'`) for every `dispatch.job_id` and every `item_link(kind='job')`.
- Status, times, agent, model and branch come from the job record when it is still in `delegate-jobs.json` (read once, at boot, in the existing `dbTasks` worker pattern, never on a request).
- Otherwise they come from the item's `work-started` / `work-ended` events (status from `work-ended.data.status`, `lost` when there is none and the dispatch has ended).
- Runs with no item are **not** backfilled (round 1 §3.5: no back-fill by model or by guess).
- Expected: ~914 rows; < 1 s in one transaction.

**Retention:** `item_run` rows are kept (~70 B of indexes plus ~300 B per row; 500 runs/week ≈ 10 MB/year). There is no pruning in this phase.

### 1.7 Guidance and tools

- **Tool descriptions:** `agent_handoff`'s `item` description says "pass the item this work is for; without one the box uses the run it continues, its branch, or files one from your title". `delegate` and `agent_start_task` gain the same optional `item`.
- **Lead brief:** one line, "Name the item (`item`) on every handoff that continues known work; give new work a title that names the deliverable." This is a `docs/opencode-tools/GUIDANCE.md` edit, with `guidance-history.mjs` and the regenerated `GUIDANCE.history`.

---

## 2. The artifact record (round 7)

### 2.1 What exists today

- **`send_file`** → `POST /api/outbox/push` → `outbox.pushArtifact` (`outbox.mjs:150`): a file in `~/.manta-outbox/<session>/` with a sidecar, 7-day TTL.
- **`serve_page`** → `POST /api/serve-page` → `servePage.registerPage` (`servePage.mjs:112`), registry `~/.manta/serve-page.json` (`id, subdomain, filePath, sessionID, createdAt, expiresAt`).
- **Both go through one function:** `createArtifactToolRoutes` (`requests/artifactToolRoutes.mjs:7`).
- **Receipts:** for a request-enrolled session that function also captures immutable bytes into a receipt (`deliverableCapture.mjs`, `request_receipt` table: 206 rows) bound to the request. An unenrolled session gets no receipt (`artifactsIntegration.mjs`: "stays on the compatible mutable path").
- **`artifacts:list`** (`rpc.mjs:3183`, `artifacts.mjs`) is the **per-conversation** panel: links pasted, images, pages, outbox files, plan files, derived from the transcript. It stays as it is, and the new channel names below avoid it.
- **PRs:** `topics/forgePulls.mjs` answers "PRs whose head is this branch" through the forge adapters (`forge/index.mjs`). There is no PR record.
- **Text in chat:** not recorded anywhere.

### 2.2 Record shape

```sql
CREATE TABLE IF NOT EXISTS artifact (
  id TEXT PRIMARY KEY,                       -- "art_" + uuid
  source_key TEXT NOT NULL UNIQUE,           -- idempotency: file:<ses>:<msg>:<call> | page:<ses>:<msg>:<call> | pr:<repo>#<n> | deliver:<ses>:<msg>:<call> | backfill:<...>
  version_key TEXT NOT NULL,                 -- what a newer version replaces: file:<item|project>:<basename> | page:<subdomain> | pr:<repo>#<n> | deliver:<item|project>:<normalised title>
  project_slug TEXT NOT NULL, item_id TEXT, request_id TEXT, job_id TEXT, session_id TEXT,
  kind TEXT NOT NULL,                        -- text | link | file | report
  source TEXT NOT NULL,                      -- send_file | serve_page | pull-request | deliver | backfill
  title TEXT NOT NULL, preview TEXT,         -- preview: first 240 chars (text/report), page/PR title, file name
  payload TEXT NOT NULL,                     -- JSON: {path, mime, size} | {url, expiresAt, pr?:{repo,number,state}} | {bodyFile, chars}; + receiptId when one exists
  size INTEGER,
  agent TEXT, agent_name TEXT, model TEXT,   -- who made it (from item_run of the producing session; lead chat: "manta" + its model)
  for_user INTEGER NOT NULL,                 -- counts as Ready
  created_at INTEGER NOT NULL, expires_at INTEGER,
  seen_at INTEGER, dismissed_at INTEGER, superseded_by TEXT);
CREATE INDEX IF NOT EXISTS artifact_ready   ON artifact(project_slug, created_at DESC, id DESC) WHERE for_user=1 AND seen_at IS NULL AND dismissed_at IS NULL AND superseded_by IS NULL;
CREATE INDEX IF NOT EXISTS artifact_project ON artifact(project_slug, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS artifact_time    ON artifact(created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS artifact_chips   ON artifact(project_slug, kind, created_at) WHERE superseded_by IS NULL;
CREATE INDEX IF NOT EXISTS artifact_version ON artifact(version_key, created_at);
CREATE INDEX IF NOT EXISTS artifact_item    ON artifact(item_id);
-- reverse lookups the producing-session binding needs (additive indexes on tracker tables):
CREATE INDEX IF NOT EXISTS item_link_ref    ON item_link(kind, ref);
CREATE INDEX IF NOT EXISTS dispatch_session ON dispatch(session_id);
```

As built (W2): the id tie-break is `DESC` on every list index so a keyset page is an index range with no sort. `artifact_ready` and `artifact_chips` are partial. The Ready statements name `artifact_ready` and the chip-count statement names `artifact_chips` (`INDEXED BY`), because without statistics the planner prefers `artifact_project`, which walks the whole history. Every list read adds `created_at >= now − 90 days` so it is a `SEARCH`, never a `SCAN`. The Ready counts are the one allowed scan: of `artifact_ready` only, which holds only Ready rows (`artifactPlans.test.mjs`).

- **Bodies** of `text` and `report` live in files, `statePath("artifacts", <id> + ".md")` (≤ 64 KB text, ≤ 256 KB report), so list reads never load them.
- **Primary action** is derived from `kind`: text → copy, link → open, file → download, report → read.
- **Availability** (`available | expired | missing`) is computed on read from `expires_at` and, for files, one `stat` only when the row is opened (never on list).

**Who it belongs to:** the producing session.
- A job's child session gives its project, `item_id`, `job_id`, agent and model (`item_run_session` index).
- A chat Manta leads gives the project (registry), no item, and `request_id` from the request store's attempt or source context when there is one.
- A session of no project records nothing.
- **As built (W2):** a lead chat's `request_id` is left empty (finding the request an answered message belongs to has no cheap index); a `send_file`/`serve_page` receipt id is passed into the payload. The writer runs after the tool has answered and reads opencode with a 2 s timeout.

**`for_user`** (round 7 open question 1, recommended answer; see §10 Q2) is 1 when any of these holds:
- (a) the producing run's item, or the session's request, is linked to a request the person made (`item_link kind='request'`, or a request bound to the session);
- (b) it was produced by a chat Manta leads, in a turn answering a person (`isUserAuthored` of the answered message);
- (c) `send_file` was called with `notify:true`;
- (d) `deliver` was called with `for_user:true` (the default).

`deliver` with `for_user:false` always gives 0.

**Supersede:** a new record with the same `version_key` sets `superseded_by` on the older ones, in the same transaction. Only the newest counts as Ready.

### 2.3 Writers (automatic)

| Event | Where | Record |
|---|---|---|
| `send_file` succeeded | `createArtifactToolRoutes`, after `pushFile` returns ok | `kind=file`, `source=send_file`, payload from the outbox row, `receiptId` if captured |
| `serve_page` succeeded | same function, after `registerPage` ok | `kind=link`, `source=serve_page`, `url`, `expires_at` |
| A PR exists for a run's branch | (1) `work.runEnded` when `code_version` is set and the job has a branch; (2) a bounded catch-up pass every 10 min over runs ended in the last 24 h with a branch, a code version and no PR artifact yet (≤ 20 branches per pass, oldest first) | `kind=link`, `source=pull-request`, `title` = PR title, `payload.pr = {repo, number, state}`, `version_key = pr:<repo>#<n>`; only for an **open** PR; a closed or merged PR later sets nothing (it stays as history) |
| `deliver` | new route, §2.4 | per its arguments |

- **As built (W6), PR artifacts:** `src/server/work/pullArtifacts.mjs`.
  - An automatic PR link is Ready (counted, pinged) only for a request-linked run while the autonomy setting for `merge` is `ask` or `never`; at `auto` or `tell` it is in project and item Artifacts only. `settleReady()` (at start, then every 10 minutes) brings Ready in line with the setting without marking anything seen, and marks seen a PR that was merged or closed (checked only at `ask`/`never`). An unreadable setting changes nothing until the next pass. Deliberate `deliver` links are unchanged.
  - Open PRs include drafts (a background job opens at most a draft); `payload.pr.state` says which. `onRunEnded` is called from the delegate engine's `afterJobEnded` (index.mjs), not awaited; W1's `work.runEnded` can call it instead.
  - The run source of the catch-up pass is `endedRuns` (today the delegate engine's records, a shared snapshot); W1 swaps it for an `item_run` query. The project, item and request come from `runs.producerOf(session, {jobId})`.
  - The catch-up pass asks never-asked branches first, then the one asked longest ago, then the oldest run, so a branch that never gets a PR can't starve the others; a branch is asked about at most once per 30 minutes; a run that already has a PR artifact (`book.jobsWith`) is not asked about; a run with no known project spends no forge call.
- Every writer is idempotent on `source_key`.
- A writer failure is logged and never changes the tool's answer (rule 0.5). A sweep does **not** retry it, because the tool call has its own record in the transcript (accepted loss, counted in the gate).

### 2.4 The `deliver` tool (new, V2 plugin tool)

- **Tool:** `docs/opencode-plugins-v2/manta/tools/deliver.ts`, a thin registrar over `POST /api/artifacts/deliver` (class 2, `// class-2 (BET-1460)` marker).
- **Arguments:** `{ kind: "text"|"report"|"link"|"file", title (1–120), body? (text ≤ 64 KB, report ≤ 256 KB), url? (https), path? (a file under the session's folder, copied to the outbox through `pushArtifact`), for_user?: boolean = true }`.
- **Verification:** the same verified-invocation check as `send_file` (`verifyRequestCall` on the running tool call). `source_key = deliver:<ses>:<msg>:<call>`.
- **Answer:** `{ok, id, title}`. The model mentions it in one sentence.
- **Guidance:** one line in the lead brief and the specialist job boilerplate (`buildJobPrompt`): "When the founder asks for text to paste or a document to read, deliver it with `deliver`; mention it in one sentence." This is a `GUIDANCE.md` edit with history.
- Listed in `V2_ONLY` (`scripts/opencode-v2/plugin-pack.test.mjs`). It is not in any tool-scope group: jobs and the lead both need it.
- **As built (W6):**
  - Box side `src/server/work/deliver.mjs`, composed in `wiring.mjs`; the route is in `createArtifactToolRoutes`. Errors are plain sentences (400 bad argument, 403 unverifiable call, 409 conversation in no project, 503 couldn't read opencode), never a silent success.
  - The producer is bound by `recorder.bindProducer`, the same as `send_file`. A `file` is copied to the outbox through `pushArtifact` with no receipt capture (the call is a `deliver` call, not a `send_file` one), silently (`announce:false`); the path must resolve (symlinks too) inside the session's folder.
  - `body` is written to `statePath("artifacts", <id>.md)` before the row (the book's `record` takes the id); the file is removed again when the row can't be recorded or the call was a retry.
  - A retried call is answered with the first call's `{ok, id, title}`. `deliver` is kept direct by name in `tools/codemode.ts` (it sends its call id) and denied in agent trials.
  - The guidance line is not in `GUIDANCE.md` (since 16 Dec that file carries only boundaries no tool states): it is in the tool description, in the lead brief's handoff mechanics (`agents.mjs` `MECHANICS`) and in the specialist job prompt (`buildJobPrompt`).

### 2.5 Seen and dismiss

- **`artifacts:seen {id}`** sets `seen_at` once, so repeated calls are idempotent.
  - The client calls it after the primary action **succeeds**: Copy, Open, Download or Read.
  - `artifacts:get` with `{markSeen:true}` does the same for Read.
- **`artifacts:dismiss {id}`** sets `dismissed_at` once.
- Both publish `artifacts.changed {project}`.
- Both are box-side, so desktop and phone agree.
- There is no "unsee". It isn't drawn, and per rule 0.6 nothing is added.

### 2.6 "Ready" counts

- Ready per project: `SELECT project_slug, COUNT(*) FROM artifact WHERE for_user=1 AND seen_at IS NULL AND dismissed_at IS NULL AND superseded_by IS NULL GROUP BY project_slug`. This is served from the partial index `artifact_ready` (which holds only Ready rows).
- Box total = the sum.
- Cached with the per-project version (§9).

### 2.7 List reads

- **`artifacts:all {projects?, kinds?, before?, limit?}`**
  - Newest first. The keyset cursor `before = "<created_at>:<id>"`; `limit` defaults to 50, max 100.
  - Superseded rows are hidden unless `includeOlder:true` (not drawn; kept for the task panel's history).
  - Counts for the chips: per project for the current kind filter, and per kind for the current project filter. Two `GROUP BY`s on `artifact_chips`, within the retention window, cached per store version.
  - The per-project tab uses the same read with one project.
- **`artifacts:ready {project?}`**
  - Ready rows, newest first, ≤ 20 per project and ≤ 50 for the box, plus counts.
- **`artifacts:get {id}`**
  - Returns the row, the body (text/report), the context (§2.8) and availability.

**Retention:**
- Rows older than 90 days are pruned by the sweep, with their body files, unless they are still Ready.
- Outbox files keep their own 7-day TTL; the row then reads `expired` (a receipt, when there is one, still serves the bytes through the existing private viewer).

### 2.8 The context text (round 7 §3.4)

This is shared with the Needs-you context (§5). One engine, one table:

```sql
CREATE TABLE IF NOT EXISTS context_text (
  key TEXT PRIMARY KEY,                  -- a:<artifactId> | q:<needsKey>
  kind TEXT NOT NULL,                    -- artifact | question
  state TEXT NOT NULL,                   -- due | written | fallback
  text TEXT,                             -- JSON, schema per kind
  sources TEXT NOT NULL DEFAULT '[]',    -- JSON [{kind, ref, at}] shown in the panel footer
  from_seq INTEGER,                      -- the item's last event seq it was written from (questions)
  attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL,
  written_at INTEGER, model TEXT, tokens_in INTEGER, tokens_out INTEGER);
CREATE INDEX IF NOT EXISTS context_due ON context_text(state, next_at);
```

- **Written once**, when the artifact is recorded and only if `for_user = 1`: the writer inserts `state='due'` in the same transaction.
- **A context pass** (in the existing 60 s sweep, `src/server/work/contextWriter.mjs`) takes ≤ 2 due rows per pass, one at a time.
- **Sources** (all exist):
  - the artifact row;
  - the item's last 20 events, one compact line each;
  - the request's title and the source message (`request.source_span`), ≤ 1,000 characters;
  - the producing run's final report (`item_run` → `job.result` while the record is kept, else the last `handler-report` / `work-ended` note), ≤ 1,500 characters;
  - linked item titles (≤ 5).

  All of it is passed through `createSecretScanner().redact` (`knowledge/secretScan.mjs:51`) before the call. Prompt ≤ 8 KB.
- **Output** is JSON that ajv validates:
  - `{ what, why, request: {quote, messageRef}, whatToDo, nextWaits? }`, each ≤ 300 characters.
  - **Facts check:** every `#N`, date, time and number in the output must appear in the sources, otherwise the reply is rejected.
- **Call:** `askThroughRunner(knowledgeRunner, {workType: "context-text", validate})` (`checkupSummaries.mjs:179`). This is a hidden session on the `agent-learning` task class (nano tier, tools denied), as the repo's one-shot rule requires.
- **Budget:** a new work type `context-text` in `WORK_CLASS` (`backgroundBudget.mjs:64`), class `continuous`, band `fast`, plus a hard cap of **60 calls per box per day** in the writer. "A day" is a **UTC day** (the counter in `work_meta` is keyed by the UTC date), so it resets at 00:00 UTC whatever the box's time zone.
- **Fallback** happens when:
  - the budget refuses,
  - the reply fails validation twice, or
  - the cap is reached.

  In that case `state='fallback'` and `text = {agentOwn: <the producing agent's own words>}` (the deliver body's first lines, or the run's report line). The panel labels it as the agent's own description.

  A budget refusal is retried once after 30 min (`next_at`), then stays fallback.
- **Cost, with inputs:** ≤ ~2,000 input + ~400 output tokens per call.
  - Volume: 57 files and pages in the last 7 days box-wide (measured above), plus PRs (≤ 1 per ended run with commits) and `deliver`. The assumed upper bound is ≤ 30 artifact calls/day.
  - Worst case at the box's own fallback rates for an unpriced model ($15 / $75 per M, `backgroundBudget.mjs:195`): 30 × (2,000 × 15 + 400 × 75) / 1e6 = **$1.80/day**.
  - A priced nano model costs a small fraction of that; the actual price depends on which model the router picks, so it is unverified here.
  - On a subscription plan it is window share, not money. Both are booked by the runner.

### 2.9 Backfill of the last 7 days (once, marker `work_meta.artifact_backfill`)

- **Sources:**
  - outbox files with `mtime` ≥ now − 7 d (`listOutbox`; sidecar `sessionID`);
  - `serve-page.json` pages with `createdAt` ≥ now − 7 d;
  - `request_receipt` rows of the producing session's enrollment (≤ 200, matched on session, kind and file name), which give `request_id` and the `receiptId` stored in the payload.
- **Binding:** the session → project and item via `item_run_session`, else the session's folder → registry. A lookup that can't answer (opencode unreachable, registry not up, a 2 s timeout) is **not** "no project": the pass stops, writes no marker and runs again on the next tick; only a gone session or a folder in no project is skipped.
- **Seen state:** `seen_at` = backfill time, so Ready starts empty. `created_at` is the artifact's **real time** (the file's mtime, the page's `createdAt`), so the Artifacts tab shows when it was made, not when the box was upgraded. `source='backfill'`. No context text is written.
- **Not backfilled:** chat text and PRs (a forge call per branch for history nobody will mark unread).
- **Size:** ~60 rows.
- **Where it runs:** at boot, off the request path.

---

## 3. Project activity feed (rounds 4 and 6)

### 3.1 What exists today

- `projectActivity.mjs` and `projectTimeline.mjs` build a 14-day timeline per project for the Fleet summary writer from:
  - `jobEvents` (the job store),
  - routine runs (`routines.json`),
  - prompt-origin rows.

  It is shaped for a model's prompt (≤ 25 events, no ids) and reads the JSON stores, so it isn't reused for the screens.
- The tracker's `item_event` is durable (`item_event_kind (kind, at)` index exists, `schema4.mjs`).
- Topics keep a per-project `project_thread.last_seen_at` (`topics/store.mjs:44`) that is retired with topics.

### 3.2 Design: one read per project, three sections

**`work:project {project}`** returns the whole Overview body in one call:

```ts
{
  project, version,                           // version: the project's store version (§9), for cache checks
  status: StatusBlock,                        // §4
  facts: SentenceFacts,                       // §4, the status sentence's numbers
  lastLookedAt: number | null,
  earlier: { since: number, counts: { shipped, checks, decisions, failed, failedThenPassed }, names: { kind, items: [{itemId, number, title}], more: number }, total: number } | null,   // null when nothing since lastLookedAt
  now: NowRow[],                              // ≤ 12
  next: NextRow[],                            // ≤ 12
}
NowRow  = { itemId, number, title, runs: number, agent, agentName, model, startedAt, line: string|null, step: string|null, jobId, sessionId }
NextRow = { kind: "queued"|"open"|"scheduled"|"wait",
            itemId?, number?, title, agent?, model?,            // model: the agent's configured model, else null = Auto
            at?: number,                                        // next run (scheduled) or resets_at (wait)
            waitKind?: "plan"|"budget"|"slots", provider?: string, count?: number }
```

**Now:**
- Rows come from `item_run` with status `running` for the project (`item_run_live`), grouped by item. A second run on the same item adds to `runs`; it is not a new row.
- `line` comes from the delegate engine's in-memory live index. This is a new accessor `liveLine(jobId)` on the existing memory-only lookup (`jobSessionState(id,{memoryOnly:true})`), with no store read.
- `step` is the name of the item's open label, if one exists; otherwise null.

**Next:**
1. **Queued:** `item_run` rows with status `queued`, plus tracker `dispatch` rows that are `waiting` and are not held by a limit.
2. **Waits:** `tracker_limit` (provider, `resets_at`) and `tracker_wait` (`budget` or `slots`) for the project, folded into one row per provider or kind with a `count` ("16 tasks wait for the Codex plan until Mon 23:02").
3. **Open:** the top 5 open items by priority (`item_project` index), excluding items already listed.
4. **Scheduled:** the project's routines and their next run time, from the routines engine's in-memory list (cached 60 s; never a `routines.json` parse per request).

**Earlier.** The boundary is `lastLookedAt`, capped at 7 days back. Counts follow the round-6 template rules:
- **shipped:** `item_event` kind `shipped`;
- **checks:** `item_run` with kind `routine` that ended `done`;
- **decisions:** `item_event` kind `answered` with actor kind `you` (measured, all time: 107 of 416 `answered` rows);
- **failed:** `item_run` ended `failed`;
- **failedThenPassed:** the subset where a later run on the same item ended `done`.

Kinds with a zero count are dropped by the client. `names` lists up to 4 items of the largest kind. Every one of these queries starts from an index restricted by kind and time (`item_event_kind`, `item_run_ended`), so the busy, high-volume kinds (`label-added`, `work-started`, …) are never scanned.

**`work:activity {project, after?, before?, cursor?, limit?}`** is "Show all N" and the time-range filter (Since you last looked / Today / 7 days). It returns a page of rows, newest first, keyset cursor `"<at>:<seq|id>"`, default 50, max 100, window ≤ 7 days:

```ts
ActivityRow = { at, kind: "shipped"|"run-ended"|"run-started"|"answered"|"asked"|"created"|"closed"|"artifact"|"request"|"check",
                itemId?, number?, title, agent?, agentName?, model?, status?: "done"|"failed"|"stopped",
                artifactId?, requestId?, text?: string /* ≤ 140: a report line, an answer label, the request title */ }
```

It is a merge of four bounded queries, each with `LIMIT limit+1` over the window:
1. `item_run` started and ended (`item_run_ended`, `item_run_item`);
2. `item_event` for the kinds `shipped`, `answered`, `held`, `created`, `state-set` (`item_event_kind`, joined to `item` for the project);
3. `artifact` (`artifact_project`);
4. `request` (new index `request(project_slug, created_at)`).

The four are merged in memory and cut to `limit`.

**Capability jobs** (§1.2) with no item are a fifth source. It reads the capabilities engine's in-memory list (bounded by time) and is shown as `kind: "check"`.

### 3.3 "Last looked", stored on the box

```sql
CREATE TABLE IF NOT EXISTS project_mark (project_slug TEXT PRIMARY KEY, last_looked_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS request_project ON request(project_slug, created_at);
```

- **`work:looked {project, at}`**
  - It is monotonic: an `at` earlier than the stored value, or more than 60 s in the future, is ignored. It returns `{lastLookedAt}`.
  - The client sends it after the Overview has been on screen for about 2 s (round 4 §4). It keeps the boundary it loaded with for the rest of that visit, so Earlier doesn't empty under the reader.
  - It publishes `work.changed`.
- **Seeded once** (marker `work_meta.project_mark_seed`) from `topics/state.sqlite` `project_thread.last_seen_at`, read-only. A project with none starts at `null`, and Earlier shows the last 24 h.

### 3.4 The model shown per row

| Row | Model | Source |
|---|---|---|
| Running (Now) | the model the round runs on | `item_run.model`, set at launch from `jobModelOf(record)` and refreshed at start (the routed `launch.model`) |
| Ended (Earlier, history) | the model it ran on | `item_run.model` at end, durable after the job record is pruned |
| Queued / Next | the model it will run on | the record's requested model; else the agent's configured model (`agent.meta.model`); else `null`, which the client shows as "Auto" |
| Routine run | the run's job model | same as a task |
| Artifact | the producing run's model | `artifact.model` |

Model names are returned as `provider/model` keys. The client names them with the existing `agentModelNames` / model catalogue reader, so no display name is stored.

---

## 4. Project status rule (round 6)

### 4.1 Rule

Computed per project from existing facts, with no model. The first matching row wins.

| State | Matches when | Facts |
|---|---|---|
| `needs-you` | ≥ 1 Needs-you entry of this project | the existing Needs-you read (`agents.needsYou`, `agents.mjs:7450`), memoized (§9); count per `project` field |
| `failed` | an `item_run` of the project ended `failed` in the last 24 h, **and** none of these: a newer `item_run` on the same item (`created_at > ended_at`), a hold on the item, or a `dispatch` of the item `waiting`/`claimed` | `item_run_ended`, `item.held`, `dispatch_state` |
| `blocked` | no `item_run` `running` in the project, **and** at least one of: a `tracker_limit` row, a `tracker_wait` row, or an `item_run` `queued` (waiting for a box slot) | `item_run_live`, `tracker_limit`, `tracker_wait` |
| `on-track` | an `item_run` `running`, or a `dispatch` `waiting` with no `tracker_wait` / `tracker_limit` row | `item_run_live`, `dispatch_state` |
| `quiet` | none of the above | — |

The order Needs you > Failed is round 6 open question 1. The approved r7 mockup uses it, so this spec takes it as decided.

### 4.2 Shape

```ts
StatusBlock   = { state: "needs-you"|"failed"|"blocked"|"on-track"|"quiet",
                  rule: [{ state, matched: boolean, counts: Record<string, number> }] }   // the pill's explanation table, with this project's counts
SentenceFacts = { running, queued, finishedSinceLook, needs, ready, failedOpen,
                  waits: [{ kind: "plan"|"budget"|"slots", provider?, count, until? }] }   // (the `nextUp` fact was dropped 2026-12-19)
```

The sentence itself ("Work is moving as planned. 5 running…") is built on the client by `src/shared/workWords.mjs`. That is a pure function of `SentenceFacts` plus a locale time formatter, and the iOS app ports it. The server returns facts only, so times follow the system locale (round 7b).

---

## 5. Needs-you context text (round 5)

### 5.1 What exists today

The Needs-you read (`agents.needsYou`) merges five sources:
- task questions (`taskQuestions.mjs`),
- Architect changes,
- reviews of ended jobs,
- chat questions (`chatQuestionCapture.mjs`),
- tracker holds for the user (`fleetView().waits`, `holdIsForUser`, `tracker/batch.mjs:28`).

On 17 Dec all 75 entries were tracker holds; after the 17 Dec fix only real asks remain (13 box-wide that day).

### 5.2 Design

- **Which entries get a context:** tracker holds for the user, task questions, chat questions and reviews.
  - Architect changes don't: their card already carries the evidence.
  - Each entry gains `contextKey` on the existing wire, which is an additive field.
- **Keys:**
  - `q:item:<itemId>:<holdSeq>` (tracker; `holdSeq` already on the wait);
  - `q:task:<questionId>`;
  - `q:chat:<questionId>`;
  - `q:review:<jobId>`.
- **When it's raised** (written once, never on click). A row `state='due'` is inserted in the same transaction as the fact that makes the entry visible:
  - inside the tracker's `hold()` (`engine.mjs:209`), when `holdIsForUser(held)` is true for the new hold;
  - in `settlePass`, when it hands a pending hold to the user (the `settle.pending` mark cleared without settling);
  - in `taskQuestions.capture` and `chatQuestionCapture` on a new question;
  - in the reviews source, when a job's `attentionOf` first marks it.

  Those are the only five call sites, and each has a test.

  - **As built (W5b), questions wait 10 minutes.** A task's or chat's question (`q:task:`, `q:chat:`) is inserted with its first due time 10 minutes out; a question answered, dismissed or settled sooner is settled before it is due and never costs a call. Measured on this box (Dec 2026): 21 to 44 such questions a day, answered after about 10 minutes (median), 13 of them settled by Manta, so written at once nearly all would be written before they are answered and eat the 60 calls a day. Tracker holds already wait for the settle check and are raised when it hands them to the user, so they have no delay. The estimate is one measurement, not a tuned value (`QUESTION_DELAY_MS`).
- **Sources:**
  - the item's events (last 20, compact);
  - the asking agent's question with its options and recommendation;
  - the asking step's final report (≤ 1,500 characters);
  - the request and its source message, plus the founder's messages that name the item's number, found through the request store's `source` rows of the project (≤ 3, ≤ 500 characters each);
  - linked items' titles.

  No transcript beyond that report is read. The same redaction applies as in §2.8.
- **Output** is JSON:
  - `{ ledHere: [{at, text}] (≤ 6), rule?: string, options: [{label, cost?, effect, recommended}], ifItWaits: string }`;
  - validated with ajv;
  - the same facts check (every `#N`, date and number must be in the sources);
  - every option label must be one of the question's own options.
- **Refresh:** if the item gets a new event before the question is answered, the row goes back to `due`, at most once per 6 h per key (`from_seq` < the item's last seq). A read in between returns `stale:true` with the old text.
- **Settled questions:** never shown, and the row is pruned after 30 days.
- **Fallback:** the same rules as §2.8, labelled "The agent's own words": the hold's text, the job's report line or the question text.
- **Cost:** a few calls per project per day at today's volume (13 open real asks box-wide; new ones are a fraction of that per day). They share the 60/day box cap and the `context-text` work type, so the worst case is covered by the §2.8 bound.

**Read:** `needs:context {key}` → `{ state: "written"|"fallback"|"pending", text, sources, writtenAt, stale }`. `pending` means it hasn't been written yet, and the client shows the fallback at once.

---

## 6. What the screens read and write

All reads go through `/rpc` (`rpc.mjs`), the same for desktop, web and iOS.
- **Errors are class 1** (BET-1460): a safe literal, with the detail sent to `console.warn`.
- **Change hints go out on the existing bus** (`events.mjs`, `/events`), so clients refetch on a hint instead of polling.

| Name | Input | Output | Used by |
|---|---|---|---|
| `work:counts` | — | `{ version, box: {needs, ready}, projects: { [slug]: {status, needs, ready, running} } }` | sidebar badges and project glyphs |
| `work:home` | — | `{ version, box: {needs, ready, facts: SentenceFacts}, projects: [{slug, name, status, facts: SentenceFacts, strip: number[24]}] }`; `strip` = runs finished per hour for the last 24 h (`item_run_ended`) | Home cards |
| `work:project` | `{project}` | §3.2 | project Overview |
| `work:activity` | `{project, after?, before?, cursor?, limit?}` | `{rows: ActivityRow[], nextCursor}` | Earlier "Show all", range filter |
| `work:item` | `{item}` (id or `#n` + project) | `{ item: {id, number, title, state, priority, held?}, header: {pill: "running"|"done"|"next"|"waiting"|"needs-you", startedFrom?: {requestId, sessionId, messageId}}, now?: NowRow, result?: {status, at, text}, history: [{at, kind, agent?, agentName?, model?, text?, status?}] (≤ 50, newest first), artifacts: ArtifactRow[] (≤ 10), runs: [{jobId, sessionId, status, live: boolean}] }` | task side panel |
| `work:looked` | `{project, at}` | `{lastLookedAt}` | Overview (write) |
| `agents:needs-you` | — (exists) | additive: `contextKey` on each entry | Needs you (Home, project) |
| `needs:context` | `{key}` | §5.2 | Context panel of a decision card |
| `artifacts:ready` | `{project?}` | `{rows: ArtifactRow[], counts: {byProject, total}}` | Ready for you (Home, project) |
| `artifacts:all` | `{projects?, kinds?, before?, limit?, includeOlder?}` | `{rows: ArtifactRow[], nextCursor, counts: {byProject, byKind}}` | Artifacts tab and global screen |
| `artifacts:get` | `{id, markSeen?}` | `{row: ArtifactRow, body?: string, context: ContextBlock, availability}` | Context panel, Read |
| `artifacts:seen` | `{id}` | `{ok, row}` | after Copy / Open / Download / Read succeeds (write) |
| `artifacts:dismiss` | `{id}` | `{ok, row}` | Dismiss (write) |
| `POST /api/artifacts/deliver` | tool call | `{ok, id, title}` | `deliver` tool (class 2) |

```ts
ArtifactRow = { id, project, projectName, itemId?, number?, kind: "text"|"link"|"file"|"report", source, title, preview?,
                action: "copy"|"open"|"download"|"read", url?, size?, expiresAt?, agent?, agentName?, model?,
                createdAt, seenAt?, dismissedAt?, ready: boolean }
```

**Bus hints**, coalesced to ≤ 1 per second per project:
- `work.changed {projects: [slug], version}` on any item, run, mark or status change;
- `artifacts.changed {project}`;
- `needs.context {key}` when a context is written.

**Downloads and Open:**
- File download goes through the existing outbox download route (`file-transfer` note).
- Open is the stored URL.
- No new transfer path.

---

## 7. Shared client logic (server-side contract only)

`src/shared/workWords.mjs` is pure and tested with vitest. It holds:
- `statusSentence(facts, fmt)`;
- `earlierLines(earlier, fmt)` (round 6 §2: line 1 counts, line 2 names, "and N more");
- `modelLabel(key, catalogue)`.

The server never returns these sentences. The iOS client ports the same function, and a fixture file of input → expected output, shared by both, pins the port.

---

## 8. Acceptance criteria

Each one is a test (T) or a gate on real data (G).

**Part 1: item on every run**
- A1.1 (T) Each launch path in §1.1 (handoff new, handoff continue, `delegate`, `delegate_send` round, `agent_start_task`, tracker dispatch, routine-as-job, resume, adopt, queued start) produces exactly one `item_run` row with a non-null `item_id` and the `how` its rule says.
- A1.2 (T) The order holds when the rules disagree:
  - a named item beats continues;
  - continues beats branch;
  - branch beats filing;
  - the dispatch's item beats a named one.
- A1.3 (T) A handoff naming an unknown item is refused with the sentence, and no job record is created.
- A1.4 (T) Two launches without an item and with the same title (case, punctuation and spacing aside) in one project share one filed item. The same title in another project files two items.
- A1.5 (T) R4 never reads the launching message. A test that changes only the answered message's text gets the same item.
- A1.6 (T) R3b ignores a detached HEAD, a folder that is not a repository, and the default branch.
- A1.7 (T) A run end writes `work-ended` with agent and model for non-dispatch runs, and never a second one for a dispatch.
- A1.8 (T) R6: after its only run ends, an item with no label, no dispatch and no other live run is `open`. With an open label, or another live run, it stays `active`.
- A1.9 (T) With the store failing, the launch still starts. The record is `itemPending`, and the next sweep binds it.
- A1.10 (T) The backfill runs once (the marker is set), creates one row per dispatch or job link, and is a no-op on a second boot.
- A1.11 (G) 24 h after deploy, on a copy of the live store: ≥ 99 % of `item_run` rows created after deploy have an item. Report filed items per project per day next to the topic baseline (Envie 24/day).

**Part 2: artifacts**
- A2.1 (T) `send_file` and `serve_page` through `createArtifactToolRoutes` each create one row; a retried call with the same ids creates none.
- A2.2 (T) The tool's answer is byte-identical with the artifact writer throwing.
- A2.3 (T) `for_user` follows the four rules, with a case for each and one negative case for each.
- A2.4 (T) A new version with the same `version_key` supersedes the older one, and Ready counts only the newest.
- A2.5 (T) `seen` and `dismiss` are idempotent and drop the row from Ready. Counts per project and for the box match a brute-force count on a fixture of 5,000 rows.
- A2.6 (T) `artifacts:all` paging: no duplicate and no gap across pages when rows are inserted between page reads. Filters combine as any-of within a group and and-across groups. Chip counts are correct.
- A2.7 (T) `deliver` verifies the invocation, enforces the size limits and kinds, and writes the body to a file, not to the row.
- A2.8 (T) PR: a run ended with a code version and an open PR on its branch creates one link artifact. A second pass creates none. A closed PR creates none. The catch-up pass never asks the forge for more than 20 branches.
- A2.9 (T) The backfill takes only the last 7 days, marks everything seen, and leaves Ready at 0.

**Part 3: feed**
- A3.1 (T) `work:project` on a fixture returns Now grouped by item (two runs on one item make one row with `runs: 2`), Next in the order queued, waits, open, scheduled, and Earlier counts per the template (zero kinds absent, `failedThenPassed` only when a later run on the same item succeeded).
- A3.2 (T) `work:looked` is monotonic and rejects a future time.
- A3.3 (T) The seed copies `last_seen_at` from a topics fixture once.
- A3.4 (T) Every row with a run carries the model in each of the five cases of §3.4, including after the job record is deleted from the job store.
- A3.5 (T) The `work:activity` cursor is stable across inserts, and the window is capped at 7 days.

**Part 4: status**
- A4.1 (T) One fixture per state, plus one for each precedence pair (needs-you and failed both present gives needs-you; failed with a newer run on the item is not failed; a queued run with nothing running is blocked; running work alongside waits is on-track).
- A4.2 (T) The `rule` table's `matched` and counts agree with `state`.

**Part 5: context text**
- A5.1 (T) Each of the five raise sites inserts exactly one `due` row. A hold not for the user (lead reasons, settle pending) inserts none.
- A5.2 (T) A reply that names a number or date not in the sources is rejected, and after 2 rejections the row is `fallback`.
- A5.3 (T) A budget refusal gives `fallback`, with one retry after 30 min.
- A5.4 (T) The 61st call in a day is not made.
- A5.5 (T) The source message passes through redaction (a planted secret value never reaches the prompt).
- A5.6 (T) A new item event before the answer makes the read `stale:true`, and the row is rewritten at most once per 6 h.
- A5.7 (T) Opening a panel (`needs:context`, `artifacts:get`) never starts a model call.

**Load (applies to every read in §6)**
- A9.1 (T) `EXPLAIN QUERY PLAN` of every new statement uses an index and contains no `SCAN item_event`, `SCAN artifact` or `SCAN item_run` (a test lists the statements and asserts it).
- A9.2 (T) On a synthetic store at 10× today (157k `item_event`, 9k `item`, 50k `item_run`, 10k `artifact`), each read's p95 is ≤ 10 ms of main-thread time cold and ≤ 1 ms from cache. The test is measured on a Freestyle VM, not on this box.
- A9.3 (T) No new read opens `delegate-jobs.json`, `routines.json` or the opencode DB. A test injects throwing readers.
- A9.4 (T) 100 writes to one project within 1 s publish ≤ 2 `work.changed` hints.

---

## 9. Load: how every read stays cheap

The box's server is already overloaded, and the request store is a synchronous `node:sqlite` handle on the main thread, so a slow query blocks every client.

1. **Indexed.**
   - Every query starts from one of the indexes in §1.6, §2.2, §3.3, or the existing `item_project`, `item_event_kind`, `dispatch_state`.
   - Partial indexes keep the hot sets tiny: live runs (≤ 10 box-wide by `MAX_RUNNING_JOBS`) and Ready rows.
   - The Earlier counts read only rare event kinds (7 days: shipped 63, answered 400) through `(kind, at)`; the 1,786 `label-added` rows a week are never touched.
2. **Bounded.** Every statement has a `LIMIT` and a time window:
   - activity ≤ 7 days and ≤ 100 rows;
   - Now and Next ≤ 12;
   - history ≤ 50;
   - artifacts ≤ 100 per page.
3. **Cached.**
   - The store's existing `onCommit` hook (`createRequestStore({onCommit})`) bumps an in-memory version per touched project. The writers name the projects they touched.
   - `work:counts`, `work:home`, `work:project` and the artifact counts are memoized per `(read, project, version)`, with ≤ 64 entries LRU.
   - The Needs-you count per project is memoized for 15 s and invalidated on the existing needs-you hints. It is the same read the sidebar already pays for today; nothing new is computed.
   - The routines' next-run list is cached 60 s.
4. **Pushed, not polled.** Clients refetch on `work.changed` / `artifacts.changed`, coalesced to 1/s per project (A9.4), so an idle screen costs nothing.
5. **Writers are small.** Each writer is one short transaction per run start or end, artifact or mark. At today's volume that's ~100 writes per day per busy project, against the tracker's ~1,900 events/day.
6. **Model calls are serial and capped:** one at a time, ≤ 2 per 60 s pass, ≤ 60 per day.
7. **Forge calls are capped:** ≤ 1 per ended run with commits, plus ≤ 20 per 10 min catch-up, through the existing adapters (rate limit handled by `ForgeRateLimitedError`; on a rate limit the pass stops).
8. **The one-time backfills run at boot, off the request path:** jobs JSON in the worker (`dbTasks.mjs` pattern), artifacts from small files.

---

## 10. Build order

Sizes: S ≈ 1 day, M ≈ 2–3 days. Run targeted tests while iterating and the full check once, on Freestyle (`fs-run.sh`), never on this box.

| # | Piece | Size | Depends on | Parallel with |
|---|---|---|---|---|
| **W0** | Schema: every table and index of this spec, `work_meta`, the per-project version hook, query-plan test harness (A9.1) | S | phase 0 merged | — |
| **W1** | Item on every run: `bindRun`, R0–R6, `item_run` writers and end hook, handoff refusal, `item` on `delegate` / `agent_start_task` / routines, guidance lines, backfill (A1.*) | M | W0 | W2, W5a |
| **W2** | Artifact record core: writers for `send_file` / `serve_page`, `for_user`, supersede, seen / dismiss, `artifacts:ready` / `all` / `get`, backfill (A2.1–A2.6, A2.9) | M | W0 (item binding reads `item_run_session`; before W1 lands rows have no item) | W1, W5a |
| **W3** | Status + counts + home: `work:counts`, `work:home`, status rule, `work:looked` + seed, `workWords.mjs` (A3.2–A3.3, A4.*) | S | W1 | W4 (after W1), W5b |
| **W4** | Feed + task panel: `work:project`, `work:activity`, `work:item`, model per row (A3.1, A3.4–A3.5) | M | W1, W3's version hook | W3, W6 |
| **W5a** | Context engine: `context_text`, writer pass, `context-text` work type, cap, facts check, redaction, fallback (A5.2–A5.7) | M | W0 | W1, W2 |
| **W5b** | Context wiring: artifacts (on record) and Needs you (five raise sites, `contextKey`, `needs:context`) (A5.1) | S | W5a, W2 | W3, W4 |
| **W6** | `deliver` tool + PR artifacts (A2.7–A2.8) | S–M | W2 | W4 |
| **W7** | Load gate: 10× fixture, p95 measurement, hint coalescing (A9.2–A9.4); real-data gate script `scripts/work-modes/coverage-gate.mjs` (A1.11) | S | all | — |

- **Highest value first:** W1 fixes classification at the source and is what every screen counts. W2 is the other new thing the founder sees (Ready).
- **Total:** about 14–18 days of one builder; about 8–10 elapsed with two builders on the parallel lanes.
- **When W1 ships:** create a routine (user rule "we'll check later") for the A1.11 gate. Run it daily for 7 days. It reports the share of runs with an item and the filed items per project per day against the 24/day topic baseline; a share < 99 % or filed items > 24/day on any project is a finding.

---

## 11. Risks

| Risk | Effect | Mitigation |
|---|---|---|
| **Main-thread load** | A slow read stalls every client of an already overloaded server | §9; A9.1 fails the build on a table scan; A9.2 measures at 10×; caches + push hints; no JSON-store parse per request |
| **Item explosion** | Auto-filed items replace topics as noise (Envie: 24 topics/day) | Dedupe on title; R2/R3 inherit before filing; R6 stops chasing of finished items; routine runs share one item; the gate reports filed/day and a routine watches it (§10) |
| **Wrong item** | A run shown under the wrong work | Named item is checked (A1.3); no rule reads the message; the lead can re-file through the tracker (`mergeInto` exists) |
| **Two stores, no shared transaction** | Job record (JSON) and `item_run` (SQLite) disagree after a crash | Binding runs after the record is persisted; `itemPending` + sweep; reconcile settles live rows whose record is terminal or gone (`lost`) |
| **Lead noise from R6 interplay** | An item flips open/active often, waking the sorter | The R6 `state-set` never sets `sort_due_at` and an open item with a priority has no chase window (`windowOf`), so a flip wakes neither the sorter nor the chaser; A1.8 plus a test asserting no sorter wake |
| **Model text wrong or leaking** | A context panel states something false or shows a secret | Facts check on numbers and dates; option labels must match; redaction before the call; sources listed in the footer; fallback to the agent's own words |
| **Budget pressure** | Context calls crowd out tracker work on a busy day | Its own `continuous` work type below `essential`; hard 60/day cap; fallback, never a wait on click |
| **Forge rate limits** | PR artifacts late or missing | Bounded catch-up; stop on rate limit; PRs stay findable on the item (code versions) |
| **Phase 0 slips** | Topics keep being created alongside items | W1 is independent of topics; it adds no topic writes and reads none |
| **Retention mismatch** | Old history loses its model | `item_run` keeps agent and model durably; backfill fills what the job store still has |

---

## 12. Open questions (real ones only)

1. **Auto-filed items that finished:** should an item the box filed (R4), whose only run ended `done` and which nobody touched for 7 days, close itself (`state-set` done, by `runs`)? **Recommended: no.** The lead closes it; R6 already stops chasing. This is revisited with the A1.11 numbers after a week.
2. **What counts as "for you":** round 7 open question 1. This spec uses the recommended answer: tied to a request you made, or a lead reply to you, or an explicit `notify` / `deliver`. Everything delivered would roughly double Ready (every reviewer screenshot).
3. **Context text budget class:** `continuous` (recommended; may fall back on busy days), or `essential` like tracker work (always written, competes with real tasks for the money cap)?

Not open, taken from the approved design: Needs you ranks above Failed (round 6 Q1); "Show where it started" is built (round 4 Q2: the request link exists, scrolling is UI); history uses `item_event` plus `item_run`, so no separate activity table is needed (round 4 Q3, resolved by `item_run`).

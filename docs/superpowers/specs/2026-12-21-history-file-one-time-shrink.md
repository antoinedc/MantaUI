# The conversation history file gives its free space back to the disk — spec

Status: for @dev, checked by @reviewer. No screens to design (one sentence of wording, no new control). Review rounds: 0.
Tracker: #194 (filed as "garbage-collect the history file and its WAL weekly") and #95 (one-time shrink after retention). This spec
covers both; the tech check recommended folding #194 into #95.
Builds on: tech check `docs/reviews/2026-12-21-fix-design-history-db-gc.md` (branch `needs-tech-check-garbage-collect`, 087d6ce7:
no weekly vacuum, no WAL work, one offline rebuild); retention spec `docs/superpowers/specs/2026-12-18-conversation-history-retention.md`
(#93, commit c8996ecb, not yet on main: removes conversations idle 30 days and not open); the existing OpenCode upgrade machinery
(free-space preflight, clean stop and start of opencode, durable step state, the old-history "reclaim" that deletes a file
after a copy); the shared history reader that every Manta reader goes through.

## 1. Problem

**Story.** On 2026-12-21 the dev box's conversation history file was 14.4 GB and growing ~0.4 GB a day, on a data volume that is
86 % full (28 GB free). Retention (#93) will soon remove the ~half of it that nobody has touched for 30 days. But removing
conversations only marks space inside the file as free for opencode to reuse: the file stops growing, it does not get smaller.
The ~7 GB that retention frees stays allocated to the file forever. A user whose disk is already tight gets nothing back, and the
only way to get it back today is a person stopping opencode and rebuilding the file by hand.

**The request as filed** was a weekly vacuum of the file and its WAL. The tech check measured why that is the wrong tool:
- a weekly in-place vacuum stalls every chat for the length of the rebuild, writes about the whole file again each week, and
  once retention runs there is almost nothing left to reclaim (freed space is reused by new conversations);
- the WAL (225 MB, ~1.5 % of the file) is a high-water mark that resets every time opencode restarts; it needs no work.
So the problem behind the request is "the backlog retention frees never comes back to the disk", and it is a one-off.

**Who has it.** Every box that has run long enough to build a backlog before retention ships. Biggest on boxes that run many
background agents (the dev box). After the first shrink, retention keeps the file flat and the condition does not come back.

**What users do today.** Nothing: the file only grows. After #93 ships, it stops growing but keeps its size.

**How we'll know it worked.**
- Outcome (dev box): within 7 days after retention's first pass leaves at least 25 % of the file free, the file is rebuilt once
  and its size drops to the space actually in use plus at most 5 %. Expected from today's numbers: ~14 GB → ~7–8 GB
  [unverified: assumes the bytes retention frees track its share of messages, 45–55 %].
- Guardrails: no conversation lost (row counts per table identical before and after); opencode unavailable for at most the
  measured rebuild time plus 5 minutes, once; no rebuild while a turn or background job is running; zero runs of an in-place
  vacuum on the live file.

## 2. Appetite

Small: one PR, server only, 3–4 days including a measured run on a copy of the dev-box file on a remote VM. That rules out:
- any recurring vacuum, `auto_vacuum`, incremental vacuum, or WAL truncation (tech check options A, B, D: rejected);
- any new setting, button, confirmation or notification (none approved; §10 Q2);
- a new blocking screen on the clients (the upgrade gate is for version upgrades and offers roll-back; it does not fit);
- shrinking anything else (undo snapshots, the dev box's second copy of the history: #92 owns those).

## 3. Scope

**In**
- The box decides by itself when a rebuild is worth it (enough free space inside the file), safe (enough free disk) and quiet
  (night, nothing running), then rebuilds the history file into a fresh copy, checks it, swaps it in, and deletes the old one.
- Any failure leaves the original file in place and opencode running on it.
- Arrives with the normal update; nothing to do for existing users. On a box where nothing is free inside the file (no
  retention yet, or a young box) it never runs.

**Out (no-gos)**
- A weekly or other recurring vacuum: weekly downtime for near-zero gain once retention runs (tech check, option A).
- Making Manta a writer of the live history file in any form (vacuum, checkpoints, pragmas): opencode stays its only writer.
- Any WAL work: it resets on every opencode restart and is bounded at ~1.5 % of the file.
- A user-facing control or a size display (§10 Q2).

**Accepted limits**
- A box whose disk is too full to hold a second copy of the live content never shrinks. → It still stops growing (#93); the
  skip is logged with the space needed. Acceptable: the alternative (rebuilding in place) is the risky path we rejected.
- A box that is never idle at night (always a running job) never shrinks. → Logged on each skipped night; the 14-day check (§11)
  catches it on the dev box. Acceptable for v1; widening the window is a one-line change later.
- Routines or schedules due during the rebuild start late, after opencode is back (the box already pauses them in upgrade mode).
- A message sent from a client during the rebuild is refused with a sentence (FR-007); it is not queued. At night with nothing
  running this is rare, and the sentence says to retry in a few minutes.
- Another process outside Manta that keeps the old file open (e.g. the dev box's token-report tool) keeps the old file's space
  in use until it closes the file. Dev-box only; not part of the product.

## 4. Options

1. **One offline rebuild into a new file, then swap (chosen; tech check option C).** Gives back the backlog exactly once, never
   rewrites the live file in place, a failure is a no-op.
2. **Weekly vacuum (as requested).** Rejected: weekly outage, rewrites the whole file through the WAL (a contributor saw 56 GB of
   WAL from a 104 GB opencode file without finishing), reclaims ~nothing once retention runs.
3. **Offer it as a button in Settings (like the existing "Old conversation history" reclaim row).** Lets the user pick the moment,
   but needs a new control nobody approved and does nothing on boxes nobody watches. Kept as an unapproved proposal (Q2).

## 5. User stories

**US-1 (P1) The backlog comes back to the disk, once.**
Given a history file with at least 25 % and at least 1 GB of free space inside it, enough free disk (FR-003), and a quiet night
(FR-004), When the box's nightly check runs, Then opencode is stopped cleanly, the file is rebuilt into a new file, checked, swapped
in, opencode is started on it and answers, and the old file is deleted; And the file on disk is at most 5 % larger than the space
in use before the rebuild; And every conversation opens as before.

**US-2 (P1) Nothing is lost when something goes wrong.**
Given a rebuild in progress, When any step before the swap fails (disk full, the check finds a difference, opencode won't stop
cleanly, the time budget runs out, the box restarts mid-way), Then opencode runs on the untouched original file, the partial new
file is deleted, the reason is in the box log, and the next attempt waits at least 7 days; And the original file is never modified.

**US-3 (P1) It never interrupts work.**
Given a turn running, a message queued, a background job or agent task running, or a question waiting on the user, When the nightly
check runs, Then it does not stop opencode that night and logs "busy"; And a box that is busy every night simply never shrinks.

**US-4 (P1) Boxes that don't need it are untouched.**
Given a history file with less than 25 % or less than 1 GB free inside it (every box before retention's first pass, every young
box), When the nightly check runs, Then nothing is stopped and nothing is written; And it logs at most one line a day.

**US-5 (P2) Someone opening the app during the rebuild knows why.**
Given a rebuild in progress, When a user sends a message or opens a conversation from the desktop or iPhone, Then they see "Your box
is compacting its conversation history. Try again in a few minutes." And not a generic error or an endless spinner.

## 6. Requirements

- **FR-001 When it's worth it.** The rebuild is considered only when the free space inside the history file is at least **25 %** of
  the file and at least **1 GB**, and no rebuild ran (or failed) in the last **7 days**. Read from the file's own page counts,
  read-only.
- **FR-002 One file, the right file.** It acts on the file opencode actually uses (the same resolution every Manta reader uses,
  symlinks followed to the real file), and writes the new file in the same directory as the real file.
- **FR-003 Enough disk.** Before stopping anything: free space on that file's volume ≥ the space in use inside the file × 1.1 +
  1 GB. Otherwise skip, log the need and what's free, retry the next night.
- **FR-004 Quiet time.** Starts only between 02:00 and 05:00 box local time and only when nothing in US-3 is running. If something
  starts between the check and the stop, it waits as the upgrade's stop step does today (≤ 60 s for running turns), else skips.
- **FR-005 Order, and the checks before the swap.** Stop opencode cleanly; confirm its WAL file is gone (a clean close); close every
  Manta reader of the file; rebuild into a new file with SQLite's `VACUUM INTO` (never a plain vacuum, never while opencode runs);
  check the new file (integrity check passes; row count of every table equal to the original); atomically rename it over the
  original; start opencode; wait until it answers; reopen the readers; delete the old file. A WAL file still present after the stop
  means an unclean stop: skip, start opencode, log.
- **FR-006 Time budget.** If the rebuild has not finished within **max(10 min, 3 × the time measured for this box size on the copy
  run)** [set from the measurement in §7: max(10 min, 3 × in-use bytes ÷ 20 MB/s)], it is abandoned per US-2.
- **FR-007 What clients see.** While the rebuild runs, a request that needs opencode answers with the sentence in US-5.
  Error body class: **class 1** (reaches the user's screen): a fixed safe sentence, nothing from the underlying error.
- **FR-008 Survives a restart.** Progress is recorded in a small state file under the box's state directory; after a manta-server
  restart mid-rebuild, the box ends in the US-2 state (original in place, opencode running, partial file removed), or, if the swap
  already happened, finishes the start-and-delete steps.
- **FR-009 Log.** One line per nightly decision (ran / skipped and why: not worth it, not enough disk, busy, outside window, cooling
  down) with file size, space in use, free disk; one line per completed rebuild with sizes before and after and downtime. No
  conversation content.
- **FR-010 Update path.** Ships with the normal update. No setting, no migration, no manual step. Release notes say in one sentence
  that the box may pause for a few minutes one night to give back disk space freed by the 30-day clean-up.

## 7. Technical approach (high level)

- **Reuse, don't rebuild:** the upgrade machinery already does a free-space preflight, a clean stop and start of opencode across
  Linux and macOS service managers, durable step state that resumes after a crash, and pausing of the scheduler and background
  pollers. The shrink is a short sibling flow on those parts, not a new state machine. It must not put the box in *upgrade* mode
  (clients would show "Upgrading your box" with a roll-back offer).
- **The rebuild:** `VACUUM INTO` through the box's built-in SQLite (already used by the server) on the stopped file. It reads one
  consistent snapshot and never writes the source. The existing sqlite backup used by the V2 copy does *not* shrink (it copies free
  pages too), so it is not the tool.
- **Readers:** every Manta reader of the history file (the shared reader, the background read worker, the search index) must close
  its handle before the swap and reopen after; a reader left on the old file would read stale history and keep the old file's
  space in use.
- **Before building (tech check item 5, re-confirmed):** no Manta store keeps rowids of the history file (a rebuild may renumber
  rowids of tables without an integer primary key). The tech check's grep of the server found none.
- **Measured (2026-12-21, build step 1):** on a throwaway VM (8 vCPU, 16 GB RAM), with `scripts/opencode-v2/shrink-measure.mjs` on a SYNTHETIC history file (V2 tables, message sizes like a real history, every other conversation
  deleted): a 21.3 GB file, 49 % free, 10.7 GB in use → `VACUUM INTO` + integrity check + row counts took **89 s** (120 MB/s of live content), peak extra disk 10.7 GB (the new file, 10.69 GB: 0.5 % above the space in use; no temp
  files); a 1 GB file (in page cache) 3 s (180 MB/s). Deviation from the first draft: the dev-box file itself was NOT copied to a VM (private conversations on an outside host, 14 GB to move); the synthetic file has the same
  shape. **FR-006 budget:** max(10 min, 3 × in-use bytes ÷ 20 MB/s): the rate is 6× below the measured one because the box's history sits on a network volume that was not measured. A 7 GB rebuild gets 17.5 min. Revisit with
  the first real run (its time is in the log line).
- **Tests:** pure decision logic with injected facts (worth it / not; disk enough / not; window; busy; cooldown); the failure paths
  of US-2 each leave the original untouched; a restart at each step ends in a safe state; file work only against the V2 test
  fixture and temporary directories, never the live file. Builds, full test suites and typechecks run on the remote VMs, not on
  the box.
- **No new route.** FR-007 is the existing request path answering with a new class-1 sentence while the rebuild runs.

## 8. Libraries considered

| Need | Chosen | Considered | Why rejected |
|---|---|---|---|
| Rebuild the file without free pages | SQLite `VACUUM INTO` via the server's built-in SQLite | Plain `VACUUM`; `auto_vacuum=INCREMENTAL`; SQLite online backup (used by the V2 copy); upstream opencode `db vacuum` (PR #43456) | Plain VACUUM rewrites the live file through the WAL and needs up to 2× free space; auto_vacuum needs a rebuild first, fragments, and makes Manta a writer; backup copies free pages so doesn't shrink; the upstream PR was auto-closed unmerged 2026-09-19. Sources: sqlite.org/lang_vacuum and sqlite.org/wal (research library entry "SQLite WAL file size and VACUUM INTO behaviour", 0 days old; "OpenCode history database growth…", 3 days old). |
| Stop/start opencode, free-space check, durable steps | The box's existing upgrade machinery | systemd timer / cron script | An outside script can't see running turns, jobs or the readers, and would duplicate the service handling for macOS. |
| Third-party cleaners | none | opencode-prune (bash, 0 stars, no licence), opencode-db-cleaner (PowerShell, 0 stars, MIT) — library entry, 3 days old | Write the database directly while opencode runs; unmaintained. |

No new dependency.

## 9. Risks and rabbit holes

1. **A reader keeps the old file open** → stale history and no space freed. Mitigated by FR-005 (close/reopen) and a test that the
   readers point at the new file after the swap.
2. **Rebuild takes much longer than expected on a big file** → a long outage. Mitigated by the measured budget (FR-006) and the
   abandon path (US-2); measure before building.
3. **Something else holds a conversation in the file that a check can't see** (e.g. opencode's own data outside its tables).
   Mitigated by the full integrity check plus per-table row counts; any difference abandons.

## 10. Open questions

- **Q1 (not blocking):** thresholds 25 % / 1 GB / 7-day cooldown / 02:00–05:00. Recommendation: ship these; revisit after the dev
  box's first run (§11).
- **Q2 (not blocking; unapproved proposal, not scope):** show the history size in Settings, or let the user trigger the shrink
  (like the old-history reclaim row). Recommendation: not in v1; the box decides on its own, and nothing here needs the user.
- **Q3 (not blocking):** tracker hygiene: #194 and #95 are the same work after the tech check. Recommendation: the sorter merges one
  into the other; this spec serves both.
- **Assumption:** retention (#93) ships first in practice. The build does not depend on it (without retention the file has no free
  space and FR-001 never triggers), so they can be built in parallel.
- **Assumption [unverified]:** the rebuild of ~7 GB of live content takes minutes on the dev-box volume (to be measured, §7).

## 11. Measurement after release (for the lead to turn into a scheduled check)

Daily for 14 days after the dev box has both retention and this release, read-only, on the dev box:
- the history file size; `PRAGMA page_count` and `PRAGMA freelist_count` (space in use = (page_count − freelist_count) × 4096);
- the box log lines from FR-009 (ran / skipped and why);
- `grep -h STALL ~/.manta/stall-recorder/*.log` for the night of the rebuild.
Baseline 2026-12-21: 14.38 GB, 3,509,725 pages, 698 free pages; WAL 225 MB. **Thresholds:** retention's first pass done and free
share ≥ 25 % for 7 nights with no rebuild → find the skip reason in the log (busy every night or not enough disk); after a rebuild,
file > space in use × 1.05, or any row-count mismatch logged, or opencode down longer than FR-006's budget → stop and fix.

## 12. Hand-off

- **Goal:** once retention has freed the backlog, the box gives that space back to the disk by itself, in one quiet offline
  rebuild, without ever risking the original file. Server only; no new control.
- **Must keep:** opencode is the only writer of the live file; the original is never modified and stays in place on any failure;
  nothing runs while a turn, job or question is live; no recurring vacuum and no WAL work; class-1 sentence for clients during
  the rebuild.
- **Acceptance criteria:** US-1 … US-5 and FR-001 … FR-010.
- **Accepted limits:** §3.
- **Spec:** `docs/superpowers/specs/2026-12-21-history-file-one-time-shrink.md`.
- **How to check:** unit tests for the decision logic and each failure path; a run on a remote VM against a copy of the dev-box
  file (half its conversations deleted first) that measures time and peak disk and proves row counts match; after release, §11.
  Builds, full test suites and typechecks run on the remote VMs, not on the box.
- **Blocking before build:** nothing. Measure the rebuild time on the copy as the first build step and write the FR-006 number
  into this spec.

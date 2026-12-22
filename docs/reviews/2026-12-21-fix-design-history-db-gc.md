# Fix design: garbage-collecting the opencode history file and its WAL (#194) — 2026-12-21

Author: @tech-lead (tech check). Reviewed: `origin/main` @ 4657123b; spec `docs/superpowers/specs/2026-12-18-conversation-history-retention.md`
(c8996ecb, #93); triage `docs/reviews/2026-12-18-fix-design-data-volume.md` (96c3b934, #92); the live dev-box history file, read-only.
Related items: #93 (retention, in tech check), #95 (one-time shrink, needs spec), #192 (weekly disk audit), #78/#87 (root disk).

**Choice: no weekly vacuum and no WAL work. #194 splits cleanly into two items that already exist: growth stops with #93's
retention; disk comes back with #95's one-time offline rebuild (`VACUUM INTO` + swap, opencode stopped), run once after the
retention backlog is cleared. Recommend merging #194 into #95.**

## Measured today (read-only, 2026-12-21 09:30 CET)

| Fact | Value | How |
|---|---|---|
| History file | 14.38 GB (3,509,725 pages × 4 KiB) | `PRAGMA page_count`, `ls` |
| Free pages inside it | 698 (2.8 MB) | `PRAGMA freelist_count` — still nothing is ever deleted |
| Growth since 2026-12-18 | +293,093 pages = +1.2 GB in 3 days (~0.4 GB/day) | baseline 3,216,632 pages in the #93 spec §11 |
| WAL | 225 MB, unchanged over the sampled minutes | `stat` ×3 |
| opencode last (re)start | 2026-12-20 17:59 CET | service `ActiveEnterTimestamp` |
| `auto_vacuum` | 0 (none); `journal_size_limit` −1 (WAL never truncated by checkpoints) | pragmas; opencode 2.0.30 binary sets only `journal_mode=WAL`, `synchronous=NORMAL`, `busy_timeout=5000`, `cache_size`, `foreign_keys` |
| Where the file lives | the **data volume** (`/dev/sdb`, 197 GB, 86 % used, **28 GB free**), via `~/.local/share` → `relocated/opencode-home` | `readlink -f`, `df` |
| Root disk | 95 % (3.9 GB free) | `df /` |
| Schema | text primary keys, no FTS or other rowid-keyed tables | `sqlite_master` |

**Correction to the filing:** the history file is not on the root disk. Shrinking or deleting it frees the data volume
(86 %), not root (95 %). Root's problem is #78 / #87, unchanged by this item.

## Problem and root cause

1. **Growth** — CONFIRMED: no conversation is ever removed (free list 698 pages). This is exactly #93's subject; its spec
   (30 idle days, not open → removed through opencode's own delete) is the fix. Nothing to add here.
2. **The file never shrinks** — CONFIRMED by SQLite's design: deleting rows only marks pages free for reuse; the file
   gets smaller only by a rebuild (VACUUM) or with `auto_vacuum`, which on an existing file needs one rebuild to switch on
   (sqlite.org/lang_vacuum, fetched 2026-12-21). This is #95.
3. **WAL at 225 MB** — CONFIRMED as a high-water mark, not a leak. The WAL is reused from its start after each complete
   checkpoint and only truncated if `journal_size_limit` is set (it isn't); it grows past the normal ~4 MB only while a
   long read transaction or a big write stops checkpoints from completing (sqlite.org/wal §6, fetched 2026-12-21). It
   reached 225 MB within 16 h of the last restart, and is deleted when opencode closes the file cleanly (every update or
   restart). HYPOTHESIS for the trigger: long full-table reads (e.g. ad-hoc agent queries scanning the whole message
   table; one such read-only node process was open at the time of measurement). Cost: ~1.5 % of the file, bounded,
   self-resetting.

## Options

| Option | Right? | Cost / limits | Fit | Build / run | Verdict |
|---|---|---|---|---|---|
| A. Weekly plain `VACUUM` (as filed) | Shrinks only what retention freed that week; in steady state retention frees ≈ what new work adds and the free pages are reused anyway, so the weekly gain is ≈ the slack (near zero) | Takes the write lock for the whole rebuild: every chat stalls (opencode's busy timeout is 5 s, then errors). In WAL mode it writes ~the whole file into the WAL: a contributor saw 56 GB of WAL from a 104 GB DB without finishing (library entry, 3 days old). Needs up to 2× the file free | Breaks "Manta never writes the history" | Weekly downtime, weekly 7–14 GB of disk writes | **Rejected** |
| B. Switch on `auto_vacuum=INCREMENTAL` (one rebuild), then `PRAGMA incremental_vacuum` periodically | Returns freed pages to the OS in small steps | Still one full rebuild first; every later step is a write from Manta into opencode's file; auto_vacuum adds fragmentation and never compacts half-empty pages (lang_vacuum §3); reclaims only slack that retention would reuse | Manta becomes a second writer of opencode's file | New background writer to monitor | **Rejected** |
| C. One-time offline rebuild after the backlog clears: stop opencode, `VACUUM INTO` a new file beside the old, integrity check, swap, start (#95) | Gives back the one-off backlog (~45–55 % of today's file, if bytes track message counts — unverified) exactly once; after that retention keeps the file flat | Needs free space ≥ the live content (~6.5–8 GB after #93's first pass; 28 GB free on the volume today → fits on the dev box). `VACUUM INTO` reads one consistent snapshot and never touches the source file or its WAL (lang_vacuum §2.1). Downtime ≈ time to copy the live content once (minutes; unverified, measure on a copy) | Uses the box's existing stop/upgrade machinery; opencode stays the only writer of the live file | One run per box, no ongoing cost | **Chosen (= #95)** |
| D. Manta forces `wal_checkpoint(TRUNCATE)` / sets `journal_size_limit` | Caps the WAL | A writer from Manta into opencode's file; TRUNCATE checkpoints block readers while they run; saves ≤ 225 MB | Breaks the read-only rule for 1.5 % of the problem | — | **Rejected**; the restart already resets it |

## Choice and why

Growth is a retention problem (#93), not a garbage-collection problem: once old conversations are removed, opencode reuses
the freed pages and the file plateaus without any vacuum. The only space a vacuum can give back is the one-off backlog,
so it runs once (#95), offline, with `VACUUM INTO` so the live file and its WAL are never rewritten in place. A recurring
vacuum would cost a weekly outage for almost nothing. The WAL needs no work.

## Constraints #95's spec must carry (the tech check of this item)

1. Runs only after #93's first pass reports the backlog done, and only when the free-page share is large enough to be
   worth an outage (the spec picks the number from the first-pass result, not today's guess).
2. Order: stop opencode cleanly (its last close checkpoints and removes the WAL) → `VACUUM INTO` a new file on the same
   volume → `PRAGMA integrity_check` + row counts per table equal to the old file → atomic rename → start → keep the old
   file until opencode answers, then delete it. Any failure before the rename: start opencode on the untouched old file,
   delete the partial new one.
3. Free-space gate before stopping anything: free ≥ (page_count − freelist_count) × page_size plus a margin; otherwise skip
   and log the reason (keep-when-unsure, like #93 US-5).
4. Never run plain `VACUUM` on the live file; never while opencode is up.
5. Check before building: no reader in Manta stores rowids of the history file (VACUUM may renumber rowids of tables without
   an integer primary key; relative order is kept). Today's grep of `src/server` finds none; opencode itself only uses
   `ORDER BY rowid`, which survives.
6. Measure the downtime on a copy of the dev-box file on a remote VM, not on the box.

## Guardrail to add to #93's tech check (its first pass is a long burst of deletes)

Watch the WAL and the volume's free space during the copy run: deletes are small transactions, but if a long reader
starves checkpoints the WAL holds every delete until it ends. The pass should skip (keep-when-unsure) when free space on
the history file's volume is below a floor, and the copy run should report the WAL's peak.

## Decisions for the user

None new. The one-off shrink's outage (opencode stopped for minutes, once per box, after an update) belongs in #95's spec;
whether it runs unattended on users' boxes or only when offered is #95's product question.

## Unverified

- Bytes removed by #93 ≈ message share removed (45–55 %); measured on message counts only (#93 spec, 2026-12-18).
- Rebuild duration on the dev-box volume (assumed minutes for ~7 GB; measure on a copy).
- What held the WAL to 225 MB on 2026-12-20/21 (hypothesis above).

## Sources

- sqlite.org/lang_vacuum.html (fetched 2026-12-21): VACUUM INTO leaves the original unchanged; VACUUM needs up to 2× free
  space; auto_vacuum fragments and does not compact pages; VACUUM may change rowids.
- sqlite.org/wal.html (fetched 2026-12-21): checkpoint starvation by readers; WAL not truncated without
  `journal_size_limit`; WAL deleted on the last clean close.
- Research library "OpenCode history database growth: retention, pruning and SQLite space reclaim" (saved 2026-12-18,
  3 days old): 56 GB WAL from plain VACUUM on a 104 GB opencode DB; no upstream prune/vacuum.

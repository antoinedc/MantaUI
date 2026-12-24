# Old conversations are kept, compressed, in an archive — spec

Status: draft for @tech-lead's tech check (§10), then @dev, checked by @reviewer. No screens to design. Review rounds: 0.
Tracker: #93 (parent #92).
**Replaces** `2026-12-18-conversation-history-retention.md` (never on main): it deleted conversations after 30 idle days. The user
overruled that on 2026-12-24: **every conversation is kept and stays available for data analysis; disk is controlled by compacting,
compressing or archiving.** Don't build the old spec. Its tech check (`docs/reviews/2026-12-24-tech-check-history-retention.md`, branch
`93-tech-check-conversation-histo`) stays valid for pace, delete safety and the list of stores that hold a conversation id.
Builds on: the one-time shrink of the history file (`2026-12-21-history-file-one-time-shrink.md`, on main); OpenCode 2.6.7's own
export, import and delete of a conversation.

## 1. Problem

**Story.** The maintainer's dev box holds 16.35 GB of conversation history (24 Dec), growing 0.53 GB a day, with 7.9 GB free on that
disk. At that rate the disk is full in about two weeks, and a full disk stops chats, updates and the box itself. The obvious fix,
deleting old conversations, is not acceptable: the user analyses them. Today the choice is between a full disk and lost history.

**Why the file is so large.** It stores every message uncompressed, and nothing ever leaves it. There is almost no free space inside it,
so compacting it alone gives back nothing.

**Who has it.** Every box, more slowly than the dev box. Boxes that run many agents hit it first.

**What users do today.** Nothing, or delete conversations one at a time.

**How we'll know it worked** (dev box)
- The live history file grows at most 0.5 GB over the 14 days after the first pass (today: about 7.4 GB in 14 days).
- Live file and archive together grow at most 0.3 GB a day (today 0.53).
- Must not get worse: conversations live + archived never drops, except those the user deletes and Manta's own internal ones;
  chats don't freeze during the first pass (§6, FR-004).

**What this does not solve.** Keeping everything means disk use still grows, only slower. With an estimated 2.2× saving (§7), the dev box
would add about 0.24 GB a day, roughly 90 GB a year. A bigger or second disk is a later decision (Q2).

## 2. Appetite

Medium: one server-side project in two pull requests (first the archive with everything that reads it, switched off; then the mover that
fills it). It rules out:
- any new button, setting, page or notification;
- storing the archive off the box;
- changing OpenCode or how it stores live conversations;
- compressing conversations still in use.

## 3. Scope

**In**
- A conversation idle for **14 days** and not protected (FR-002) moves, whole, from the live history to a compressed archive on the same disk.
- Opening it or writing to it brings it back by itself, and it continues where it stopped.
- Search, usage figures and data analysis cover archived conversations as they do live ones.
- The existing one-time shrink then returns the freed space to the disk when there is room for it.
- Arrives with the normal update; nothing to do for existing users.

**Out (no-gos)**
- Deleting any conversation because of age or size. No fallback to it either: with too little disk, the mover stops (US-5).
- Manta writing to OpenCode's live file. Moving out and back goes through OpenCode only.
- A size display or an "Archived" label. Not approved, and nothing here needs one.
- The second copy some boxes keep for token reports, and OpenCode's undo copies: owned by #92.

**Accepted limits**
- Opening an archived conversation takes longer: about 1 s for 1,000 messages and 7.5 s for 23,000, measured on a test machine; a slower
  disk takes longer. → The app shows its usual loading state. Only after 14 quiet days.
- While a large one comes back, other chats wait: up to 0.7 s at 1,000 messages, 2.5 s at 23,000 (same test). → Rare, and shorter than the wait to move it out.
- Pictures shrink only by about a quarter. → They are already compressed.
- Someone who queries OpenCode's file directly sees only live conversations. → FR-007 gives one command that covers both.
- If a box returns to an older Manta release, archived conversations don't open until it updates again. → The archive is left untouched.
- A restored conversation counts as active again for 14 days.

## 4. Options

1. **Compressed archive, back on demand (chosen).** The only option that keeps everything, stops the live file growing, and leaves OpenCode
   in charge of its own file. Cost: every reader of the history must know about the archive.
2. **Compact the file only.** Rejected: there is nothing free inside to give back.
3. **Compress inside OpenCode's live file.** Rejected: OpenCode reads that text directly and could not read it compressed. The SQLite
   add-ons that hide this would have to be loaded by OpenCode, and their authors advise against trusting them with real data (§8).
4. **Compress at the disk level (btrfs, ZFS).** Rejected as the product answer: it needs a reformatted disk and administrator rights, and
   doesn't exist on every box. Still possible by hand on one box.
5. **At night, rebuild the live file without the old messages.** Avoids moving conversations one by one. Rejected: it needs
   repeated downtime and room for a second file each time, and an agent could continue a conversation whose messages are missing.
6. **Bigger disk only.** Delays the problem at full growth. May still be needed later (Q2).

**Why 14 days, not 30.** Nothing is lost either way, so the number only trades disk against a short wait. By message share on
18 Dec, 14 days moves about 75 % of the history and 30 days about 55 %. At today's growth the live part settles near 7.4 GB with 14 days and
16 GB with 30, which is today's size.

## 5. User stories

**US-1 (P1) Old conversations move without being lost.**
Given a conversation with two subagents, idle for 15 days and unprotected, When the mover runs, Then all three are in the archive, are gone from
OpenCode's live history, and every message's content is identical to before; And they still appear in every list that showed them; And nothing in
Manta treats them as deleted.

**US-2 (P1) Opening one just works.**
Given an archived conversation, When the user opens it on desktop or iPhone, or a person, agent, schedule or webhook writes to it, Then it comes
back with the same identity, messages, pictures, subagents and earlier parts, and a new message gets an answer that has the earlier messages as
context; And the user presses nothing extra.

**US-3 (P1) A failed return says so and loses nothing.**
Given an archived conversation that can't be brought back (OpenCode down, disk full, damaged record), When the user opens it, Then they see
"This conversation is archived and couldn't be opened right now. Nothing was deleted. Try again in a few minutes."; And the archived copy is
unchanged; And a message they were sending is not reported as sent.

**US-4 (P1) Analysis covers everything.**
Given conversations in both places, When the user searches, looks at usage, or an agent runs an analysis over a period, Then archived ones are
included with the same content and figures; And none is counted twice; And reading does not bring them back into the live history.

**US-5 (P1) When unsure or short of disk, nothing moves.**
Given the box can't read one of the facts it needs, or the disk would drop below 2 GB free, When a pass is due, Then nothing moves, the reason is in
the box's log, and it retries later; And nothing is deleted to make room.

**US-6 (P1) An interruption never loses a conversation.**
Given a move out or back in progress, When the box, OpenCode or the disk fails at any point, Then at least one complete copy exists, and the next pass
finishes or undoes the move; And the conversation shows once, not twice.

**US-7 (P2) Deleting still deletes.**
Given a conversation the user brought back from the archive, When they use "Delete session", Then no copy stays in the archive, subagents included.

## 6. Requirements

- **FR-001 What moves.** A whole tree (a conversation, its subagents, and all earlier and later parts of a continued conversation) whose newest activity
  anywhere is more than 14 days old, and in which nothing is protected.
- **FR-002 Protected.** Open in the sidebar; running or with a queued message; waiting on the user; part of an unfinished task, routine run or
  agent task; the target of an active schedule or webhook; a project's current chat. Manta's own internal conversations keep today's handling.
- **FR-003 Order of a move.** Write the compressed copy; make sure it is on disk; read it back and compare it with the live one; check again that it is unchanged
  and unprotected; only then let OpenCode remove the live one, deepest subagents first. Any difference: drop the copy, keep the live one. The
  removal is never cut short by a time limit (the tech check showed that leaves orphans).
- **FR-004 Pace.** As the tech check measured: one conversation at a time, read ahead, 2 s pause, at most 100 a pass, a pass every 5 minutes; a removal over 1 s ends
  the pass. Trees with a conversation over 1,000 messages wait until nothing runs, or else 02:00–05:00 box time, at most 5 a night.
  Chats may pause for about half a minute then. Not while the box upgrades or shrinks the file.
- **FR-005 Return.** Parents before subagents, checked against the archive before the archived copy is removed. Two simultaneous
  requests cause one return.
- **FR-006 Not a deletion, not news.** Moving out or back triggers none of what a deleted or new conversation triggers: records linked to it, its
  knowledge, snippets and task records stay; no notification is sent.
- **FR-007 Analysis access.** One documented, read-only command for agents runs a query over live and archived conversations together, with the table and
  column names used today. This is a command-line tool, not an app control.
- **FR-008 Everything kept.** The archive holds everything OpenCode stores for that conversation, including what its import doesn't bring back (§7).
  Damage to one record doesn't affect others.
- **FR-009 Where.** Next to the live history file, on the same disk, readable only by the box's user. No clean-up in Manta may touch it. An uninstall that
  keeps conversations keeps it.
- **FR-010 Error body.** US-3's sentence is **class 1** (a user reads it): fixed text, the cause goes to the log. FR-007's command returns the raw
  error (class 2: an agent reads it).
- **FR-011 Log.** One line per move out, return and skipped pass: id, message count, size before and after, duration or reason. No conversation text.
- **FR-012 Update path.** Starts by itself after the normal update. The release note says: "Conversations idle for two weeks are now stored compressed.
  Nothing is deleted; they open as before, sometimes a few seconds later."

## 7. Technical approach (high level)

**Checked for this spec** on a sandboxed OpenCode 2.6.7 with synthetic conversations (scripts in `docs/reviews/2026-12-24-history-archive/`):
- **Export, delete, import works.** A parent and a subagent came back with the same ids, parent link and dates of creation. All 21 messages had
  byte-identical content, a picture included, and a new prompt was answered.
- **What import changes:** the last-activity date becomes now, messages are renumbered, the short name changes, and the stored instruction state is dropped.
  OpenCode accepted a new message without that state. Not tested: a compacted, reverted or forked conversation.
- **Large ones:** 23,000 messages (273 MB) were accepted in one call. Removal right after import took 0.26 s; the tech check's 32 s on a
  large cold history is the figure to plan with.

**Saving, estimated.** Text cut from this repository, at the dev box's real message sizes, shrank 2.8× per message and 3.2× in groups of 60.
Picture data shrank 1.33×. With pictures at about 24 % of the history (22 Dec sample), that is about 2.2× overall. Real conversations may differ: §10, check 1.

**Parts touched**
- Every reader of the history goes through shared code today: text search, usage ledger, past-conversation lookup, knowledge index, corrections.
  They need one shared way to read both places, off the main thread, within the existing time budgets.
- Many parts ask "does this conversation exist?" and act on "no". That one shared answer must say "archived", not "missing".
- The archive's format is @tech-lead's choice, within FR-007 and FR-008.
- **No new route.** Opening and sending keep their routes; US-3's sentence is a new reason on the existing refusals.

**Dev box, disk room.** Moving about 11.5 GB of messages writes an archive of about 5 GB first. The live file doesn't get smaller, but new messages reuse the freed
space, so it stops growing from the first pass. The one-time shrink then needs about 6.4 GB free, which won't be there with 7.9 GB free today
unless other space is freed (OpenCode's undo copies held 7.5 GB on 22 Dec; their clean-up is on main). Until then the shrink skips, as designed.

## 8. Libraries considered

Fetched 2026-12-24.

| Need | Chosen | Considered | Why rejected |
|---|---|---|---|
| Compression | Zstandard built into Node (box runs Node 24) | `@mongodb-js/zstd` 8.0.0 (21 Dec 2026, Apache-2.0, 4.06 M downloads a week, 82 stars, last push 21 Dec 2026; dependency count not fetched) | A native add-on for something Node ships. Node 24 marks its Zstandard "experimental"; the format itself is standard. Brotli, also built in, is the stable fallback |
| Compressed SQLite | None: compress records ourselves in an ordinary file | [sqlite-zstd](https://github.com/phiresky/sqlite-zstd) (1,712 stars, LGPL-3.0, last push Jun 2025); [sqlite_zstd_vfs](https://github.com/mlin/sqlite_zstd_vfs) (208 stars, Apache-2.0, last push Nov 2026) | The first: "I wouldn't trust it with my data (yet)". The second: "USE AT YOUR OWN RISK", no WAL, Unix x86-64 oriented, while Macs are supported boxes. Neither is an npm package, so no download figures |
| Move out and back | OpenCode's own export, import, delete | Writing its file directly | OpenCode stays the only writer |
| Retention or archive in OpenCode | None exists | Upstream prune request #43456, closed unmerged (research library, 6 days old) | It deletes, too |

## 9. Risks

1. **Something treats "archived" as "deleted"** and drops linked data. Most likely failure. FR-006, and check 2 in §10.
2. **The archive becomes the only copy.** A bug there loses history for good. FR-003 and FR-008; ship the readers before the mover.
3. **The saving is smaller than estimated.** Then growth barely slows and Q2 comes sooner. Measured before the build.
4. **An OpenCode update changes import.** It says it accepts exports from earlier releases. The round-trip script must run at every version bump.

## 10. Tech check, before the build

1. **Real saving (blocking).** On the dev box, read-only, compress a random sample of at least 20,000 messages idle over 14 days, singly and grouped by
   conversation. Report sizes only; nothing leaves the box. **Below 1.8× overall, stop and come back:** the 0.3 GB a day target can't be met.
2. **Every door (blocking).** List everything that reads the history, asks whether a conversation exists, or reacts to its deletion or creation. Decide for each: read the
   archive, bring back, or protect. Start from the earlier tech check's store table.
3. **Hard cases (blocking).** Round trip of a compacted, a reverted, a forked and a continued conversation, and one whose folder is gone.
4. **Return time** of a 5,000-message conversation into a 15 GB history at the dev box's disk speed, on a test machine with synthetic data.
5. **Token-report copy on the dev box (agentsview):** does it drop conversations that leave the live file? If so, the lead decides before the mover runs there.

## 11. Open questions

- **Q1 (settled here, not blocking):** 14 idle days. Reason in §4; one number to change later.
- **Q2 (for the user, later, not blocking):** keeping everything needs more disk over time. Recommendation: decide on a bigger disk after 30 days of real figures.
- **Assumption:** "available for data analysis" means complete content, readable by agents and queries on the box, without waiting for a restore. [NEEDS CLARIFICATION: only if
  the user runs outside tools straight on OpenCode's file.]
- **Assumption:** other users' boxes have a similar mix of text and pictures. Not measured; boxes send no such data.

## 12. Measurement after release (the lead makes it a daily routine for 30 days)

On the dev box, read-only: size of the live file and the archive; pages in use and free in the live file; conversations live, archived and in total; log lines from
FR-011; `slow-probe` lines within 5 s of a move.
Baseline 24 Dec: 16.35 GB live, no archive, 26,642 conversations, +0.53 GB a day.
**Act when:** the total number of conversations drops without a user deletion → stop the mover at once. Live file up more than 0.5 GB in the 14 days after the first pass, or both together
over 0.3 GB a day → re-check the saving and the 14 days. Any failed return → investigate the same day. At day 30 → Q2 with real figures.

## 13. Hand-off

- **Goal:** old conversations take less room and stay fully available. Nothing is ever deleted for age or size.
- **Must keep:** OpenCode as the only writer of its file; today's behaviour of open, send, search, usage, "Delete session"; every protection in FR-002.
- **Acceptance criteria:** US-1 to US-7, FR-001 to FR-012. **Accepted limits:** §3.
- **How to check:** one keeping test per protection; one "can't read → nothing moves" test per fact; an interruption at each step of FR-003 and FR-005 leaves a complete copy; every door
  from check 2 tested with an archived conversation; search and usage totals identical before and after a move; the round-trip script on the real OpenCode; the earlier pace
  script adapted to the real mover. Tests never touch the live history. Heavy runs go to remote test machines.
- **Order:** readers and return first, mover second. The mover ships only when the first part is in the same or an earlier release.
- **Next:** @tech-lead (§10), then @dev, then @reviewer.

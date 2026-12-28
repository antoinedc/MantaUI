# Fix design: keep every conversation, control the disk (#93), 2026-12-24

**Choice:** conversations idle for 14 days move into a second SQLite file, gzipped message by message. Every reader sees both files as one history. Nothing is deleted for age or size.

Reviewed: main `ab294a18`, OpenCode 2.6.7. Product spec: `docs/superpowers/specs/2026-12-24-conversation-archive.md` (`cf57770b`, @product-manager, same day, same direction).
This is its tech check (section 10) and the build brief. **Where the two differ, section 4 here wins.** The delete-based spec of 18 Dec is dead.
Evidence and scripts: `docs/reviews/2026-12-24-history-archive/`.

## 1. Problem and root cause

CONFIRMED. OpenCode stores every message uncompressed and nothing ever leaves the file. Dev box: 16.6 GB, about 0.5 GB a day, free space inside 185 MB (1 %).
So compacting alone gives back nothing. Free disk today: **6.6 GB**.

## 2. Options

| Option | Keeps all, queryable? | Disk | Cost and risk | Verdict |
|---|---|---|---|---|
| **Second SQLite file, each message gzipped, joined at read time** | Yes, same SQL | 2.1x smaller | Three places open the history; one place sends requests to OpenCode | **Chosen** |
| Compress inside OpenCode's file | OpenCode itself can't read it any more | 2.1x | Breaks chats; Manta would write OpenCode's file | Rejected |
| Export to compressed files (JSON, Parquet) | Yes, but every search, usage and knowledge reader needs a second code path | 2.7x | More code, or a new dependency (DuckDB) | Rejected |
| Compact (VACUUM) now or weekly | Yes | About 1 % | Needs about 17 GB free, chats down meanwhile | Useless until messages have moved; then the existing one-time shrink does it |
| Delete the agentsview copy | **No, it loses data** | 6.6 GB | See section 3 | Rejected |
| Bigger disk only | Yes | None saved | Growth unchanged, users' boxes not helped | Useful next to this, not instead |

Grouping 60 messages per block would save 2.7x instead of 2.1x. Not taken: one message per row keeps the same SQL and the same indexes, and damage stays in one message. It can be repacked later.

## 3. What was measured

**Real saving** (dev box, read-only, sizes only). Two samples of about 20,000 random messages idle over 14 days: **gzip 2.09x and 2.14x**, zstd 2.07x and 2.15x. Above the 1.8x stop line.
22 % of the bytes are encoded pictures or similar, which barely shrink. gzip is chosen: same saving, marked stable in Node (zstd is still marked experimental, read 24 Dec), readable by any tool.

**What that gives on the dev box** (estimates: 65 % of 1.17 M messages are idle, 9.8 KB each)
- About 7.5 GB leaves the live file; the archive is about 3.6 GB plus indexes.
- Live and archive together grow about **0.25 GB a day** instead of 0.53.
- The live file stops growing at once, because new messages reuse the freed space. It gets smaller only when the one-time shrink has room (about 11 GB free).

**One history for every reader** (prototype, test machine)
- 11 typical reads over 26,000 conversations, 75 % archived: identical rows in all 11.
- 357 reader tests with *all* conversations archived: 329 pass. The 28 failures come from tests that edit or inspect the live file after the prototype moved its content, or that assert "no extra query". I read the reason of most, not all; the build must account for each.
- Speed, all in memory: single conversation under 1 ms; usage over 30 days 0.87 → 1.73 s; usage over 7 days unchanged; **full text search 1.6 → 11.8 s**. It runs in the background worker, and the archive needs half the disk reads, so a slow disk narrows the gap. Not measured.
- One trap: finding "the 200th message before a date" went from 0.01 to 438 ms, because SQLite unpacked all older messages first. A second view without the text column fixes it (0.18 ms).

**Coming back** (real OpenCode, scripted model; the return is built from the archived rows)
- Plain, compacted, reverted, forked, continued conversations and one whose folder is gone: same ids, byte-identical messages, same context for the model, and each answered a new message. Deleting a fork's source leaves the fork intact.
- The archived rows are exactly what OpenCode's own message list and export answer, so reads can be served from the archive.
- Lost on return: an undo that was started but not confirmed. Changed: last-activity date, short name, message numbering.
- An import shows no message, then all 20,000 at once, so it is one transaction. Killed 1.5 s into one: nothing left. A kill during the final write was not hit.
- **Return time into a 15 GB history at this box's disk speed:**

| Messages | Return takes | Other chats wait up to |
|---|---|---|
| 100 | 0.6 s | 0.2 s |
| 1,000 | 1.6 s | 1.1 s |
| 5,000 | **11.4 s** | **4.3 s** |

**Doors.** About 40 places ask "does this conversation still exist?" and act on "no". All use the same function, and every request to OpenCode passes one point, which already
has a hook for conversations that live elsewhere (the ones on remote machines). Answering there covers them all, so no list of doors has to be maintained.

**agentsview.** It is a tool of this box's owner, not part of Manta. It is **not redundant**: 24,221 of its 50,674 OpenCode conversations (608,514 messages) no longer exist in OpenCode.
It keeps conversations that leave the source, so archiving doesn't hurt it. It holds message text but no tool output, so it can't replace the archive either. Leave it alone.

**An old clean-up script on this box** (`opencode-prune`, hourly) deletes automation conversations older than 12 hours. It has been failing because it looks for the old file layout, so it deletes nothing today. It goes against the user's rule and should be switched off, not repaired.

## 4. Changes to the product spec

1. **Reading never brings a conversation back.** Opening shows it from the archive at once; the first message or any other change brings it back. The spec restored on opening, which costs a wait, pauses other chats, and lets background readers bring back hundreds.
2. **Not moved:** a conversation with an undo in progress (the import loses it), or with rows in an OpenCode table we don't archive (attachments, queued messages, automations, published artifacts). Logged as a count.
3. **Two releases, not one.** Readers and return ship first; the mover in the next release. One step back then never hides a conversation.
4. **Live wins.** A conversation in both files is read from the live one. No state to keep in sync: any interruption leaves it readable exactly once.
5. **"Deleted" is ignored for a conversation the archive holds.** One check where OpenCode's events enter, no memory needed after a restart. A user's own delete removes the archived copy first.

Everything else in the spec stands: 14 days, protections, order and pace of a move, no setting, no screen, the failure sentence.

## 5. Safe to interrupt?

Yes, by construction.

| Cut off | State | Next pass |
|---|---|---|
| While copying | Live complete, archive transaction rolled back | Copies again |
| After the copy, before or during OpenCode's delete | In both, or subagents archived and parent live; readers show each once | Compares again, then finishes. If the live one only gained newer messages, drops the copy; if it differs in any other way, keeps both |
| During a return | OpenCode's import is all or nothing | Imports again |
| After a return, before the archived copy goes | In both; live wins | Compares, then drops the copy, by the same rule |

Corrected 28 Dec (#907): this table said to drop the copy whenever the live one changed. After a return that came back different, the copy is the only faithful one.
The rule, and deletes that overlap a return: `docs/superpowers/specs/2026-12-28-archive-return-gaps.md`.

## 6. Rollout on this box

- The first pass writes about 4 GB with 6.6 GB free and stops at 2 GB free. It should fit, barely, and leaves too little for the shrink.
- **To get the space back:** free about 8 GB more first. The runbook's reserved-space command gives 6.5 GB (needs root), its yarn cache 3 GB. Then the shrink returns about 7 GB.
- Keeping everything still grows the disk by about 90 GB a year here. A larger disk (EUR 5.72 a month for 100 GB, price from 18 Dec, not rechecked) is a decision for the user after 30 days of figures, or sooner if the disk fills before this ships.

## 7. Risks

1. **The archive becomes the only copy.** Hence: compare every message byte for byte after the copy is on disk, before OpenCode deletes.
2. **An OpenCode update changes its import** (marked experimental). The archive stays readable without it; only continuing an old chat breaks. The round-trip script joins the checks of every OpenCode version bump.
3. **A new OpenCode column or table.** Unknown columns are added to the archive; a conversation with rows in an unknown table doesn't move.
4. **Slower full-history search.** Measured in the build at this box's disk speed, before the mover ships.

## 8. Libraries considered

Figures from the product spec, fetched 24 Dec 2026; Node pages read again the same day.

| Need | Chosen | Considered | Why not |
|---|---|---|---|
| Compression | gzip in Node | zstd in Node; `@mongodb-js/zstd` 8.0.0 (Apache-2.0, 4.06 M downloads a week) | Same saving here; marked experimental; a native add-on for nothing |
| Storage | SQLite in Node, already used (release candidate in Node 24) | DuckDB or Parquet | New dependency, second query path |
| Transparent compression | One small SQL function on Node's own API | sqlite-zstd (1,712 stars, LGPL-3.0, last push Jun 2025); sqlite_zstd_vfs (208 stars, Apache-2.0) | Their authors warn against trusting them with real data |
| Move and return | OpenCode's own delete and import | Writing its file | OpenCode stays the only writer |

## 9. Decisions for the user

None blocks the build. Later: a larger disk.

## 10. Unverified

- Search time over a large archive on a slow disk.
- Other boxes' mix of text and pictures.
- Attachment tables: empty on this box, so excluded from moving.

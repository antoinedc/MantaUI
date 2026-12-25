# Build brief for @dev: compressed conversation archive (#93)

**Goal.** Conversations idle for 14 days take half the disk and stay fully readable, searchable and continuable. Nothing is ever deleted for age or size.
User's words: "it's fine to compact/gzip whatever, but i want those conversations to be available for data analysis later."

**Two pull requests, two releases.** PR 1: archive, readers, return (no archive exists yet, so nothing changes). PR 2: the mover. PR 2 merges only once PR 1 is in a release.

## Read first
1. `docs/reviews/2026-12-24-fix-design-history-archive.md` (wins over the spec where they differ, section 4).
2. Spec `docs/superpowers/specs/2026-12-24-conversation-archive.md`: `git show cf57770b:<path>`. User stories, protections (FR-002), pace (FR-004), sentence (US-3), log (FR-011).
3. `git show 93-tech-check-conversation-histo:docs/reviews/2026-12-24-tech-check-history-retention.md`: pace, delete safety, the three extra protections. Not its goal.
4. `docs/reviews/2026-12-24-history-archive/overlay.mjs` (prototype to learn from, not to import), `hardcases.mjs`, `bench.mjs`.
5. Code: `opencodeDb.mjs` (`getDb`, `suspendDb`), `dbWorker.mjs`, `dbTasks.mjs` (`windowEdge`), `opencode.mjs` (`sendToOpencode`, `setSessionHost`), `src/coordinator/link/sessionHost.mjs`, `snapshotGc.mjs` (pattern for the mover), `historyShrink.mjs`, `handoff/engine.mjs` `chainOf`, `index.mjs` event pump. Repo notes: `opencode-v2-upgrade`, `chat-mode-server`.

## PR 1: archive, readers, return

**File.** `opencode-archive.db` beside the resolved live file (real path), mode 0600, only Manta writes it, only from a worker thread.
- `session_v2` and `session_message` with the live columns, `data` as a gzip blob; same indexes. A column the archive lacks is added; one the live file lacks reads as NULL.
- `side_row(session_id, tbl, row)`: the conversation's rows of `instruction_state`, `event_sequence` and `job`, gzipped JSON. Not read by the app; kept so nothing is lost.
- `info(session_id, json)`: OpenCode's own session record, needed by its import.

**One reader seam.** One function used by both places that open the history (`getDb`, `dbWorker`): attach the archive read-only and shadow the two tables with TEMP views over both files.
- Live wins: archive rows count only when the live file has no such conversation.
- A third view, `session_message_keys`, without `data`, and `windowEdge` uses it. Create it also when there is no archive.
- `CAST` the unpacked text to TEXT, name the columns explicitly. No archive file: plain tables, no extra work. An archive that can't be opened: log it, readers report "unavailable" as they do today, never a silently shorter history.
- A handle opened before the archive existed must pick it up. `suspendDb` closes both files. Maintenance code (`historyShrink`, `compactionRecent`) keeps opening the live file alone.

**One request seam** in `sendToOpencode`, next to the remote-machine check:
- Archived conversation, GET: answered from the archive, in OpenCode's shape. Session record; message list (order, limit, type, cursor); one message; inbox, forms, permissions as empty lists; children by parent. Any other GET counts as a change.
- Archived conversation, anything else: bring it back, then forward. DELETE: remove the archived tree's copy, bring nothing back, and make the normal "deleted" reactions run once.
- Session lists by folder include archived ones after the live ones.
- The archived-id lookup is in memory; a request for a live conversation gains no disk read.

**Return.** Whole tree (and chain), parents first, through `POST /api/experimental/session/import`, body built from the archived rows as `hardcases.mjs` does. Compare ids and content, then drop the copy.
One return per tree at a time; others wait for it. 409 "already exists" means compare, then finish. Failure: US-3's sentence (class 1), copy untouched, a message being sent is not reported as sent.

**Events.** One filter where OpenCode's events enter: "deleted" for a conversation the archive holds, and "created" for one being returned, reach no observer and no client.

**Analysis.** `manta history "<SQL>"`: read-only, both files, today's table and column names, JSON lines out, raw errors. Mention it in one line of `GUIDANCE.md` (regenerate `GUIDANCE.history`).

## PR 2: the mover
- Selection as a pure function over injected facts: FR-001, FR-002, plus active schedules, webhook targets, a project's current chat. **Not moved:** an undo in progress (`revert` set), or rows in any other table with a session id (attachments, inbox, automations, artifacts, unknown tables). A fact that can't be read: nothing moves.
- One tree: copy in one transaction with full sync → read back and compare every row byte for byte → check again it is unchanged and unprotected → OpenCode deletes, deepest subagents first, no time limit, never aborted.
- Pace from the tech check: read ahead, 2 s pause, 100 per pass, every 5 minutes; a delete over 1 s ends the pass; trees holding a conversation over 1,000 messages only when nothing runs, or 02:00 to 05:00, five a night.
- Not below 2 GB free after the next copy, not during an upgrade or a shrink. At start and before each pass, finish or undo what is in both files.
- FR-011 log lines. No conversation text in any log.

## Out of bounds
Deleting for age, size or lack of disk. Writing OpenCode's file. A setting, button, label, page or notification. Changing "Delete session". agentsview. Grouped compression. Restarting OpenCode.

## Done when
1. Every reader test also runs with its conversations archived and gives the same answer; each exception is listed with its reason. (The prototype had 28 of 357; explain all.)
2. `bench.mjs` queries: same rows from both layouts; `windowEdge` under 5 ms.
3. Request seam: each GET above compared with the real OpenCode's answer before archiving, paging included; every method that changes something brings it back once; two at once give one import.
4. A bulk background read of 500 archived conversations brings back none.
5. Cut off at every row of section 5 of the design: readable exactly once, and the next pass finishes it.
6. One keeping test per protection; one "can't read, nothing moves" test per fact.
7. After a move: links, knowledge, snippets, agent chats, task and routine records unchanged; no client event. After a user's delete of an archived conversation: no copy left, subagents included.
8. **Independent case** (not the dev box's): a continued conversation whose first part is 60 days old and whose newest part is 3 days old doesn't move; when all parts are idle it moves whole, and a message to the last part gets an answer with the earlier context.
9. A full disk during the copy: live untouched, no half archive.

**On Freestyle** (never on this box; never the live history): `hardcases.mjs` against the real OpenCode with the real code; the pace script driven by the real mover with `RIOPS=1000` on the synthetic 15 GB history, no delete over 2 s outside the large ones; full text search before and after at that disk speed, reported. While iterating run related tests only; full `npm test` and typecheck once at the end of each PR. Delete the machines.

**Libraries.** Use Node's gzip and SQLite; reasons in section 8 of the design. No new dependency.

**Release note (PR 2).** "Conversations idle for two weeks are now stored compressed. Nothing is deleted; they open as before."

**Report:** branch, commit, results per point, every deviation.
**On return:** send each PR's branch to @tech-lead for owner review.
**After PR 2 is live:** the lead starts a daily check for 30 days: conversations live + archived never drop without a user's delete (else stop the mover the same day); live file up at most 0.5 GB in 14 days; both together at most 0.3 GB a day; no `slow-probe` line within 5 s of a move.

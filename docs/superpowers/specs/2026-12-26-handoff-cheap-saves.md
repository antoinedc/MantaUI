# Handoffs: make a save cheap (26 December 2026)

Status: ready to build · Reviewed at `8d268c8c` · Builds on `2026-12-25-handoff-one-conversation.md` (sections 4, 8 to 12).

**Choice:** a finished handoff record moves to its own small file, written in the background. `handoffs.json` keeps its name and shape and holds only what is still moving, plus the links. It stays the only place where a step becomes durable, so crash safety does not change.

## 1. Cause: CONFIRMED

Every step of a handoff saves the whole store. `persist()` (`src/server/handoff/engine.mjs`) clones all of it, then `saveState` (`src/server/index.mjs:799`) turns it into indented text and rewrites the file. From "text ready" to "committed" that happens **13 times**: begin, fence, create, prepare, attempted, confirmed, mode, attached, link, ownership, arrivals, stop check, committed.

Measured on a copy of this box's file (21.9 MB, 738 records, Node 22, box under load):

| One save | Blocks the server | Then writes |
|---|---|---|
| Today, median of 7 | 774 ms (clone 475, text 299) | 173 ms |
| Proposed, median of 25 | **11 ms** (max 17) | 3 ms |

The timeline agrees. The steps that do almost nothing but save (link written, arrivals flushed, stop checked, committed) took 1.1, 1.2, 1.1 and 0.7 s. So about 13 of the 21 seconds are saves (13 x ~1.0 s). **The other ~8 s are OpenCode calls, tmux and moving the chat's background jobs.** This fix does not remove them; some will shorten because the server no longer freezes under them.

What fills the file:

| Part | Size | Read after the handoff is done? |
|---|---|---|
| Text of the 738 records | 10.6 MB | Yes (section 4) |
| Copy of the text in 380 confirmed sends | 6.1 MB | **No.** All 380 begin with their record's text |
| The agent's original draft (`internal.body`) | 4.0 MB | Only to write or retry the text |
| Everything else | about 0.7 MB | Yes |

Deleting only the unread copies would leave about 11 MB, so a save would still freeze the server for about 0.4 s, and it would grow again.

## 2. Options

| | Right, now and at 10x | Crash safety | Going back a version | Verdict |
|---|---|---|---|---|
| A. Only delete unread copies | No: about half the cost stays | Same | Safe | Rejected alone; the send copy is dropped as part of C |
| B. Everything in SQLite | Yes. One 30 KB row: 1.7 ms median, 9 ms worst | One transaction, good | The old version reads only `handoffs.json`, so links must also be exported there. Two sources of truth, and a merge when the box moves forward again | Rejected: speed is fine, going back is not |
| **C. Finished records in their own files** | Yes: 11 ms now, 30 ms with 10x the links | Unchanged: one atomic write still decides | Links and unfinished handoffs stay where the old version looks | **Chosen** |
| D. All records stay, only texts move out | Yes | Two files per step to keep in order | The old version shows blank suggestions and could start a chat with an empty message | Rejected: unsafe |
| E. Fewer saves in the commit | Hides the cost, still a freeze per save | Weakens restart recovery | Safe | Rejected: not needed at 11 ms |
| F. Clone and write in a worker thread | No: handing over the data is itself a full clone | Same | Safe | Rejected |

No new dependency. `lowdb` (8.0.3, 14 Dec 2026, deps.dev) also keeps a store as one JSON document, so it would not help. `node:sqlite` runs on the main thread ("All APIs exposed by this class execute synchronously", nodejs.org, read 26 Dec 2026); that is a cost here, not the reason for rejecting it. File writes reuse `src/server/jsonStore.mjs`.

## 3. The design

**One rule: a record leaves `handoffs.json` only once its own file is safely on disk and identical to it.**

| Moment | What happens |
|---|---|
| Save | In one synchronous step, take the state without the records whose file is current, as one compact string (no clone, no indentation). Write it atomically, as today |
| Filing, after a save has landed | Each finished record that was in that save goes to `~/.manta/handoff-records/<id>.json`, using **the exact bytes that just landed**. Background, never awaited by a handoff |
| A filed record changes (dismissed, retried, started) | It no longer matches its file, so the next save carries it whole again, together with everything else that changed. Later it is filed again |
| Start | Read the files, then `handoffs.json` on top: **the main file always wins** |
| A record is pruned | After the save without it has landed, its file is deleted. A crash in between brings it back until the next prune |

Details settled:

- **Finished** = not `requested`, `generating` or `starting`, and its continuation is consumed (`continuationUnconsumed`, the test pruning already uses).
- **"Matches its file" is computed, not flagged.** At each save compare the record's small fields (as JSON) and its long strings (`text`, `internal.body`, `internal.textOverride`, by equality) with what was filed. Some code changes a `ready` record without announcing it (`cancelPendingSends`), so a "changed" flag would be forgotten sooner or later. This costs a few ms for 738 records and is included in the 11 ms.
- Forget that a record is filed **before** replacing its file; mark it filed after.
- Record files are flushed to disk before the rename, and their folder once per batch. Today's writer does not flush. A brand-new file could come out empty after a power cut while the main file no longer holds the record. Mode 0600, folder 0700.
- An id that doesn't match `hof_` + 20 characters stays in the main file: it is never used as a file name.
- A file that can't be written: the record stays in the main file, one warning, tried again after a later save. A file that can't be read: skipped with a warning, never deleted.
- **Confirmed send:** drop `send.text` in the same save that sets `confirmed`; keep the ids and flags. Do the same on load for old confirmed sends. An unconfirmed send keeps its text.
- `internal.body` stays: it goes to the file with its record and costs nothing per save.
- The engine keeps every record whole in memory. No reader changes, and memory use stays about as it is.
- The existing sharing of queued saves stays: snapshot at call time when idle, one shared late snapshot when waiting.

### Why a crash is no worse than today

A step is durable when `handoffs.json` is renamed, exactly as now, with all its changes together. Files only ever hold bytes that were already in a landed save. So whatever moment the process dies, reading "files, then main file on top" gives the last landed state. The only exception is a pruned record that may briefly return.

### Taking over the 22 MB file

- The first save after the update still writes everything once. Its finished records are then filed in the background: 738 files with a flush each took 0.5 s here. From then on the main file is about 310 KB.
- A crash midway loses nothing: what is not filed is still in the main file.
- No backup copy. Nothing is removed except the confirmed sends' duplicate text, whose message is in the conversation itself.
- Automatic and repeatable; no step for the user.

### Going back to the previous version

It starts normally from the same `handoffs.json` (same version number and shape, compact instead of indented).

| Kept | Lost while on the old version |
|---|---|
| Every link between conversations and the marked handoff message | Suggestions already filed are not shown |
| Unfinished handoffs, whole, with their text | History of finished and failed handoffs: the "Earlier part" summary in older apps, and the summary used by knowledge capture |
| Messages held or on their way, modes, dismissals | The "don't try again yet" memory of filed automatic attempts: a long chat may get a suggestion written again, one model call |

The files stay on disk, so moving forward again brings the suggestions and history back.

### How it grows

| Store | Main file | Blocks per save |
|---|---|---|
| This box | 310 KB | 11 ms (max 17) |
| 10x links | 1.7 MB | 30 ms (max 53) |
| 10x links and 10x suggestions | 1.7 MB | 50 ms (max 56) |

December added about 490 handoffs, so 10x links is over a year away at this pace. The next step then would be moving the links; don't build it now. Start-up reads the files in about 160 ms.

`ready` suggestions stay unpruned, as today: 124 on live chats, 170 on chats already continued. They no longer slow a save. Pruning them would remove cards older apps can still show, so it is left out.

## 4. Every reader of the texts

| Reader | Reads | After the change |
|---|---|---|
| Thread view (`thread:get`, the row, the marked message) | States, links, message id; no text | Same |
| "Earlier part" summary and older apps' cards (`handoff:list`, `handoff:get`, REST) | Record `text`; from the continuation only `recordId`, `preamble`, `draft` | Same: records are whole in memory. The send text was never returned |
| `handoff` events | No text | Same |
| Start, retry, rewrite | `text`, `textOverride`, `internal.body`, the previous text of a rewrite | Same |
| Restart recovery | Unfinished records; `send.text` only while unconfirmed | Same: both stay in the main file |
| Armed and draft successors | `preamble`, `draft`, `claim` | Same: they stay in the main file, with their record |
| Knowledge capture (`summariesFor`) | Text of committed records | Same |
| `scripts/topic-migration-report.mjs` | Links in `handoffs.json` | Same |
| `scripts/opencode-v2/session-churn.mjs` | Seeds and measures `handoffs.json` | Works: its seed is taken over like an old file |

## 5. Brief for @dev

> **Goal:** a one-press handoff no longer waits on its own bookkeeping. Build sections 3 and 4 of `docs/superpowers/specs/2026-12-26-handoff-cheap-saves.md`.
>
> **Read first:** that spec, `src/server/handoff/AGENTS.md`, `persist()` and `recover()` in `engine.mjs`, `state.mjs`, `jsonStore.mjs`, `engine.persist.test.mjs`, `testWorld.mjs`.
>
> **Build, in this order:**
> 1. New `src/server/handoff/store.mjs`: `load()` (synchronous), `snapshot(state)` (synchronous) and `write(snapshot)` (resolves when the main file has landed, then files in the background). It receives its file operations as a parameter, so tests can run it in memory. Give `writeJsonAtomic` an optional flush-to-disk; its default behaviour does not change.
> 2. `engine.mjs`: `persist()` takes its snapshot through an injected function (default: today's clone, so existing callers keep working). Drop `send.text` on confirmation and, on load, for confirmed sends. Change nothing else in the engine.
> 3. Wire it in `wiring.mjs` and `index.mjs`. At start, also clear old temporary files in the new folder.
> 4. Update `src/server/handoff/AGENTS.md` and the header of `state.mjs` with the one rule of section 3.
>
> **Out of bounds:** the order or number of saves, any engine state or timing, SQLite, pruning suggestions, links in separate files, other stores (`delegate-jobs.json`), any app code, any setting.
>
> **Tests:**
> - **The whole engine suite also runs on the new store**, with in-memory files, and its assertions unchanged. After every landed save, loading from "disk" must equal the state that was saved. List any test that can't run this way and why.
> - Kill the process at each file operation (main write, record write, flush, rename, delete) during: a full press, a dismissal, an automatic suggestion replacing an older one, a retry of a filed record, a prune. After reload: no lost record or link, no second send, no mix of old and new steps.
> - A record changed while it is being filed; changed twice; a disk that refuses record files; a damaged record file; an id that isn't a safe file name.
> - Takeover of a made-up old file with every state (ready, failed, armed, draft unconsumed, starting at each step, unconfirmed send, held messages), stopped halfway and resumed: same records and links. Running it twice changes nothing.
> - Going back: give the new main file to the **previous version's** engine (from `8d268c8c`). It starts, every link and unfinished handoff is there, nothing is sent twice. Then forward again: suggestions and history are back.
> - **Independent case, not a press:** dismissing a suggestion, changing a chat's mode and a background result arriving each cost one small save on a full store.
>
> **Regression guard:**
> - A test on a made-up store like this box's (740 records of about 20 KB, 380 confirmed sends, 740 links). Once filed: the main file stays under 1 MB, making every text ten times longer doesn't change its size, and one press writes under 15 MB in total. Sizes, not times, so it can't be flaky.
> - `scripts/handoff-save-bench.mjs` on the same made-up store with real files and an instant fake OpenCode: longest event-loop block of one save, and time from ready to committed. Pass: **under 50 ms and under 3 s**. Report both for base and candidate.
>
> **Rules:** work on your own branch from current main. Made-up texts and names only: the repository is public. Never touch the live `~/.manta`. Related tests while iterating; heavy runs through `~/.local/bin/fs-run.sh`; the full check once at the end.
>
> **Size:** medium. **Report:** branch, commit, test and benchmark results, deviations, anything left unhandled.
>
> **On return:** when @dev returns the branch, send it to @tech-lead for owner review.

## 6. How I will review it

1. Pin the commit; read the tests, then every changed line.
2. Check that the order and number of saves in the engine did not move.
3. Try to break the rule: look for any path where a record leaves the main file before its file is flushed, or where a file gets bytes that never landed.
4. Re-run the crash cases, the previous-version case and the benchmark myself, base against candidate.
5. Take over a private copy of this box's real file outside the repository. Every record, link and text must match, except the dropped send copies. Only counts and sizes go in the report.

**Live check after the update (lead):** one plain press in a test chat, polled as before, compared step by step with the 26 December timeline. The save-only steps (link, arrivals, stop check, committed) should each take well under 0.2 s, and the main file should be under 1 MB. Restart the server during a second press: it finishes, with one message in the new chat.

## 7. Not verified

- The live time after the fix. Expected: roughly 8 s or less from ready to committed, OpenCode included, instead of 21 s. This comes from the polled timeline, not from a trace of each call. If it is still long, trace the create, send and attach steps next.
- Behaviour after a real power cut. The flush order is by design; tests can only simulate it.
- Timings were taken on a busy box (load about 10), once per layout.

# Worker protocol v1: the frozen contract (R1, 2026-12-23)

Replaces Appendix A and B of `docs/proposals/2026-12-14-manta-coordinator-workers-v3.md`. The code is the detail; this page is what must stay true.
A change to `index.mjs`'s exports, a frame, a store key or a rule below goes through @tech-lead, with a scenario and a planted defect.

## What to import
| Building | Use | Provide |
|---|---|---|
| The worker daemon | `createWorkerCore`, `createJournal`, `nodeFs`, `splitRecord`, `chunkPart` | the socket (`transmit`), the engine, git, commands (`perform`, `request`), timers |
| The server side | `createCoordinatorCore`, the store contract in `memStore.mjs` | the socket, a SQLite store, the tools allowlist (`host.callTool`), placement (`host.pick`), the parent (`host.onResult`) |

An exception out of the coordinator core's `onFrame` (a store that cannot write; never something a worker sent) or a `fatal` from the worker core ends the process: its memory is ahead of its disk. The restart recovers.

**Never write the order of things again.** Both cores own it: *reduce → store → send → act*. A builder who calls a reducer directly is doing it wrong.

## Rules (R1 decisions D1–D18)
- **D1 One atomic store on the worker.** A frame and the state that produced it are one journal commit. After a crash each task's state asks again for the step it owes, so every step must be safe to run twice: same folder, same session id, same message id, same branch.
- **D2 Holes are declared.** Compaction may drop a progress line or a draft that a later frame replaced; the next frame then carries `prev`. An undeclared hole closes the link (4409), the worker reconnects and replays.
- **D3 Explicit `ack`.** Sent after 1 s or 64 frames when nothing else went out. The ack is read from the store after the transaction.
- **D4 A full journal waits, it never drops.** 64 MiB, 4 MiB of it reserved for `accept`, `decline` and `job.*`. A conversation frame without room keeps its `emit` open, so the daemon stops reading the engine until the coordinator catches up.
- **D5 Agent tools go through the coordinator** (`tool.call`), once per `callId`. A `callId` names one request: a new one for each, never the engine's id of the tool call. An answer may be empty (`body: null`). A lost answer is asked again. If the coordinator died in the middle: `outcome_unknown` for anything but a GET. Nothing hangs: 60 s. **A request without a session id** (an add-on's own question) goes under the task's root conversation if it is a `GET`, which the server's allowlist then judges like any other; anything else without one is refused on the machine (409), because nobody could say on whose behalf it acts.
- **D6 A worker speaks only about what it was given.** A reply reference (`re`) is allowed only on the answer to a request of the coordinator; anything else carrying one is a bad frame. Every run epoch and conversation remembers its holders. A frame about someone else's revokes the credential. About something the store doesn't know: skipped.
- **D7 A deleted machine ends its task at once** (`worker(id, "gone")`), without waiting for the time limit plus 30 minutes.
- **D8 No forge login on a worker.** Commits travel as git bundles over HTTPS (`HTTP.base`, `HTTP.work`); the coordinator moves only this run's branch, which follows the machine's, also when its history was rewritten.
- **D9 Ids come from the coordinator** (session, first message). Machines cloned from one snapshot share their random state: measured on 23 Dec, three clones, one engine password and one machine id.
- **D10 Endings are typed** (`END_CODES`). What the user asked for wins: a stopped task whose machine then dies is "stopped", not "failed".
- **D11 Records travel as they are**, cut into head and blocks (`records.mjs`), and rebuild byte for byte. `hello.opencode.records` names their format; the reader picks the decoder.
- **D12 A store restored from an older copy heals what the copy knew**: for a task the copy shows on this worker, it re-reads the conversations (`conv.resync`, subagents included) while the task runs, and sends a kept result again (`report`) for one hour after its end. **Not healed:** a task handed out after the copy was made. The worker is told to cancel it, and its next word about it revokes it (D6: this store never gave it that task); its delivered commits stay on their branch, and if the copy still has it as queued it starts again. A worker's own word about a task the store doesn't know is never taken: that would let a machine invent tasks.

- **D13 What was read is remembered.** The journal knows, per conversation, the last record that is complete in it. After a restart the core tells the daemon where to read from (`resync` with `after`). The daemon sends a record's blocks before its final head, and takes revisions from `core.nextRev()`.

- **D14 One step at a time per task.** A new step aborts the previous one's `signal` and waits for it to return. The same holds for a message on its way into the engine: once the task stops running it is called back, and goes to the next round.

- **D15 What can't be sent or read is never stored.** Both cores check size and shape first.
  - The server's own input (`submit`, `openConv`, `conv`) throws `BadInput` (`too_large`, `invalid`) with nothing stored. The daemon's `emit`, `child` and `job` reject with it; daemon and task go on.
  - A message's large files go into `attachments` (`{ sha256, bytes, mime, name }`), a part names one as `manta-attachment:<sha256>`, and the machine fetches it from `HTTP.attachment`. A result's text is cut at 256 KiB; the whole text is in the conversation.
  - A worker's bad frame closes the link (4400, `core.bad`). A second one with nothing applied in between revokes the worker: it would send it for ever.
  - `decode` refuses what would break its reader: nesting over 100 levels (a joined part too: `BadPart`), numbers outside the safe range, a `seq` that can't be counted.
  - A live event that can't travel is dropped; the finished part carries the same.
- **D16 Only the present machine acts.** Tools, questions, status and live events count only from the worker that holds a live run (assigned or running) now, and a tool call names its attempt. Parts of a former holder are kept as history. HTTP routes: the same rule.
  - *The credential* lives as long as the machine. While the machine is paused it opens nothing, because everything needs a live run. It dies with `worker(id, "revoke")`, called **before** a machine is deleted, or `"gone"`, when the provider says it doesn't exist. A machine that is only silent keeps it.
  - A task machine is made for one `jobId` (all its attempts): `addWorker({ jobId })`. It is never offered another.
  - A socket is a connection: `connected()` returns it, and `onFrame`, `bad` and `disconnected` take it. What an old one still says is ignored.
  - *Nothing unsaved is deleted.* `git.uncommitted` names files that are in no commit; `workLeftOn(git)` says whether the machine must be kept (files the box confirmed a whole save of, `git.kept` with no `left`, are not a reason). `git.left` names what the saver could not save, whether or not the box took the save; it, an unreadable task branch and a status nobody could vouch for all keep the machine. Nobody commits to the task's branch for the agent. What is in no commit is saved beside it, on a reference of the box (`HTTP.kept`).
  - *A saved state* is one commit shaped like a stash (`src/shared/saveWork.mjs`): tree = the folder, parent 1 = HEAD, parent 2 = the index, whose further parents carry the commits of other branches. The result names it as `git.kept: { sha, left?, setAside?, notes? }`, only after the box answered 200. `left` (`{ count, files }`, the first 20 named): files still only on the machine, so the save is **not whole**. The coordinator drops a `sha` that is not the one it wrote for that run. An older box answers 404 and an older worker sends no `git.kept`: both as before.
  - *A follow-up starts with it:* `workdir.kept: { sha, head }`, and its result says `git.restored` (`applied`, `there`, `moved`, `failed`). `there` only when that folder itself applied or saved exactly that state (it notes it in its `.git`); else nothing is written over and the answer is `moved` or `failed`. A worker without `kept` is offered such a run only where the task's own folder still is; on a new machine the launch is refused. `git.halfRestored`: the folder was only partly restored, so its machine is deleted and the next round gets a fresh checkout.
- **D17 A conversation is one engine session on one machine at a time.** Each stay is an era; history is ordered by (era, messageSeq, ordinal), and between machines the later era wins, because revisions can't be compared. The worker knows nothing of it. A subagent's session is a conversation of its own, `<root>/<sessionId>`, announced by `core.child` before its first frame, with its own positions, read mark, status and questions. It takes no messages.
- **D18 A newer worker can talk to an older server.** A frame of an unknown type with a `seq` is counted and skipped. An unknown word becomes the nearest known one: end code → `other` (the word goes to `endReason`), outcome → `failed`, task state → `running`, conversation state → `busy`, question kind → `question`. A tool call with a method this server doesn't know is answered `unsupported`. A new *required* meaning still needs the build range (`accept`).

## Changed against Appendix A
Added: `git.kept` (and `HTTP.kept`), `machine.health` (not journaled: each holds the whole truth so far; sent only to a server whose `welcome` says `health`), `job.result.machine`, `conv.child`, `attachments`, `git.uncommitted`, `tokens.reasoning` (not part of `output`), `tool.call.run`, `ack`, `tool.call`, `conv.resync`, `conv.event` (replaces `conv.delta`: the engine's event as it came), `prev`, `endCode`, `complete`, `stoppedCommands`, `waiting`, typed `error` codes, `messageSeq` + `ordinal`, `workdir.source`, `workdir.kept` (saved work a follow-up starts with; only to a worker that knows `kept`), `params.pack`, `session.title/parentId`.
Removed: `prepare` (snapshots are built through the provider, no daemon needed). Renamed: `git.pushed` → `git.delivered`.
Parts are keyed by (conversation, part, revision), not by part alone.

## A task's life on the worker
`accepted → preparing → launching → running → finishing → reported → retained (1 h) → gone`; stop, time and budget limits: `→ stopping (abort) → finishing`; pause: `→ pausing (next tool boundary) → finishing`. If the turn ends first, the task ends as the turn did; if the time limit comes first, it is interrupted and ends as paused.
- Messages are taken only while `running`. Earlier ones wait; later ones stay on the conversation and go to the next round. Whoever runs tasks starts it: `core.waitingMessages(convId)` after a result, and when a message comes for a task that has ended.
- Before looking whether a task is over, read `messageVersion(convId)` and pass it with the outcome. The core refuses the outcome if a message came in between.
- The daemon died, the engine lives: everything goes on. The engine died: a running task ends `engine-lost`; one still preparing doesn't notice.

## Beside the socket (HTTPS)
Paths: `HTTP` in `constants.mjs`; every one needs the credential of the machine that holds that live run now, else 403.
| Route | Agreed |
|---|---|
| `base`, `latest` | `?have=<sha>,…`; 200 with a bundle, **204 when nothing is missing** |
| `latest`, 200 and 204 | header **`x-manta-refs`** (`REFS_HEADER`, `formatRefs`/`parseRefs`): where the default branch and the run's branch are now. The machine moves its copy's branches by the header, never by the bundle: main may have moved to a commit it already has |
| `work` | header **`x-manta-head`** (`HEAD_HEADER`): the head commit. The bundle holds **exactly one ref** (`HEAD` or the run's branch) at that commit. 200 `{ headSha, commits }`; **409 when the head shares no history with the base, or the branch holds somebody else's commits** (nothing changed, don't retry); 413 over 200 MiB |
| `kept` | header `x-manta-head`: the saved commit; the bundle holds **exactly one ref**, `refs/manta/kept/<jobId>`. 200 `{ sha }`: the box derives that reference from the run, writes the last commit itself (its own date: the 30 days count from it) and moves an earlier, different state to `<ref>.<sha12>`. 409 not a saved state, or no history shared with the base; 413 over 200 MiB (1 GiB unpacked); **429 when it would take the attempt over its quota** (the credential stays); 404 (a box without the route) = not saved |
| `skills` | `?have=<commit>`; 200 with a bundle of what the machine lacks of `params.skills`, **204 when nothing is missing**; all of it for an unknown `have`; 409 when the box's snapshot no longer has that commit |
| `secrets` | `[?key=]`; 200 `{ secrets: [{ path, value }] }`, `no-store`: without `key` the shared files, with it that secret. 403 on a link that isn't encrypted; 502 when the server doesn't give it. 404 (a server without the route) = none |
| `tool.call` (on the socket) | `path` is the path **with its query string** |

## Many frames at once
`onFrames(conn, frames)` stores what a link has ready in one transaction. A store on a disk needs it: unit C measured 13–18 ms per stored frame on this box, so one by one is about 60 frames a second for all machines together. `addWorker` a second time changes nothing.

## The store
`memStore.mjs` is the contract. `putPart` gets the `era` in its writer, orders by it, never mixes chunks of two workers, and lets `BadPart` through (its transaction rolls back). `memStore.test.mjs` has the cases.

## Invariants and their proof
`node tests/worker-conformance/run.mjs --seeds 200` · `node tests/worker-conformance/mutations.mjs` · the package's own tests (2,000 seeded runs of `simulation.mjs`).
I1 an attempt is worked on by one worker · I2 one result per attempt · I3 every frame applied once unless a later one replaced it · I4 never over the slots · I5 a revoked credential is refused · I6 a coordinator restart loses nothing · I7 a short disconnect changes no outcome · I8 a message or a tool effect happens once · I9 every finished part is stored exactly as the engine had it · I10 the coordinator core starts no process.
Each has at least one planted defect in `mutations.mjs` that must turn the suite red.

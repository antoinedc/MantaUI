# M3: one store, and the box is a worker too (outline; final briefs after M2)

**24 Dec: N's final brief is `M3-N-local-worker.md`. Its last section replaces the order below and cuts parts of O, Q and R.**

Goal: every conversation is in the coordinator's store, and the box's own OpenCode runs under the same daemon, over a loopback link. tmux and the screens stay as they are until M4.

| Unit | What | Owns | Proof |
|---|---|---|---|
| N | Local worker: the daemon with the box's existing OpenCode, its folders and session ids (`source: "local"`). Environment captured from today's service, never defaulted | `src/worker/attached.mjs`, `scripts/install/` | Same agent probe before and after: user, PATH, variable names, tools, instructions |
| O | Chats in the store: live copy first, reads switched per conversation, back again by a setting | `src/coordinator/conversations/` | Contract suite green; every transcript equal to the engine's record |
| P | The job engine's worker half is deleted: launch, settle, stall, lost runs now only in the daemon; admission, rounds and results stay | `src/server/delegate*.mjs`, `src/coordinator/runs/` | The job engine's tests, unedited, against coordinator + local worker |
| Q | Commands, files and terminals through the worker; the write lock and folder unloading move with them | `src/worker/{exec,fs,pty}.mjs`, `src/coordinator/pty/` | Skipped conformance scenarios switched on; terminal cases green |
| R | The lead without a local shell: its commands go to a worker | `src/coordinator/lead/` | A lead asking for a local shell is refused; round trip on loopback measured |

Order: N and O at once with Q; then P; then R.
**Go:** contract suite unchanged; on a copy of this box's state, stalls per hour and main-thread share down. **Stop:** any contract case differs, or O's copy falls behind live conversations.
Then M4: tmux removal, migration, rehearsal (`../2026-12-23-manta-workers-rev3.md` §6).

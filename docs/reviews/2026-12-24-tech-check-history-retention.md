# Tech check: conversation history retention (#93), 2026-12-24

Spec: `docs/superpowers/specs/2026-12-18-conversation-history-retention.md` (`c8996ecb`). Code read at `5effcc3c0a`, OpenCode 2.6.7 (the box's version; the spec checked 2.0.30).
**Verdict: ready for @dev, with the seven changes in section 5.** The rule stands. OpenCode's delete is clean, but it freezes every chat while it runs and is unsafe to interrupt.

## 1. Pace

**Build this:** one conversation per call, subagents first, each read ahead by the background reader, **2 s pause, up to 100 per pass, a pass every 5 minutes**.
That is about 1,200 an hour at most, so the 17,362 conversations take about 15 hours (estimate from the pace, before the large ones below).
**Conversations over 1,000 messages are handled apart** (change 2).

**How it was measured.** Not on a copy of the real history, as the brief asked. That file holds private conversations and live sign-in tokens, and the 22 Dec
note says it must not leave this box; the box also had no room for a copy (7.9 GB free, 16.3 GB needed). Instead: a synthetic 15 GB file with the real tree, message
count and dates of all 26,642 conversations, and message sizes drawn from a 27,850-row sample. No text, title or id left the box. Real OpenCode, real manta-server, 8 chats running on a scripted model.
Two runs: the test machine's own disk (0.03 ms a read), and capped at 1,000 reads/s to imitate this box (1.0 ms a read, measured live).

At this box's disk speed:

| | Conversations/hour | Slowest delete | Wait between chat steps, p50 / p95 |
|---|---|---|---|
| Chats only | 0 | | 60 / 115 ms |
| 2 s pause, no read-ahead | 1,600 | **7.8 s** | 70 / 2,192 ms |
| **2 s pause, read ahead** | 1,600 | 0.21 s | 70 / 262 ms |
| 1 s pause, read ahead | 3,880 | 0.75 s | 76 / 221 ms |
| 0.25 s pause, read ahead | 13,160 | 1.3 s | 85 / 317 ms |
| 0.25 s pause, no read-ahead | 11,200 | **14.4 s** | 98 / 1,252 ms |

**Size matters more than pace.** OpenCode answers nobody while it deletes one conversation:

| Messages in the conversation | Cold | Read ahead |
|---|---|---|
| under 100 | | 4 to 8 ms typical, 0.4 s worst |
| 100 to 500 | | 28 ms typical, 0.5 s worst |
| 500 to 1,000 | 3.3 s (a 487-message one) | 0.15 s typical, 1.5 s worst |
| 3,489 | | 13.7 s |
| 5,441 / 5,924 | **29 s** | 5.0 s |
| 22,908 (the box's largest, still kept) | | **32 s** |

Read-ahead helps most below 1,000 messages. It does not make large ones safe. 37 removable conversations are over 1,000 messages; their 28 trees hold 28% of the removable messages.

**Not explained:** in the 2 s read-ahead run, one probe waited 14.4 s and manta-server 12.6 s in the same phase, while no delete took over 0.21 s. It may be the
cleared cache at the start of the phase or the test machine. It is why I pick 2 s rather than 1 s.
**Not measured:** manta-server's cost per removal with this box's full stores (the test had empty ones), and other programs using the same disk.

## 2. Does OpenCode's delete clean up?

**Yes, when it is left to finish.** After 13,583 trees (17,362 conversations, 548,044 messages), in both runs: 0 left behind, 0 kept ones missing, 0 kept ones with a changed message count,
0 orphan messages, parts, instructions, queued messages or attachments, file check ok. The live history also has 0 orphan messages and 0 subagents without a parent today (read-only).

**No, when it is cut off.** OpenCode deletes the parent first, then each subagent separately (its source, v2.6.7, `session.ts` `remove`).
- Caller gave up after 150 ms: parent gone, **969 of 975** conversations left (both runs).
- OpenCode killed after 150 ms: parent gone, **769 of 775** left; retrying the parent answers "not found", so they are never cleaned.

Subagents first solves this: whatever is interrupted, the parent is still there to retry.

OpenCode also keeps one tiny counter row for some deleted conversations (3,003 in the live file). Harmless.

Left behind by design: OpenCode's stored instruction texts (0.8 GB, 19,910 rows) are not tied to a conversation and stay. Small; accepted.

## 3. Protections: every store that holds a conversation id

"Old" = ids that the rule would remove today, windows and other protections not subtracted.

| Store | Old | Decision |
|---|---|---|
| Sidebar windows (tmux) | | Covered |
| Background tasks | 0 of 122 | Covered (unfinished) |
| Routine runs | 29 of 672 | Covered while unfinished; finished ones show the message |
| Handoff chains | 376 of 799 | Covered. 11 old links touch a kept conversation, so whole-chain is needed |
| Waiting questions, agent changes, queued sends | 0 | Covered |
| **Scheduled follow-ups** | 10 of 33 | **GAP.** A reminder or prompt set for more than 30 days ahead, or a monthly one, loses its chat and fails with only a log line. 4 of the old ones are still active |
| **Webhooks** | 4 of 9 | **GAP.** A webhook on a quiet repository keeps its address, but its events go nowhere. All 4 are live |
| **A project's own chat (topics)** | 3 of 11 | **GAP.** The project keeps pointing at the removed chat and, by design, never takes another one, so its topics stop for good |
| OpenCode's queued messages | 6 conversations | Leftover notes in old conversations. They count as "queued" and stay; accepted |
| Secrets limited to one conversation | 2 of 2 | Accept: useless without it. The value stays on disk, as after "Delete session" today |
| Agents' recorded conversation | 1 (dev, 32 days) | Accept: the box already moves to the next one or starts a new one |
| Who created a routine | 32 of 115 | Accept: a link; the routine still runs |
| User-made links between conversations | 3 of 8 | Accept: pruned |
| Branch origin | not counted | Accept: the branch has its own copy of the messages |
| Requests, tracker, artifacts | 0 today | Accept: facts stay, links show the message |
| Knowledge (project, origin, evidence, search) | up to 10,584 | Accept: 0 old conversations still wait to be learned from |
| Voice notes, widgets, model choices, optimizer, check-up summaries | up to 372 | Accept: belong to the conversation |
| Served pages, progress, chat supervisor, seats, paused-by-limit, remote machines | 0 | Accept: short-lived |

## 4. iPhone wording

**The iPhone is fine; the box is not.** Read, not built.
- Tapping a conversation in the list shows the box's sentence word for word (`SessionTreeModels.swift:139` → `SessionListStore.swift:593` → `SessionListView.swift` `materializeAndOpen`). It ignores the reason code, so no app update is needed.
- **But the box never reaches "no longer exists" for a removed conversation.** It first looks for the project it sits in, finds none, and answers **"No workspace owns this session."** (`sessionMaterialize.mjs:159`, before the check at `:162`). Desktop gets the same.
- The iPhone has no tracker, routine or agent-profile screens, so those links are desktop only. They use other doors with their own sentences: `agents.mjs:10049`, `agents.mjs:9570`, `delegate.mjs:9253`.
- Two iPhone texts are its own: a branch's origin ("This session was deleted, or the box can't be reached.") and a task whose window is closed. Both are true; leave them.

## 5. Changes to the spec

1. **Order (FR-003):** delete deepest subagents first, the parent last. Never put a time limit on the call or abort it.
2. **Large ones (FR-004):** a tree holding a conversation over 1,000 messages waits, whole, until nothing is running. If that never happens, remove it between 02:00 and 05:00 box time, at most 5 trees a night. Chats can then pause for up to about half a minute.
3. **Self-limit (FR-004):** a delete that takes over 1 s ends the pass.
4. **Protect three more (FR-002):** the target of an active schedule, the target of a webhook, and a project's current chat. If one of these stores can't be read, remove nothing.
5. **Message (FR-005):** check the removal record first, before looking for the project, in all four doors of section 4, through one shared function.
6. **Success measure (section 1, 11):** drop "at most 9 GB in use". It starts near 9 GB (8.2 measured plus 0.8), then climbs back: 0.53 GB a day (13.17 to 16.35 GB in six days) for 30 days is about 16 GB. Keep "the file grows at most 0.5 GB in 14 days", and check again at day 30, when the freed space is used up.
7. **Freeze check (US-4, 11):** "no new STALL lines" can't be tested; 23 Dec alone had 2,590. Use: no `slow-probe` line within 5 s of a removal line.

Also outdated: the one-time shrink (#2075) is now live, so the file **can** shrink on a box with enough free disk. This box lacks the room (about 11 GB needed, 7.9 free). The clean-up must pause while it runs.

## 6. Brief for @dev

- **To:** @dev. **Goal:** the box removes conversations idle for 30 days that nothing protects, without freezing chats.
- **Read first:** the spec, this report (section 5 wins where they differ), `snapshotGc.mjs` (closest pattern: re-check before each removal, keep when unsure, one log line), `sessionMaterialize.mjs`, `handoff/engine.mjs` `chainOf`.
- **Settled:** 30 days, everything not open, no new control, removal only through OpenCode.
- **Build:** (1) pure selection from injected facts, last activity = newest message or change anywhere in the tree and chain; (2) the paced remover of section 1 with changes 1 to 3, read-ahead in the existing background database worker; (3) the removal record and the shared sentence.
- **Out of bounds:** writing to OpenCode's database, a setting or screen, changing "Delete session", shrinking the file.
- **Done when:** US-1 to US-5; one keeping test per protection, the three new ones included; one "can't read → remove nothing" test per store; a test that a cut-off removal is finished by the next pass; the four doors tested for a removed and a user-deleted conversation; `pace.mjs` adapted to drive the real remover on a throwaway VM with `RIOPS=1000`, 0 orphans, and no delete over 2 s outside change 2. Heavy runs on Freestyle; full check once at the end.
- **Independent case:** a chain whose newest part is open and whose first part is 60 days old keeps every part.
- **Report:** branch, commit, results, deviations.
- **On return:** send the branch to @tech-lead for owner review.
- **Live check after merge:** day 1, removal lines against `slow-probe` lines, and no removed id in a window, schedule, webhook or project chat; day 14 and day 30, file size. The lead creates the routine when it ships.

## 7. For the user
- Still open since 22 Dec: finished tasks' own conversations after 14 days instead of 30. Recommended; it does not block the build.

Evidence: `docs/reviews/2026-12-24-history-retention/` (script, anonymous shape, both result files).

# OpenCode performance: what limits concurrent runs, and is a lighter engine worth it (2026-12-22)

Reviewed: `origin/main` @ 7224e2e71, live box read-only 15:30–16:56 CET (opencode restarted 15:46), load tests on short-lived Freestyle VMs (8 vCPU, 16 GB) with a
scripted model. Harness and raw results: `docs/reviews/2026-12-22-engine-bench/`. **M** = measured, **C** = cited, **A** = assumed or estimated.

> **Corrected the same day.** Section 3 wrongly ruled out Pi, Codex and Claude Code for not covering all three plans. They can: Pi has a Claude sign-in built in, and Kimi works directly in Codex and Claude Code. The switch is also smaller than stated here. See `2026-12-22-tech-review-engine-switch.md`, which replaces section 3.

## Verdict
**Don't switch engine. Unload idle folders now, then upgrade opencode to 2.6.7, then work on our own server.** The machine still has room; two single-threaded processes don't.

1. OpenCode keeps every folder it touched loaded for 60 minutes, and on our version every event visits every loaded folder. The cost follows **finished** work, not running work.
2. The version we run can already unload one folder on request. It is a small change on our side.
3. 2.6.7 removes most of the CPU penalty, but it breaks tests in four areas of our add-ons, so it is a second step, not a quick one.

## 1. What limits us
Live box, 8 cores, fresh process, median of 163 samples over an hour (M):

| | CPU (cores) | Note |
|---|---|---|
| opencode | 0.93 | main thread 0.63, 0.83 at p90. Before the restart: 1.16 and 0.78 |
| manta-server | 1.14 | main thread about 0.85–0.95 (`top`, two samples); event-loop delay p99 366 ms |
| what the tasks start (git, tests, shells) | 1.30 | most heavy work already runs on VMs |
| everything else | ~1.1 | Docker, CI runners, other services |
| **Total busy** | **4.5 of 8** | load average 5–8 |

- **Work at that level:** 12 sessions with a model step in flight (median over 6 h; p90 14, max 16) and 15.6 steps a minute (M).
- **Memory follows loaded folders, not runs.** Fresh process: 0.5 GB at start, 1.7 GB after 7 minutes with 37 folders, 2.2 GB after an hour with 60. The previous process: 2–3.4 GB with 50–121 folders (M).
- **Of the 47 folders loaded in the first half hour, 20 had no reply in them:** finished tasks and seven agent home folders (M).
- **The ten-slot cap is a constant** from the first version of background jobs, not a measured limit. Raising it today would still hurt: both main threads are near one full core.
- **If opencode were free**, the box would hold roughly 30–35 sessions in flight (A: (6.5 usable − 2.2 fixed) ÷ 0.12 core of tools per session). So the engine is not the machine's limit, it is a limit inside the machine.
- **Database (15 GB) and disk** did not show up as the limit: I/O wait was about 0.5 core. The effect of a 15 GB file on step cost was not isolated.

### The idle-folder effect (M)
Same 10 sessions, same work, no add-ons; only the number of idle loaded folders changes.

| Idle folders | 2.0.30 CPU | 2.0.30 wait between steps | 2.6.7 CPU | 2.6.7 wait |
|---|---|---|---|---|
| 0 | 0.27 core | 0.22 s | 0.18 | 0.17 s |
| 20 | 0.42 | 0.41 s | 0.20 | 0.18 s |
| 60 | 0.69 | 1.11 s | 0.23 | 0.22 s |
| 110 | 0.88 | 2.03 s | 0.30 | 0.20 s |

- **Upstream confirms the mechanism** (C, [#52921](https://github.com/anomalyco/opencode/issues/52921)): "every live event goes through one shared PubSub and each Location subscriber filters afterwards". The issue is still open; what changed by 2.6.7 was not traced, only measured.
- **30 sessions, 60 idle folders, our add-ons and our read traffic:** 2.0.30 had not accepted all 30 prompts after 5 minutes (each session was also building its history, a harsher start than ours). 2.6.7 ran them at 0.78 core.
- **The bench explains about half of a live step.** Live costs ~3.6 CPU-seconds a step, the closest bench case 1.8. Longer conversations, larger repositories and the big history file are likely causes (A).

### What is not the problem
- **Our request volume:** ~950 requests a minute, at ~0.4 ms of opencode CPU each, is under 1% of a core (M).
- **Dead-command polling** (the lead is fixing it): 8,757 failed reads in 16 minutes, 9 a second, about 0.4% of a core. Worth fixing because each read names a folder and may keep it loaded (A).

## 2. Options, ranked by gain against complexity
"In flight" counts chats and tasks; today's median is 12. The extra-run numbers are estimates (A) from the table above and assume the step before is done.

| # | Option | Gain | Extra sessions in flight | Size | Risk |
|---|---|---|---|---|---|
| **1** | **Unload a folder when nothing uses it** | opencode CPU −40 to −50% at the same work; memory 580 MB instead of 1,311 after 60 runs (M, bench) | **+4 to +6** | small, server only | low: refuse when anything is active |
| **2** | **Upgrade to 2.6.7** | A further cut (0.42 → 0.20 core at 20 idle folders, M); 30 sessions become possible for the engine | **+4 to +8**, only with 3 | medium: four add-on areas, client library, migration | medium: one-way migration |
| 3 | Our server's main thread | Removes the other wall; this one is hit first after 1 and 2 | needed for 2's gain | medium; part shipped today | low |
| 4 | Raise the cap in steps: 14, then 20 | Turns the room into runs | – | one constant | only after the live checks |
| 5 | Turn off opencode's undo snapshots | Step wait 0.22 → 0.13 s, git CPU −70% (M) | ~+1 | one setting | loses undo inside opencode's own terminal |
| 6 | Background tasks on Codex's server (ChatGPT plan only) | 30 sessions: 0.35 core, 291 MB (M) | ChatGPT-plan tasks only | large: a second adapter for sessions, events, tools and history | two engines to keep |
| 7 | Several opencode processes | Splits the main thread | +10 (A) | large: every session needs an owner process | sharing one history file: open upstream report of "database is locked" ([#73011](https://github.com/anomalyco/opencode/issues/73011)) |
| 8 | Bigger machine | More room for tools; **does nothing for the two full threads** | 0 now | small | cost |
| 9 | Full engine switch | See section 3 | – | very large: everything in "What a switch would cost" | very high |

## 3. Alternatives (replaced, see the correction at the top)
30 sessions at once, same scripted work, engine only (M). Opencode ran without our add-ons; none of the others had them either.

| Engine | CPU | Memory | Claude plan | ChatGPT plan | Kimi plan | Verdict |
|---|---|---|---|---|---|---|
| opencode 2.0.30 | 0.80 core | 1.0 GB | our add-on | yes | yes | today |
| opencode 2.6.7 | 0.41 | 0.8 GB | our add-on, or its new Claude Agent route | yes | yes | **stay here** |
| Pi 1.11 (library, one process) | 0.16 | 0.4 GB | **not listed** (C) | yes | yes | lightest; no approvals, we'd write the server |
| Codex app-server 0.179 | 0.35 | 0.3 GB | no | yes | no | best second engine, ChatGPT models only |
| Claude Code 2.1.355 (one process each) | 0.35 | 1.2 GB | **yes, Anthropic's own route** | no | no | Claude only |

- **Ruled out without a test:** Goose reaches Claude and ChatGPT plans only by running Claude Code and Codex underneath; Kilo is an opencode fork; Crush has a source-available licence (FSL); OpenHands' server is Python and takes API keys.
- **What decides it:** 95% of today's steps ran on Claude models. Only Claude Code covers a Claude plan natively, and it saves nothing over opencode 2.6.7. No lighter engine covers all three plans.
- **Independent benchmark** (C, [Cseres, Nov 2026](https://devleo.ch/blog/coding-agent-benchmarks)): same order for memory at launch: opencode 430 MiB, Claude Code 174, Codex 127, Pi 101.
- **Policy point, separate from speed.** Anthropic "does not permit third-party developers to … route requests through Free, Pro, Max, or Ultra plan credentials on behalf of their users" ([Claude Code docs](https://code.claude.com/docs/en/legal-and-compliance), read today). Our add-on does this for other Manta users too. Opencode 2.2.3+ has a Claude Agent route where Claude Code itself makes the call; our seat, cache and usage hooks don't run on it. Needs its own review.

### What a switch would cost
Manta's opencode surface: 58 server files, about 45 distinct API calls, 56 event types, 50+ direct reads of its history database, 10,900 lines of add-ons (tool, shell, context, compaction and HTTP hooks), plus session ids used by handoff, tasks, seats, tracking and search.
- **Full switch:** all of the above rewritten, plus a history import of 25,663 sessions. No time estimate: nothing here to base one on.
- **Tasks only, on Codex's server:** a second adapter for launch, events, results, approvals, our custom tools, usage and search, kept in step with the first. Only for ChatGPT-plan models.

## 4. Upgrade evidence (M)
- **Migration:** a 5.4 GB history written by 2.0.30 opened in 2.6.7 in 12 s and did not grow. 2.0.30 could still start and read it afterwards; writing after a downgrade was not tested. Upstream calls the migrations forward-only.
- **Not covered:** inline images. They are about 24% of our history (6,000-row sample, ~2.8 GB) and newer versions store them separately. The volume has 9.8 GB free.
- **Our add-on tests, 2.0.30 against 2.6.7.** New failures only:

| Area | 2.0.30 | 2.6.7 | What breaks |
|---|---|---|---|
| Code Mode for rare tools | 29/29 | 20/29 | our tool group is missing from the catalogue; falls back to listing every tool |
| Long command output cap | 10/10 | 5/10 | output is no longer cut and saved by our add-on |
| Provider retry | 38/38 | 36/38 | a dropped reply restarts instead of continuing |
| Shell environment, foreign resume | 12/12 | 10/12 | the "server restarted" notice is not detected |

- **Same on both:** five suites pass fully; three fail the same number of checks on both versions (existing failures). **Not finished on 2.6.7:** shell relay, long waits, tool scope, two topic suites, web guard and the client-library test.
- **Event stream:** at 30 sessions 2.6.7 closed our event connection once per run (2 of 2); 2.0.30 did not (0 of 1 completed). A client must reconnect and resync.

## 5. Brief 1 for @dev: unload idle folders (do this first)
**Goal.** OpenCode holds only folders in use. Today a finished task's folder stays loaded for 60 minutes and slows every running session.

**Build** (manta-server only; no add-on, setting or screen change):
- One poller, every 60 s, with the existing back-off. List loaded folders with the client's `debug.location.list`; unload with `debug.location.evict`. Both exist in the pinned 2.0.30 client.
- **Unload only if all hold:** no session in the folder has a turn in flight; no command is running there (background ones included); no question or approval is pending there; no event from it and no request of ours naming it for 10 minutes. Never the server's default folder.
- **Unknown means keep.** If any of these reads fails, unload nothing in that pass. Re-check the active list immediately before each unload.
- One at a time, at most 10 per pass, oldest first.
- **Anti-churn:** a folder loaded again within 10 minutes of our unload is left to opencode's own timer for the next hour. Log it with the folder name.
- If the route is missing or refused, log once and stop until restart.
- Add `loaded=N unloaded=N reloaded=N` to the per-minute `[latency] gauge` line.
- Match folders by opencode's own location reference (directory plus workspace), not by a path we rebuild.

**Not in scope:** the 60-minute timer inside opencode, the cap of ten, dead-command polling (the lead has it).

**Why 10 minutes:** a reload costs 0.3–0.7 s, so a wrong unload is cheap. It is not tuned to one project.

**Tests that must fail without it:** a folder idle for 10 minutes is unloaded; one with an active turn, a running background command or a pending question is kept (three tests); a failed active-list read unloads nothing; a turn that starts between the list and the unload keeps its folder; a reloaded folder is left alone.
**Independent case (not a finished task):** an agent home folder loaded only by a read is unloaded by the same rule.
**Real-server check on a VM:** `node docs/reviews/2026-12-22-engine-bench/churn.mjs 2.0.30 keep|evict` shows the target (580 against 1,311 MB; 37 against 74 CPU-seconds in round 6). Repeat it through the new poller, plus a background command in an idle session that must survive.

**On return:** send the branch to @tech-lead for owner review.
**Live check (lead), 24 h after release:** loaded folders at most 25 at p90 (from 50–121); opencode main thread at most 0.45 core at 12 in flight (from 0.63–0.78); opencode memory under 1.8 GB; `reloaded` under 10% of `unloaded`. If all hold, raise the cap to 14.

## 6. Brief 2 for @dev: upgrade opencode to 2.6.7 (after brief 1 is live)
**Goal.** Move the pinned version and client from 2.0.30 to 2.6.7 with no loss of behaviour.

**Build, in this order:**
1. Bump the pin and `@opencode/client` on a branch. Run every scripted suite in `scripts/opencode-v2` on both versions; the list in section 4 is the starting point. Finish the seven that did not run.
2. Fix the four broken areas for the new version. **Don't edit the tests to pass:** each changed expectation needs the upstream change that explains it.
3. **Read only your own folder's events:** the `manta` add-on starts one event reader per loaded folder and each sees every event. One reader per process, dispatching by folder. On 2.6.7 with 60 idle folders this is worth 0.36 → 0.24 core (M).
4. Check every direct database read against the new schema. `session_pending` is gone and `session_inbox` and `session_v2` changed; no current Manta code names the removed table.
5. **Migration through the normal update path:** check free space first (history images × 1.5, at least 5 GB), refuse with a clear message if short, and keep the old binary. No manual step for any user.
6. Reconnect: when the event stream closes under load, state is resynced and no running turn is reported as stopped.

**Gate:** all suites that pass on 2.0.30 pass on 2.6.7; the bench repeats section 1's 2.6.7 column within 20%; migration timed on a test history that contains at least 1 GB of inline images, then read, write and resume.
**Independent case:** a fresh install with no history, and a box updating from the previous release.
**Rollback:** test writing with 2.0.30 after a migration. If it fails, say in the release note that rollback needs the backup.

**On return:** @tech-lead owner review. **Live check (lead), 24 h:** opencode main thread at most 0.35 core at 12 in flight; no rise in failed or restarted turns; then raise the cap to 20 **only if** manta-server's event-loop delay p99 is under 150 ms (366 ms today).

## 7. Decisions for the user
1. **Order: unload fix, then upgrade?** Recommended: yes. The first is small and carries over to 2.6.7, where it still halves memory.
2. **Turn off opencode's undo snapshots?** Recommended: yes, with the upgrade. Manta never reads them; the only loss is `/undo` of files for someone using opencode's own terminal.
3. **Claude Agent route review?** Recommended: a separate, short review. It is about Anthropic's rules, not speed.

## Unverified
Extra-session numbers; the gap between bench and live step cost; the effect of the 15 GB history on CPU; image migration time; whether an unload stops a background command of an **idle** session (a command inside an active turn survived, M); memory on 2.6.7 with real repositories.

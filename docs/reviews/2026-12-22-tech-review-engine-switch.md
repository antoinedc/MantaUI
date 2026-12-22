# Switching engine: Pi as Manta's engine, prototype and fair comparison (2026-12-22)

Second study. It corrects section 3 of `2026-12-22-tech-review-opencode-performance.md`. Prototype, load test and raw results: `docs/reviews/2026-12-22-engine-switch/`.
**M** = measured today on throwaway VMs (8 vCPU, 16 GB, scripted model). **C** = cited. **A** = assumed or estimated.

## Verdict
**Stay on opencode for now: unload idle folders, upgrade to 2.6.7, lighten our own server. Pi is clearly the better engine, but on this box a switch would buy about 4 more sessions at best, and none today.**

- **The user was right on the facts.** Pi can use all three plans. Claude sign-in is even built into its code; only its documentation table leaves it out (C, [source](https://raw.githubusercontent.com/earendil-works/pi/main/packages/ai/src/providers/anthropic.ts)).
- **Pi is lighter and quicker.** At 30 sessions it uses half the CPU and half the memory of the *improved* opencode. New text reaches the client in 1 ms instead of 57. A new chat starts in 0.04 s instead of 0.87 (M).
- **The box doesn't feel most of that.** The engine is about a fifth of today's load (0.93 of 4.5 busy cores), and the two opencode steps already planned remove more than half of it (A). Our own server's single thread fills up first, whatever the engine.
- **A switch is much smaller than I said.** The apps don't see the engine, and most of our add-on code runs on Pi unchanged. It is a real fallback, not a last resort.

## 1. Plans per engine, corrected
| Engine | Claude plan | ChatGPT plan | Kimi plan |
|---|---|---|---|
| **opencode** (today) | **Our add-on.** From 2.2.3 also through Claude Code, but our seat, cache and usage hooks don't run there (C) | built in; our add-on picks the seat | built in |
| **Pi 1.11** | **Built in** (source, C). **Our add-on also runs on it** (M) | built in, two sign-ins (C) | built in, sign-in or key (C) |
| **Claude Code** | built in, Anthropic's own route | proxy we'd run, translating the protocol (C) | direct, with Kimi's address and key ([Kimi docs](https://www.kimi.com/code/docs/en/third-party-tools/claude-code), C) |
| **Codex** | proxy we'd run, translating to the Responses protocol, the only one Codex accepts (C) | built in | direct, Kimi speaks that protocol ([Kimi docs](https://www.kimi.com/code/docs/en/third-party-tools/codex), C) |

- **No engine is ruled out by plans.** A ready-made proxy exists for the two "proxy" cells: [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI), MIT.
- **What a translating proxy costs:** one more service holding plan logins; thinking, caching, images and web search have to be checked one by one after translation; Claude Code treats unknown model names as current Claude models. Not tested here.
- **Seats:** Claude Code and Codex each expect one login per process. Our per-conversation seat choice would have to live in the proxy.
- **Tested:** only Claude on Pi. ChatGPT and Kimi on Pi are read from its source and documentation. ChatGPT there can use a WebSocket, which our hook point doesn't cover, so our ChatGPT seat choice on Pi is unproven.
- **Policy, once:** Pi doesn't change the risk. It would use the same plan logins in the same way.

### What practitioners report about Pi with many sessions
- **It works in one process:** Rivet measured 0.8 MB per extra idle session with 100 live ([Rivet](https://rivet.dev/changelog/2026-10-01-introducing-pi-1-0-for-rivet/), vendor figure). An independent 59-check run confirms separate folders per session and recovery after a hard kill ([pmndre](https://github.com/pmndre/pine/blob/next/baseline/RESULTS.md)).
- **Memory grows with a session's whole history:** 127 MB of history took about 490 MB. The report was closed as not planned ([#10638](https://github.com/earendil-works/pi/issues/10638)). We'd have to unload idle sessions and reload only from the last compaction.
- **Shared add-on state can deliver a message to the wrong conversation** in a multi-session server ([#8408](https://github.com/earendil-works/pi/issues/8408), closed as not planned). The prototype loads add-ons per session, which avoids it.
- **By default the library trusts a repository's own Pi extensions**, so a repository could run code inside the engine. The prototype turns that off.
- **Bug reports from new contributors are closed automatically** and reopened if judged worthwhile. We couldn't count on fixes.

### Release stability, last 6 months (counted in the changelogs)
- **Pi:** 51 releases, 16 with breaking changes. Four of those touch what we'd build on: sign-in setup (July), session storage (August and September) and tool validation (November).
- **Pi Durable:** first shipped 1 October. 10 releases with breaking changes. Its readme says "The API changes without notice between releases".
- opencode isn't calmer: moving from 2.0.30 to 2.6.7 breaks four of our add-on areas.

## 2. The prototype
Two throwaway servers: one on Pi's library (about 100 dense lines plus our add-on files), one on Pi Durable (24 lines). 23 of 23 feature checks pass on the first (`pi-host/check.mjs`).

| Feature | On Pi's library | On Pi Durable |
|---|---|---|
| Many sessions, one process | out of the box | out of the box |
| Several processes | small: each session has an owner; one shared history file worked with 2 (M) | one process per history file, by design (C) |
| Streaming to a client | small | out of the box, late joiners included (C) |
| **Claude shaping: seats, headers, cache lifetime, usage, move on a limit** | **small: our add-on's core runs unchanged** | same code; signing tested |
| Allow, deny, ask | small. A waiting question is lost in a crash and asked again | waiting survives a crash (C); only deny built |
| Our tools | small: all 88 load from today's files; 3 were run | same |
| Background command, result later | small. A crash loses the command | not built |
| Sub-agents, also in the background | small | a few lines (C); not built |
| Steer and queue | out of the box | out of the box (C) |
| Compaction | out of the box, signed through our add-on | out of the box (C) |
| History in a database | small, but through a **private** function of Pi: a risk at every upgrade | out of the box, SQLite |
| Resume after a kill | small | out of the box |

**Real work, not built:** questions to the user, titles, plan mode, slash commands, skills management, connected services, web search and fetch, image handling, moving a session, our token-saving and briefing hooks (about 4,000 lines tied to opencode's hooks), provider sign-in screens.

**Same requests as today?** Yes in everything our add-on decides (M, same conversation on both, Haiku 4.5 and Opus 5.5):
- Address and 15 headers are identical, as are the billing line, identity, message layout and cache markers.
- It took removing newer Anthropic features that Pi switches on by itself. One of them sends only what is new in a conversation, which breaks our shaping. It could save upload later.
- What differs: each engine's own prompt and built-in tools; the thinking effort, which the two runs set differently; opencode's own headers are gone; 27 of the 92 shared tool names differ, mostly by one empty field, plus the built-in edit, read and write tools.

## 3. Measurements, like for like
All engines ran our add-ons, two seats, the Claude shaping and Manta's read traffic. Every session has about 145k tokens of history and works out of step with the others. "opencode 2.6.7" includes folder unloading, one event reader and no undo snapshots. "opencode 2.0.30" includes folder unloading.

| Sessions | | opencode 2.0.30 | opencode 2.6.7 | **Pi** | Pi Durable |
|---|---|---|---|---|---|
| **12** | CPU, cores | 0.63 | 0.39 | **0.19** | – |
| | memory | 772 MB | 719 MB | **395 MB** | – |
| | wait between steps | 0.24 s | 0.13 s | **0.10 s** | – |
| | new chat to first request | 0.64 s | 0.82 s | **0.04 s** | – |
| **30** | CPU, cores | 1.12 | 0.67 | **0.33** | 0.35 |
| | memory | 1.3 GB | 1.1 GB | **0.6 GB** | 0.4 GB |
| | wait, median / slowest 5% | 0.41 / 0.82 s | 0.14 / 0.53 s | **0.10 / 0.47 s** | 0.11 / 0.18 s |
| | age of text on arrival, median / slowest 5% | 105 / 222 ms | 57 / 111 ms | **1 / 11 ms** | 55 / 105 ms |
| **60** | CPU, cores | 1.18, **overloaded** ¹ | 0.98 | **0.52** | 0.43 |
| | busiest thread | 0.80 | 0.67 | 0.47 | **0.40** |
| | memory | 2.2 GB | 1.8 GB | 0.9 GB | **0.6 GB** |
| | wait between steps | 11 s ¹ | 0.21 s | 0.10 s | **0.09 s** |

¹ First round, all sessions in step, which makes waits longer for every engine. In that round 2.6.7 waited 0.45 s and Pi 0.99 s at 60 sessions; the round out of step is closer to real work.

- **One session:** 0.16, 0.15, **0.04** and 0.04 core (2.0.30, 2.6.7, Pi, Durable). **Ten, in step:** 0.42, 0.36, **0.12**, 0.12.
- **A hundred:** Pi in one process, 0.64 core and 1.1 GB. opencode 2.6.7 in three processes, 2.06 cores and 3.3 GB.
- **Today's setup** (2.0.30, 60 finished folders still loaded), 12 sessions: 1.08 cores, 1.5 GB, 0.48 s. The unloading fix alone almost halves it.
- **Idle folders don't matter once handled.** 2.6.7 at 30 sessions: 0.55, 0.60 and 0.57 core after unloading 0, 60 and 120. Pi: 0.28, 0.27 and 0.27 with 0, 60 and 120 idle sessions *still loaded*. Out of step with 120, the picture is the same: 1.11 (2.0.30), 0.69 (2.6.7), 0.31 (Pi).
- **Several processes:** they lower the busiest thread but raise the total. 2.6.7 at 60 sessions: 0.98 core in one, 1.26 in two (busiest thread 0.44). Pi: 0.52 and 0.65. Three opencode processes on one history file ran for 90 s without an error, if started one after the other; started together, one fails. That is not proof against the open "database is locked" report.
- **Start:** opencode 0.4–0.6 s, Pi 1.0 s, Durable 0.3 s.
- **After a hard kill with 30 busy sessions:** Pi was back in 2.2 s and **every conversation went on by itself within 2.7 s**. Durable: 0.4 s and 3.9 s. Both opencode versions answer in 0.5 s, but **none** of the conversations resumed in 40 s; all did after a new message. Today our supervisor sends those.

**Reading limits.** Pi ran without our briefing, token-saving and title work, which opencode carried. That favours Pi a little. A live step costs about 1.7 times a bench step on today's opencode (3.6 against 2.1 CPU-seconds). VM timings vary by about 10% between runs.

## 4. What this box would gain
**Today, 12 sessions in flight, 4.5 of 8 cores busy** (M, first study): opencode 0.93, our server 1.14, the tasks' own commands 1.30, everything else 1.1.

| | Today | Improved opencode (2.6.7) | Pi for everything | Pi for tasks only |
|---|---|---|---|---|
| Engine CPU at 12 in flight (A ²) | 0.93 | 0.34 | 0.16 | about 0.25 |
| **In flight, our server unchanged** (A ³) | **12–13** | **12–13** | **12–13** | **12–13** |
| **In flight, our server twice as light** (A ³) | – | **about 25** | **about 25** | **about 25** |
| In flight, our server no longer a limit (A ⁴) | – | about 31 | about 35 | about 33 |
| Wait between steps (M, bench) | 0.48 s | 0.13 s | 0.10 s | mixed |
| New chat to first request (M, bench) | 1.3 s | 0.8 s | 0.04 s | 0.8 s (chats stay) |

² Bench cost per step × 1.7 × today's 15.6 steps a minute.
³ Our server's main thread is at 0.85–0.95 with 12 in flight; assumes its load grows with sessions.
⁴ (6.5 usable cores − 1.1 other − 1.14 our server) ÷ (0.108 core of commands + the engine's share per session). Memory is not first: the tasks' commands use about 0.23 GB per session and the box had 8.3 GB available when checked.

- **From improved opencode to Pi: about 0.2 core at today's level, 0.3 at 30 sessions, of 8.** Commands, tests and builds cost several times more than either engine.
- **Felt speed:** 0.03 s less per step, against model answers of many seconds. The noticeable part is a new chat starting 0.8 s sooner and smoother text.
- **Pi for tasks only** gives roughly half of a small gain, and two engines to maintain.

## 5. What a switch would take
**What makes it smaller than I said:** since the last opencode migration, the apps receive Manta's own message format, whatever the engine. The desktop and iPhone apps wouldn't change if a Pi server produced the same events.

| Component | Size today | What happens |
|---|---|---|
| Claude and seat add-on | 3,051 lines | about 2,900 reused as is; a 20-line adapter |
| Manta tools | 4,100 lines | reused as is |
| Briefing, tool scoping, output caps, code mode | about 2,200 lines | rewritten on Pi's hooks; long-output cap already in Pi |
| Token saving | 1,508 lines | logic kept, connection rewritten |
| **Engine server** (sessions, events, approvals, jobs, sub-agents, resume) | doesn't exist | **new, ours to own**; the prototype is its skeleton |
| Engine client and event translation | 4,228 + 781 + 1,477 lines | a second adapter producing the same internal events: 45 calls, about 25 event types that matter (A) |
| History reads | 43 queries in 7 files | either Pi writes the same two tables, or each reader learns a second source |
| Launch, delivery, supervisor | 8,522 + 445 + 845 lines | engine choice per session; the supervisor's restart handling gets simpler |
| Settings: providers, models, sign-in | 1,173 lines | rewritten |
| Import of 25,663 sessions | 15 GB | **don't import**: old sessions stay readable on opencode; convert one only when it is continued |
| Other users' boxes | update script | ships with the server package; opencode stays installed until the last milestone |
| iPhone and desktop | – | no change expected |

**Disappears:** the per-folder loading problem, reading running commands every 250 ms, the opencode binary and its forward-only migrations.
**Added for good:** we own an engine server, and we follow a library that broke something in a third of its releases.

**Side by side:** the engine is a property of each session, decided when it is created and never changed. The Pi server speaks the subset of opencode's interface that Manta uses, so everything above it stays the same. Rolling back means new sessions go to opencode again; Pi sessions finish where they are.

| Milestone | Contents | Go on only if |
|---|---|---|
| **M0** | Improved opencode live; our server lighter | a trigger in section 6 is met |
| **M1** | Pi server behind the same interface; one kind of background task, this box only | a week without a lost or stuck task; Claude cache hits within 2 points of opencode's; engine cost per step at most half |
| **M2** | All background tasks here: sub-agents, approvals, search, usage, tracking | two weeks at the same failure rate; one Pi upgrade absorbed without a user-visible break |
| **M3** | New chats here: questions, plan mode, commands, ChatGPT and Kimi seats | the user prefers it; no missing feature in daily use |
| **M4** | Other users' boxes, new sessions only | a month without an engine rollback |
| **M5** | Remove opencode | old sessions convert on demand without loss |

**Which Pi:** build on the library first. Pi Durable fits better (crash recovery, waiting approvals, database history, late-joining clients are its core), but not while its interface changes in most releases.

## 6. Recommendation, and what would change it
**Stay, with Pi as the prepared alternative.** No @dev brief from this study: the prototype shows a clear win for the *engine*, not for the *box*.

**The numbers that decide it:** 0.2 to 0.3 of 8 cores, 0.03 s per step and at most 4 more sessions, against owning an engine server and rewriting settings, hooks and a second adapter.

**I'd switch, starting with M1, if any of these happens:**
1. After the upgrade, opencode's busiest thread is above 0.5 core at 12 in flight, or steps still wait more than 0.3 s.
2. Our server is below 0.4 core at 12 in flight, and opencode is over 25% of the busy CPU at 25 in flight.
3. The 2.6.7 upgrade fails its gate, or our add-ons break again at the next one. Then Pi's cost is no longer extra.
4. Engine restarts keep costing work. Pi's recovery is the strongest reason besides speed.
5. Pi Durable goes three months without a breaking change.
6. The product needs more than about 60 sessions on one box, or tasks run on other machines so that the engine is most of the local load.

**Next, in this order (already planned):** unload idle folders; lighten our server; upgrade to 2.6.7. Our server moves ahead of the upgrade, because it decides how many sessions run.

## 7. Decision for the user
**Accept staying on opencode, with the triggers above?** Recommended: yes. The alternative is to start M1 now, for better crash recovery and independence from opencode rather than for speed.

## Unverified
- ChatGPT and Kimi on Pi with real or scripted traffic; any real model on Pi, including real cache hits.
- Behaviour over days: Pi's memory with long histories, and upgrades.
- The 1.7 factor for engines other than 2.0.30, and all "in flight" numbers.
- Claude Code and Codex through a proxy.
- Pi Durable: approvals, background work and compaction were read, not built.

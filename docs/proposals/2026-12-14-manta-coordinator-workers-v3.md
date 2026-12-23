# Proposal v3: Manta as app + coordinator + workers (2026-12-14, rev. 2: v1 = self-hosted)

Author: @tech-lead (proposal, no code). Builds on v2 (`b101dd65`), which it replaces. Rev. 2 rescopes v1 after the user's decision below; rev. 1 is `06099391`.
Status: for the user to decide what §15 still asks. No user-facing control here is approved scope: UI items are in §15.

## 0. What was agreed, and what rev. 2 changes

Agreed earlier: one program with three roles (app / coordinator / workers); one code path everywhere (a single machine is a coordinator plus a local worker, no separate mode, tmux removed); conversations stored at the coordinator; the lead runs on the coordinator with no local shell and reaches workers remotely; one opencode per user on the coordinator and one per worker; workers modelled on Multica's daemon.

The user's decision (verbatim): "For the first version, let's do only self-hosted, have the whole thing built, but it can run on the same box. And we'll move over everything to this system, so it will be basically transparent for users. At least it needs to be as much as possible. Does that work? And then we'll iterate for the freestyle of load."

**It works.** Freestyle was never on v1's critical path (tmux removal → migration was), so dropping it removes risk and ~5 agent-days but does not shorten the calendar much. What it changes:
- **v1 = coordinator + a local worker daemon on the same machine**, over the real protocol (loopback WebSocket), on every existing install, migrated transparently (§8, §13).
- **Remote workers on the user's own servers are out of v1** (user decision, §0.1): everything runs on the same server. The protocol still supports them (≈ 3 agent-days later, old U16).
- **Everything Freestyle moves to later iterations** (§16): HOME and task VMs, snapshots, edge credential injection, hosted instances, pause/wake, spend controls. v1 keeps the protocol seams so they drop in without rework (§16.1).
- **Load**: v1 takes the measured bottleneck (process spawning and tmux status work) off the server's main thread; the agents' own CPU and RAM stay on the same box until Freestyle workers arrive (§9).

### 0.1 Decisions taken (2026-12-14)

The user's words (verbatim): "Workers should run on the same server than Manta. Everything should be on the same server for the first version. At the switch, we should pause everything and restart. Yeah, exceptions are okay. And no new screen in the first version is also okay."

1. **Everything on the same server in v1.** Coordinator and its one local worker on the same machine; remote workers (old U16) move to a later iteration.
2. **Switch-over = pause everything, restart, continue.** No drain window: every running job is paused, the system switches, and paused jobs continue automatically on the new system (§8.2).
3. **The §13.2 exceptions are accepted.**
4. **No new screens in v1**; anything new is CLI only, and the apps reuse today's states.

## 1. Recommendation

1. **One program, `manta`, three roles**: `manta app` (laptop, phone; display only), `manta coordinator`, `manta worker`. Same build, same Node runtime bundle Manta already ships.
2. **v1 is self-hosted only, on one server.** Every install becomes a coordinator plus its local worker on the same machine.
3. **The coordinator never spawns tmux, git or a shell.** It holds records (projects, conversations, jobs, tracker, schedules), queues and routes work, stores every conversation, and runs the lead's opencode. Everything that touches a repo runs on a worker, even when the worker is the same machine.
4. **Workers are one daemon** (≈ Multica's): outbound WebSocket, claims work, runs opencode, worktrees, commands, PTYs, journals every report until acknowledged.
5. **Every install moves over with no visible change** except the short list in §13.2; proven by an app contract suite recorded from today's server and a migration replay on a copy of this box's real state.
6. **v1 ≈ 65 agent-days; ≈ 5–6 weeks wall-clock with 6–7 agents, ≈ 8 weeks with 3–4** (§12).

## 2. Why now: today's single server is main-thread bound (measured 2026-12-14)

- ~27 % of the server's main thread is spent spawning tmux/git child processes from a 1.2–1.4 GB process (profile; `ps` shows 1.43 GB RSS today).
- Status over 119 tmux windows is recomputed repeatedly; the 2.5 MB job store (`~/.manta/delegate-jobs.json`, 2,526,489 bytes) is re-read on many requests.
- 70–120 slow-reply stalls an hour (stall recorder).
- One opencode runs every conversation: 4.16 GB RSS right now (3.5 GB earlier today); a second opencode that has run 77 h holds 200 MB. Multica's daemon on the same box: 17 MB.

None of this is fixed by offloading jobs alone (v2): the tmux/git spawning and the topology rebuilds are the coordinator's own work. v3 removes them from the coordinator by construction; v1 delivers that on the same box.

## 3. Architecture

| Role | Runs | Holds | Never does |
|---|---|---|---|
| **App** | Desktop, iOS | Nothing durable; a view of the coordinator | Talk to workers directly |
| **Coordinator** | HTTP + WebSocket API for apps (today's, unchanged); WS gateway for workers; scheduler (routines, follow-ups, webhooks, forge rules); per-user lead opencode | Today's state directory as is (devices, pairing, auth, secrets, routines, schedules, webhooks, pages, tracker, research, knowledge) + a new SQLite store for conversations, jobs/runs and workers | Spawn tmux, git, shells or test runs; open a path under a project or worktree |
| **Worker (daemon)** | opencode (one per worker), project and agent chats, background jobs and routine runs, git worktrees, commands, PTYs | Worktrees (adopted in place on migration), opencode's DB, its journal, the machine's own sign-ins | Decide what runs; store the canonical transcript |

**Placements in v1.**

| Case | Coordinator | Workers | Credentials |
|---|---|---|---|
| Self-hosted, one machine (every install after migration) | `manta coordinator` | `manta worker` on the same machine, `kind:"local"`, over loopback WebSocket | Stay on the machine |

One code path: the local worker uses the real loopback WebSocket, not an in-memory shortcut. The `credMode` and `kind` fields already carry the Freestyle values (`edge`, `freestyle-home`, `freestyle-task`); v1 implements `local` only (§16.1).

**Which conversation runs where.**
- *Lead chats* (Manta) → the coordinator's per-user opencode (§5).
- *Project chats and agent chats* → the local worker.
- *Background jobs* (handoffs, tasks, delegate rounds, routine runs) → the local worker's slots.
- Every conversation, wherever it runs, is a coordinator record and its messages are streamed into the coordinator store (§6).

## 4. Worker lifecycle (v1)

**4.1 Daemon.** Follows Multica as observed on this box (`~/.multica`): a profile directory (`~/.manta-worker/<profile>/`) with credential, journal, a bare-clone cache per repo (remote workers only), and one workdir per conversation/job holding a git worktree plus the injected AGENTS.md, skills and context. Outbound WebSocket to the coordinator; heartbeat 15 s; dead after 45 s. Workdirs are garbage-collected when their branch is pushed and the conversation is closed, or after 7 days, or when disk passes 80 % (oldest first) — **for workdirs the daemon created; adopted worktrees follow today's cleanup rules unchanged**. Several profiles per machine are independent.

**4.2 The local worker.** Installed and enrolled by the coordinator itself at install or migration time (a loopback enrol code, no user step). Runs as its own systemd/launchd user unit next to the coordinator, so a coordinator restart or update does not kill running agents (today a server restart does disturb them). In `attached` mode it adopts existing worktrees where they are and keeps project chats on their existing opencode session ids.

**4.3 Remote workers on the user's servers — later iteration (out of v1 by decision §0.1).** `manta worker enroll <code>` (code from `manta worker code` on the coordinator; CLI only in v1). Lifetime is the user's; the coordinator never stops them. Sign-ins and git logins stay on the server. A remote worker can be a project's home. It needs the coordinator reachable from the server (the box's existing public hostname or tailnet address). Work reaches it only as pushed commits (no shared filesystem).

**Does it fall out cheaply?** Yes, when we want it. Everything a remote worker needs is already in v1 for the local one (protocol, enrolment, journal, conversation streaming, PTY proxy, artifact transfer by bytes); the remote-only additions are clone-from-URL into the repo cache, enrol-by-code over the network, and the placement rule's "can this worker fetch the repo" check: ≈ 3 agent-days (old U16), in a later iteration.

**4.4 Placement rule (v1).** A conversation sticks to the worker that hosts its workdir. In v1 every job goes to the local worker. Continuation rounds prefer the worker that ran the previous round. The rule is one function with an ordered list of candidate sources, so Freestyle task VMs become one more source later.

## 5. The lead on the coordinator

**5.1 Shape.** One opencode per user on the coordinator, started on first lead message, stopped after 20 min with no busy lead chat and no app subscribed (sessions persist in its DB; restart cost is M1). Its working directory is an empty per-user directory. Its model calls leave from the coordinator with the machine's own credential.

**5.2 Tools.** Local shell and file tools are denied by the permission ruleset (`bash`, `edit`, `write`, `patch`, `read`, `glob`, `grep`, `list`, local MCP servers that spawn processes, `webfetch` to private addresses). In their place, coordinator-side tools that go to a worker over the protocol (on one box: the local worker over loopback):

| Tool | Does | Limits |
|---|---|---|
| `worker_exec` | Run a command on a worker (default: the project's home) in a project dir | 120 s timeout, 64 KiB output (head+tail kept), 4 concurrent per user |
| `worker_read` / `worker_list` / `worker_grep` | Read files from a worker | 256 KiB per read, 500 entries, 200 matches |
| `conversation_read` / `conversation_search` | Read or search any conversation, including running ones | Served from the coordinator store |
| Existing Manta tools | Handoff, tasks, tracker, routines, schedules, research, knowledge, pages, files | Unchanged for the lead; tools that hand over a file move its bytes, not a path (§16.1) |

Assumption: the agreed "lead has no local shell" holds in v1 even though the worker is on the same machine, so the lead behaves the same when workers move to Freestyle. The visible effect is §13.2 item 5.

**5.3 Per-user limits** (operator settings, not UI): 3 busy lead chats at once (a 4th waits with "queued"); 10 lead messages per minute; one lead turn ≤ 30 min. A limit hit is reported in the chat, never silently dropped. Defaults are generous for a single owner; they exist so hosted can use them later.

## 6. Conversation storage and streaming

- **Store**: SQLite (WAL) in the coordinator's state dir. Tables: `conversations`, `messages`, `parts` (convId, messageId, partId, rev, final, json), `asks`, plus an FTS5 index over final text parts (replaces today's search, which reads opencode's DB).
- **Durable stream**: the daemon subscribes to its opencode's event stream and sends `conv.part` D-frames for every *finished* or *revised* part, plus `conv.status` and `conv.ask`. Upserted by (partId, rev): replay is idempotent.
- **Live stream**: token-level deltas as ephemeral `conv.delta` frames only while an app or the lead watches that conversation. A dropped delta is healed by the next `conv.part`.
- **Reads**: the app reads conversations from the store, never from the worker. Prompts go app → coordinator (written first, with a client message id) → `conv.prompt` to the worker (idempotent by message id; re-sent on reconnect until the worker's opencode has it).
- **Privacy**: self-hosted, it never leaves the user's machine.
- **Volume** is unmeasured (§11 M3); the journal absorbs bursts; a coordinator that falls behind slows nothing on the worker.

## 7. Credentials (v1)

All credentials stay where they are today. Model sign-ins and seats, git logins and the user's tools live on the machine that runs the worker; the coordinator keeps today's secrets store and sends a secret's value to a worker only when an agent asks for it (`secret_provide` writes the 0600 file on the worker, as today on the box). The lead's model calls use the same machine credential as today. On a remote server (later iteration), that server's own logins are used; the coordinator never sees them. Edge injection for Freestyle is §16.

## 8. tmux removal and migration

**8.1 What changes.** 52 non-test server modules reference tmux (most: the tmux wrapper, RPC, the job engine, local/session status, project identity, PTY env, agents, topology, routines, peers). In v1:
- Projects and conversations become coordinator records; the sidebar/topology, session status and the peers tools read records and `conv.status`, not tmux windows.
- Background jobs run under the daemon (the runner half of the 7,097-line job engine moves to the worker, unchanged in behaviour; admission, prompt composition and result delivery stay on the coordinator).
- Terminals come from the daemon's PTY sessions: today's PTY module already spawns a real shell or AI CLI with node-pty (it attaches to tmux only for windows Manta didn't create); it moves into the daemon and is proxied by the coordinator (`pty.*` frames) to the app's existing terminal socket. The daemon PTY survives a coordinator restart and a link drop and replays its last 256 KiB on reattach (today a PTY has no scrollback recovery).
- The coordinator keeps the app-facing API shapes, the port, the box token and the device pairings; U15 first records every endpoint and event the apps use.
- The rest of today's state directory (`~/.manta`: devices, auth, secrets, routines, schedules, webhooks, forge rules, pages, widgets, tracker, research, knowledge, usage) is read by the coordinator in place; nothing about it moves.

**8.2 Migration of every install** (`manta migrate`, U12; runs as part of the release's update, not as a user step):
1. **Pre-flight (read-only)**: reads tmux topology (sessions → projects, windows → conversations with their opencode session ids, branches and worktrees), the job store, schedules (incl. in-chat follow-ups), routines, tracker; writes a mapping report with counts and anything that can't move. A failed pre-flight keeps the install on the old version and reports why (no half-switch).
2. **Pause everything** (decision §0.1): no new job, routine run or follow-up starts; every running job gets today's pause (it stops at its next tool boundary, its worktree and branch kept); a job that hasn't reached a boundary within 2 min is stopped as "cut off" and treated the same way (its worktree is intact; the continuation starts from it). Chat turns still running are interrupted, as a server restart does today; the conversation and everything already said are kept. Routines and follow-ups due during the switch fire right after it (same catch-up as after a restart today). No waiting for jobs to finish.
3. **Switch**: writes the coordinator store; imports every conversation's messages through opencode's API; starts the local worker in `attached` mode adopting worktrees in place and the existing opencode data (project chats continue on the same session ids); lead chats are imported into the lead's own opencode with `opencode session export/import` (fidelity to be proven in U12; fallback: continue with a summary, history fully readable). Routines keep their next-run times; schedules and follow-ups keep their crons; webhooks keep their URLs.
4. **Restart and continue**: the coordinator and the local worker start; every job paused in step 2 is re-queued as a continuation round on the same worktree, automatically, with no user step. Interrupted chats wait for the user's next message (we don't send messages on the user's behalf).
5. **Verify**: per project, counts of conversations, messages, jobs, routines, schedules, tracker items match; every transcript compared part by part; `git status` of every adopted worktree identical before and after. Failure → automatic rollback.
6. **Rollback for one release**: the old server, its stores and tmux are left untouched; `manta migrate --rollback` (also run automatically on a failed verify) restores the old state byte for byte and reports anything created after the switch.
7. tmux windows Manta didn't create are listed and left running in tmux.

**Order**: fixture installs in CI → a copy of this box's state (U14) → this box itself (largest install, so it goes after its own rehearsal, before the fleet; the user's own box is the canary) → every other install on its next update. New installs use v3 from release day.

## 9. Load on a single box in v1

What changes on the same machine, in plain terms:
- **Taken off the server's main thread**: process spawning for tmux and git (the measured ~27 %; the coordinator spawns nothing, asserted by a test hook), tmux status recomputed over 119 windows (replaced by status events the worker pushes), repeated reads of the 2.5 MB job file (indexed SQLite rows instead). These are the cause of the 70–120 stalls an hour; we expect most of them to go, and M5 proves it on a copy of this box's state before release (target: main-thread spawn share ≈ 0, p95 reply latency and stall count down; actual numbers recorded, not assumed).
- **Moved to a separate process on the same machine**: the git, worktree, terminal and agent-supervision work goes to the worker daemon. It is the same work on the same CPUs, but it no longer blocks the app's replies; a slow git command delays only that job.
- **Unchanged**: the agents' own CPU and RAM. Conversations and jobs still run in one opencode on the same box (4.16 GB today); heavy builds and tests already go to Freestyle VMs by box rule. Total RAM rises slightly: + the lead's own opencode (≈ 150–200 MB while awake, from the 77-hour instance; M1 measures fresh) + the daemon (Multica's is 17 MB; ours unmeasured, budget ≤ 100 MB) + the SQLite store. The coordinator should shrink from 1.43 GB (it no longer holds the job file and tmux topology in memory); unmeasured until M5.
- **What v1 does not fix**: agent load itself. That relief comes with Freestyle workers (§16); v1's single-box worker is exactly what they replace.

## 10. Limits that come with the split, and how each is handled (v1)

| Limit | Handling |
|---|---|
| Coordinator restarting or updating | Workers keep running and journal (64 MiB cap; progress compacted first, never results/usage); apps show today's offline state for the restart |
| Worker restarting or crashing | Runs end `failed: machine unreachable` after their ceiling + 30 min, or resume if the daemon returns within the grace; conversations stay readable from the store |
| Duplicate or stale work after reconnect | Two-phase start + epoch fencing (Appendix B), idempotent commands by id |
| No shared filesystem (designed for, even on one box) | Coordinator never opens worker paths; files handed to the user travel as bytes; remote workers work only from pushed commits |
| Lead latency (each `exec` is a round trip) | Loopback in v1 (milliseconds; M8); batch-friendly tool |
| Event volume into the coordinator | Finished parts only; deltas only while watched; measured (M3) |
| Version skew (coordinator ↔ daemon ↔ opencode) | Protocol major + build range; daemon self-updates when idle; opencode pinned per release; apps unchanged (same API major, `compatibility.mjs`) |
| Disk on workers | Multica-style GC for daemon-created workdirs (§4.1); adopted ones as today |
| Previews / dev-server ports on a remote worker | Out of v1; local worker unchanged (same machine) |

## 11. Measurements (v1)

| # | What | How | Decides |
|---|---|---|---|
| M1 | Fresh opencode RSS idle, with 1 and 5 lead sessions, and its cold-start time | Start `opencode serve` on a test VM, sample RSS/time | Lead sleep timeout, RAM budget |
| M3 | Bytes and frames per conversation-hour, durable vs live | Run the daemon against recorded opencode sessions | Store sizing, journal cap |
| M4 | Transcript size distribution | Export a sample of this box's sessions (read-only) | Store growth |
| M5 | Coordinator main-thread %, spawn count, p95 reply latency and stalls/hour on the copy of this box's state, before vs after | Existing profiling scripts + stall recorder against the U14 stack | Proves §2/§9 |
| M8 | Lead `worker_exec` round trip on loopback | U14 E2E | Lead UX |
| M10 | Switch-over downtime (apps offline), pause time, and time until paused jobs run again, on the rehearsal | U14 rehearsal | Release-notes wording |

M2, M6, M7 and M9 (Freestyle) move to §16.

## 12. v1 (self-hosted)

**In v1:** the three roles from one build; coordinator store (SQLite) with conversations, jobs, workers; worker daemon on Linux x64/arm64 and macOS arm64; enrolment (loopback auto-enrol only); the local worker on every install; project chats, agent chats, background jobs, routine runs and terminals on workers; lead on the coordinator with the tools of §5; conversation streaming, store and search; artifacts moved as bytes; per-user limits; tmux removed; `manta migrate` with automatic verify and rollback, run on every install; the app contract suite.

**Out of v1 (later iterations, §16):** remote workers on the user's own servers (old U16, ≈ 3 agent-days); Freestyle HOME and task workers, per-project snapshots, edge credential injection, hosted instances and `manta hosted create`, pause/wake, spend guard and cost controls, warm pools, Freestyle PTYs and previews, our own billing/signup, the web app, analytics over stored conversations, teams, Windows workers, any new UI beyond today's states.

**Units** (Sonnet-class agents: each unit owns its files, builds against the frozen U1 package, and has its acceptance tests written into its brief; specs in Appendix C):

| Unit | What | Depends | Agent-days |
|---|---|---|---|
| U1 | Protocol + state-machine package (frames, reducers, journal, versions) | — | 3 |
| U2 | Conformance + fault-injection suite, by a different agent from U1 | Appendix A/B | 3 |
| U15 | App contract suite: record every endpoint/event the desktop and iOS apps use from today's server; replayable against any server | — | 3 |
| U13 | One build, roles as subcommands, install units (coordinator + worker), self-update, CI | — | 2 |
| U3 | Coordinator store: conversations, parts, FTS, jobs/runs, workers; JSON job-store import | U1 | 4 |
| U4 | Worker gateway: WS endpoint, loopback auto-enrol, registry, revoke, limits engine | U1 | 2 |
| U6 | Daemon core: link, journal, opencode supervisor (incl. `attached`), workdirs/GC, runner moved from the job engine, conversation host | U1 | 6 |
| U9 | Exec / fs / PTY on the daemon + coordinator proxy; artifact transfer by bytes; secrets materialised on the worker | U1 | 4 |
| U5 | Run coordination: queue, placement, offer/accept/start, fencing, result delivery | U1, U3 | 3 |
| U7 | Conversation streaming + app read/prompt path from the store | U1, U3 | 4 |
| U8 | Lead on coordinator: per-user opencode manager, no-shell ruleset, worker tools, limits, sleep | U1, U3, U4 | 4 |
| U11 | tmux removal: topology, status, peers, routines, agents from records; U15 green | U3, U7, U15 | 5 |
| U12 | `manta migrate`: pre-flight, pause everything, import, adopt, restart and continue, verify, auto-rollback | U3, U6, U11 | 5 |
| U14 | Switch-over: single-box E2E, migration replay on a copy of this box, rollback replay, U15 against the new stack, M5/M8/M10 | all | 4 |

**Order and review points.**
- **Wave 0 (days 1–3)**: U1, U2, U15, U13 (4 agents). **R1 contract freeze**: tech-lead reviews U1 against U2, and U15's recorded inventory against the apps' code; the most important review.
- **Wave 1 (days 4–9)**: U3, U4, U6, U9 (4 agents).
- **Wave 2 (days 8–14)**: U5, U7, U8, U11 (4 agents).
- **R2 (day ~14)**: on one machine with tmux gone, a project chat, a background job, a terminal and a lead `worker_exec` work end to end; the job engine's moved tests pass against coordinator + local daemon; U15 green.
- **Wave 3 (days 14–19)**: U12, U14. **R3**: migration replay and rollback replay on this box's copy, U15 green unchanged, M5 green; owner review.
- **Days 20–26**: fix rounds; **R4** final review; the lead merges; a human tags the release; this box migrates first, then the fleet (§8.2).

**Estimate.** 52 agent-days building + ~13 for review-driven fix rounds (≈ 25 %, higher than for stronger models because the job-engine split and migration are where Sonnet-class agents drift) ≈ **65 agent-days**. Critical path U1 → U3 → U11 → U12 → U14 = 3 + 4 + 5 + 5 + 4 = 21 working days, plus review waits and fixes:
- **6–7 agents: ≈ 5–6 weeks** wall-clock (the critical path is the limit; extra agents don't shorten it). No wave needs more than 4 agents at once, so 4–5 is the useful maximum.
- **3–4 agents: ≈ 8 weeks** (≈ 65 / 3.5 ≈ 19 agent-days per agent, and waves 1–2 overlap less).
- Dropping Freestyle (≈ 5) and remote workers (≈ 3) saves agent-days but not calendar: neither was on the critical path.

## 13. Transparency: what "users don't notice" means, and how we prove it

**13.1 Guarantees** (each with its proof):

| Users keep | Proof |
|---|---|
| Same apps, no app update needed; devices stay paired (same URL, port, box token, pairing) | U15 contract suite recorded from today's server passes unchanged against v1 (same API major); the existing desktop/iOS unit and e2e suites pass with no change |
| Every chat, with its full history, and the ability to continue it | Migration replay on a copy of this box's real state (119 windows, 2.5 MB job store, real opencode DB): every transcript equal part by part; every project chat continues on its original session id with a new prompt |
| Every background job's record and result; running jobs continue automatically | Replay: job counts and results equal; a job paused mid-run at the switch continues as a continuation round on the same worktree |
| Every worktree and branch untouched | `git status` and HEAD of every adopted worktree identical before/after |
| Tracker, routines (next run times), schedules and follow-ups (crons), webhooks (URLs), forge rules, secrets, pages, widgets | Replay compares each store; a scheduled follow-up and a routine fire on time on the migrated copy |
| Search finds what it found before | Replay runs 50 recorded searches before and after; same hits (ranking may differ: FTS replaces opencode's search) |
| Terminals open in the same project dir with the same launchers | U15 terminal cases; PTY tests |
| Nothing lost if it goes wrong | Rollback replay restores byte for byte; failed verify rolls back automatically |
| Faster, not slower | M5 before/after on the copy |
| Agents work the same way: same instructions, scripts, secrets; tests still go to Freestyle through the user's own scripts | §13.3 parity probe + fs-run sample in the migration replay |

**13.2 Exceptions** (what can't be fully transparent, and how close we get):
1. **Open terminals and AI-CLI terminal sessions end once, at switch-over** (as on any server restart today: today's PTYs have no recovery). Reopening gives a fresh shell in the same directory. After v1, terminals survive coordinator restarts.
2. **A short offline moment at switch-over** while the coordinator restarts (the apps' existing "reconnecting" state; length measured in M10).
3. **Running jobs are paused at the switch** and continue automatically as a continuation round (one extra round entry in their history); chat turns running at that moment are interrupted and wait for the user's next message.
4. **tmux windows the user made by hand** are no longer shown or attachable in the app, and the peers tool no longer sees AI CLIs running in tmux; they keep running in tmux and are listed in the migration report.
5. **The lead's own tool calls change name** (its shell and file reads become worker calls); results are the same, loopback-fast. Old lead chats continue on their session if opencode's export/import holds across instances (U12 proves it), else on a summary with the full history readable.
6. **Anything outside Manta that read tmux** (user scripts, an rc file auto-attach) stops seeing Manta's windows.
7. **Search ranking** may differ slightly (same hits, different order).

**13.3 Agent environment parity (requirement).**

The user's words (verbatim): "We have in our agents at MD to run on Freestyle, but confirm that we need to keep this... That each user setup is completely agnostic of how or where tests are run. And so confirm that... Once we move over, agents will work the same way, meaning that they will still continue to send tests to freestyle."

Confirmed, and made a requirement:
- **Manta stays agnostic of where tests and builds run.** That policy is the user's own setup, not Manta code. On this box it is the global `~/.config/opencode/AGENTS.md` rules plus `~/.local/bin/fs-run.sh` / `ronda-verify.sh`, which use the Freestyle key in `~/.manta-secrets`. v1 adds no test placement of its own, and later Freestyle *workers* (§16) don't replace it: an agent on any worker keeps following its user's rules.
- **The local worker starts opencode exactly as today's opencode service does**: same OS user, same HOME, same PATH (including `~/.local/bin`), same environment (e.g. `DISABLE_TELEMETRY`, the Freestyle settings, timezone, opencode flags, memory limits, private /tmp), the same global opencode config, instructions, custom tools, plugins and skills (`~/.config/opencode`, `~/.agents/skills`, Manta agent folders), and the same file access to `~/.manta-secrets` and the projects' credential files. On migration the worker takes this environment from today's opencode service definition and its drop-ins (the adopted install's own values, never a built-in default list); on a fresh install it uses the installing user's login environment.
- **Acceptance test (part of the U14 migration replay, and of U12's fixture test):** before and after the switch, the same probe agent prompt run through the worker reports its OS user, HOME, PATH, the relevant environment variable *names* (values never printed), the list of loaded instructions files, custom tools and skills, and whether `~/.manta-secrets` and a project credential file are readable; the two reports must be identical. Then a sample test command run by an agent through the worker still goes through `fs-run.sh` to a Freestyle VM (a `dev-mantaui-` VM, deleted by trap) and returns its result.
- **Where it lands:** U6 (the opencode supervisor starts opencode with the captured environment; no environment of its own), U13 (the worker's user unit inherits the captured environment and drop-ins), U12 (capture the environment from the existing service at pre-flight and refuse the switch if it can't), U14 (the parity probe and the fs-run sample on the real copy).

## 14. Risks

1. **Size of the change to a working product.** tmux removal, the split and migration land together on the most-used paths. Mitigation: behaviour moved not rewritten; moved tests as the R2 gate; U15 contract suite; automatic verify and rollback; this box first after its own rehearsal, then the fleet.
2. **Migration fidelity on the largest real state** (cross-instance `opencode session import` unverified; 119 windows of history). Mitigation: rehearsal on a copy of this box; summary fallback; nothing switched on a failed verify.
3. **Load relief smaller than hoped**: the agents' 4 GB stays on the box. Mitigation: M5 gate before release with before/after numbers; Freestyle workers are the next iteration.
4. **Sonnet-class agents diverging** on the protocol or the 7,097-line job-engine split. Mitigation: frozen U1 package, independent conformance and contract authors, file ownership per unit, owner reviews at R1–R4, fix budget 25 %.
5. **Seams that v1 never exercises** rot before Freestyle arrives. Mitigation: the conformance suite runs the real stack with the worker in a separate container and no shared paths (U2/U14), even though v1 ships one server only.
6. **Event volume and store growth** (unmeasured). Mitigation: finished parts only, deltas only while watched, M3 early in U6/U7.
7. **Agent environment drift** after the switch: a system-managed service gets a minimal environment by default (no `~/.local/bin` on PATH, no login-shell variables, different /tmp), so agents could silently stop finding `fs-run.sh` or the Freestyle key and fall back to running tests on the box. Mitigation: environment captured from today's service, never defaulted; the §13.3 parity probe and fs-run sample gate the switch-over; a failed probe rolls back.

## 15. Questions

All four decisions are answered (§0.1). Nothing is open for the user before Wave 0. Earlier decisions also settled: who pays Freestyle, hosted onboarding, subscriptions on hosted/Freestyle, opt-in vs default migration (everyone moves, this box first).

## 16. Later iterations: Freestyle for load, then hosted

**16.1 Seams v1 keeps so Freestyle drops in without rework.**
- Protocol fields and frames already in Appendix A and in the conformance suite: `kind` (`freestyle-home`, `freestyle-task`), `credMode` (`edge`), `vmId`, `worker.idle`, `prepare`, `idleAfterMs`, and the `waking` state in Appendix B. v1 validates and stores them; the coordinator ignores `worker.idle` and never sends `prepare`.
- The coordinator never touches worker paths (asserted); every file the user gets (pages, files, media, widgets) and every secret travels as bytes over the protocol, even on loopback.
- The daemon's repo cache and clone-from-URL path is specified in the protocol (`workdir.repoUrl`) and exercised by the conformance suite's separate-container scenario; remote workers and task VMs reuse it.
- Placement is one function with ordered candidate sources; Freestyle is a new source plus a provider module (old U10), not a change to run coordination.
- The lead has no local shell already, so a remote HOME changes nothing for it.
- Credentials are a per-worker setting, not a code path; edge injection adds a provider step, not a daemon change.

**16.2 Iteration 2: Freestyle workers for load** (old U10 + measurements M2, M6, M7, M9; ≈ 5–7 agent-days plus a live trial): HOME worker with daemon-decided idle → pause and wake; per-project snapshots and ephemeral task VMs; edge credential rules (Claude, API keys, GitHub); concurrency budget, spend guard, sweep. Design kept from rev. 1 below.

**16.3 Iteration 3: hosted instances** (one coordinator per user in a capped container, operator-provisioned first); subscription-terms decision returns then.

### 16.4 Freestyle worker design (rev. 1, kept for iteration 2)

**HOME worker (Freestyle, persistent, one per user).**
- Created at sign-up from Manta's base snapshot (daemon + pinned opencode + git + Node), default 4 vCPU / 8 GiB / 32 GB (resizable up, never down).
- Enrolment: the coordinator creates the VM, then passes a single-use enrol code through `vm.exec`; the daemon swaps it for its long-lived credential (stored 0600 on the VM's disk; it is a Manta worker credential, not a model or git credential).
- **Idle → pause is decided by the daemon, not by Freestyle's idle timeout.** Freestyle pauses only on "no network activity"; our 15 s heartbeat would keep the VM awake forever. The daemon reports `worker.idle` after 10 min with no busy conversation, no running job, no attached PTY and no `exec`; the coordinator calls Freestyle `pause()` (memory kept, compute billing stops). As a backstop the VM carries `maxRunSeconds` = 12 h, so a stuck "awake" never bills more than 12 h.
- **Wake**: any prompt, job, PTY open or lead `exec` for a paused HOME worker makes the coordinator call `start()`, wait for the daemon's `hello` (reconnect after the frozen TCP link is dead), then send the queued command. Commands are idempotent, so a double wake is harmless. Resume time is unmeasured (§11 M2).
- Loss (VM deleted or corrupted): conversations are intact at the coordinator; a new HOME worker is created; unpushed work in the old worktrees is lost (pushed branches are not). Continuing an old conversation on the new worker starts a fresh opencode session seeded with the stored transcript (opencode `session import` of the exported JSON if it works across machines, else a summary) — see §9.

**Parallel task workers (Freestyle, ephemeral).**
- **Per-project snapshot** `mw-<user>-<project>-<lockhash>`: built on a throw-away VM from the base snapshot by the daemon's `prepare` (clone into the bare cache, run the project's install, pre-pull its Docker images, warm the daemon), then snapshotted, then the VM deleted. Never contains a credential. Rebuilt when the default branch's lockfile hash changes or after 7 days; one per project kept, the old one deleted (box rule).
- A job is placed on a task VM when: the project has a ready snapshot, the base commit is pushed, the user's Freestyle concurrency budget has room (Free 10 / Hobby 40 / Pro 400 VMs, minus HOME), and the user's spend guard allows. Else it queues or runs on the HOME worker.
- VM created ephemeral (`autoDeleteSeconds: 0`), `maxRunSeconds` = job ceiling + 15 min; enrol code passed by `vm.exec`; one job per VM; the daemon pushes the branch, streams the transcript, reports the result; the coordinator deletes the VM (also on failure; a periodic sweep deletes any `mw-` task VM with no live run).

**Edge credentials (hosted coordinator or self-hosted, Freestyle workers).**

| Case | Model credentials | Git | Project secrets |
|---|---|---|---|
| Hosted coordinator, Freestyle workers | Held by the coordinator. For each VM it creates a Freestyle TLS egress rule that sets `Authorization: Bearer <token>` on requests to the provider host; the VM holds a placeholder. Never on a VM disk or in a snapshot. Rotation = replace the rule (the coordinator refreshes OAuth seats and updates rules before expiry). Rules deleted with the VM | Same mechanism for `github.com` HTTPS (token header), scoped to that VM | Sent in the job/conversation parameters as process env (memory only, not written to disk by the daemon) |

Caveats, stated plainly:
- **Subscription terms.** Using a personal Claude or ChatGPT subscription from our hosted servers and from cloud VM IPs, on the user's behalf, may conflict with the provider's consumer terms. Not verified; API keys are the clean path. This is a decision for you (§13 Q3).
- Freestyle's documented edge example covers Claude Code on `api.anthropic.com`; whether Codex/ChatGPT subscription traffic accepts an edge-injected token the same way is **unverified** (M9). Fallback for v1: Codex runs only on BYO workers or with an API key.
- Freestyle overwrites the named header but doesn't strip others: the daemon must not set competing auth env (`ANTHROPIC_API_KEY` etc.) on edge workers (the guide's own warning). Acceptance test in U10.

**Freestyle measurements.**

| # | What | How | Decides |
|---|---|---|---|
| M2 | Freestyle pause→resume p50/p95, snapshot→VM boot p50/p95, daemon reconnect after resume | 30 trials on a test VM (`dev-mantaui-` prefix, deleted by trap) | Wake UX, task overhead cost |
| M6 | Whether a paused VM's memory image is billed as storage | One paused VM for a day, read the invoice/usage API | HOME idle cost |
| M7 | Freestyle idle timeout vs an open outbound WebSocket | Expect: never idles; confirms the HOME idle design | Design check |
| M9 | Codex/ChatGPT subscription through edge injection | One VM, one rule | Codex on Freestyle in iteration 2 |

### 16.5 Cost model (rev. 1, for iterations 2–3)


Prices: Freestyle pricing page read 2026-12-14 ($0.04032 per vCPU-hour, $0.0129 per GiB-hour, storage $0.000086 per GiB-hour, transfer $0.02/GB beyond 50 GB Free / 500 GB Hobby+; Hobby $50/month and Pro $500/month minimums are usage credit; free monthly allowance 200 vCPU-h + 400 GiB-h on every plan). Hetzner AX42 (8 cores, 64 GB) €99/month, Hetzner's own server list, 2026-12-14.

**Our hosted coordinator, per user per month** (inputs unmeasured where marked):
- Instance RAM awake: coordinator 100–200 MB (unmeasured fresh; today's is 1.4 GB with 119 windows) + lead opencode 150–200 MB while awake (the 77-hour instance: 200 MB) ≈ **0.25–0.4 GB**.
- Packed on an AX42 with 25 % headroom: 48 GB / 0.4 GB ≈ 120 users → **≈ €0.85/user/month** (if every instance stays awake; sleeping lead opencode lowers it). CPU: bounded by 3 busy lead chats per user and the cgroup; unmeasured.
- Storage: transcripts 1–10 MB per conversation (unverified, M4) × ~300/month ≈ 0.3–3 GB → cents.
- Upper bound if we hosted instances on Freestyle instead: 0.4 GiB × 730 h × $0.0129 ≈ $3.8/month RAM alone plus vCPU reserved 24/7 (0.25 vCPU ≈ $7.4) → ≈ $11/user/month. **Recommendation: dense containers on dedicated servers, not Freestyle, for coordinators.**

**The user's Freestyle cost** (their account):
- Default VM 4 vCPU / 8 GiB / 32 GB: 4 × 0.04032 + 8 × 0.0129 = **$0.2645 per running hour**; storage 32 GB ≈ **$2.0/month** paused (≈ $2.5 if the saved memory image is billed as storage: unverified, M6). 2 vCPU / 4 GiB: $0.132/h.
- HOME worker awake 4 h/day × 22 days = 88 h → **≈ $23 + $2 ≈ $25/month** at 4/8 ($13.6 at 2/4).
- **One background task** on a 4/8 task VM: 30 min of work + ~3 min boot/teardown (unmeasured, M2) ≈ **$0.15**; a 1-hour task ≈ **$0.28**. Per-project snapshot storage 10–20 GB ≈ $0.6–1.3/month.
- "Dozens of agents": 24 parallel 30-minute tasks ≈ $3.6, and needs Hobby (40 concurrent VMs). The Free plan's allowance covers ≈ 50 running hours/month at 4/8 (vCPU-bound).
- Model tokens are the user's own subscription or key in every case.

Today, for comparison: this box (8 cores / 15 GB) runs everything and stalls 70–120 times an hour.

---

## 17. Notes for the contract-freeze review (R1), added 16 Dec

Work paused by the user on 15 Dec, after Wave 0. Nothing below is decided; each item is an input for R1.

### 17.1 Ideas from Nanocode 1.0 (Paradigm, MIT / Apache-2.0, github.com/nanocodexyz/nanocode @ 217e037, docs/CONCURRENCY.md)
- **One writer per scope per epoch.** Every durable write is a compare-and-set on epoch or revision. A contended write either lands or gets a typed refusal (busy, queued, lost, fenced, unadmitted); nothing waits on a lock, and no lock is held across a network call.
- **Every wait has a deadline and a typed answer.** No silent hangs.
- **Every row names its writer** (writer id, epoch, op id), so a read-back after an unknown outcome decides "mine or not" by stamp, never by comparing bodies.
- **Effect gates.** One durable record before each side-effecting batch (merge, deploy, send, comment), keyed for idempotency. On resume, a lost result reaches the model as "outcome unknown" before the next model call; external effects never run twice; read-only calls are simply replayed. Partial model streams are dropped, not persisted.
- **Format versioning for rollback.** Every row carries its format tag. Release N+1 may only write a format that release N already reads (decoder ships first). Fits the pause, restart, continue switch-over.
- **Workers dial out** (their "Hands"): outbound WebSocket, no open ports, no VPN; API keys stay on the coordinator; a tool call can target a named worker. Matches §16; the named-target part is post-v1.
- **Invariant table with planted mutations.** Each invariant has a simulator check and a mutation that must turn it red. Our U2 suite already works this way; adopt their table format.
- Standalone, not v3-specific: a credential pool (rotate seats on rate limit or 401, with a cooldown) and hedged model calls (a second request after the p90 latency, capped at 10%).

### 17.2 Findings from Wave 0
- **U1 (protocol, v3/u1-protocol @ 118ddc7c):** 12 places where it filled spec gaps: RPC reply shape (`re`), `welcome.reconcile` rules, extra run-machine commands (workerGone, resync, helloReport), epoch bump timing, synthetic result for stop-before-start, worker job statuses and the 1 h retention, limit-to-outcome mapping, extra constants, draft frames, journal layout and JournalFull, conversation reducers, and its tests are not yet in the `npm test` glob.
- **U2 (conformance, v3/u2-conformance @ a6ec5f32):** 200 seeds, all 5 planted mutations caught; 7 of 40 scenarios red on two spec gaps: worker recovery after SIGKILL (persisted vs volatile state), and a never-drop frame larger than the journal cap. Also open: compaction vs contiguous acks, the revoke terminal result, freezing command payloads and result-sequence ownership.
- **U13 (packaging, v3/u13-packaging @ 6d9c229b):** U12 must write the captured environment to `$MANTA_WORKER_CAPTURED_ENV` or `$AUTH_DIR/worker-captured-env.json`; the idle probe answers "unknown" until U6.
- **U15 (app contract, v3/u15-app-contract @ e9b87731):** 416 surfaces, 91% of app-used ones covered; it found a send_file refusal in project chats (fixed since by #1932).

## Appendix A — Protocol v1 (normative)

v1 implements every frame; `worker.idle` is stored and ignored and `prepare` is never sent until iteration 2 (§16.1). The `kind` values `freestyle-*` and `credMode:"edge"` are accepted by the validators and refused by the v1 gateway with `refuse{reason:"unknown"}`.

**Transport.** Worker dials `wss://<coordinator>/worker/v1`, header `Authorization: Worker <credential>`, subprotocol `manta-worker.1`. Same transport on loopback for the local worker. Text frames, UTF-8 JSON, ≤ 1 MiB.

**Envelope.** `{ "v":1, "type", "id":<ULID>, "seq"?, "ack"?, "re"?, "body" }`
- `seq`: only on **D-frames** (durable worker→coordinator). Starts at 1 per worker id, +1 per D-frame, persisted in the journal, never reused.
- `ack`: on every coordinator→worker frame; the highest seq applied with no gap. The worker trims its journal to it.
- `re`: RPC responses carry the request id. RPC timeout 30 s unless stated; only idempotent RPCs are retried.
- Unknown `type` → ignore and log once; unknown body fields → ignore; missing required field → close 4400.
- Coordinator→worker **commands are idempotent by id** and re-sent after every `welcome` from desired state.

| Type | Dir | Body (required **bold**) | Notes |
|---|---|---|---|
| `hello` | W→C | **protocol**, **build**, **workerId**, **kind**:"freestyle-home"\|"freestyle-task"\|"byo"\|"local", vmId?, **credMode**:"edge"\|"local", **os**, **arch**, **capacity**:{**slots**, **ptys**}, repos:[{url, fetchable}], **opencode**:{version}, **lastAck**, **runs**:[{jobId, attempt, epoch, state}], **convs**:[{convId, sessionId, state}], **ptys**:[{ptyId, offset}] | First frame |
| `welcome` | C→W | **ack**, **serverTime**, **desired**:{build, sha256, url}, **accept**:{min,max}, **timers**:{heartbeatMs:15000, deadAfterMs:45000, idleAfterMs:600000}, **reconcile**:[{jobId, attempt, epoch, action:"continue"\|"start"\|"cancel"\|"withdraw"}] | Then pending commands |
| `refuse` | C→W | **reason**:"revoked"\|"version"\|"unknown" | Close 4401/4426 |
| `ping`/`pong` | both | t | After 15 s without frames |
| `claim` | W→C | **free** | On welcome, after a job ends, every 30 s while free > 0 |
| `offer` | C→W | **jobId**, **attempt**, **epoch**, **params** | |
| `accept`/`decline` | W→C (D) | **jobId**, **attempt**, **epoch**, reason? | |
| `start`/`withdraw` | C→W | **jobId**, **attempt**, **epoch** | `start` only after `accept` for that epoch |
| `job.state` | W→C (D) | ids, **state**:"preparing"\|"launching"\|"running"\|"pausing"\|"stopping"\|"finishing", **at** | |
| `job.progress` | W→C (D) | ids, **at**, label?, todos?, milestones?, **lastActivityAt** | ≤ 1 / 5 s / job; latest `at` wins |
| `job.usage` | W→C (D) | ids, **usageSeq**, **model**, **tokens**{input,output,cacheRead,cacheWrite}, usd? | Applied once per usageSeq |
| `job.result` | W→C (D) | ids, **outcome**:"done"\|"failed"\|"stopped"\|"timed_out"\|"paused"\|"blocked", endReason?, **resultText**, **git**:{branch, baseSha, headSha, pushed, commits}, **at** | Last frame of an attempt; transcript already streamed as `conv.part` |
| `job.cancel` | C→W | ids, **mode**:"stop"\|"pause", reason | Also for stale epochs |
| `job.limits` | C→W | ids, **limits** | |
| `conv.open` | C→W | **convId**, **sessionId**, **projectId**, **workdir**:{repoUrl?, localPath?, branch?, baseSha?}, **agent**, **model**, **ruleset**, env? | Idempotent; creates workdir + opencode session if absent |
| `conv.prompt` | C→W | **convId**, **messageId**, **parts** | Idempotent by messageId |
| `conv.abort` | C→W | **convId** | |
| `conv.answer` | C→W | **convId**, **askId**, **answer** | Idempotent by askId |
| `conv.status` | W→C (D) | **convId**, **state**:"idle"\|"busy"\|"retry"\|"error", **at**, detail? | |
| `conv.part` | W→C (D) | **convId**, **sessionId**, **messageId**, **partId**, **rev**, **final**, **part** | Upsert by (partId, rev); parts > 512 KiB are chunked (`chunk`, `of`) |
| `conv.ask` | W→C (D) | **convId**, **askId**, **kind**:"question"\|"permission", **body** | Interactive chats only; jobs never ask (deny rules as today) |
| `watch`/`unwatch` | C→W | **convIds** | Worker then sends `conv.delta` |
| `conv.delta` | W→C | **convId**, **partId**, **rev**, **text** | Ephemeral, never journalled |
| `exec` | C→W RPC | **execId**, **cwd**, **command**, timeoutMs ≤ 120000, maxOutput ≤ 65536, env? → {**exitCode**, **stdout**, **stderr**, **truncated**, **durationMs**} | Idempotent by execId (result cached 10 min) |
| `fs.read`/`fs.list`/`fs.grep` | C→W RPC | path/pattern + caps (§5.2) → content/entries/matches | Paths confined to the worker's workdirs |
| `pty.open` | C→W RPC | **ptyId**, **cwd**, **cols**, **rows**, cmd? → {ok} | Survives link drops; killed on `pty.close` or 24 h idle |
| `pty.in`/`pty.resize`/`pty.close` | C→W | **ptyId**, data(b64)/cols,rows/— | |
| `pty.out` | W→C | **ptyId**, **offset**, **data**(b64) | Ephemeral; 256 KiB ring per PTY |
| `pty.attach` | C→W RPC | **ptyId**, **fromOffset** → {replay from ring or `gap:true`} | |
| `worker.idle` | W→C (D) | **idleSince** | Coordinator may pause (Freestyle) |
| `prepare` | C→W RPC (long) | **projectId**, **repoUrl**, **ref**, installCmd? → {ok, lockHash, log} | Snapshot builder VMs only |
| `revoke` | C→W | reason | Stop all, delete credential, exit 0 |

**`params`** (offer): `{ kind:"job", convId, project, workdir, session:{id, agent, model, ruleset, prompt:{messageId, text}}, limits:{ceilingMs, stallMs, maxTokens?, maxUsd?}, credMode, env?, continuation?:{previousAttempt, previousWorkerId, branchHeadSha} }`.

**Journal.** Append-only segments in `<profile>/journal/`; each D-frame fsynced before sending; trimmed to `ack`; cap 64 MiB, then superseded `job.progress` and non-final `conv.part` revisions are compacted first; `accept`, `job.state`, `job.usage`, `job.result`, final `conv.part`, `conv.ask` are never dropped.

**Versioning.** `protocol` is the major; the coordinator accepts a build range and names the desired build + sha256; a worker outside the range claims nothing and self-updates when idle.

## Appendix B — State machines and invariants (normative)

**Coordinator run (jobId, attempt).**
```
queued ─offer→ offered(w,e)   offered ─accept(e)→ assigned [send start]
offered ─decline|30 s|w gone→ queued (next offer e+1)
assigned ─job.state(running)→ running
assigned|running ─job.result(e)→ terminal [exactly one result to the parent; book usage]
assigned|running ─w unreachable > remaining ceiling + 30 min→ terminal(failed "machine unreachable")
assigned|running ─stop/pause→ same + cancelRequested [send job.cancel until result]
any ─frame with epoch < current→ ignore, send job.cancel
terminal ─late result→ stored as lateReport only
```
Placement may insert `waking` before `offered` for a paused HOME worker (start VM → wait `hello` ≤ 5 min → offer; else back to queued).

**Worker job (jobId, attempt, epoch).** `accepted ─start→ preparing → launching → running ─outcome|limit→ finishing (push, last parts, result) → reported ─ack→ retained → GC`; `job.cancel(stop)` → stopping → finishing(stopped); `job.cancel(pause)` → pausing (next tool boundary) → finishing(paused); no `start` within 120 s of a welcome that doesn't list it → discarded; opencode restarted mid-run → finishing(failed "cut off").

**Worker (coordinator view).** `creating → booting → online ↔ idle → pausing → paused → waking → online`; `online|idle ─45 s silence→ unreachable ─hello→ online`; `unreachable ─24 h (task VMs: ceiling+30 min)→ lost`; any `─revoke→ revoked`.

**Conversation.** `open(worker) ↔ busy`; `open ─worker lost→ detached` (readable; next prompt re-homes it with an imported or summarised session).

**Invariants (conformance assertions).** I1 an attempt starts on at most one worker; I2 exactly one result per attempt reaches the parent; I3 each D-frame is applied at most once, and at least once while the journal survives; I4 a worker never runs more than `slots` jobs; I5 after `revoke` nothing new starts and the credential is refused within 1 s; I6 a coordinator restart loses no run, conversation part or prompt and re-offers only never-started runs; I7 a disconnect shorter than the grace changes no outcome; I8 a prompt accepted by the coordinator reaches the worker's opencode exactly once; I9 the coordinator store holds every final part the worker's opencode produced (checked by comparing with an export at the end of each scenario); I10 the coordinator process never spawns a child process (asserted by a spawn hook in tests).

**Required scenarios (U2).** Happy path job and chat; lost accept/start; two workers racing an offer; disconnect and `SIGKILL` in each worker state; opencode killed mid-run; coordinator restart in each run state; journal replay with duplicates and gaps; stale epoch; pause → continuation on the same and another worker; stop while unreachable; revoke mid-run; limit hit while offline; prompt sent while the worker is paused (wake path); PTY survives a link drop and reattaches with and without a gap; `exec` retried after a lost response returns the cached result; version out of range → self-update.


## Appendix C — Work units (v1, self-hosted)

Rules for every unit: build only against the U1 package and never change it (ask the lead); own only the listed files; add the listed tests; run targeted tests on a Freestyle VM and the full check once at the end (box rules: no heavy runs on the box); no new user-facing control; follow AGENTS.md (state paths via `statePath()`, class-1/class-2 error bodies, no main-thread work proportional to store size); move code, don't rewrite it, and port its tests with it; Freestyle test objects use the `dev-mantaui-` prefix and are deleted by trap; never touch this box's live state (rehearsals use a copy).

- **U1 Protocol package** — `src/shared/workerProtocol/`: validators for every frame (Freestyle kinds included), pure reducers for every machine in Appendix B, journal seq/ack with injected fs, version rules. *Accept:* golden fixtures round-trip for every frame; every arrow in Appendix B has a table test; property test over random frame interleavings never breaks I1–I4, I8.
- **U2 Conformance + fault suite** — `tests/worker-conformance/` scenario runner with a fake transport (drop/delay/duplicate/cut), adapters for reducers now and the real stack in U14; `scripts/worker/fault-proxy.mjs`; one scenario with the worker in a separate directory and no shared paths. *Accept:* every scenario in Appendix B exists and passes on the reducers (wake scenarios marked iteration 2); I9 and I10 helpers ready for U14.
- **U15 App contract suite** — `tests/app-contract/`: an inventory of every HTTP endpoint, RPC channel and WebSocket event the desktop and iOS apps use (from their code), with recorded request/response shapes from today's server on fixture state; a runner that replays them against any server. Written by an agent that builds nothing else. *Accept:* passes against today's server; inventory reviewed at R1; covers pairing, chats, jobs, tracker, routines, schedules, terminals, search, pages/files.
- **U13 Packaging** — one build with `coordinator|worker|migrate` subcommands on the existing Node runtime bundle (node-pty included), user units for coordinator and worker (systemd/launchd), release manifest with sha256, self-update of both, CI build + smoke per target. *Accept:* `--version` and a conformance smoke run per target in CI; a coordinator restart leaves the worker unit running; the worker unit carries the captured environment and drop-ins (§13.3).
- **U3 Coordinator store** — `src/coordinator/store/` (SQLite WAL, migrations, FTS5), importer from the JSON job store. Contract: `conversations.upsertPart(frame)`, `conversations.read(convId, {after})`, `search(q)`, `runs.*`, `workers.*`. *Accept:* idempotent upsert under replay; 100k-part conversation reads page in < 50 ms on the test VM; the existing job store imports with no field lost; no full-table read on any request path (query-plan test).
- **U4 Gateway** — `src/coordinator/workers/gateway.mjs`, `enroll.mjs`, `registry.mjs`, `limits.mjs`; loopback auto-enrol for the local worker; CLI `manta worker list|remove`. *Accept:* auto-enrol needs no user step;  refuse revoked/unknown/out-of-range and v1-unsupported kinds (`byo`, `freestyle-*`); revoke closes the link < 1 s; the credential never appears in a log; limits engine unit-tested for each §5.3 rule.
- **U6 Daemon core** — `src/worker/`: CLI `enroll|run|status|profile`, link client (backoff 1→30 s + jitter), journal, opencode supervisor (pinned version, loopback + password, restart on crash; `attached` mode that adopts the existing opencode data and worktrees in place), workdirs + GC (daemon-created only), the runner moved from `delegate.mjs` (worktree setup, session, prompt, raw-outcome settle, ceiling/stall, pause/stop, lost runs, usage capture), conversation host (event subscription → `conv.*` frames). *Accept:* the runner's moved tests pass in `src/worker/`; kill/restart recovery; two profiles on one machine don't share state; attached mode continues a fixture session on its id; opencode gets exactly the captured environment (§13.3, test compares it); M3 measured and committed.
- **U9 Exec/fs/PTY/artifacts** — `src/worker/exec.mjs`, `fs.mjs`, `pty.mjs` (today's node-pty module moved, launchers and sign-in env kept), `artifacts.mjs`; `src/coordinator/pty/` proxy to the app's existing terminal socket; pages/files/media/widgets tools send bytes; `secret_provide` materialises on the worker. *Accept:* output caps and timeouts; path confinement (no `..` escape, symlink test); PTY survives a coordinator restart and reattaches with replay and with gap; U15 terminal and pages/files cases green.
- **U5 Run coordination** — `src/coordinator/runs/` plus the coordinator half of the job engine (admission, prompt composition, result delivery, budget booking) moved out of `delegate.mjs`; placement as an ordered list of sources. *Accept:* reducer-driven tests for queue, two-phase start, fencing, exactly-one-result; the job engine's coordinator-side tests pass after the move.
- **U7 Conversation path** — `src/coordinator/conversations/`: app read API from the store in today's shapes, prompt path with client message ids, `watch` → app event stream, asks/answers. *Accept:* U15 chat cases green; a prompt shows live deltas, a question is answered, and history reads the same after the worker is stopped; I8/I9 hold through a coordinator restart.
- **U8 Lead on coordinator** — `src/coordinator/lead/`: per-user opencode manager (start, sleep after 20 min idle, restart), lead ruleset, `worker_exec`/`worker_read`/`worker_list`/`worker_grep`/`conversation_read`/`conversation_search` in the Manta plugin, limits wiring. *Accept:* a lead prompt trying `bash`/`read` locally is denied; `worker_exec` works over loopback; limits enforced with a visible message; M1 and M8 measured.
- **U11 tmux removal** — topology, session status, peers, routines, agents and project identity from records; delete tmux spawning from the coordinator; tmux kept only inside `manta migrate`. *Accept:* the I10 spawn hook passes across the coordinator's test suite; U15 green against the new stack; no reference to tmux remains outside `src/migrate/`.
- **U12 Migration** — `src/migrate/`: pre-flight report, pause everything (today's pause; stop as cut off after 2 min), restart, automatic continuation of every paused job, import (topology, jobs, routines, schedules and follow-ups, tracker, transcripts via opencode API), worker adoption in place, lead-session export/import with summary fallback, full verify (every transcript, every worktree's status), automatic rollback on failed verify; runs from the release's update path. *Accept:* on a fixture install counts match and rollback restores the old state byte for byte; a job mid-run is paused and continues as a continuation on the same worktree; a failed pre-flight leaves the install on the old version; pre-flight captures the opencode service environment and refuses if it can't (§13.3).
- **U14 Switch-over** — run U2 against the real stack; single-box E2E (coordinator + local worker, tmux absent, scripted model `scripts/opencode-v2/mock-anthropic.mjs`, no real quota); migration replay on a copy of this box's state and rollback replay; U15 against the migrated copy; M5, M8, M10 before/after; the §13.3 parity probe and fs-run sample. *Accept:* all green with logs and numbers committed; §13.1 table filled with results.

## Appendix D — Sources

Freestyle (read 2026-12-14): [pricing and limits](https://www.freestyle.sh/docs/vms/pricing-and-limits), [inject a Claude Code OAuth token at the edge](https://www.freestyle.sh/docs/guides/inject-claude-code-oauth-token-at-the-edge), [VM lifecycle](https://www.freestyle.sh/docs/vms/lifecycle) (pause keeps memory, paused VMs don't count against concurrency, idle timeout = no network activity, `maxRunSeconds`, `autoDeleteSeconds: 0`), [PTY sessions](https://www.freestyle.sh/docs/vms/pty). Hetzner dedicated server list generated 2026-12-14 from hetzner.com. Multica: daemon on this box (`~/.multica`: config, profiles, logs with WS-acked heartbeats; 17 MB RSS), [CLI_AND_DAEMON.md](https://github.com/multica-ai/multica/blob/main/CLI_AND_DAEMON.md). v2's product comparison (Coder, Ona, GitHub runners, Buildkite, Daytona, E2B, Modal, OpenHands, Codex cloud, Devin) still applies; see `b101dd65`.
This box (2026-12-14): `~/.manta` state directory (stores read in place by the coordinator), `src/server/pty.mjs` header (tmux attach only for windows Manta did not create; no scrollback recovery), `ps` (opencode 4.16 GB, second opencode 200 MB after 77 h, server 1.43 GB), 119 tmux windows, `~/.manta/delegate-jobs.json` 2.5 MB, 52 server modules referencing tmux, `src/server/delegate.mjs` 7,097 lines, `src/server/pty.mjs` (node-pty, no tmux attach), `opencode session export|import` present. Main-thread profile and stall counts: lead's measurements of 2026-12-14.

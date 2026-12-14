# Proposal v3: Manta as app + coordinator + workers (2026-12-14)

Author: @tech-lead (proposal, no code). Builds on v2 (`b101dd65`), which it replaces.
Status: for the user to decide. Items 1–9 of §0 were agreed in chat; everything else is a recommendation. No user-facing control here is approved scope: UI items are in §13.

## 0. What was agreed, and what v3 adds

Agreed: one program with three roles (app / coordinator / workers); one code path everywhere (a single self-hosted machine is a coordinator plus a local worker, no separate mode, tmux removed); conversations stored at the coordinator; the lead runs on the coordinator with no local shell and reaches the user's worker remotely; one opencode per user on the coordinator and one per worker; workers modelled on Multica's daemon (persistent HOME worker paused when idle, ephemeral parallel workers forked from a per-project Freestyle snapshot, the user's own servers attached the same way); credentials held by the coordinator and injected at Freestyle's edge, or kept on the user's own server.

v3 adds: the protocol (Appendix A), the worker lifecycle (§4), the lead's tool limits (§5), conversation storage (§6), credentials per case (§7), the tmux removal and migration (§8), the limits a distributed setup brings (§9), costs (§10), measurements (§11), one v1 of 14 units (§12, Appendix C), risks and the questions only you can answer (§13).

## 1. Recommendation

1. **One program, `manta`, three roles**: `manta app` (laptop, phone, later web; display only), `manta coordinator`, `manta worker`. Same build, same Node runtime bundle Manta already ships.
2. **Hosted = we run the self-hosted coordinator for you, one instance per user**, in its own container with a memory and CPU cap. No multi-tenant code in v1; the privacy line is the instance boundary; the "unlimited-tokens user overloads our server" worry is bounded by the cap plus per-user limits (§5.3). Consolidated analytics later read each instance's store (out of v1).
3. **The coordinator never spawns tmux, git or a shell.** It holds records (projects, conversations, jobs, tracker, schedules), queues and routes work, stores every conversation, and runs the lead's opencode. Everything that touches a repo runs on a worker.
4. **Workers are one daemon** (≈ Multica's): outbound WebSocket, claims work, runs opencode, worktrees, tests, PTYs and commands, journals every report until acknowledged. Three placements, same binary: a Freestyle HOME VM, ephemeral Freestyle task VMs, or any machine the user owns (including the coordinator's own machine).
5. **v1 ≈ 70 agent-days, ≈ 5–6 weeks wall-clock with 6–7 parallel agents**, 14 units, four review points, gated by a protocol conformance suite, fault injection, a Freestyle end-to-end run, a single-box self-host run and a migration rehearsal on a copy of this box's state.

## 2. Why now: today's single server is main-thread bound (measured 2026-12-14)

- ~27 % of the server's main thread is spent spawning tmux/git child processes from a 1.2–1.4 GB process (profile; `ps` shows 1.43 GB RSS today).
- Status over 119 tmux windows is recomputed repeatedly; the 2.5 MB job store (`~/.manta/delegate-jobs.json`, 2,526,489 bytes) is re-read on many requests.
- 70–120 slow-reply stalls an hour (stall recorder).
- One opencode runs every conversation: 4.16 GB RSS right now (3.5 GB earlier today); a second opencode that has run 77 h holds 200 MB. Multica's daemon on the same box: 17 MB.

None of this is fixed by offloading jobs alone (v2): the tmux/git spawning and the topology rebuilds are the coordinator's own work. v3 removes them from the coordinator by construction.

## 3. Architecture

| Role | Runs | Holds | Never does |
|---|---|---|---|
| **App** | Desktop, iOS, later web | Nothing durable; a view of the coordinator | Talk to workers directly |
| **Coordinator** | HTTP + WebSocket API for apps; WS gateway for workers; scheduler (routines, follow-ups); per-user lead opencode | SQLite store: projects, conversations + all their messages, jobs/runs, workers, tracker, routines, schedules; credentials (hosted case); Freestyle API key | Spawn tmux, git, shells or test runs; read a repo |
| **Worker (daemon)** | opencode (one per worker), conversations, background jobs, git (bare cache + worktrees), commands, PTYs | Repo caches, worktrees, opencode's DB, its journal; on BYO servers the user's own sign-ins | Decide what runs; store the canonical transcript |

**Placements.**

| Case | Coordinator | Workers | Credentials |
|---|---|---|---|
| Quick start (hosted) | Our instance for the user | Freestyle: one HOME VM + ephemeral task VMs, on the user's Freestyle account (§13 Q1) | Held by the coordinator, injected at Freestyle's edge |
| Hosted + own server | Our instance | User's server(s) enrolled with `manta worker enroll` (Freestyle optional alongside) | Stay on the user's server (Multica model) |
| Self-hosted, one machine | `manta coordinator` on the machine | `manta worker` on the same machine, over the same WebSocket (loopback) | Stay on the machine |
| Self-hosted + more | Same | Same machine + Freestyle and/or other servers | Edge for Freestyle, local for servers |

One code path: the single-machine case uses the real loopback WebSocket, not an in-memory shortcut (v2 had one; dropped). The worker's credential source is a per-worker setting (`edge` | `local`), not a code path.

**Which conversation runs where.**
- *Lead chats* (Manta) → the coordinator's per-user opencode (§5).
- *Project chats and agent chats* → the project's HOME worker (BYO server if the project lives there).
- *Background jobs* (handoffs, tasks, delegate rounds, routine runs) → a parallel task VM if allowed by budget and the Freestyle concurrency cap, else the HOME worker's slots.
- Every conversation, wherever it runs, is a coordinator record and its messages are streamed into the coordinator store (§6).

## 4. Worker lifecycle

**4.1 Daemon (all placements).** Follows Multica as observed on this box (`~/.multica`): a profile directory (`~/.manta-worker/<profile>/`) with credential, journal, a bare-clone cache per repo, and one workdir per conversation/job holding a git worktree plus the injected AGENTS.md, skills and context. Outbound WebSocket to the coordinator; heartbeat 15 s; dead after 45 s. Workdirs are garbage-collected when their branch is pushed and the conversation is closed, or after 7 days, or when disk passes 80 % (oldest first). Several profiles per machine are independent (separate opencode, ports, state).

**4.2 HOME worker (Freestyle, persistent, one per user).**
- Created at sign-up from Manta's base snapshot (daemon + pinned opencode + git + Node), default 4 vCPU / 8 GiB / 32 GB (resizable up, never down).
- Enrolment: the coordinator creates the VM, then passes a single-use enrol code through `vm.exec`; the daemon swaps it for its long-lived credential (stored 0600 on the VM's disk; it is a Manta worker credential, not a model or git credential).
- **Idle → pause is decided by the daemon, not by Freestyle's idle timeout.** Freestyle pauses only on "no network activity"; our 15 s heartbeat would keep the VM awake forever. The daemon reports `worker.idle` after 10 min with no busy conversation, no running job, no attached PTY and no `exec`; the coordinator calls Freestyle `pause()` (memory kept, compute billing stops). As a backstop the VM carries `maxRunSeconds` = 12 h, so a stuck "awake" never bills more than 12 h.
- **Wake**: any prompt, job, PTY open or lead `exec` for a paused HOME worker makes the coordinator call `start()`, wait for the daemon's `hello` (reconnect after the frozen TCP link is dead), then send the queued command. Commands are idempotent, so a double wake is harmless. Resume time is unmeasured (§11 M2).
- Loss (VM deleted or corrupted): conversations are intact at the coordinator; a new HOME worker is created; unpushed work in the old worktrees is lost (pushed branches are not). Continuing an old conversation on the new worker starts a fresh opencode session seeded with the stored transcript (opencode `session import` of the exported JSON if it works across machines, else a summary) — see §9.

**4.3 Parallel task workers (Freestyle, ephemeral).**
- **Per-project snapshot** `mw-<user>-<project>-<lockhash>`: built on a throw-away VM from the base snapshot by the daemon's `prepare` (clone into the bare cache, run the project's install, pre-pull its Docker images, warm the daemon), then snapshotted, then the VM deleted. Never contains a credential. Rebuilt when the default branch's lockfile hash changes or after 7 days; one per project kept, the old one deleted (box rule).
- A job is placed on a task VM when: the project has a ready snapshot, the base commit is pushed, the user's Freestyle concurrency budget has room (Free 10 / Hobby 40 / Pro 400 VMs, minus HOME), and the user's spend guard allows. Else it queues or runs on the HOME worker.
- VM created ephemeral (`autoDeleteSeconds: 0`), `maxRunSeconds` = job ceiling + 15 min; enrol code passed by `vm.exec`; one job per VM; the daemon pushes the branch, streams the transcript, reports the result; the coordinator deletes the VM (also on failure; a periodic sweep deletes any `mw-` task VM with no live run).

**4.4 BYO servers.** `manta worker enroll <code>` (code from the CLI or, later, the app). Lifetime is the user's; the coordinator never pauses or deletes them. Sign-ins and git logins stay on the machine. A BYO worker can be a project's HOME.

**4.5 Placement rule (v1).** A conversation sticks to the worker that hosts its workdir. A job goes to: a task VM (if eligible) → the project's HOME worker → any other enrolled worker that can fetch the repo. Continuation rounds prefer the worker that ran the previous round (warm worktree), else start from the pushed branch.

## 5. The lead on the coordinator

**5.1 Shape.** One opencode per user on the coordinator (hosted: inside the user's instance), started on first lead message, stopped after 20 min with no busy lead chat and no app subscribed (sessions persist in its DB; restart cost is M1). Its working directory is an empty per-user directory. Its model calls leave from the coordinator with the user's credential (§7).

**5.2 Tools.** Local shell and file tools are denied by the permission ruleset (`bash`, `edit`, `write`, `patch`, `read`, `glob`, `grep`, `list`, local MCP servers that spawn processes, `webfetch` to private addresses) and, as defence in depth, the hosted instance's filesystem is read-only outside opencode's data dir. In their place, coordinator-side tools that go to a worker over the protocol:

| Tool | Does | Limits |
|---|---|---|
| `worker_exec` | Run a command on a worker (default: the project's HOME) in a project dir | 120 s timeout, 64 KiB output (head+tail kept), 4 concurrent per user, wakes a paused worker |
| `worker_read` / `worker_list` / `worker_grep` | Read files from a worker | 256 KiB per read, 500 entries, 200 matches |
| `conversation_read` / `conversation_search` | Read or search any conversation of the user, including running ones | Served from the coordinator store: no worker round trip |
| Existing Manta tools | Handoff, tasks, tracker, routines, schedules, research, knowledge | Unchanged (they already call the coordinator) |

Reading a worker's conversation never needs a remote call: the store has it (§6). "Look into the conversation and check on it" is local to the coordinator.

**5.3 Per-user limits** (operator settings, not UI; defaults proposed): 3 busy lead chats at once (a 4th waits with "queued"); 10 lead messages per minute; one lead turn ≤ 30 min; idle lead chats sleep (opencode stopped as above); hosted instance cgroup 1.5 GiB RAM / 1 CPU. A limit hit is reported to the user in the chat, never silently dropped.

## 6. Conversation storage and streaming

- **Store**: SQLite (WAL) in the coordinator's state dir. Tables: `conversations`, `messages`, `parts` (convId, messageId, partId, rev, final, json), `asks`, plus an FTS5 index over final text parts (replaces today's search, which reads opencode's DB). Same store self-hosted and hosted (one file per instance).
- **Durable stream**: the daemon subscribes to its opencode's event stream and sends `conv.part` D-frames for every *finished* or *revised* part (tool calls with their result, text when the part completes, reasoning summaries), plus `conv.status` (idle/busy/retry/error) and `conv.ask` (question/permission for interactive chats). Upserted by (partId, rev): replay is idempotent.
- **Live stream**: token-level text deltas are sent as ephemeral `conv.delta` frames only while an app or the lead watches that conversation (`watch`/`unwatch`), as v2 did for jobs. A dropped delta is healed by the next `conv.part`.
- **Reads**: the app reads conversations from the store, never from the worker, so a paused or lost worker doesn't hide history. Prompts go app → coordinator (`messages` row written first, with a client message id) → `conv.prompt` to the worker (idempotent by message id; re-sent on reconnect until the worker's opencode has the message).
- **Privacy**: hosted = we can read the store (agreed trade-off); self-hosted = it never leaves the user's machine.
- **Volume** is unmeasured (§11 M3); the journal absorbs bursts; a coordinator that falls behind slows nothing on the worker.

## 7. Credentials

| Case | Model credentials | Git | Project secrets |
|---|---|---|---|
| Hosted coordinator, Freestyle workers | Held by the coordinator. For each VM it creates a Freestyle TLS egress rule that sets `Authorization: Bearer <token>` on requests to the provider host; the VM holds a placeholder. Never on a VM disk or in a snapshot. Rotation = replace the rule (the coordinator refreshes OAuth seats and updates rules before expiry). Rules deleted with the VM | Same mechanism for `github.com` HTTPS (token header), scoped to that VM | Sent in the job/conversation parameters as process env (memory only, not written to disk by the daemon) |
| Hosted coordinator, user's server | Stay on the server (its own `claude`/`codex` logins, Multica model). The coordinator never sees them | Server's own git login | Server's own env, or sent as above if the user stored them at the coordinator |
| Self-hosted | Stay on the user's machines; a self-hosted coordinator can also use the edge mechanism for Freestyle workers | Machine's own | Machine's own |
| Lead (any case) | The coordinator needs one model credential for the lead's own calls (seat or API key) | n/a | n/a |

Caveats, stated plainly:
- **Subscription terms.** Using a personal Claude or ChatGPT subscription from our hosted servers and from cloud VM IPs, on the user's behalf, may conflict with the provider's consumer terms. Not verified; API keys are the clean path. This is a decision for you (§13 Q3).
- Freestyle's documented edge example covers Claude Code on `api.anthropic.com`; whether Codex/ChatGPT subscription traffic accepts an edge-injected token the same way is **unverified** (M9). Fallback for v1: Codex runs only on BYO workers or with an API key.
- Freestyle overwrites the named header but doesn't strip others: the daemon must not set competing auth env (`ANTHROPIC_API_KEY` etc.) on edge workers (the guide's own warning). Acceptance test in U10.

## 8. tmux removal and migration

**8.1 What changes.** 52 non-test server modules reference tmux (most: the tmux wrapper, RPC, the job engine, local/session status, project identity, PTY env, agents, topology, routines, peers). In v1:
- Projects and conversations become coordinator records; the sidebar/topology, session status and the peers tools read records and `conv.status`, not tmux windows.
- Background jobs run under the daemon (the runner half of the 7,097-line job engine moves to the worker, unchanged in behaviour; admission, prompt composition and result delivery stay on the coordinator).
- Terminals come from the daemon's PTY sessions: today's PTY module already spawns a real shell with node-pty (no tmux attach since BET-138); it moves into the daemon and is proxied by the coordinator (`pty.*` frames). Freestyle's own PTY API is not used in v1 (it would be a second path).
- The coordinator keeps the app-facing API shapes; U11 first commits an inventory of every endpoint the apps call and what serves it afterwards.

**8.2 Migration of today's installs** (`manta migrate`, built in U12):
1. `--dry-run` (read-only): reads tmux topology (sessions → projects, windows → conversations with their opencode session ids, branches and worktrees), the job store, routines, schedules, tracker; prints the mapping and counts; flags anything that can't move (e.g. a live terminal process).
2. Real run, refused while background jobs run (`--wait` drains: no new starts, waits for running ones): writes the coordinator store; imports every conversation's messages through opencode's API (no coupling to its DB schema); registers this machine as a `local` worker that **adopts existing worktrees in place** (no moves) and supervises the existing opencode (so project chats continue on the same session ids); lead chats are imported read-only into the store and re-imported into the lead's own opencode with `opencode session export/import` (both commands exist in the installed opencode; cross-instance fidelity to be checked in U12, fallback: continue with a summary).
3. Verification: per project, counts of conversations, messages and jobs match; 20 random transcripts compared part by part; the app opens every project. Failure → nothing switched.
4. Rollback for one release: the old server, its stores and tmux are left untouched; `manta migrate --rollback` points the install back and writes a report of anything created after the switch.
5. Live terminal windows can't move; they are listed and left running in tmux until the user closes them.
Order: new installs use v3 from release day; existing installs migrate opt-in for one release, then by default; this box last, after a rehearsal on a copy of its state (U14).

## 9. Limits that come with distribution, and how each is handled

| Limit | Handling |
|---|---|
| Heartbeat defeats Freestyle's idle pause | Daemon-decided idle → coordinator pauses; `maxRunSeconds` backstop (§4.2) |
| Wake latency on the first message to a paused HOME | Coordinator wakes on prompt, queues it; apps show the existing "starting" state (any new indicator is §13 UI); measured (M2) |
| Freestyle concurrency cap (10/40/400) and spend | Per-user VM budget in the placement rule; jobs queue, never fail; spend guard = monthly $ ceiling per user (operator setting) |
| Coordinator unreachable | Workers keep running and journal (64 MiB cap; progress compacted first, never results/usage); apps show offline; lead tools fail fast |
| Worker unreachable / lost | Runs end `failed: machine unreachable` after their ceiling + 30 min; conversations stay readable; HOME recreated (§4.2) |
| Duplicate or stale work after reconnect | Two-phase start + epoch fencing (Appendix B), idempotent commands by id |
| No shared filesystem | Task VMs only from pushed commits; unpushed work stays on HOME; results reach others as pushed branches |
| Lead latency (each `exec` is a round trip, plus possible wake) | Batch-friendly tool (one call runs a script); cache-free reads of conversations are local |
| Event volume into the coordinator | Finished parts only; deltas only while watched; per-instance store; measured (M3) |
| Hosted abuse / runaway user | Instance cgroup + per-user limits (§5.3); worker-side compute is on the user's own Freestyle/server |
| Version skew (coordinator ↔ daemon ↔ opencode) | Protocol major + build range; daemon self-updates when idle; opencode pinned per release on both sides |
| Clock jumps after resume | Durations measured on monotonic clocks per process; timestamps from the coordinator for ordering |
| Disk on workers | Multica-style GC (§4.1); task VMs are disposable |
| Previews / dev-server ports on a remote worker | Out of v1 (Freestyle domains later) |

## 10. Cost model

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

## 11. Measurements to take (before or inside v1)

| # | What | How | Decides |
|---|---|---|---|
| M1 | Fresh opencode RSS idle, with 1 and 5 lead sessions, and its cold-start time | Start `opencode serve` on a Freestyle VM, sample RSS/time | Instance size, lead sleep timeout |
| M2 | Freestyle pause→resume p50/p95, snapshot→VM boot p50/p95, daemon reconnect after resume | 30 trials on a test VM (`dev-mantaui-` prefix, deleted by trap) | Wake UX, task overhead cost |
| M3 | Bytes and frames per conversation-hour, durable vs live | Run the daemon against recorded opencode sessions | Coordinator sizing, journal cap |
| M4 | Transcript size distribution | Export a sample of this box's sessions (read-only) | Storage cost |
| M5 | Coordinator main-thread % and p95 reply latency with 100 conversations, 10 jobs, 3 lead chats | Existing profiling scripts against the U14 stack | Proves §2 is fixed |
| M6 | Whether a paused VM's memory image is billed as storage | One paused VM for a day, read the invoice/usage API | HOME idle cost |
| M7 | Freestyle idle timeout vs an open outbound WebSocket | Expect: never idles; confirms §4.2 | Design check |
| M8 | Lead `worker_exec` round trip (awake, paused) | U14 E2E | Lead UX |
| M9 | Codex/ChatGPT subscription through edge injection | One VM, one rule | Codex on Freestyle in v1 |

## 12. v1

**In v1:** the three roles from one build; coordinator store (SQLite) with conversations, jobs, workers; worker daemon on Linux x64/arm64 and macOS arm64; enrolment (single-use code, reusable expiring key for snapshots); HOME worker on Freestyle with pause/wake; per-project snapshots and ephemeral task VMs; BYO workers; the coordinator machine's own local worker; project chats, agent chats, background jobs, routines' runs and terminals on workers; lead on the coordinator with the tools of §5; conversation streaming, store and search; edge credentials for Claude seats, API keys and GitHub on Freestyle, local credentials elsewhere; per-user limits and spend guard; tmux removed; `manta migrate` with rollback; hosted instances provisioned by an operator command (`manta hosted create`).

**Out of v1:** our own credits/billing and self-serve signup; the web app; analytics and learning pipelines over the stored conversations (stored and searchable only); warm VM pools; Freestyle's PTY API; previews/public ports on workers; shared workspaces for teams; fetching unpushed work from HOME into task VMs; Windows workers; Codex on Freestyle if M9 fails; any new UI beyond reusing existing states (§13).

**Units** (specs, contracts and acceptance tests in Appendix C):

| Unit | What | Depends | Agent-days |
|---|---|---|---|
| U1 | Protocol + state-machine package (frames, reducers, journal, versions) | — | 3 |
| U2 | Conformance + fault-injection suite, by a different agent from the spec | Appendix A/B | 3 |
| U3 | Coordinator store (SQLite): projects, conversations, parts, FTS, jobs/runs, workers; JSON job-store import | U1 | 4 |
| U4 | Worker gateway: WS endpoint, enrolment, registry, revoke, per-user limits engine | U1 | 3 |
| U5 | Run coordination: queue, placement, offer/accept/start, fencing, wake-before-send, result delivery | U1, U3 | 4 |
| U6 | Daemon core: link, journal, opencode supervisor, repo cache/workdirs/GC, runner moved from the job engine, conversation host | U1 | 6 |
| U7 | Conversation streaming + app read/prompt path from the store | U1, U3 | 4 |
| U8 | Lead on coordinator: per-user opencode manager, no-shell ruleset, worker tools, limits, sleep | U1, U3, U4 | 4 |
| U9 | Exec / fs / PTY on the daemon + coordinator proxy; app terminals | U1 | 3 |
| U10 | Freestyle provider: HOME create/pause/wake, snapshots, task VMs, edge rules, caps, sweep | U1 | 5 |
| U11 | tmux removal: topology, status, peers, routines, agents from records; API compatibility | U3, U7 | 5 |
| U12 | `manta migrate`: dry-run, import, adopt, verify, rollback | U3, U6, U11 | 4 |
| U13 | One build, three roles: packaging, install scripts, self-update, CI | — | 2 |
| U14 | Switch-over: Freestyle E2E, single-box E2E, migration rehearsal, load check (M5) | all | 4 |

**Order and review points.** Wave 0 (days 1–3): U1, U2, U13. **R1 contract freeze** (tech-lead + lead review U1 against U2; most important review). Wave 1 (days 4–9): U3, U4, U6, U9, U10. Wave 2 (days 8–14): U5, U7, U8, U11. **R2 (day ~14)**: on one machine with tmux gone, a project chat, a background job, a terminal and a lead `worker_exec` work end to end; the ported job-engine tests pass against coordinator + local daemon. Wave 3 (days 14–18): U12, U14. **R3**: Freestyle E2E, migration rehearsal and M5 green; owner review. Days 19–25: fix rounds; **R4** final review; the lead merges; a human tags the release.

**Estimate.** 54 agent-days building + ~16 for review-driven fix rounds ≈ **70 agent-days**. Critical path U1 → U3 → U11 → U12 → U14 ≈ 20 working days + fixes ≈ **5–6 weeks wall-clock** with 6–7 agent slots; ≈ 8 weeks with 3–4.

## 13. Risks, and the questions only you can answer

**Risks.**
1. **Size of the change to a working product.** tmux removal, the coordinator split and migration land together and touch the most-used paths. Mitigation: behaviour moved not rewritten; ported tests as the R2 gate; new installs first, existing installs opt-in for one release; rollback; this box last after rehearsal.
2. **Subscription credentials from our servers and cloud IPs** (terms and account risk; Codex edge support unverified). Mitigation: API-key path always available; Q3.
3. **Idle/wake economics.** If idle detection fails, a 4/8 HOME bills $0.26/h (≈ $190/month 24/7); if wake is slow, chats feel broken. Mitigation: daemon-decided idle, 12 h `maxRunSeconds` backstop, spend guard, M2 before R3.
4. **Event volume and store growth** at the coordinator (unmeasured). Mitigation: finished parts only, deltas only while watched, M3 early in U6/U7.
5. **AI implementers diverging on the protocol.** Mitigation: frozen U1 package, independent conformance author, file ownership per unit.

**Questions.**
1. **Who pays Freestyle in v1?** The user's own Freestyle API key, held by the coordinator (recommended; credits come with "our offering" later) / our account, billed back.
2. **Hosted onboarding in v1:** instances created by us by invite (recommended) / self-serve signup now (adds accounts and billing to v1).
3. **Subscriptions on hosted/Freestyle:** allow personal Claude/ChatGPT subscriptions with a clear notice of the terms risk (recommended for your own use, API keys recommended for others) / API keys only.
4. **Existing installs:** opt-in migration for one release, then by default (recommended) / migrate everyone in the release.
5. **UI** (each needs your approval; nothing designed): v1 is CLI-only for workers and enrolment and reuses today's "starting"/"offline" states (recommended); later candidates: a workers list in Settings, a "waking" indicator, a spend view.

---

## Appendix A — Protocol v1 (normative)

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

## Appendix C — Work units

Rules for every unit: build only against the U1 package and never change it (ask the lead); own only the listed files; add the listed tests; run targeted tests on a Freestyle VM and the full check once at the end (box rules); no new user-facing control; follow AGENTS.md (state paths via `statePath()`, class-1/class-2 error bodies, no main-thread work proportional to store size); Freestyle test objects use the `dev-mantaui-` prefix and are deleted by trap.

- **U1 Protocol package** — `src/shared/workerProtocol/`: validators for every frame, pure reducers for every machine in Appendix B, journal seq/ack with injected fs, version rules. *Accept:* golden fixtures round-trip for every frame; every arrow in Appendix B has a table test; property test over random frame interleavings never breaks I1–I4, I8.
- **U2 Conformance + fault suite** — `tests/worker-conformance/` scenario runner with a fake transport (drop/delay/duplicate/cut), adapters for reducers now and the real stack in U14; `scripts/worker/fault-proxy.mjs`. *Accept:* every scenario in Appendix B exists and passes on the reducers; I9 and I10 helpers ready for U14.
- **U3 Coordinator store** — `src/coordinator/store/` (SQLite WAL, migrations, FTS5), importer from the JSON job store. Contract: `conversations.upsertPart(frame)`, `conversations.read(convId, {after})`, `search(q)`, `runs.*`, `workers.*`. *Accept:* idempotent upsert under replay; 100k-part conversation reads page in < 50 ms on the test VM; existing job store imports with no field lost; no full-table read on any request path (test asserts query plans use indexes).
- **U4 Gateway** — `src/coordinator/workers/gateway.mjs`, `enroll.mjs`, `registry.mjs`, `limits.mjs`; CLI `manta worker code|key|list|remove`. *Accept:* enrol by code and by key (expiry, max uses); refuse revoked/unknown/out-of-range; revoke closes the link < 1 s; the credential never appears in a log; limits engine unit-tested for each §5.3 rule.
- **U5 Run coordination** — `src/coordinator/runs/` plus the coordinator half of the job engine (admission, prompt composition, result delivery, budget booking) moved out of `delegate.mjs`. *Accept:* reducer-driven tests for queue, two-phase start, fencing, wake-before-offer, exactly-one-result; the job engine's existing coordinator-side tests pass after the move.
- **U6 Daemon core** — `src/worker/`: CLI `enroll|run|prepare|status|profile`, link client (backoff 1→30 s + jitter), journal, opencode supervisor (pinned version, sha256-checked, loopback + password, restart on crash; `attached` mode for migration), repo cache + workdirs + GC, the runner moved from `delegate.mjs` (worktree setup, session, prompt, raw-outcome settle, ceiling/stall, pause/stop, lost runs, usage capture), conversation host (event subscription → `conv.*` frames). *Accept:* the runner's moved tests pass in `src/worker/`; kill/restart recovery; two profiles on one machine don't share state; M3 measured and committed.
- **U7 Conversation path** — `src/coordinator/conversations/`: app read API from the store in today's response shapes, prompt path with client message ids, `watch` → app event stream, asks/answers. *Accept:* an app-level integration test sends a prompt, sees live deltas, answers a question, and reads the same history after the worker is paused; I8/I9 hold through a coordinator restart.
- **U8 Lead on coordinator** — `src/coordinator/lead/`: per-user opencode manager (start, sleep after 20 min idle, restart), lead ruleset, `worker_exec`/`worker_read`/`worker_list`/`worker_grep`/`conversation_read`/`conversation_search` tools in the Manta plugin, limits wiring. *Accept:* a lead prompt trying `bash`/`read` locally is denied; `worker_exec` on a paused HOME wakes it and returns; limits enforced with a visible message; M1 measured and committed.
- **U9 Exec/fs/PTY** — `src/worker/exec.mjs`, `fs.mjs`, `pty.mjs` (today's node-pty module moved), `src/coordinator/pty/` proxy to the app's existing terminal socket. *Accept:* output caps and timeouts; path confinement (no `..` escape, symlink test); PTY reattach with replay and with gap.
- **U10 Freestyle provider** — `src/coordinator/freestyle/`: HOME create/enrol/pause/wake, snapshot build/refresh/delete, task VM create/delete, sweep, concurrency budget, spend guard, TLS egress rules per VM (Claude, API keys, GitHub). *Accept:* against a recorded fake of the Freestyle API for every path; one live run on Freestyle (pre-approved) creating, pausing, waking and deleting; a test asserting no credential is ever passed to `vm.exec`, env or a snapshot; M2, M6, M7, M9 measured.
- **U11 tmux removal** — topology, session status, peers, routines, agents and project identity from records; delete tmux spawning from the coordinator; endpoint inventory committed first. *Accept:* the I10 spawn hook passes across the coordinator's test suite; every inventoried endpoint has a test returning today's shape; no reference to tmux remains outside `manta migrate`.
- **U12 Migration** — `src/migrate/`: dry-run report, import (topology, jobs, routines, schedules, tracker, transcripts via opencode API), worker adoption in place, lead-session export/import with summary fallback, verification, rollback. *Accept:* on a fixture install (tmux topology + opencode fixtures) the counts match and rollback restores the old state byte for byte; refuses with running jobs; `--wait` drains.
- **U13 Packaging** — one build with `coordinator|worker|migrate|hosted` subcommands on the existing Node runtime bundle (node-pty included), install scripts (systemd/launchd user units), release manifest with sha256, self-update, CI build + smoke per target. *Accept:* `--version` and a conformance smoke run per target in CI.
- **U14 Switch-over** — run U2 against the real stack; Freestyle E2E (sandboxed coordinator with the scripted model `scripts/opencode-v2/mock-anthropic.mjs`, no real quota: HOME create → chat → job on a task VM pushing to a throwaway bare repo → link cut mid-run → pause/wake → revoke); single-box E2E (coordinator + local worker, tmux absent); migration rehearsal on a copy of this box's state; M5 and M8. *Accept:* all green with logs committed; before/after numbers for §2 recorded.

## Appendix D — Sources

Freestyle (read 2026-12-14): [pricing and limits](https://www.freestyle.sh/docs/vms/pricing-and-limits), [inject a Claude Code OAuth token at the edge](https://www.freestyle.sh/docs/guides/inject-claude-code-oauth-token-at-the-edge), [VM lifecycle](https://www.freestyle.sh/docs/vms/lifecycle) (pause keeps memory, paused VMs don't count against concurrency, idle timeout = no network activity, `maxRunSeconds`, `autoDeleteSeconds: 0`), [PTY sessions](https://www.freestyle.sh/docs/vms/pty). Hetzner dedicated server list generated 2026-12-14 from hetzner.com. Multica: daemon on this box (`~/.multica`: config, profiles, logs with WS-acked heartbeats; 17 MB RSS), [CLI_AND_DAEMON.md](https://github.com/multica-ai/multica/blob/main/CLI_AND_DAEMON.md). v2's product comparison (Coder, Ona, GitHub runners, Buildkite, Daytona, E2B, Modal, OpenHands, Codex cloud, Devin) still applies; see `b101dd65`.
This box (2026-12-14): `ps` (opencode 4.16 GB, second opencode 200 MB after 77 h, server 1.43 GB), 119 tmux windows, `~/.manta/delegate-jobs.json` 2.5 MB, 52 server modules referencing tmux, `src/server/delegate.mjs` 7,097 lines, `src/server/pty.mjs` (node-pty, no tmux attach), `opencode session export|import` present. Main-thread profile and stall counts: lead's measurements of 2026-12-14.

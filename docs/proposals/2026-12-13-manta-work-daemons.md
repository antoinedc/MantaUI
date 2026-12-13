# Proposal: Manta work hosts ("daemons") — run background work on any machine (2026-12-13)

Author: @tech-lead (research + proposal, no code). Read against `origin/main` 455ed003.
Status: proposal for the user to decide. Nothing here is approved scope; every user-facing item is in §8 as a decision.

## 1. Recommendation in one paragraph

Doable, medium-sized: about **10–14 person-weeks (≈ 50–70 agent-days) over four phases**, the first one small and invisible.
Do **not** copy Multica's split, where the daemon owns the whole task lifecycle. Manta's lifecycle logic (budget, seats, autonomy
rules, completion, request tracking, Fleet) is large, central and already talks to opencode only through its HTTP API. So the cheapest
design that holds up is: **the daemon is a remote execution host** — it runs a pinned `opencode serve`, git and the work folders, and
dials **out** to manta-server over one WebSocket; manta-server keeps all orchestration and drives the remote opencode through that
connection exactly as it drives the local one today. On a one-server box the "daemon" is **built into manta-server** (no extra process,
no setup, same behaviour as today). **Model logins and git push credentials never leave the box**: remote model calls are relayed
through manta-server, and finished branches come back to the box, which pushes them as today.

## 2. What Multica does (and two comparators)

Multica (`multica` 0.4.15 runs on this box; docs: [CLI_AND_DAEMON.md](https://github.com/multica-ai/multica/blob/main/CLI_AND_DAEMON.md),
[Daemon and runtimes](https://multica.ai/docs/daemon-runtimes), [SELF_HOSTING.md](https://github.com/multica-ai/multica/blob/main/SELF_HOSTING.md), read 2026-12-13):

| Aspect | Multica | Observed here |
|---|---|---|
| Binary | One Go binary (CLI + daemon), installed by script/Homebrew | `go1.26.1`, 2848 h uptime |
| Enrolment / auth | Browser login mints a **90-day personal token**; `--token` for headless. Each run gets a **task-scoped credential** for the CLI inside the run | `~/.multica/config.json` |
| Runtimes | Detects agent CLIs on PATH (claude, codex, opencode, 30+); one "runtime" per (machine × CLI × workspace). **The CLIs' own logins stay on the machine** | 4 runtimes |
| Claim | Server **pushes a wake signal over WebSocket**; daemon claims in a batch; a **30 s poll** is the catch-up path | log: `task wakeup received` |
| Liveness | Heartbeat every 15 s (skipped while WS is acked); offline after ~3 min; running runs fail only after a **3 h reconnect grace**; daemon reclaims unfinished runs on restart | 33 k `heartbeat` lines/day |
| Workspace | Per-task dir (`workdir/ logs/ output/`), shared bare repo cache + `git worktree`, aggressive GC (50 GiB quota, TTLs) | `/mnt/.../multica_workspaces` |
| Streaming | Agent CLI output streamed back; results written to the issue | — |
| Upgrade | Self-update from GitHub Releases; waits for running tasks; follows a replaced binary | — |
| Many per machine | **Profiles**: separate config, state, port and workspace root per daemon | — |
| Secrets | Agent env vars and MCP config are stored server-side and **sent to the runtime at execution time** | — |

Comparators: **GitHub Actions self-hosted runners** ([docs](https://docs.github.com/en/actions/reference/runners/self-hosted-runners)) —
outbound HTTPS only; a job assigned to a runner that doesn't pick it up within 60 s is re-queued; recommended mode for autoscaling is
**ephemeral, one job per runner** ("GitHub only assigns one job to a runner"); runners auto-update and are refused jobs when 63 days
behind. **Buildkite agent** ([docs](https://buildkite.com/docs/agent/v3)) — registers with a token, then polls the agent API over HTTPS
("no need to forward ports"), accepts a job, streams the log, posts the exit status. Common pattern: **outbound connection, register
once, lease a job, stream, re-queue on silence, ephemeral hosts for isolation, version gate.** We take all of that. We differ on one
point: in those systems the server is a dumb queue and the runner owns the job; in Manta the server is the brain, so the host should be
dumb.

## 3. How Manta runs work today, and what moves

Today one box runs manta-server (Node, 1.8 GB RSS measured now), one `opencode serve` (3.3 GB RSS now; a fresh one ~150 MB), tmux and
git. A background job (`src/server/delegate.mjs`, cap `MAX_RUNNING_JOBS = 10` at line 151) = git worktree + branch → opencode child
session (created over opencode's HTTP API with a permission ruleset) → a tmux holder window for the UI → opening prompt → completion
judged from opencode's raw execution outcome → one result delivered to the parent → worktree kept for the lead to merge. The engine is
dependency-injected (`deps.oc`, `deps.gitRun`, `deps.listRawTimeline`, `deps.abortSession`, …), which is the seam we need.

| Piece | Today | Remote host design | Why |
|---|---|---|---|
| Scheduling, slots, budget, seats, autonomy rules, request tracking, Fleet, results | manta-server | **Stays central** | One brain; Multica-style local scheduling would duplicate it |
| opencode process + session execution | local `opencode serve` | **On the host** (pinned binary + Manta plugins) | Where the CPU/RAM/disk goes |
| Worktree / branch | local repo | Host clones from the box over the link, works on a branch, **sends the branch back** (git bundle) at end and on demand | Lead merges on the box as today; no push credentials remote |
| tmux holder window | local | **Stays local** (it is only a UI handle) | ChatPanel talks to the session via the routed opencode proxy |
| Event stream / completion | one local `/api/event` | One stream **per host**, forwarded over the link into the same interpreter; existing reconnect resync + lost-run checks extended with a host-offline grace | Turns keep running while the link is down |
| Plugin tools (progress_report, request_report, research, agent_*, secrets…) | plugin → `127.0.0.1:8787` with the **full box token** (`docs/opencode-plugins-v2/manta/lib/server.ts`) | Plugin → daemon's local relay → box, with a **per-task scoped token** (`MANTA_SERVER_URL`/`MANTA_BOX_TOKEN` already exist as overrides) | The full box token must never sit on a remote machine |
| Model calls (Claude/ChatGPT seats) | plugin reads the seat's credential file locally; "no credential ever leaves this process" (`seatAssignment.mjs`) | **Model relay**: host's opencode sends provider requests to the daemon's relay → box attaches the seat credential → provider | Keeps that invariant; requests still leave from the box's IP; central usage metering for the budget |
| Questions / permissions | jobs auto-reject questions; rulesets evaluated by opencode | Unchanged (rules travel with session creation) | Already API-driven |
| Secrets (`secret_provide`) | 0600 file under `~/.manta-secrets` | Off on remote hosts by default; if allowed, materialised per task inside the task dir and wiped at end | Decision §8 |
| History readers (search, ledger, optimizer, budget's `tokensSent`) | read local `opencode.db` directly | **Degrade** for remote sessions until P4 (budget uses relay counts instead) | Known gap, §7 risk 2 |
| Explorer / peek of worktree files, Fleet git checks | local paths | Remote paths not browsable until the branch is back (P4: proxied reads) | Known gap |
| Freestyle VMs (`fs-run.sh`) | ad hoc per command | Becomes one host type ("ephemeral host") | §5 |

What the host needs locally: the daemon binary, the pinned opencode binary (212 MB, `opencode v2.0.30` here), **system git** (present on
Ubuntu/Freestyle images), outbound HTTPS. No Node, no tmux, no inbound port.

## 4. Architecture

**Link.** The daemon opens one WSS connection to the box's existing public hostname (`/daemon`, behind the same gateway/Cloudflare path
as the apps) and multiplexes streams over it: `control` (hello, capacity, heartbeat, assign/ack/release), `opencode-proxy` (box → host
HTTP + SSE to the host's opencode on loopback), `plugin-relay` and `model-relay` (host → box), `git` (bundle up/down). One small stream
multiplexer over WebSocket, not a new VPN. A tailnet/private-network "direct" mode can come later.

**Enrolment and auth.** Same shape as device pairing: the box mints a **one-time enrolment code** (10 min, single use); `manta-daemon
enroll <code> --server <url>` exchanges it for a **per-host credential** (random 256-bit, stored hashed on the box, 0600 on the host).
Revocation = delete the host record: the box closes the link and refuses its credential; per-task tokens die with it. Each job gets a
**task token** bound to {host, job, its session ids, an allow-list of plugin routes}, expiring at job end + grace. Today the auth gate
knows only the all-powerful box token; adding scoped tokens is a real piece of P2 (≈ 45 plugin routes to classify).

**Claim model: lease, not pull.** Manta decides centrally (budget, seats, slots), so the box **assigns** a job to a host with spare
capacity; the host must ack within 30 s or the job is re-offered (GitHub's 60 s rule). Capacity = slots the host announces (default:
from its RAM/CPU), and `MAX_RUNNING_JOBS` becomes per host. Idempotency: the job id is the lease key; a duplicate assign is acked, not
re-run; the box mints session ids before launch (it already does).

**Reconnect.** On hello the daemon lists the sessions it still runs; the box reconciles: a job is "host unreachable", not failed, during
a grace (Multica uses 3 h; we propose 1 h, decision), then ends through the existing lost-run path. The branch bundle is sent at every
completion and on request, so a host that dies after finishing loses nothing.

**Versioning.** Hello carries a protocol major + build; the box accepts a compatible range (reuse the existing compatibility matrix)
and tells the host its **desired version + sha256**; the daemon self-updates from the release manifest when idle (GitHub/Multica
behaviour). Ephemeral snapshots are rebuilt per release and refuse to run if older than the accepted range.

**The binary.** Recommendation: **Bun `--compile`** (stable, cross-compiles linux x64/arm64 + darwin arm64, embeds files —
[docs](https://bun.com/docs/compiler/executables)); opencode is itself a Bun build, and the daemon can share the box's JS protocol code.
Two artefacts from one build: a **thin** daemon (downloads the pinned opencode, sha256-checked, on first start) and a **fat** one with
opencode embedded and extracted to disk on first run (child processes can't execute embedded files —
[Bun compatibility](https://bun.com/docs/compiler/compatibility)) for offline sandboxes and snapshots, ~300 MB. Considered: **Go**
(Multica's choice; smallest, most robust supervisor, but a second language and no code sharing); **Node SEA** (still "Stability 1.1 –
Active development" in Node 26 — [docs](https://nodejs.org/api/single-executable-applications.html)); **daemon as an opencode plugin**
(rejected: the daemon must supervise, restart and upgrade opencode, so it has to be the parent).

## 5. Modes

| Mode | What runs where | Lifecycle and cleanup |
|---|---|---|
| **Single box (default)** | manta-server with the **built-in local host**; no daemon process | Exactly today's behaviour and capacity (10 slots); no setup; existing boxes converge through self-update with nothing to do |
| **Same box + extra local hosts** (optional) | Extra daemons on the same machine, each with its own opencode, e.g. under a separate Unix user or in a container | Useful for **isolation** (a task can't read `~/.manta` or the seats), not for capacity — each extra opencode costs ≥ 150 MB baseline |
| **Persistent remote** (Hetzner etc.) | Daemon as a systemd/launchd service; repo cache kept warm | Daemon GC: done task dirs after branch is back + TTL; disk quota with LRU (Multica's rules are a good template) |
| **Ephemeral Freestyle VM** | Box creates a VM per job from a **prebaked snapshot** (daemon + opencode + git, optionally project deps), passes a one-time enrolment code at start | VM deleted when the job's branch is back, on failure, and by a sweeper for orphans (prefix-scoped, never `ronda-*`/`prod-*`/unnamed); one job per VM (GitHub's ephemeral model) |
| **Generic sandbox** (Docker, other clouds) | The fat binary + `enroll` code | Persistent or ephemeral, as above |

Ephemeral cost (Freestyle list prices, research library entry 1–2 days old: $0.04032/vCPU-h, $0.0129/GiB-h): 2 vCPU/4 GiB ≈ $0.13/h,
4/8 GiB ≈ $0.26/h. A 30–60 min job ≈ $0.07–0.26. At 50 remote jobs/day ≈ $3–13/day; 10× ≈ $33–130/day. That spend is per task and
must sit behind a user cap (decision). Hetzner CX23 (2 vCPU/4 GB) is €5.99/month (library, 8 days old; "currently unavailable" then).

## 6. Phases (each shippable alone)

| Phase | Scope | Ships as | Effort |
|---|---|---|---|
| **P1 — host seam** (small) | `host` on every job record (default `local`); session → host routing for opencode calls, events, git and worktrees; slot cap per host; the built-in local host wraps today's direct calls | Invisible; no behaviour change; full suite + a replay of today's job tests | 1.5–2 pw (8–10 agent-days) |
| **P2 — persistent remote host** | Daemon binary (thin + fat), link + mux, enrolment/revocation, task tokens and route allow-list, plugin relay, **model relay**, git bundle in/out, reconnect grace, version gate; background jobs only | Opt-in: a host appears once enrolled; work goes there per the routing decision (§8) | 5–6 pw (25–30 agent-days) |
| **P3 — ephemeral Freestyle hosts** | Snapshot build in the release pipeline, per-job VM create/enrol/delete, orphan sweeper, spend cap, logs kept on the box | Opt-in, behind a cap | 2–3 pw (10–15 agent-days) |
| **P4 — parity and fleet** | Proxied Explorer/peek for remote work, transcript import so search/usage history covers remote sessions, extra local hosts under a separate user/container, daemon auto-update polish, metrics | Incremental | 2–3 pw (10–15 agent-days) |

Before P2: a **3-day spike** on one throwaway Freestyle VM (remote opencode + Manta plugins + model relay + one job end to end) to
measure the link under disconnects and confirm the plugin's provider hooks accept a relay URL.

## 7. Risks (top three first)

1. **Credentials on machines that run agent code.** Anything placed on a host can be read by the task. Mitigation: no seat logins, no
   push credentials, no box token on hosts; task tokens scoped and short-lived; secrets off by default. Residual: a compromised host can
   spend model quota through the relay and read the repo during its lease (cap relay use per task; revoke instantly).
2. **Hidden "it's all on one box" assumptions.** Search, usage ledger, optimizer trims, Explorer, Fleet's git checks and the CTO read
   local files or the local opencode DB. P2 ships with those degraded for remote sessions; P4 closes them. If that is not acceptable,
   P2 grows by ~2 pw.
3. **manta-server load.** Its main thread has been measured near 100 % busy before; relaying model streams and opencode traffic for
   many hosts through it could make the apps slow. Mitigation: run the link and relays in a worker thread or a sibling process from day
   one; measure with the existing profiling scripts before P2 ships.

Others: protocol churn while opencode V2 moves weekly (pin per release, already the rule); Freestyle quota/plan limits (Free plan pauses
VMs at its allowance); provider terms for subscription use are unchanged only because requests still leave from the box (unverified for
any direct-from-host variant).

## 8. Decisions for the user (recommendation first)

1. **Who is this for:** your own offload first (recommended), or a product feature for all Manta users in P2 already?
2. **Model logins on remote hosts:** relay through the box (recommended) / give the host short-lived access tokens / host uses its own
   logins.
3. **Git push:** branch comes back to the box, box pushes (recommended) / host pushes with a scoped token.
4. **Secrets on remote hosts:** off (recommended) / allowed per task.
5. **What goes remote:** only when local slots are full (recommended start) / user picks per task / per project rule / heavy builds and
   tests only.
6. **Offline grace** before a remote job is failed: 1 h (recommended) or Multica's 3 h.
7. **Freestyle spend:** who pays and the daily cap.
8. **UI (each needs your approval separately; no screens designed):** where hosts are listed, enrolled and revoked; how the enrolment
   code is shown; whether Fleet shows which host a task runs on; whether a person can choose the host for a task; where the spend cap
   lives; what a task on an unreachable host says.
9. **Interactive chats on remote hosts:** not in scope (recommended until P4) / in scope.

---

## Appendix A — Protocol sketch

```
daemon → box   WSS /daemon  Authorization: Host <credential>
  hello      {protocol: 1, build, os/arch, capacity:{slots, ramMiB, diskGiB}, running:[{jobId, sessionIds}]}
  box → hello_ok {hostId, desiredBuild, sha256, accepted:[min,max]}
  heartbeat  every 15 s (skipped while traffic flows)
  box → assign  {jobId, leaseMs:30000, repo:{project, baseCommit}, opencode:{sessionId, ruleset, model}, taskToken, expiresAt}
  ack|reject {jobId, reason?}            (no ack in 30 s → re-offer)
  stream open {kind: opencode-proxy|plugin-relay|model-relay|git, id}  (multiplexed, back-pressured)
  release    {jobId, outcome, branchBundleSha}
  box → revoke {reason}                  (link closed, credential refused)
```

## Appendix B — Cost and scale sheet

| Resource | Per job | Today (local) | 10× | 100× | Limit / price | First to bite |
|---|---|---|---|---|---|---|
| Box RAM | ~70–110 MB opencode per running session (agent trial measurement in repo notes) + the job's own builds/tests | 15 GB box, 7 GB free now | Needs remote hosts | Remote only | box RAM/disk | **Box disk/RAM today** |
| Slots | 1 | 10 box-wide | 10 local + N per host | per-host caps | `MAX_RUNNING_JOBS` | Today |
| Freestyle $ | $0.07–0.26 | 0 | ~$33–130/day at 500 jobs/day | ~10× that | list prices above; Free plan hard allowance | Spend cap |
| Relay traffic | model request/response streams (unverified: a few–tens of MB) | 0 | through box | needs relay off the main thread | box uplink | manta-server main thread |
| Link | 1 WSS per host | 0 | 10 | 100 | gateway/tunnel | — |

## Appendix C — Sources

Multica: [CLI_AND_DAEMON.md](https://github.com/multica-ai/multica/blob/main/CLI_AND_DAEMON.md),
[daemon-runtimes](https://multica.ai/docs/daemon-runtimes), [SELF_HOSTING.md](https://github.com/multica-ai/multica/blob/main/SELF_HOSTING.md),
plus the live daemon on this box (`multica daemon status`, `~/.multica/daemon.log`). GitHub:
[self-hosted runners reference](https://docs.github.com/en/actions/reference/runners/self-hosted-runners). Buildkite:
[agent overview](https://buildkite.com/docs/agent/v3). Bun: [executables](https://bun.com/docs/compiler/executables),
[compatibility](https://bun.com/docs/compiler/compatibility). Node: [SEA](https://nodejs.org/api/single-executable-applications.html).
Freestyle and Hetzner prices: shared research library (entries checked 2026-12-10 and 2026-12-05). All read 2026-12-13.
Manta code: `src/server/delegate.mjs:151`, `src/server/seatAssignment.mjs` header, `src/server/accounts.mjs` header,
`docs/opencode-plugins-v2/manta/lib/server.ts`, `src/server/backgroundBudget.mjs`, `~/.local/bin/fs-run.sh`.

# Proposal v2: Manta work daemons — autonomous runners, the server only coordinates (2026-12-13)

Author: @tech-lead (research + proposal, no code). Read against `6bffc218` (v1 of this file) on top of `origin/main` 455ed003.
Status: proposal for the user to decide. Replaces v1, whose core (the box drives a remote opencode turn by turn) the user rejected.
Nothing user-facing here is approved scope; every user-facing item is in §10 as a decision.

## 1. Recommendation

1. A **daemon** is one self-contained binary that owns the whole run: it runs opencode, the agent loop, worktrees, git, tests and the job's limits on its own machine, and needs the server only to receive work and to report.
2. The **server becomes coordinator and view**: it queues jobs, decides budget/seat/permissions, hands a daemon a parameter set, and receives progress, usage, results and the transcript. It never streams turns, so opencode's CPU/RAM (3.0 GB RSS and the tests it runs, measured today) leaves the Hetzner box.
3. **One code path**: the same runner code also runs *inside* manta-server as a built-in daemon on today's opencode (Coder's built-in-vs-external provisioner pattern), so a one-server box behaves exactly as today; extra local or remote daemons use the identical protocol.
4. **Model logins never leave the box as refresh tokens**: the server *leases* short-lived access tokens to a daemon, which calls the provider directly (no model traffic through the server). Git push happens on the daemon with that machine's own git login.
5. One solid v1, ~11 agent-sized units, **≈ 44 agent-days, ≈ 3 weeks wall-clock with 6–7 parallel agents**, gated by a protocol conformance suite, fault injection and an end-to-end run on a Freestyle VM.

## 2. What changed from v1, and why

v1 kept the brain on the box and made the remote machine a dumb execution host (the OpenHands/Daytona pattern, §11). That keeps the server in the loop for every opencode call, event and model request — the opposite of the goal. v2 moves the lifecycle to the daemon (the Ona/Coder/Multica pattern): *"The management plane coordinates. Runners execute."* (Ona docs). Consequences re-decided below: slots, budget, questions, transcripts, credentials, git, offline behaviour.

## 3. How it works

| Concern | Server (coordinator + view) | Daemon (autonomous runner) |
|---|---|---|
| Which work, when, where | Job records, queue, admission (background budget gate, seat choice, autonomy rules → permission ruleset), placement | Asks for work when it has a free slot (`claim`) |
| Prompt | Composes the opening prompt exactly as today (brief, seat brief, learned rules, limits) | Sends it; never edits it |
| Execution | — | Clone/worktree, opencode session (pinned binary + Manta plugins), the run, completion from opencode's raw outcome (today's evaluator, moved), pause/stop |
| Limits | Sets them (time ceiling, stall, optional token/$ cap) | **Enforces** them locally, also while offline |
| Progress, usage | Stores, shows, books into the budget | Reports (coalesced every 5 s, as today's job progress) |
| Result | Delivers exactly one result to the parent (today's path, incl. CTO admission) | Reports the outcome, result text, branch/commits, transcript |
| Model access | Holds seat refresh tokens; leases access tokens | Calls the provider directly with the lease |
| Git | Fetches pushed branches for Fleet checks | Pushes the job branch |

**One job, end to end.** A lead hands off → the server creates the record as today, pre-mints the session id, pins knowledge, composes the prompt, and queues it. A daemon with a free slot sends `claim`; the server picks an eligible job and sends `offer` (job id, attempt, **epoch**, parameters); the daemon `accept`s; the server marks it assigned and sends `start`; only then does the daemon act (two-phase, so a job can never start on two machines). The daemon clones or fetches, creates the worktree and the opencode session with the given ruleset and model, sends the prompt, and runs until opencode's raw outcome says done, a limit trips, or a stop/pause arrives. It pushes the branch, uploads the transcript, and reports `job.result`. The server delivers the result to the parent and books usage. Every daemon report is journalled on its disk and re-sent until the server acks it.

## 4. The decisions that followed from "the box drives opencode", re-made

**4.1 Slots and budget.** Slots live on the daemon: it announces `slots` and only claims while it has one free, so the server cannot over-commit it (Coder/Buildkite "acquire" model). The built-in daemon's slots default to today's 10 (`MAX_RUNNING_JOBS`); a user who wants the box offloaded sets that to 0–2 (setting: decision §10). The **background budget** stays central: the server checks it before offering agent-only work and books the usage the daemon reports. Per-job enforcement (time ceiling, 15-min stall, optional token/$ cap) is done by the daemon, which interrupts the run itself; the server can tighten limits mid-run with `job.limits`. **Seat load** stays central (the usage poller reads the provider's windows); a seat move mid-run takes effect at the daemon's next lease renewal.

**4.2 Questions and permissions.** No new round trip. Background jobs already never wait on a person (trailing `question` deny, permission asks rejected; a job that needs a decision ends "needs a decision"). The daemon applies the same rule locally. The answer comes back as a **continuation round** (today's `delegate_send`), which is a new attempt offered preferentially to the same daemon (its worktree is warm) and otherwise to any daemon from the pushed branch.

**4.3 Progress, transcripts and the view.** Progress, usage and state are pushed (small, coalesced). The transcript stays on the daemon while the job runs; when someone opens the job, the server asks the daemon for messages (`oc.call`) and subscribes to that session's live events (`watch`), so live streaming costs only while a person looks. At the end the daemon uploads the full transcript (gzip) to the server, which serves it from storage after the daemon is gone (ephemeral VMs). Stored centrally: job record, progress, usage, result, final transcript. On the daemon: opencode's database, the worktree, the journal.

**4.4 Model credentials.**

| Option | Server load | Security | Seat rotation / accounting | Verdict |
|---|---|---|---|---|
| A. Relay every model call through the server | Every token streamed through manta-server (the bottleneck we remove) | Token never leaves box | Unchanged | Rejected: defeats the goal |
| **B. Lease short-lived access tokens** | One small call per seat per lease (hours) | Access token sits on the daemon until it expires; refresh token never does | Unchanged (server chooses the seat; usage poller unchanged) | **Recommended** |
| C. Daemon uses its own logins (Multica) | None | Full login on the machine | Lost; Claude refresh tokens rotate, so one login can't safely live on two machines | Out of v1 |

B fits the existing plugin seam: the Claude plugin already never refreshes; it asks the server to refresh and re-reads a credential file (`docs/opencode-plugins-v2/manta-claude-max/lib/creds.ts:1-3`, `exchange.ts:224-267`). On a daemon, the same plugin asks the daemon's loopback relay, which writes an access-token-only file from the lease. Access-token lifetime is **unverified** (assumed 1–8 h; renew at half-life). API-key providers use the same lease (long-lived keys on the daemon: decision §10).

**4.5 Git.** The daemon pushes the job branch at pause and at the end, using **that machine's own git/gh login** (Ona: *"clones repositories using credentials stored on the runner, not the management plane"*). The server never handles git credentials and never pushes. A remote daemon only gets jobs for projects that (a) have a remote it proved it can fetch (`hello.repos`) and (b) whose base commit is already pushed; otherwise the job stays on the built-in daemon. Same-box jobs work from the local repo exactly as today.

**4.6 Offline behaviour.**

| Event | Daemon | Server |
|---|---|---|
| Link drops | Keeps running; journals reports (≤ 64 MiB, oldest superseded progress dropped first, never state/usage/result) | After 45 s silence marks the daemon unreachable; jobs stay assigned |
| Link back | `hello` lists its jobs + last ack; replays journal | Reconciles; re-sends pending commands |
| Unreachable past the job's ceiling + 30 min | (has already stopped the job itself) | Ends the job `failed: machine unreachable`, delivers that result; a late report is stored on the record, not re-delivered |
| Daemon killed / restarted | Recovers from its journal; runs cut off by an opencode restart end `failed: cut off` (today's lost-run rule); pushes any commits | Applies the reports |
| Server restart / down | Finishes running jobs, enforcing limits; queues fire-and-forget tool calls; synchronous tool calls (research, handoff, secrets) fail fast with "Manta server unreachable"; claims nothing new; if a lease expires, model calls fail and the job ends failed | Job store is durable; offered-not-accepted jobs are re-offered |
| Duplicate claim / stale daemon | Waits for `start`; stops on `job.cancel` for a stale epoch | Two-phase start + epoch fencing; reports with an old epoch are ignored |
| Revoked | Stops all jobs at once, deletes leases, exits | Closes the link, refuses the credential |

**4.7 Server features: unchanged vs needing daemon data.** Unchanged for all jobs on the built-in daemon (same opencode, same database). For remote jobs: *unchanged* — job list, Fleet rows (from reported state), results, notifications, request tracking (from reported commits), background budget, seat accounting, Stop/Pause, opening the job (routed reads), plugin tools (relayed). *Need daemon data, in v1* — Fleet branch checks (daemon reports branch + head; server fetches `origin/<branch>`), sidebar/Fleet status (reported state merged into session status), binding checks that read the live session (routed `oc.call`). *Degraded in v1, said plainly* — ⌘F search and the usage/Models ledger don't include remote sessions (they read the local opencode database); the Explorer can't browse a remote worktree; the optimizer plugin isn't installed on remote daemons.

## 5. Same machine: seamless, one code path

The runner is one module tree (`src/runner/`) with one protocol. It runs as (a) the **built-in daemon** inside manta-server over an in-memory link, attached to the box's existing opencode — today's behaviour, today's 10 slots, nothing to install; (b) **`manta-daemon`** on the same box (own opencode, e.g. under a separate Unix user, for isolation; Multica-style profiles allow several); (c) `manta-daemon` on Hetzner, a Freestyle VM or snapshot, any sandbox. **Is routing local work through the runner safe for v1? Yes, under three conditions:** the runner is *moved* out of the 7,097-line job engine (`src/server/delegate.mjs`), not rewritten; the ~620 existing job tests (`src/server/delegate*.test.mjs`) pass unchanged against the built-in daemon before switch-over (review point R2); and an operator-only fallback (`MANTA_RUNNER=legacy`, one release, no UI) keeps the old path for emergencies. Existing boxes converge through the normal update with no step.

## 6. Security

- **What a remote daemon holds:** its own credential (random 256-bit, stored hashed on the server, 0600 on the daemon); leased model access tokens (hours; API keys if allowed); the repos and transcripts of the jobs it runs; the prompts' project context (briefs, learned rules). **Never:** the box token, seat refresh tokens, `accounts.json`, other daemons' jobs, Manta settings, secrets (off for remote in v1).
- **Scope:** the daemon credential may only claim jobs and call a fixed allow-list of job-scoped plugin routes for sessions of *its own* jobs (≈ 45 plugin routes classified allow / deny / queue in unit U7). A daemon is one trust domain: code a job runs can read the daemon credential and the leases, so untrusted work belongs on its own daemon (separate machine or OS user).
- **Enrolment:** a one-time code (10 min, single use) minted on the box by the CLI, or a reusable **enrolment key** (expiry ≤ 30 days, max uses, revocable) for snapshots — Coder's scoped provisioner keys and GitHub's registration tokens are the models.
- **Revocation:** removing a daemon closes its link, refuses its credential, stops its jobs and withdraws leases. Residual: an access token already handed out stays valid until it expires (signing the seat out at the provider is the hard stop). Requests now leave from the daemon's IP, not the box's: whether providers treat a subscription used from several IPs differently is **unverified**.

## 7. v1 scope

**In v1:** background jobs (the `delegate` engine: handoffs, `agent_start_task`, `delegate`, continuation rounds, pause/resume/stop) on the built-in daemon and on enrolled daemons; enrolment code + enrolment key; CLI `manta daemon add|key|list|remove|local-slots`; leases for Claude/Codex seats and API keys; plugin relay; routed session reads and live view; transcript upload; daemon self-update to the server's build; Linux x64/arm64 + macOS arm64 binaries; conformance + fault + Freestyle E2E suites.

**Deliberately out of v1:** interactive chats and routines on daemons; adopted `task` subagents (they live inside their parent's opencode); automatic Freestyle VM creation per job (v1 runs on any machine someone starts the binary on, scripted or by hand); search/usage-ledger/Explorer coverage of remote sessions (needs transcript import); the optimizer on daemons; per-request Auto model routing on daemons (the job is pinned to the model chosen at offer); secrets on remote daemons; a "fat" binary with opencode embedded (v1 downloads the pinned opencode, sha256-checked, or `manta-daemon prepare` bakes it into a snapshot); any UI.

## 8. Plan for AI implementers

Contract first: unit U1 freezes the protocol and state machines in Appendix A/B as code (schemas + pure reducers); every other unit builds against that package and may not change it (changes go to the lead). Each unit owns named files (Appendix C) so parallel agents don't collide; `delegate.mjs` is touched only by U3/U4/U11 in that order.

| Unit | What | Depends on | Agent-days |
|---|---|---|---|
| U1 | Protocol + state machines package (schemas, reducers, journal, version rules) | — | 2 |
| U2 | Conformance + fault-injection suite (written by a different agent from the spec) | Appendix only; runs green after U1 | 2.5 |
| U3 | Runner core moved out of the job engine | U1 | 4 |
| U4 | Server coordinator: queue, offer/accept/start, fencing, reports → job record, result | U1 | 4 |
| U5 | Server daemon gateway: WS endpoint, enrolment, registry, reconcile, revoke, CLI | U1 | 3 |
| U6 | Daemon binary: CLI, profiles, link client, journal, opencode supervisor, self-update | U1 (+U3 to run jobs) | 4 |
| U7 | Plugin relay + credential leases (server scope + daemon loopback relay) | U1, U5 | 3 |
| U8 | Remote session access + view: routed reads, `watch`, transcript blob, status merge | U1, U5 | 4 |
| U9 | Git + eligibility: clone cache, push, base-pushed rule, Fleet fetch, commit reports | U1 | 2.5 |
| U10 | Packaging: Bun compile ×3 targets, install script, release manifest, CI job | — | 2 |
| U11 | Switch-over to the built-in daemon, Freestyle E2E, hardening | all | 3 |

**Order and parallelism.** Wave 0 (days 1–2): U1, U2, U10 in parallel. **R1 — contract freeze** (tech-lead + lead review U1 against U2; the most important review). Wave 1 (days 3–7): U3, U4, U5, U6, U7, U8, U9 in parallel (7 agents). **R2 (day ~8)** — built-in daemon passes all existing job tests: go/no-go on one code path. Wave 2 (days 8–11): U11. **R3 (day ~12)** — conformance green against the real server and binary, Freestyle E2E green; tech-lead owner review. Days 13–15: fix rounds, **R4** final review, lead merges, human tags the release, live check on the real box.

**Estimate.** 34 agent-days of building + ~10 for review-driven fix rounds ≈ **44 agent-days**. Critical path U1 → U3 → U11 → fixes ≈ 12 working days + review latency ≈ **3 weeks wall-clock** with 6–7 agent slots; ≈ 4–5 weeks if only 3–4 slots are free (the box runs ten background jobs at most, shared with other work).

**Test strategy that proves "solid".** (1) *Conformance*: every scenario in Appendix B runs against both the pure reducers and, from U11, the real server + binary over a controllable link; invariants I1–I7 are assertions. (2) *Fault injection*: a TCP proxy between server and daemon that drops, delays, duplicates (on reconnect) and cuts the link at scripted points; plus `SIGKILL` of the daemon, of its opencode, and restart of the server, at each state of Appendix B. (3) *Existing suites*: the ~620 job tests pass against the built-in daemon. (4) *E2E on a Freestyle VM* (pre-approved, deleted by trap): sandboxed server with the scripted model (`scripts/opencode-v2/mock-anthropic.mjs`, no real quota) + the compiled binary; enrol with a code, run a job that commits and pushes to a throwaway bare repo, kill/restore the link mid-run, pause/continue, revoke; then the same from a snapshot made with `manta-daemon prepare` and an enrolment key. (5) *Load check*: manta-server main-thread time and RSS with 10 remote jobs vs 10 local (existing profiling scripts).

## 9. Risks

1. **Moving the runner out of the job engine regresses the most-used feature.** 7k lines, many edge cases (lost runs, pause, CTO delivery). Mitigation: move, don't rewrite; the existing ~620 tests as the gate (R2); operator fallback for one release.
2. **Credentials on machines that run agent code.** A leaked access token works until it expires and can't be recalled; provider behaviour for one subscription used from several IPs is unverified. Mitigation: leases only to enrolled daemons, renew at half-life, seat sign-out as kill switch, secrets off; decision §10.1.
3. **A missed "everything is on one box" reader.** Many server modules read the live session from the local opencode (binding checks, session status, knowledge, handoffs: 30+ call sites). Mitigation: U8 routes session reads by owner through one facade and inventories every reader (grep list committed in the unit); the E2E opens a remote job's session, Stop, continue and Fleet through the real API.

Others: AI agents diverging on the protocol (contract freeze + independent conformance author); Bun compile quirks (conformance runs against the compiled binary in CI); opencode V2 moving weekly (pinned per release, as today); a daemon's disk filling with worktrees (GC after the branch is pushed + TTL + quota, Multica's rules).

## 10. Decisions for the user (recommendation first)

1. **Model access on remote daemons:** lease short-lived access tokens (recommended) / relay through the server / each machine's own login. And: may pay-per-token API keys be leased too (recommended: yes, with the key's own spend limit)?
2. **Git credentials:** each daemon machine's own git/gh login (recommended for v1) / Manta hands out a scoped token.
3. **Placement:** remote first whenever an eligible remote daemon has a free slot, the built-in daemon otherwise (recommended) / local first.
4. **Rollout:** the built-in daemon replaces today's in-process job path on every box in the same release (recommended), with the operator-only fallback for one release.
5. **UI (each needs your approval; nothing designed):** v1 is CLI-only for adding/listing/removing machines and for the built-in slot count (recommended); later: a machines list in Settings, the machine name on Fleet rows, what a job on an unreachable machine shows, browsing a remote worktree.
6. **Scope confirm:** interactive chats and routines stay on the box in v1 (recommended).

## 11. Similar products

Two families. **Control plane + autonomous runner** (the runner owns the job; the server coordinates): Multica, GitHub Actions runners, Buildkite, Coder provisioners, Ona runners. **Server-driven sandbox** (the server's agent loop calls into a remote box): Daytona, E2B, Modal, OpenHands runtime — the v1 shape the user rejected. Hosted agents (Codex cloud, Devin, Copilot cloud sandbox) run the loop in the vendor's cloud.

| Product | What runs where | Enrolment / auth | How work is claimed | Credentials and state to the runner | Packaging | Local vs remote |
|---|---|---|---|---|---|---|
| Multica | Daemon runs agent CLIs on the user's machine; server = board | Browser login → 90-day token, or `--token` | Server wakes over WebSocket; daemon claims in batch; 30 s poll fallback | CLI logins stay on the machine; env + MCP config sent at execution; per-task dir, bare-repo cache | One Go binary, self-updates | Same binary anywhere; profiles = several per machine |
| GitHub Actions runner (+ Copilot agent) | Runner app on your machine; GitHub schedules | Registration token → runner credential | Outbound HTTPS; job not picked up in 60 s is re-queued | Per-job token; ephemeral one-job runners recommended | Runner app, auto-updates, refused when 63 days behind | Hosted or self-hosted; Copilot agent can run on self-hosted runners or a "remote custom environment" (59-min cap on Actions) |
| Buildkite agent | Agent on your machine | Agent token | Polls agent API over HTTPS, accepts job, streams log, posts exit | Secrets via hooks on the agent | Go binary | Self-hosted only |
| Coder provisioners | `coder provisioner start` on your infra; built-in provisioners inside the control plane by default | Scoped keys (org + tags), user token or PSK | Provisioner acquires jobs matching its tags; one build each | "Keep Coder unaware of cloud secrets": they stay on the provisioner | Same binary as the server | **Built-in (in-process) or external, same protocol** — stated reasons include "reduce control plane load" |
| Ona (ex-Gitpod) runners | Management plane (Ona) coordinates; runners in your VPC provision VMs and run agents | Runner deployed by CloudFormation/Terraform | Plane assigns environments/tasks to runners | SCM credentials stored on the runner; secrets injected at start; guardrails set centrally, enforced on the runner | Cloud templates (Enterprise) | Remote (your cloud) |
| Daytona | Your code drives sandboxes via SDK/API; BYOC attaches your runner nodes as a "custom region" | API key | You call create/exec/fs/git | Env vars at create; volumes, snapshots | Hosted + Helm for regions | Hosted or BYOC |
| E2B | Your code starts VM sandboxes and runs commands | API key | Direct SDK calls | Templates; pause keeps filesystem + memory | Hosted SDK | Hosted |
| Modal Sandboxes | Your code creates gVisor/microVM sandboxes, `exec`s commands | Token; OIDC identity token inside | Direct SDK calls | Secrets at create; ≤ 24 h lifetime; snapshots | Hosted SDK | Hosted |
| OpenHands runtime | Backend runs the agent loop; action server in a Docker container executes actions over REST | Session token | Backend sends each action | Image built per version; volumes | Docker image | Local, Docker or remote runtime |
| OpenAI Codex cloud | Tasks in OpenAI-hosted environments | ChatGPT account | Started from web/app/CLI | Reusable environment: setup script, env vars, network secrets, allowlists; own workspace per task | Hosted | Hosted (keeps working while your computer sleeps) |
| Devin | Hosted VM per session; "Devin Connect" gateway reached by an outbound-only tunnel for private systems | Devin account / enterprise SSO | Sessions from web, Slack, CLI hand-off | Blueprints + secrets per environment | Hosted / dedicated | Hosted; CLI hands local work to cloud |

**What v1 borrows:** Coder's *built-in runner inside the server plus the same runner as an external binary* (our one code path) and scoped enrolment keys; Ona's split (*plane sets the rules, runner enforces; SCM credentials stay on the runner*); Multica/GitHub/Buildkite's outbound link, claim-when-free, heartbeat, journal-and-retry, re-queue only what was never started, self-update and version gate, profiles, ephemeral runners from snapshots. Cursor background agents were not checked (its docs now redirect to a different product; unverified).

---

## Appendix A — Protocol v1 (normative)

**Transport.** Daemon dials `wss://<server-host>/daemon/v1`, header `Authorization: Daemon <credential>`, subprotocol `manta-daemon.1`. The built-in daemon uses an in-memory link that passes the same frames as JSON strings (serialised and parsed, so both transports behave identically). Text frames only, UTF-8 JSON, ≤ 1 MiB each.

**Envelope.**
```json
{ "v": 1, "type": "<string>", "id": "<ULID, unique per sender>", "seq": 17, "ack": 16, "re": null, "body": {} }
```
- `seq` — only on **D-frames** (durable daemon→server: `accept`, `decline`, `job.*`, `relay.event`). Starts at 1 for a daemon id, +1 per D-frame, persisted in the journal; never reused.
- `ack` — on every server→daemon frame: highest seq the server has applied with no gap. Daemon trims its journal up to it.
- `re` — on an RPC response: the `id` of the request. RPC timeout 30 s; only idempotent RPCs are retried.
- Unknown `type` → ignore and log once; unknown body fields → ignore (forward-compatible). A missing required field → close with 4400.

**Server→daemon commands are idempotent and re-sent on every `welcome`** from the server's job table (desired state), so they need no seq.

| Type | Dir | Body (required fields **bold**) | Notes |
|---|---|---|---|
| `hello` | D→S | **protocol**:1, **build**, **daemonId**, **os**, **arch**, **capacity**:{**slots**}, labels:{}, repos:[{url, fetchable}], **opencode**:{**mode**:"managed"\|"attached", version}, **lastAck**, **jobs**:[{**jobId**, **attempt**, **epoch**, **state**}] | First frame after connect |
| `welcome` | S→D | **daemonId**, **ack**, **serverTime**, **desired**:{build, sha256, url}, **accept**:{min, max}, **timers**:{heartbeatMs:15000, deadAfterMs:45000, offerTimeoutMs:30000}, **reconcile**:[{**jobId**, **attempt**, **epoch**, **action**:"continue"\|"start"\|"cancel"\|"withdraw"}] | Then any pending commands |
| `refuse` | S→D | **reason**:"revoked"\|"version"\|"unknown" | Then close 4401/4426 |
| `ping` / `pong` | both | t | Only when no other frame for 15 s |
| `claim` | D→S | **free** | When free > 0: on welcome, after a job ends, every 30 s |
| `offer` | S→D | **jobId**, **attempt**, **epoch**, **params** (below) | Server: run → `offered` |
| `accept` / `decline` | D→S (D-frame) | **jobId**, **attempt**, **epoch**, reason? | |
| `start` / `withdraw` | S→D | **jobId**, **attempt**, **epoch** | `start` only if run is `offered` with that epoch and accept arrived first |
| `job.state` | D→S (D) | ids, **state**:"preparing"\|"launching"\|"running"\|"pausing"\|"stopping"\|"finishing", **at**, sessionId? | |
| `job.progress` | D→S (D) | ids, **at**, label?, todos?, steps?, milestones?, files?, **lastActivityAt** | ≤ 1 per job per 5 s; server applies latest `at` |
| `job.usage` | D→S (D) | ids, **usageSeq**, **model**, **tokens**:{input, output, cacheRead, cacheWrite}, usd? | Deltas; server applies each `usageSeq` once |
| `job.result` | D→S (D) | ids, **outcome**:"done"\|"failed"\|"stopped"\|"timed_out"\|"paused"\|"blocked", endReason?, **resultText**, **git**:{branch, baseSha, headSha, pushed, commits:[]}, transcript:{blobId, bytes, sha256}\|null, contextReport?, **at** | Last frame of an attempt |
| `relay.event` | D→S (D) | ids, **sessionId**, **route**, **body** | Fire-and-forget plugin calls queued while offline (allow-list: progress, request report, milestones) |
| `job.cancel` | S→D | ids, **mode**:"stop"\|"pause", **reason** | Also sent for stale epochs |
| `job.limits` | S→D | ids, **limits** | Daemon applies immediately |
| `revoke` | S→D | **reason** | Daemon stops all jobs, deletes leases, exits 0 |
| `relay.http` | D→S RPC | **jobId**, **sessionId**, **method**, **path**, query?, body? → {**status**, **body**} | Route must be on the remote allow-list and the session must belong to this daemon's job |
| `cred.lease` | D→S RPC | **jobId**, **sessionId**, **provider**, seatId?, **reason**:"start"\|"renew"\|"rejected" → {**seatId**, **kind**:"oauth-access"\|"api-key", **token**, expiresAt?, meta?} | Never a refresh token |
| `oc.call` | S→D RPC | **sessionId**, **op**:"session"\|"messages"\|"message"\|"timeline"\|"todo"\|"prompt"\|"abort", args? → {**status**, **body**} | Session must belong to one of this daemon's jobs |
| `watch` / `unwatch` | S→D | **sessionIds** | Daemon then sends `oc.event` {sessionId, event} (raw opencode V2 event), ephemeral, until unwatch or link drop |
| `blob.begin` / `blob.chunk` / `blob.end` | D→S RPC | blobId, bytes, sha256, kind:"transcript" / index, data (base64 ≤ 512 KiB) / — → {ok} | Uploaded before `job.result` refers to it; after 3 failures `transcript: null` |

**`params`** (in `offer`):
```json
{ "kind": "delegate",
  "project": { "id": "…", "name": "…" },
  "repo": { "mode": "local|remote", "localPath": "…", "url": "…", "baseSha": "…", "branch": "…" },
  "session": { "id": "ses_… (pre-minted)", "title": "…", "agent": "…", "model": { "providerID": "…", "modelID": "…" },
               "ruleset": [ … ], "prompt": { "messageId": "msg_…", "text": "…" } },
  "limits": { "ceilingMs": 14400000, "stallMs": 900000, "maxTokens": null, "maxUsd": null },
  "seat": { "provider": "claude|codex", "seatId": "…" },
  "continuation": { "previousAttempt": 1, "previousDaemonId": "…", "branchHeadSha": "…" },
  "contextParts": [ … ] }
```

**Journal.** Append-only segment files under `<profile>/journal/`; a D-frame is fsynced before it is sent; trimmed up to `ack`; cap 64 MiB, then superseded `job.progress` frames are compacted first; `accept`, `job.state`, `job.usage`, `job.result` are never dropped.

**Versioning.** `protocol` is the major; the server accepts `[min, max]` builds and tells the daemon its desired build + sha256. A daemon outside the range claims nothing and self-updates when idle (download, verify sha256, replace, re-exec). The built-in daemon is always the server's build.

## Appendix B — State machines and invariants (normative)

**Server: one run per (jobId, attempt).**
```
queued ──offer──▶ offered(d, e, t)
offered ──accept(e) ──▶ assigned(d, e) [send start]
offered ──decline | no accept in 30 s | d disconnects──▶ queued  (next offer uses e+1)
assigned ──job.state(running)──▶ running(d, e)
assigned|running ──job.result(e)──▶ terminal(outcome)  [deliver exactly one result; book usage]
assigned|running ──d unreachable > remaining ceiling + 30 min──▶ terminal(failed "machine unreachable")
queued ──user stop──▶ terminal(stopped)
assigned|running ──user stop/pause──▶ (same state, cancelRequested) [send job.cancel until result]
any ──frame with epoch < current──▶ ignore, send job.cancel(stale epoch)
terminal ──late job.result──▶ store as lateReport only
```
**Daemon: one job per (jobId, attempt, epoch).**
```
accepted ──start──▶ preparing (fetch/clone, worktree) ──▶ launching (session + prompt) ──▶ running
running ──raw outcome / limit hit──▶ finishing (push, transcript, report) ──▶ reported ──ack──▶ retained → GC
any active ──job.cancel(stop)──▶ stopping ──▶ finishing(stopped)
running ──job.cancel(pause)──▶ pausing (interrupt at next tool boundary) ──▶ finishing(paused)
accepted ──withdraw | no start within 120 s after a welcome that doesn't list it──▶ discarded
(restart) launching|running ──opencode restarted──▶ finishing(failed "cut off");  attached & opencode alive ──▶ running
```
**Invariants (each is a conformance assertion).** I1 an attempt starts on at most one daemon; I2 exactly one result per attempt reaches the parent; I3 each D-frame is applied at most once, and at least once while the daemon's journal survives; I4 a daemon never runs more than `slots` jobs; I5 after `revoke`, no new work starts and the credential is refused within 1 s; I6 a server restart loses no run state and re-offers only never-started runs; I7 a disconnect shorter than the grace never changes an outcome.

**Required scenarios (U2).** Happy path; accept lost → re-offer; `start` lost → reconcile resends; two daemons race the same offer; disconnect in each daemon state; daemon `SIGKILL` in each state; opencode killed mid-run; server restart in each run state; journal replay with duplicates and gaps; stale epoch after re-offer; pause → continuation on the same and on another daemon; stop while unreachable; revoke mid-run; limit hit while offline; lease expiry while the server is down; version out of range → self-update.

## Appendix C — Work units (spec for the implementing agents)

Rules for every unit: build only against the U1 package; never change it (ask the lead); own only the files listed; add the listed tests; run targeted tests on a Freestyle VM (box rule), the full check once at the end; no UI, no new user-facing control; follow AGENTS.md (state paths via `statePath()`, class-1/class-2 error bodies, no work on the main thread proportional to store size).

- **U1 Protocol package** — `src/shared/daemonProtocol/` (`schema.mjs` with validators for every row of Appendix A, `serverRun.mjs` and `daemonJob.mjs` pure reducers for Appendix B, `journal.mjs` seq/ack logic with injected fs, `version.mjs`). *Accept:* golden JSON fixtures for every frame type round-trip; reducer tables cover every arrow in Appendix B; property test: random interleavings of frames never violate I1–I4 on the reducers.
- **U2 Conformance + fault suite** — `tests/daemon-conformance/` (scenario runner with a fake transport that can drop/delay/duplicate/cut; adapters: reducers now, real server + binary in U11), `scripts/daemon/fault-proxy.mjs`. *Accept:* every scenario of Appendix B exists and is green on the reducers; adapters are a documented interface.
- **U3 Runner core** — `src/runner/` (moved from `delegate.mjs`: worktree setup, session create/move, prompt, raw-outcome settle, liveness/ceiling/stall, pause/stop, lost runs, progress and usage capture, context report) behind `createRunner({ oc, git, fs, clock, emit })`; emits U1 events. *Accept:* moved unit tests pass in `src/runner/`; a runner fed U1 `params` against the fake opencode in `src/server/fixtures/delegateWorldFakes.mjs` produces the expected event sequences.
- **U4 Server coordinator** — `src/server/daemons/coordinator.mjs` + the queue/offer/assign/result changes in `delegate.mjs` (job record gains `run: {state, daemonId, epoch, offeredAt}`; existing fields kept; store migration additive). *Accept:* reducer-driven tests for queue, two-phase start, fencing, unreachable grace, exactly-one-result; existing job store loads unchanged.
- **U5 Gateway** — `src/server/daemons/gateway.mjs` (WS endpoint), `enroll.mjs`, `registry.mjs` (`~/.manta/daemons.json`, credential hashes), CLI subcommands in the existing `manta` CLI. *Accept:* enrol with code and with key (expiry, max uses), refuse revoked/unknown/out-of-range, revoke closes the link < 1 s, credential never logged.
- **U6 Daemon binary** — `src/daemon/` (CLI `enroll|run|prepare|status|profile`, profile dirs `~/.manta-daemon/<profile>/`, link client with backoff 1→30 s + jitter, journal, slot accounting, managed opencode supervisor: download pinned binary sha256-checked, write profile config + embedded Manta plugins, start on loopback with a password, restart on crash; self-update). *Accept:* conformance adapter for the binary; kill/restart recovery tests; two profiles on one machine don't share state.
- **U7 Relay + leases** — `src/server/daemons/relayScope.mjs` (allow/deny/queue table for every plugin route, with a test that fails when a new plugin route is unclassified), `leases.mjs` (access token only, refresh server-side), `src/daemon/relay.mjs` (loopback HTTP that the unchanged plugins call via `MANTA_SERVER_URL` / the seat resolver). *Accept:* a denied route returns a clear refusal; a lease never contains a refresh token (asserted on the wire); the Claude plugin's 401 → refresh → retry path works through the daemon.
- **U8 Remote session access + view** — `src/server/daemons/sessionRouter.mjs` (one facade: local opencode or `oc.call` by session owner; inventory of every session reader with the decision per reader, committed as a table), `watch` plumbing into the existing stream interpreter, transcript blob storage `~/.manta/remote-transcripts/`, reported state merged into session status/Fleet. *Accept:* opening, live-viewing, Stop and continuing a remote job through the real RPC channels in an integration test; viewing after the daemon is gone serves the stored transcript.
- **U9 Git + eligibility** — `src/runner/git.mjs` (bare-repo cache + worktree per job, push at pause/end), server eligibility (remote fetchable, base pushed, else built-in only), Fleet branch check fetches `origin/<branch>` for remote jobs, request tracking takes reported commits. *Accept:* job on a project with unpushed base never offered remotely; pushed branch visible to Fleet's verdict; commits recorded.
- **U10 Packaging** — `scripts/daemon/build.mjs` (Bun `--compile` for linux-x64, linux-arm64, darwin-arm64), `scripts/daemon/install.sh` (user-level systemd/launchd unit or foreground), manifest entries with sha256, a CI job that builds and smoke-runs the binary (no release tags). *Accept:* the binary's `--version` and a conformance smoke run in CI on each target available.
- **U11 Switch-over + E2E** — wire the built-in daemon into manta-server (default slots 10, operator fallback env), run U2 against the real stack, the Freestyle E2E and snapshot runs of §8, the load check. *Accept:* all existing tests green; conformance green on real components; E2E log committed; box measurements before/after recorded.

## Appendix D — Cost and scale sheet

| Resource | Per job | Today (all local) | With remote daemons, box slots 0–2 | 10× jobs | Limit / price | First to bite |
|---|---|---|---|---|---|---|
| Box RAM/CPU for runs | opencode ~70–110 MB per running session (repo trial measurement) + the job's builds/tests (dominant, unmeasured) | opencode 3.0 GB RSS, ~64 % of a core averaged; box 8 cores / 15 GB, 6 GB available, load 15–19 (measured 2026-12-13, shared box) | Only interactive chats on the box | Remote | Box | **Today: box** |
| Server traffic per remote job | progress ≤ 1 frame / 5 s (~0.5 KB), usage per step, ~50–200 relayed tool calls, 1 lease per few hours, transcript 1–10 MB once (unverified) | Every opencode event passes through manta-server | ≈ 0.1–2 KB/s per running job | ≈ 1–20 KB/s at 10 jobs | uplink, main thread | — |
| Daemon machine | 1 slot ≈ the job's tests + ~100 MB | — | Freestyle 2 vCPU/4 GiB ≈ $0.13–0.22/h (library entry, 2 days old); Hetzner CX23 €5.99/month (library, unavailable when checked) | linear | spend cap: decision | Spend |
| Slots | 1 | 10 box-wide | 10 × 0 + Σ daemon slots | per daemon | `MAX_RUNNING_JOBS` → per daemon | — |

## Appendix E — Sources

Products (read 2026-12-13): Multica [CLI_AND_DAEMON.md](https://github.com/multica-ai/multica/blob/main/CLI_AND_DAEMON.md); GitHub [self-hosted runners](https://docs.github.com/en/actions/reference/runners/self-hosted-runners), [Copilot in the cloud / coding agent](https://docs.github.com/en/copilot/concepts/agents/coding-agent/about-coding-agent); Buildkite [agent](https://buildkite.com/docs/agent/v3); Coder [external provisioners](https://coder.com/docs/install/operate/provisioners); Ona [runners](https://ona.com/docs/ona/runners/overview), [architecture](https://ona.com/docs/ona/understanding/architecture); Daytona [BYOC](https://www.daytona.io/docs/en/bring-your-own-compute.md), [docs index](https://www.daytona.io/docs/llms.txt); E2B [docs](https://e2b.dev/docs); Modal [Sandboxes](https://modal.com/docs/guide/sandboxes); OpenHands [runtime architecture](https://docs.openhands.dev/openhands/usage/architecture/runtime); OpenAI [Codex Cloud](https://developers.openai.com/codex/cloud); Devin [docs index](https://docs.devin.ai/llms.txt); Bun [executables](https://bun.com/docs/compiler/executables), [compatibility](https://bun.com/docs/compiler/compatibility). Prices: shared research library (sandbox pricing entry 2026-12-10; Hetzner entry 2026-12-05).
Manta code: `src/server/delegate.mjs` (7,097 lines; `MAX_RUNNING_JOBS` line 151), `src/server/delegate*.test.mjs` (~620 tests), `src/server/backgroundBudget.mjs:1-10`, `src/server/seatAssignment.mjs:1-16`, `src/server/accounts.mjs:1-25`, `docs/opencode-plugins-v2/manta/lib/server.ts:1-40`, `docs/opencode-plugins-v2/manta-claude-max/lib/creds.ts:1-3` and `exchange.ts:224-267`, `scripts/opencode-v2/mock-anthropic.mjs`. Live process sizes from `ps` on the box, 2026-12-13.

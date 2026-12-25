# Technical review: your own servers (#486) (2026-12-25)

Reviewed: `docs/superpowers/specs/2026-12-24-own-servers.md` at 47856464, against main 33bae847.
Verdict: **Sound with changes.** Product scope stands. One technical choice is reversed (who calls whom), and four safety rules are added.
Where this note and the spec's §4, §6 or §7 differ, **this note wins for the build**. Controls: add, list, remove (approved by the user, 24 Dec).

## 1. The connection: the server calls Manta, not SSH

The spec asked to confirm SSH from the box. I don't. Build option B now.

| | SSH from the box (spec) | Server calls the box (**chosen**) |
|---|---|---|
| Must work | box → server **and** server → box: a task's worker already dials the box (`src/worker/link.mjs`) | server → box only |
| Fails on | home routers, closed SSH ports, `PermitRootLogin no`, `AllowUsers` lists, a box without an SSH client (`scripts/install.sh` doesn't install one) | nothing the workers don't already need |
| Left on the user's server | a key in root's SSH setup | one service, no key, no open port |
| Release and project files | two new ways to push files through a restricted key | ordinary downloads over the connection it already has |
| Health | a call per server per minute, and one at each launch | arrives with each poll |
| New code | keys, host keys, addresses, port checks, file push | one poll loop and its two routes |

- The spec already names B as the next step if home servers matter. Building A first means building both, and every user re-running the command.
- Same model as Buildkite ("no need to forward ports or provide incoming firewall access", library entry, 11 days old) and GitHub's runners (outbound HTTPS on 443, docs read 25 Dec).
- The merged server program is unchanged: it takes words and standard input, and doesn't care who calls it.
- **What it trades away:** a small root service of ours must keep running. It runs only the fixed verbs, as the SSH key would have. If it breaks, running the command again repairs it.

**The link.** `POST /worker/v1/server/poll`, held up to 25 s. It carries the server's version and readings; the answer carries commands `{ id, argv, stdin? }`. Results go back by `POST /worker/v1/server/result`.
Verbs are already safe to repeat, so a command is sent again until its result arrives. HTTPS only, or plain HTTP to a Tailscale address (it carries the Claude access token). No new dependency.

**Effect on the spec**
- US-1's "Manta can't reach this server at address:port" goes: a server that can't reach the box fails in the command, in front of the user.
- FR-2 and FR-3 go. The server gets one credential of its own; the box keeps only its hash. FR-1 stays; the code goes to the script as an argument, never in a URL.
- A box reachable only on Tailscale can have servers on the same tailnet. `machineAddress()` (`index.mjs:843`) rejects private addresses for Freestyle; own servers need their own check.

## 2. Findings

1. **[Blocker] #674 has no builder.** It was closed as "a line on #486", so no open item builds it, yet a task can take another workspace's port and impersonate Manta's tools to it.
   Evidence: tracker; `workspace.mjs` picks ports from 8800 and nothing holds them; `loopback.mjs` checks no token; `worker/index.mjs:222` removes the token from the engine. READ.
   Fix: it is the first part of PR 1: systemd holds each port, and the worker requires a token it keeps across restarts.

2. **[Blocker] The network wall can be missing without an error.** The private-network block is a systemd setting that "will have no effect" where the kernel or container manager lacks eBPF (systemd manual, read 25 Dec). Some rented servers are containers. Tasks could then read the cloud's metadata address and the user's network.
   Fix: the join command starts a probe inside the real walls and proves that the metadata address, a private address, root's home and the login folder are closed. Any failure: refused, nothing left behind. Repeat after each update and each boot, before taking tasks.

3. **[Important] Preparing a project runs its install scripts.** Done by a root program, that is root on the user's server for any package.
   Fix: install inside a normal walled workspace, then keep its folder as the prepared copy. No project code ever runs as root.

4. **[Important] One lock covers everything, copies included** (`manta-workspace`: 900 s wait). `make` copies the whole prepared project under it, so two launches queue behind each other and share the 45 s limit.
   Measured here: 5–6 s for a 1.0 GB, 42,000-file project on ext4 with a warm cache; a slow disk will take longer.
   Fix: the global lock covers only reserving a place and a port. Copy, install and download run under a lock per workspace or project. Hourly cleanup must respect both. Readings take no lock.

5. **[Important] "Silent for 10 minutes" is not safe with today's clocks.**
   - The run waits its remaining time plus 30 min (`runReducer.mjs:235`), the worker its full limit plus 30 min (`machines.mjs:184`).
   - A worker marked `lost` may come back with a hello (`workerLinkReducer.mjs`), so its access isn't gone.
   - `unreachableSince` survives a box restart, so the box's own downtime would count.

   Fix: 10 minutes for own servers only; at that moment end the run and revoke the worker in one step, then move the task. A restart of the box starts the clock again. Before giving up, the box asks for its own public address; if that fails, the outage is ours and the clock starts again.
   Left over: a cut-off task keeps running on the server until it hears from the box. Its result is refused, but model use, and anything it does on the internet, can happen twice. Say this in the message to the chat.

6. **[Important] A failed install would send every task back to the box.** Without a recorded install, each task runs the setup again, and a non-zero exit ends it as `prepare-failed` (`worker/runner.mjs:577-607`). FR-7 promises the opposite.
   Fix: the prepared copy stores the exact setup used, tasks are given that one, and for own servers a failed install is noted, not fatal. npm, pnpm and yarn are provided; bun only if the server has it.

7. **[Important] Tasks can reach programs on the server's own localhost.** A database there without a password is open to them. The walls allow localhost on purpose (`walls.conf`), because the task's engine and test servers need it. The spec doesn't list this.
   Fix: accept for the first version, and say it on the Add screen beside the sentence about root and the login.

**Notes**
- Joining at 10 GB free leaves the server "low on disk" at once: Manta's own programs take about 0.8 GB (measured: 317 + 205 + 259 MB) plus the projects. Ask for 20 GB. `make` must also refuse unless 10 GB stay free after the copy.
- FR-11's "answers within 5 s" becomes "heard from within 40 s". The start itself is the real check, and a refusal tries the next server.
- Memory readings lag. Subtract 1.5 GB for each task placed in the last 2 minutes, or a burst piles onto one server. The FR-11 table still holds.
- 45 s fits two tries, not a tour of all servers: each may take 20 s (`acquireMs`), after 6–17 s of preparation on a loaded box.
- The endpoint refuses the `byo` worker kind today (`coordinator/main.mjs` `kinds`), and only a Freestyle worker must name its one task. Both need the new kind.

## 3. The five gaps of §7

| Gap | Decision |
|---|---|
| 1. Bringing a release or project | The server downloads both from the box with its credential and checks the checksum. New verbs: `release`, `prepare`, `drop`, `uninstall`. The archive is the one built for Freestyle images. Node's checksum comes from the box. Old releases go when no workspace uses them |
| 2. Asking for room | Readings come with every poll, outside any lock: total and available memory, load, cores, free disk, workspaces |
| 3. One provider | **One set of machines per server**, each with its own state file, over the unchanged `provider.mjs` contract; a small chooser above. Not one provider covering all servers: `sweep` lists every machine first, so one dead server would stop cleanup on all. When a server is silent, `get` and `list` throw; they never answer "none" |
| 4. Silent machine | Finding 5 |
| 5. Hand-written switch | Own servers are on when at least one exists. Suitability (what the task is) splits from availability (who has room) in `placeRun`. Freestyle keeps its file, limits and spend; own servers have none |

## 4. Cost and scale

Per server: one held request, about 3,500 polls a day (86,400 s ÷ 25 s). No AI calls, no paid API.

| Resource | 1 server | 10 | 100 | First to bite? |
|---|---|---|---|---|
| Polls at the box | 0.04/s | 0.4/s | 4/s | No |
| Running tasks (max 10 each) | 10 | 100 | 1,000 | **Yes**: only 60 at once is measured (rev. 3) |
| Disk per server, 10 tasks of a 1 GB project | about 12 GB | same | same | Yes, on small disks |
| Release download from the box | one per update | 10 | 100 | No, if two at a time |

No limit on the number of servers is needed now. Look again when someone passes 60 tasks at once. Readings stay in memory, so polls add no disk writes.

## 5. Build brief for @dev

**Goal:** a user adds a Linux server with one command, and Manta runs suitable handed-off tasks on the one with the most room.
**Read first:** this note, the spec, `scripts/worker/server/`, `src/coordinator/machines/`, `src/coordinator/runs/`, `src/shared/workerProtocol/README.md`.

| PR | Build | Size |
|---|---|---|
| **1. Safe to join** | Port and token (#674). Join, poll and result routes; the server's service; checks and wall probe; release, update, uninstall; locks split. No task runs on a server yet | L |
| **2. Tasks on one server** | Own-server provider passing `providerContract.mjs`; prepare inside the walls; loss after 10 min; `byo` kind. Behind a test-only switch | L |
| **3. Several servers and the choice** | One set of machines per server, chooser, two tries, resting a failing server, the log line, the lead's "stay on the box", `servers:*` calls | M |
| **4. The screen** | After @product-designer; contract in spec §7 | M |

**Settled**
- An update installs beside the old release, checks itself, connects once, then becomes current. On failure the old one stays.
- Remove, server reachable: finish tasks, uninstall, then revoke. Unreachable: revoke at once; the cleanup command works without the box.
- A server told it was removed stops its tasks and drops the logins. It never deletes work by itself.
- After a loss, what is left is kept 7 days once the server returns. The message names the server and the folder, because a revoked worker can't deliver it.
- The box recognises itself by its own box id, not by address.

**Out of bounds:** SSH; changing the frozen protocol's frames; moving running tasks; picking a server, limits or pause; arm64; opening Docker or private networks; any threshold tuned to one server.

**Acceptance** (beyond the spec's §12)
- Must change: a server with no open port, behind a router, joins and runs a task.
- Must not change: with no server added, no process, timer or file appears; Freestyle's tests pass unedited.
- Port held through a worker restart; a call without the token is refused.
- With the network wall disabled on purpose, joining is refused and nothing remains.
- An install script that writes its user id never writes root's.
- Two launches at once on one server both start within 45 s; readings keep arriving during a 10-minute install.
- Server silent 9 min: same task goes on. 11 min: one result, late frames refused. Box off for 20 min: nothing is moved.
- A failing install: the task still starts on the server.
- One dead server doesn't stop cleanup or launches on another.
- **Independent case:** a second Linux distribution, and a pnpm project, neither used while building.
- Planted login, code and credential appear in no log, error, task or disk file.

The machine proofs change the system they run on: throwaway VMs only.

**Before real tasks:** PR 1, #672 merged, and the M1 verdict recorded by the lead. #671 before release. Both items are being built now.
**After PR 2:** 10 real tasks from two projects on one server, compared with the box. PR 3 merges only if failures are not above the box's.
**On return:** when @dev returns each branch, send it to @tech-lead for owner review.
**Live check after release:** two servers of different sizes: load one, the other is chosen; cut one off mid-task, one result; remove one, nothing of Manta is left. Then the lead creates the two-week check of spec §1.

## 6. Decisions for the user (recommendation first)

1. **Localhost on the server is reachable by tasks** (finding 7). Recommended: accept, and say so on the Add screen. Closing it needs a separate network per task: more work, and more that can fail on unusual servers.
2. **Claude's terms** (spec risk 3) and the **"no future paid tier"** promise (#707) are still open. Neither blocks the build; both block announcing it.

## 7. Set aside
Fencing a cut-off server by freezing its tasks (it would also stop useful work whenever the box restarts); a scheduler; a WebSocket for the server link (a held request is enough); SSH as a second way in.

## 8. Unverified
- Nothing here was run on a real server: no root in this task. Code findings are read, not reproduced. Walls and login proxy rest on the proof reported with #2281 and #2292.
- How many users have a server behind a router, and how many rented servers lack the network wall.
- 1.5 GB per task is the merged program's assumption, not a measurement. The 10 real tasks should measure it.
- Whether a box can always call its own public address. If not at joining time, use the old, longer wait for that box.
- Whether the M1 trial passed: no record in the repository.

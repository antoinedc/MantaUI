# Dev brief: own servers (#486), PR 3 "Add, list and remove", without the pilot's gate (2026-12-26)

By @tech-lead. Read at add7c7fcae. **Launch once the five pilot fixes are merged; start from main.**
This brief wins over the spec, the tech review, my earlier notes and `docs/screens/servers/contract.md` where they differ. Differences are listed at the end.

**Pilot's bar for PR 3: met.** Ten pairs, no failure because of the server, first message under 60 s slower. A 5-minute cut of the server's link during a task: same workspace, one result, its commit on the box. Not tested: power loss of the server, or of server and box together.

## In plain words: where a task runs once the gate is gone

A handed-off task goes to a joined server **first, also when the box is idle**, if all of this holds:
- it has its own worktree, a known Claude model, and is not a routine or the Architect;
- its brief names no file that only the box has, no file is attached, and its starting commit is in the project's folder;
- a server is ready (in contact, safe, not updating, not being removed, a free place, at least 1 GB of memory and 10 GB of disk free);
- that server has a prepared copy of the project. Without one the task runs on the box, and the copy is made meanwhile for the next task.

Otherwise: Freestyle if it is on, then the box, or its queue. The lead can keep a task on the box. A follow-up returns to the server that has its workspace.

**What the user sees:** nothing changes on the task itself, and nothing asks them to choose. Settings > Servers shows how many tasks each server runs and why one gets none. The chat is told when a server was lost during a task or packages didn't install.

## Goal

A user adds, lists and removes servers through the box's own calls, and suitable tasks use them without a switch. **Size: M.**

**Read first:** `src/server/{ownServers,workers}.mjs`, `src/coordinator/runs/{ownPlugin,remoteJobs,placement,plugin}.mjs`, `src/coordinator/machines/{images,ownServer,plugin,account}.mjs`, `scripts/worker/server/workspace.mjs`, `setup` in `src/worker/runner.mjs`.

## Build

**0. The contract, as the first commit** (PR 4 starts from it). Types in `src/shared/`, the calls in the `Api` contract and `httpApi`:

| Call | Answer |
|---|---|
| `servers:list` | `{ canAdd, whyNot?, servers: [row], adding: [{ addId, name, again }] }` |
| row | `{ id, name, addedAt, addId, state, reason?, since?, until?, running, places, cpuPct, memUsedPct, diskFreeGb, unsaved: [taskTitle] }`; unknown numbers are `null` |
| `servers:addCommand` | `{ command, expiresAt, addId, tailnetOnly }` |
| `servers:remove { id }` | `{ ok, cleanupCommand? }`, as soon as the removal has begun |
| event `servers.changed` | no content: read the list again |

- Errors: `{ ok: false, code, message }`, `code`: `no_address`, `not_found`, `reconnecting`, `failed`. Class 1: safe sentences, the cause in the log.
- `canAdd` uses the address the box really has, Tailscale included. `machineAddress()` refuses Tailscale, so it is the wrong one here. A macOS box can't add for now: `whyNot` is `macos`, else `no_address`.

**1. One answer to "what state is this server in", used by the list and by placement.** The first that applies:

| State (reason) | When |
|---|---|
| `removing` | stored; with `since` when silent |
| `unused` (`clean_failed`) | stored: the last clean-up failed |
| `reconnecting`, `unreachable` | today's `contact`; `until` only while it has running tasks (from the 10-minute clock the coordinator keeps) |
| `updating` | the box is updating it, **or its safety check has been "not passed" for under 60 s** (it is being run again after an update or repair) |
| `unused` (`not_isolated`) | not passed for 60 s or more |
| `unused` (`low_disk`, `low_memory`) | under 10 GB, under 1 GB |
| `unused` (`starts_failed`) | two launches in a row failed to start there: 15 minutes, in memory; `until` |
| `preparing` | no place left, but only because a project's copy is being made |
| `full` | no place left |
| `ready` | otherwise; `update_failed` when its last update failed |

- **Only `ready` takes a new task.** A follow-up is also sent in `full`, `preparing`, `low_memory` and `low_disk`: its workspace is there, and the server itself says whether it can wake it.
- `starts_failed` is needed because each failed start can hold a task for up to 2.5 minutes before the box takes it. "Full" and "not prepared" are not failed starts.
- `running` and `unsaved` come from the coordinator's records per server (state, `keep`) and the job titles, not from the readings, which also count copies being made.

**2. "No room" on a user's server is not a full account.**
- It must not pause the server for 10 minutes, and it must not delete a resting workspace.
- A copy that found no room is tried again at a launch 10 minutes later, not after 1 or 6 hours.
- Freestyle's behaviour stays. Reproduction: `evidence/own-servers-2026-12-26/one-place-retry.mjs`.

**3. Several servers.**
- `workers.mjs` takes only the first server today. Rank the `ready` ones with the spec's FR-11 score (a pure function over the readings), ask them in that order, and take the first that has the project prepared and a place.
- **One start attempt, then the box.** No second server is tried after a failed start.
- **A follow-up is judged by the server that holds its workspace.** Today it is judged by the first server: another server's failed check would refuse it, or its own would be missed. `freestyleHolds` already asks the coordinator who holds a task: let that question answer Freestyle, a server's id or nobody, instead of adding a second one.
- One log line per launch: where it went, and why each server was passed over.

**4. Removal is stored.**
- In contact: store `removing`, answer at once. When no task runs or starts there, the box cleans the server and drops the row. Let the server's own calls drive this: no timer, and it goes on after a box restart. A failure is stored as `clean_failed`; Remove can be pressed again.
- Silent: as today, access ends and the clean-up command is returned. **Its running tasks are given up at once**, because the dialog promises they go on elsewhere, and the chat is told as for a lost server.
- `reconnecting`: refused, as today.
- **The coordinator forgets a removed server**, also at its next start: its file of machines and its line in `coordinator-own-servers.json` go, once the results of its tasks are delivered. Today they stay and are asked about for ever; the runbook deletes them by hand. A server list that can't be **read** must never count as "all removed".

**5. The gate goes.**
- Remove `MANTA_OWN_SERVER_TASKS`, the prefix and their tests. The feature is on when a server is listed.
- A box that still has the variable set: it is ignored. No step, no message, no clean-up of the service file.
- With no server added: no file, no timer, no process, as today.

**6. The lead can keep a task on the box.** One optional field on the handoff (`onBox: true`), for work that needs Docker or a private network, or when the user says so in chat. It is stored with the task, so the queue, a restart and follow-ups keep it. It is not a user control. V1 and V2 tools share it.

**7. An install that fails at a task's own start is told to the agent.**
- Today the failure is swallowed so that the task still starts (`taskSetup`), and only a log on the server knows.
- The recorded setup must let the worker tell "installed" from "failed, go on". The worker then adds one note to the first message: packages did not install when the task started, install what is needed, and name in the report the checks that could not run. Once per task; not together with the note about a failed copy.
- **Debian, CONFIRMED by reading its package:** `/etc/profile` in Debian 12 and 13 replaces PATH, and this install runs in a login shell. Manta's own npm, pnpm and yarn are then not found. Keep the login shell, and put the worker's PATH back after the profile. Freestyle's machines must behave as before.

**8. The change event.** Send `servers.changed` when a join, a state or a removal changes, compared **after** a call's readings are stored; not for readings alone. The page also reads the list every 30 s while it is open, so **no timer on the box** is needed for silence or an expired join.

## Out of bounds

- Any control or setting beyond Add, list and Remove; choosing a server; limits, pause, rename, history, notifications.
- **Left out because a rare or small gain doesn't pay for it:** preparing projects as soon as a server is added; trying a second server; a "too old" state (nothing is too old yet; the change that breaks an old server adds it); a preparation that reserves its place before a task on a one-place server.
- The screen (PR 4), the Box page, protocol frames, Freestyle's limits, arm64.
- Never test against a live server or the real `~/.manta`.

## Done when (each fails without its change)

1. Each state of step 1 from its own inputs, and two at once give the earlier row. Placement and list never disagree.
2. A repair refused at the safety check ends as `not_isolated`; a good repair or update never shows it.
3. FR-11's table, a tie, all full, one silent. Two servers: the unsafe one holds a follow-up's workspace, and the other way round.
4. One-place server busy when a copy is due: no pause; the copy is made at a launch 10 minutes later.
5. Remove with a running task: nothing new there, the box restarts in between, the task ends, server clean, row and coordinator files gone. Clean-up fails, then works. Silent with a running task: one result, the chat is told, the task goes on once.
6. An unreadable server list at start: nothing is forgotten, the box starts.
7. The old variable set to `1`, to a prefix and to nonsense: the same behaviour as unset.
8. A task kept on the box stays there from the queue, after a restart and in its follow-up.
9. On a throwaway VM: an install that fails at a task's start (a branch with another, broken lock file) reaches the agent once. **Independent case: a Debian 12 VM without its own npm,** where a good npm and a good pnpm install at a task's start must work.
10. The change event for join, repair, silence noticed at the next read, removal. No event for readings alone.
11. Related tests while building, the full check once at the end through `fs-run.sh`. VMs named `dev-better-ui-`, always deleted.

**Report:** branch, commits, each line above, deviations, cases left open. Commit; no merge.
**On return:** when @dev returns the branch, send it to @tech-lead for owner review.

## PR 3 and PR 4: two builds, merged one after the other, released together

They touch different code and need different checks, so one large change would only be harder to review. PR 4 can start as soon as step 0 is committed, on fixtures; it merges after PR 3.

| | Owns |
|---|---|
| PR 3 | `src/server/`, `src/coordinator/`, `src/worker/runner.mjs`, `scripts/worker/server/`, `src/shared/`, `src/renderer/api/`, the handoff tool's files |
| PR 4 | `src/renderer/Settings.tsx`, the Box page's unpair wording, new `src/renderer/settings/Servers*`, the `run` tone of `StatePill`, their tests |

**For PR 4, changes to the design's contract**
- The Add panel follows `adding` and the row's `addId` (table in `2026-12-25-fix-design-own-servers-joins-and-restart.md`, decision 3), not `joining`/`joined`/`joinFailed`. A killed setup is dropped after 30 minutes, not 15.
- After a repair the panel keeps "repairing" while the row is `updating`. If the row ends `not_isolated`: "X is connected again, but it isn't safe for tasks." It never says "repaired" then.
- `preparing`: "Copying a project to it. It takes tasks when that's done." A new server shows Ready at once.
- `too_old` is not sent. Its wording is not built.
- `whyNot: macos` needs one sentence from @product-designer.

**Approved by the user on 26 December, so part of PR 4:** "Remove server" on the Box page becomes "Unpair this box" (wording only), and the Add panel says: "The code and history of any project you hand off work in can be copied to it." Everything else in the design is Add, list, Remove, or text and states of those three.

## By hand, after both are built (lead)

One small **stock** Ubuntu server, joined over the box's public address, nothing installed beforehand:
1. Add server in Settings, run the command. What it says is missing is named; after installing that, it joins and the row appears without a reload.
2. The first task of a project runs on the box, the next one on the server. Two servers: load one, the other is chosen.
3. Update the box during a task: the task ends normally, the server follows by itself and is never shown as unsafe.
4. Reboot the server during a task: it reconnects by itself, one result. Once more by switching its power off (not tested in the pilot).
5. Remove it while a task runs: the task ends, the row goes, nothing of Manta is left. Then once with the server off: the shown command cleans it later.
6. On the pilot box: after the update, tasks without the pilot's title go to the server, with no step by hand.

After the release the lead creates the two-week check of the spec, section 1.

## Decided by the user, 26 December 2026

Both as recommended: 1. yes, with the sentence on the Add panel; 2. rename it. Both texts are PR 4's. The questions as they were put:

1. **Any project's code and full history can be copied to any server you add, without asking per project.** The pilot allowed this only for chosen tasks in two projects. Recommended: accept, as Manta picks the server, and add one sentence to the Add panel: "The code and history of any project you hand off work in can be copied to it." It takes effect on the pilot server **when the box is updated with PR 3**, so answer before that update, or remove that server first. Building and merging don't wait.
2. **Box page wording,** still open from the design: "Remove server" becomes "Unpair this box". Recommended: yes. It blocks nothing.

## Changed from earlier notes

| Earlier | Now | Why |
|---|---|---|
| Spec FR-12: the next server is tried | One attempt, then the box | A start on a server may take 2.5 minutes; two would hold a task for 5 |
| Spec FR-6: recent projects are prepared at joining | At their first task | Copies no code that isn't needed, and a one-place server isn't busy at once |
| My 25 Dec note: a timer for the nearest limit | The page reads every 30 s | No timer on the box |

## Unverified

- Real memory of a "4 GB" server: it gives one or two places, depending on what the system reports.
- Whether the agent's own shell on Debian finds Manta's npm: check it in line 9.
- Server and box losing power together.

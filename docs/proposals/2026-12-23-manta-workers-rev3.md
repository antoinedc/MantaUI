# Manta workers, rev. 3: Freestyle first (2026-12-23)

Author: @tech-lead. Builds on v3 rev. 2 (2026-12-14); where they differ, this wins. Trial numbers come from the task "Freestyle worker trial" (23 Dec, scripted model, still running when this was written).
**M** measured · **E** estimated · **A** assumed.

## 1. The page to read
**A handed-off task gets its own Freestyle machine. The box keeps the chats, the lead, the records and every login. Nothing changes on screen.**

1. **What is frozen:** the language between the server and a worker, and the two pieces of code that apply it (one per side). Later milestones reuse both unchanged.
2. **Why it adds capacity:** the box's limits are two busy threads, not the machine. A task on Freestyle runs its engine, git and commands elsewhere. The box only stores what comes back.
3. **Speed (M, trial):** first model message 3.8 s after the launch (p95 5.8 s), with the safer start chosen here. Stop takes 1.2 s. The server can restart and the task doesn't stop.
   **Room (M, trial):** 60 machines at once, every task ended right; a bare server spent 0.09–0.14 % of a core per task. Real tasks and the real server will cost more; M1 measures it.
4. **Safety:** a machine holds one credential, good for one task. Model sign-ins are added outside the machine; it has no GitHub login at all.
5. **Cost (E):** $0.26 per machine-hour. Yesterday's 219 task-hours would have cost about **$58**. So there is a daily limit, $30 by default.

**Proof of the frozen part (23 Dec, Freestyle):** 78 scenarios with 200 random fault patterns each; 23 planted defects, all caught; 2,000 simulated runs with crashes in the middle of disk writes. 7 scenarios need the real worker, terminals or commands and wait for M1 and M3. The app contract suite passes against today's server: 91 % of what the apps use, 588 lines of recordings instead of 82,000.

## 2. Order, with a stop/go after each step
| | What exists at the end | Go if | Stop if |
|---|---|---|---|
| **M1** | A real handed-off task runs on Freestyle, for this box, off by default, one file to switch | 10 real tasks end like local ones; secret search finds nothing; first message ≤ 6 s p50; switching off mid-task loses nothing | any secret on a machine; a lost or doubled result; the user sees a difference |
| **M2** | The normal route for the kinds that suit it | 3 days: failures not above local; box main threads lower at equal work; spend under the limit | failure rate above local; box load not lower |
| **M3** | Every conversation in the coordinator's store; the box itself is a worker on the same protocol | contract suite green unchanged; stalls per hour down on a copy of this box | any contract case differs |
| **M4** | No tmux; every install migrated, with rollback | rehearsal and rollback on a copy of this box, byte for byte | a transcript or a worktree differs |

**Estimate.** Wave 0 was 11 agent-days on paper and took one evening with 4 agents (M). At that rate: M1 = 2 waves and a review round; M2 = 2 waves, then 3 days of watching; M3 = 3 waves; M4 = 3 waves plus rehearsals. The rate comes from new, separate code. M3 and M4 change the 8,690-line job engine, so don't count on it there.

## 3. The seam that makes M1 small
Everything in the server reaches the engine through one HTTP client, by session id. For a task on a machine, that client is answered from the coordinator's store, in the engine's own format. The chat screen, stop, messages, questions, results and Fleet stay as they are and don't know. In M3 the box's own worker plugs into the same seam.

**The coordinator is its own process from M1 on** (lead's decision, 23 Dec). Unit C measured it on this box: storing one frame safely blocks a thread 13–18 ms (median), up to 1.4 s. In the server that would be felt in every chat. The server starts the process only when workers are on and talks to it over loopback; the outside endpoint is passed through unread. M3 makes the same process a service of its own.

What M1 does not do: files handed to the user, secrets, ChatGPT and Kimi models, routines, the Architect. Those tasks stay on the box.

## 4. What changed since 14 December
| Change | On a task machine | Later |
|---|---|---|
| Lost launches sent again (#2146) | **Unnecessary**: offer, accept and fixed ids cover it. It was 14 of the 27 failures of 22 Dec | goes away in M3 |
| A continued task stays the same task (#2152) | **Reused** as is | stays on the coordinator |
| A cut-off task resumes once (#2159, open) | **Reused**, triggered by `engine-lost` and `machine-lost`; the killed commands are read from the stored conversation | stays |
| Folder unloading (#2150) | **Unnecessary**: one folder per machine | moves to the local worker |
| A project's chat works on its own project (#2151) | **Reused and stronger**: the credential itself is tied to one task | stays |
| Write lock (being built) | **Unnecessary**: the machine is the wall | moves to the local worker's commands |
| Merges through Manta (#2153) | **Reused**: with no forge login there is no way around it | stays |
| Task file and load fixes (#2154, step 2) | **Reused** in M1 and M2 | replaced by the store in M3 |
| Cleanup of folders and undo copies (#2156, #2158) | **Unnecessary** for the folder: the machine is deleted. Record and window: reused | moves to the local worker |
| A task waits up to an hour for its commands (#323) | **Shared**: the rule becomes one pure function both sides call | one copy left in M3 |
| OpenCode 2.6.7 | **Easier**: machines start empty, so a new version needs no history migration. They can run it first; going back is the previous snapshot | then the box |

**For the lead:** the #323 brief should call the shared rule from `src/shared/jobEnd.mjs` (unit M1-B) instead of writing it inside the job engine.

## 5. Decisions
Bold = the user may want to reverse it in the morning.

| # | Decision | Why |
|---|---|---|
| 1 | **No GitHub login on a machine; commits travel through the box** (the plan said: added at the edge) | Freestyle can only match a whole path exactly, so an injected GitHub login would open every repository of the account to every task. Also keeps today's behaviour: work lands on a local branch, not on GitHub |
| 2 | **Daily limit of $30, then tasks run on the box again** | Nobody approved an open-ended bill; $30 is about 113 machine-hours |
| 3 | **A finished machine is paused for 24 h, then deleted** | A follow-up continues the same conversation; paused costs about $0.07 a day (E: 32 GB of disk) |
| 3b | **A machine with uncommitted files is kept paused 7 days and the result names them** | Work must never vanish silently, and committing for the agent could publish junk (the first real task had a file rewritten by the tests). About $0.50 per kept machine at the row above's rate |
| 3c | **The agent can read its machine's worker credential (accepted for M1)** | Agent and daemon are one user. Separating them needs a privileged daemon or shared file rights on the clone: not cheap. What the credential opens the agent already has through its tools: this one task's code, tools and transcript, only while the task runs, within quotas; it dies with the machine. What it adds: if copied out, someone elsewhere could act as that task until it ends, including publishing its branch. Look again before M2's default on |
| 4 | **M1 is Claude models only** | ChatGPT over WebSocket fails through the edge (M: 6 of 6 connections closed); over plain HTTP it passed against a stand-in only |
| 5 | **Secrets stay off machines; a task that needs one runs on the box** | "No login or master key on a worker" |
| 6 | **On its machine a task runs builds and tests directly** | The machine is already a Freestyle VM. A stand-in `fs-run.sh` in this box's own recipe keeps the user's rule true; Manta itself stays unaware |
| 7 | The engine starts after enrolment, not inside the snapshot | Clones shared one password and random state (M). Costs about 1 s (first message p50 3.8 against 2.8 s) |
| 8 | Same engine version as the box in M1 | One change at a time |
| 9 | The model login is limited to `POST /v1/messages` | It is the one path a turn needs |
| 10 | The server and worker cores are part of the frozen package | The order "store, send, act" is where crashes lose work; it should exist once. Writing it found four defects in the Wave 0 contract that no scenario had shown |
| 11 | Machines have their own limit (3 in M1), beside the box's ten slots | That is the added capacity |
| 12 | A launch that can't get a machine in 45 s (first 20 s; three of the first starts just missed it) runs on the box | The user never waits on Freestyle |
| 13 | `freestyle` SDK 0.2.26 as a server dependency, pinned | 3 small dependencies; hand-writing its command streaming is worse |

## 6. Migration, brought up to date (M4)
**What moves:** window and project records now in tmux; conversations, from the engine's history (15 GB on this box, 25,663 sessions on 22 Dec) into the store; the task file; run and request links.
**What stays in place:** devices, pairing, secrets, accounts and seats, routines, schedules, webhooks, tracker, artifacts, work items, knowledge. New since the plan: the work-item and artifact stores, the seat table, the undo copies.
**What changed for the better:** by M4 the coordinator's store has run for weeks with remote tasks, the box is already a worker (M3), and a store restored from a copy repairs itself.

1. **Before the switch, while everything runs:** copy history into the store in the background, newest first, with a time budget. The switch only copies the last minutes. Needed because of the size: the plan's one-go import would keep the apps offline.
2. **Pre-flight:** free space (store + copy), environment of the engine service, a mapping report. A failure keeps the old version.
3. **Switch:** pause everything, copy the rest, start, continue paused tasks.
4. **Check:** counts, every transcript compared with the engine's own record, every worktree's `git status`.
5. **Rollback for one release:** `manta migrate --rollback`, also automatic when the check fails. Old stores are untouched. Conversations made after the switch are exported to a readable file, because the old engine history can't take them in.

**Rehearsal on a copy:** a Freestyle machine with a copy of this box's state without its secrets (accounts, `.manta-secrets`, tokens replaced), the scripted model, the contract suite before and after, then the rollback. 15 GB needs a 64 GB disk, which is a paid-plan size.
**What the user notices:** the exceptions already accepted on 14 Dec: terminals end once, a short offline moment, running tasks show one extra round.

## 7. Open risks
1. **The bill.** Task-hours, not tasks, cost money, and waiting tasks are paid too (28 idle hours yesterday if #323 lands).
2. **Claude terms.** Anthropic doesn't let third-party software route requests through plan credentials for its users (read by the OpenCode review, 22 Dec). Already true of today's add-on; machines make it more visible.
3. **The box's public address** carries every worker link. Its speed for large bundles is unmeasured.
4. **A task machine can reach the internet**, as today's tasks can. It can spend the model plan while it lives, not take the login.
5. **Two copies of the settle rules** until M3, reduced to one shared decision plus two callers.
6. **Freestyle account limits**: 60 machines ran at once, so there is room, but the account is shared with ronda's production. M1-D reads the exact limit first.
7. **The frozen code had an independent review on 23 Dec (fix first); the fixes are in and need a confirming look.** What changed per unit: `v3-briefs/R1-fix-round.md`.
8. **Model time dominates**: 70% of the first real task (#424, GLM-5.4: 19 min 46 s, code passed review). Machines add capacity more than speed.

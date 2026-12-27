# Add your own servers; Manta picks one for each task — spec

Status: draft for @tech-lead (check §7), then @product-designer (§9) and @dev, checked by @reviewer. Tracker #486.
**The screen's controls (§3, marked ◆) are a proposal: the user has been asked and has not answered yet. Don't design or build them before that.**
Builds on: `docs/proposals/2026-12-23-manta-workers-rev3.md` (tasks on separate machines), and what is merged from it: the provider
interface (#2289), walled-off workspaces and the login proxy (#2281, #2292), a task going on after its machine is lost (#2275).
Settled word use: **box** = the computer Manta runs on (the app already says "Box"); **server** = a computer the user adds here.

## 1. Problem

**Story.** The user hands off several tasks from a project chat. All of them run on the box, next to the chats. The box runs at most
ten at once, later ones wait, and the chats get slower while they run. The user has another Linux server with room to spare, but Manta
can't use it. The only way off the box today is a paid Freestyle account and a settings file written by hand.

**Request** (the user, 23 Dec): the free version runs on your own servers; you add them by hand; Manta picks which one gets the work,
from usage and health.

**Who has it.** Anyone whose box is too small for the work they hand off and who has, or can rent, another server. We have no numbers on
how many users that is, and the product sends no telemetry.

**How we'll know it worked**, on the user's own box, two weeks after the first server is added:
- **Outcome:** at least 80 % of suitable tasks (§6, FR-10) that start while a server has room run on a server. Baseline: 0 %.
- **Must not get worse:** the share of tasks that fail for a reason other than their own work is not above the box's in the same two
  weeks; no lost or doubled result; no login readable from a task.
- Source: the job records and the one placement line per launch (FR-15). At release the lead creates the scheduled check with these
  thresholds. A miss on the second point means: stop using servers until it is explained.

## 2. Appetite

Four small PRs on code that is mostly merged: (1) joining and leaving, (2) running tasks on several servers, (3) the choice, (4) the
screen. It rules out:
- servers that hold chats, projects or records: those stay on the box;
- Windows and macOS servers, and anything that rents a server for the user;
- a scheduler with priorities, reservations or moving a running task to balance load;
- usage history and charts.

## 3. Scope

**In**
- ◆ **Servers** in Settings, in the desktop and web app: a list, **Add server**, **Remove**. Nothing else to set.
- Adding by running one command on the server. No address to type; Manta never asks for an SSH key or password.
- Several servers, no limit on the number, no paid gate.
- Manta picks the server for each new handed-off task by itself, and falls back to the box.
- Servers follow the box's updates by themselves.

**Out**
| No-go | Why |
|---|---|
| Picking a server for a task, per-server limits, pause, renaming | Not requested, and it works against "Manta picks". Each needs the user's yes |
| ChatGPT, Kimi and other models on servers | The login proxy only passes Claude calls today. Those tasks run on the box |
| Routines, the Architect, chats | Same limits as task machines today |
| arm64 servers | The preparation script and its proof are x64 only. Refused with a sentence; first follow-up |
| The list on iPhone | Tasks look the same there; adding a server needs a terminal anyway |
| A notification when a server goes down | The list shows it, and the chat is told if a task had to move |

**Accepted limits**
| Case | What happens | Why that's fine |
|---|---|---|
| A task needs Docker, or a database on the user's private network | It can't reach them on a server: the walls block both. The lead can start it again on the box (FR-13) | Opening them would give a task root on the user's server, or their network |
| The server is behind a home router with no tailnet | It can't be added; the row says so | See option B in §4; same command later |
| Someone with root on the server | Can read the Claude access token while a task runs. The add screen says so | Unavoidable on a machine somebody else administers. The long-lived refresh token never leaves the box |
| A server's processor is fully used by the user's own programs | It ranks last but may still get a task if it is the only one with room | The workspaces already yield to the user's programs |
| Tasks already waiting or running when a server is added | Running ones stay; waiting ones can go to the server | Moving running work risks it for little |

## 4. Options

**How Manta talks to a server** (invisible to the user: the command is the same)
| | A. Manta calls the server over SSH, with a key that can run one program only (**chosen**) | B. The server calls Manta, nothing opened on it |
|---|---|---|
| For | The merged server program is written for exactly this | Works behind a home router |
| Against | The box must reach the server's SSH port | A second always-on link to write, secure and update |

A for the first version. If home servers turn out to matter, B replaces it without changing the screen.
The common alternative, where the user creates a key and fills in address, port and user
([Coolify](https://coolify.io/docs/core/infrastructure/servers/add-server), read 24 Dec), was rejected: more steps, and it hands over a
key with full root access. One command on the server is also how
[Capy](https://docs.capy.ai/dock.md) (read 24 Dec) starts pairing.

**How Manta picks**
1. *Most free room on its tightest resource* (**chosen**): keeps each server away from its limit, and is explainable in a sentence.
2. Fill one server before the next: what schedulers built for density do
   ([Nomad](https://developer.hashicorp.com/nomad/docs/concepts/scheduling/how-scheduling-works), read 24 Dec). It saves servers you
   could switch off; here they are already paid for.
3. In turn: ignores load, which is the request.

## 5. User stories

**US-1 (P1) Add a server.**
Given a Linux x64 server with systemd and root access, and a box it can reach / When the user opens Add server, copies the command and
runs it on the server / Then the server appears in the open list without a reload, first as "Preparing", then "Ready", with its host
name, tasks running, processor, memory and free disk.
And the user never typed an address or gave a key; and the user's own programs, users and SSH settings on that server are unchanged,
apart from Manta's one added key.
- Used or older than 15 minutes: the command stops with "This command has expired. Copy a new one from Manta." Nothing is installed.
- No root, no systemd, not x64, under 2.5 GB of memory or under 10 GB free: it stops **before changing anything** and names what is missing.
- Run on the box itself: "This is your Manta box. It already runs tasks."
- Already used by another box: refused; the other box keeps it.
- Run again on a server of this box: it repairs the connection and keeps one row.
- Manta can't reach the server back: the row says "Manta can't reach this server at <address>:<port>" and what to open. It gets no task.
- The box has no address a server can reach: Add server is disabled, with that reason.

**US-2 (P1) Work goes to the best server.**
Given three ready servers and a suitable task / When it is handed off / Then it runs on the server FR-11 ranks first, and its chat, Stop,
questions, files, result and branch behave as for a task on the box.
And it does not take one of the box's ten places; and two tasks started together don't both take a server's last place.

**US-3 (P1) Nothing suits, so the box does it.**
Given every server is full, unreachable or low on disk, or the task isn't suitable / When it is handed off / Then it starts on the box, or
waits in line as today.
And the user sees no error, and the start is not delayed past the 45 s that already applies to machines.

**US-4 (P1) A server dies during a task.**
Given a task running on server A / When A can't be reached for 10 minutes / Then the task goes on once elsewhere from its last delivered
commit, and the chat is told that A was lost and that work not yet delivered may still be on it.
And if A returns, nothing it says about that task is accepted, so there is one result.
- A returns within 10 minutes, a restart included: the same task goes on there.
- The box itself was offline or restarting: that time doesn't count.

**US-5 (P1) Remove a server.** ◆
Given server A with two running tasks / When the user chooses Remove and confirms / Then A takes no new task, the row says "Removing,
finishing 2 tasks", and when they end Manta deletes its workspaces, users, services, key and programs from A, and the row goes.
- A holds work saved nowhere else: the confirmation names those tasks and says it will be lost.
- A can't be reached: the row goes, A's access is revoked at once, its tasks go on as in US-4, and the user is shown the command that
  cleans A by hand.
- Cleaning fails: the row stays with the reason, and Remove can be pressed again.

**US-6 (P2) See why a server gets no work.**
Given a server that is not used / When the user opens the list / Then its row gives one reason in plain words: full, low on memory, low on
disk, can't be reached since <time>, updating, update failed, last tasks couldn't start, removing.
And with no servers, the page says what adding one does.

**US-7 (P2) Updates.**
Given the box was updated / When it is back / Then each server is updated by itself; running tasks finish on the version they started with.
And a failed update keeps the old version working, shows the reason and is tried again. A server too old for the box gets no new task.

## 6. Requirements

**Joining and safety**
- FR-1 The command holds a code that works once and for 15 minutes. It installs only a release whose checksum the box gave.
- FR-2 The server reports its own SSH host key and addresses over that verified connection; Manta accepts only that host key afterwards.
- FR-3 Manta's key can run only the workspace program: no shell, no forwarding, no file copy.
- FR-4 A server gets no GitHub login, no Manta secret and no refresh token. The Claude access token is kept in memory only, outside the
  tasks' reach. No code, key or token appears in a log, an error or an app message.
- FR-5 #674 (a task can take another workspace's local address) and #672 (a machine can claim one of the box's command ids) are merged
  before the first task runs on a server. #671 (more time never reaches the machine) is merged before release.

**Preparing projects**
- FR-6 When a server is added, Manta prepares the projects that had a handed-off task in the last 7 days, and any other project at its first
  suitable task. That task doesn't wait: it runs elsewhere.
- FR-7 No hand-written setup is needed. Manta runs the install that belongs to the project's npm, pnpm, yarn or bun lock file. With no
  such file, or if the install fails, the project is prepared without it and the agent installs what it needs.
- FR-8 A prepared project unused for 14 days is deleted from the server.

**Choosing**
- FR-9 Order: own servers, then Freestyle machines where they are on, then the box. Own servers work with Freestyle off and never count
  toward its daily limit.
- FR-10 A task is suitable by today's rules for machines (own worktree, Claude model, not a routine or the Architect, no file named that
  only the box has, its starting commit known), but for every project and every other specialist, without a list.
- FR-11 A server can take a task when it answered within 5 s at this launch, has room by today's rule (places from its memory, one per 3 GB after 1 GB, from 1 to 10; at least 1 GB
  of memory available, at least 10 GB of disk free), has the project prepared, has a supported version, and is not being removed or
  resting (FR-12). Among those, the highest score wins:
  `score = min( (places − running − 1) ÷ places, (available memory − 1.5 GB) ÷ total memory, max(0, 1 − 1-minute load ÷ cores) )`
  `running` includes tasks being placed. Equal scores: fewer running tasks, then the server added first.

  | Server | Places, running | Memory: available of total | Load, cores | Score |
  |---|---|---|---|---|
  | A | 5, 2 | 10 of 16 GB | 2, 8 | min(0.40, 0.53, 0.75) = **0.40, chosen** |
  | B | 2, 0 | 4 of 8 GB | 0.1, 2 | min(0.50, 0.31, 0.95) = 0.31 |
  | C | 5, 0 | 14 of 16 GB | 8, 8 | min(0.80, 0.78, 0) = 0 |

- FR-12 If the chosen server refuses or fails to start the task, the next one is tried within the same 45 s, then the box. Two failed
  starts in a row rest a server for 15 minutes; then one task tries it again.
- FR-13 The lead can hand off a task that must stay on the box. This is for the lead's own judgement, or when the user says so in chat; it
  is not a control.
- FR-14 A follow-up returns to the server that still has the task's workspace. If that server can't take it, it goes on elsewhere as machine
  tasks already do.
- FR-15 Each launch logs one line: where it went, every candidate's score, and why the others were passed over.

**Watching**
- FR-16 Each server is read once a minute. Three missed readings in a row show as "can't be reached".
- FR-17 Existing boxes get all of this through the normal update, with no server added and nothing changed until the user adds one.

The numbers 10 minutes, 15 minutes, two failures, 7 and 14 days are judgement calls, not measurements.

## 7. Technical approach (for @tech-lead to check)

**There already** (read in the code): the walls, users and memory-based room per server; the login proxy; an installer for the services;
workers that dial out to the box; a provider contract with a test suite; resuming a lost task once; offering waiting tasks to a machine.

**Missing, found while reading:**
1. The server's program has verbs to make, start, rest and remove a workspace, but **none to bring a release or a prepared project**
   onto the server, or to uninstall. The restricted key needs a safe way for each.
2. **Asking for room waits behind any other verb** for up to 15 minutes, because all share one lock. FR-11 needs an answer in 5 s, so
   reading must not take that lock. It must also return total and available memory, load, cores and free disk.
3. Machines assume **one provider**. Records need to say which server they are on, and "can't be reached" must never be read as "gone".
4. A silent machine's task ends only after its remaining time plus 30 minutes. US-4 needs 10 minutes and the old access revoked first.
5. Machines are switched on by a hand-written file that lists projects and agents. Own servers must not depend on it.

**Contract between box and app** (names may change in the tech check, then they are fixed):
- `servers:list` → `{ canAdd, whyNot?, servers: [{ id, name, state, reason?, since?, running, places, cpuPct, memUsedPct, diskFreeGb, unsaved: [taskTitle] }] }`,
  `state`: `preparing | ready | full | unused | unreachable | updating | removing`; numbers are `null` when unknown, never 0.
- `servers:addCommand` → `{ command, expiresAt }` · `servers:remove { id }` → `{ ok, cleanupCommand? }` · event `servers:changed`.
- Errors: `{ ok: false, code, message }` with `code`: `no_address | not_found | clean_failed | failed`. People read these: a safe sentence, with the cause
  logged on the box (class 1).
- The join route is read by the command on the server. Its errors are the sentences of US-1, with no internals: class 1 as well.

## 8. Libraries considered

Numbers fetched 24 Dec 2026 (npm registry and downloads API, deps.dev, GitHub).
| Need | Chosen | Considered | Why rejected |
|---|---|---|---|
| Calling the server | The system's OpenSSH client, already how the server program is meant to be called | `ssh2` 2.0.0 (18 Dec 2026), 24.4 M downloads/week, 5,838 stars, pushed 18 Dec, MIT, 2 dependencies + 2 optional | A major version six days old; host-key checks and connection reuse would be ours to write. Fallback if the box can't be assumed to have `ssh` |
| | | `node-ssh` 14.0.0 (16 Nov 2026), 0.52 M/week, 1,007 stars, pushed 16 Nov, MIT, 4 dependencies | A wrapper that still pins `ssh2` 1.x |
| Isolation, limits, restart | systemd, merged and proven on throwaway machines | none | Already there |
| Load and memory | `/proc`, already read for memory | none | Three numbers |
| Choosing | Own pure function | Nomad (a scheduler service) | One formula over a handful of servers; a second control plane is not worth it |
| Dialogs, copy button | The app's existing components | none | Guides `dialog`, `copy-button`, `accessibility` apply |

## 9. Design

@product-designer, after the user's answer, all in Settings, reusing the existing rows and confirm dialog:
1. The Servers list: empty, one, several; every state of US-6; unknown numbers.
2. Add server: command, copy confirmation, expiry, waiting, joined, can't reach back; the sentence about root access to the login.
3. Remove: plain, with running tasks, with unsaved work, unreachable with the clean-up command, failed.

Settings' Box page already has "Remove server" for unpairing the box. The two must not be confusable: propose wording.

## 10. Risks

1. **Tasks do worse on a server than on the box** because something is missing there. Settle first: 10 real tasks from two projects on one
   server before the choice is built; compare endings with the box.
2. **Servers without a reachable SSH port** may be common among home users. Unknown. If the first users hit it, do option B next.
3. **Claude's terms.** The proposal already notes that Anthropic doesn't let third-party software route requests through plan logins for its
   users. Using a login on more computers makes that more visible. For the user and @gtm-strategist before this is advertised.

## 11. Open questions

| # | Question | Blocks | Recommendation |
|---|---|---|---|
| 1 | Which controls: add, list, remove? (asked, sq_9c95b5dc4acfc6b0) | Design and the screen PR | Those three |
| 2 | Is SSH from the box right for the first version? (@tech-lead) | PR 1 | Yes, §4 |
| 3 | Did milestone M1 pass its go/stop test? The code is merged (#2202) and used, but I found no recorded verdict | First real task on a server | Record it before PR 2 |
| 4 | What is the positioning decision? The 23 Dec research is closed, but I found no decision on record | Only the public wording | Build without any paid gate |

`[NEEDS CLARIFICATION: "free version" implies a paid one, while the pricing page promises there will never be a paid tier. This spec assumes own servers are free and unlimited either way.]`

## 12. Hand-off

- **Goal:** a user adds a Linux server with one command, and Manta runs suitable handed-off tasks on the server with the most room.
- **Must keep:** chats, records and full logins stay on the box; with no server added, nothing changes; Freestyle behaves as today.
- **Acceptance:** US-1 to US-7 with each listed failure; the FR-11 table as unit tests, plus ties, all full, one slow answer and two launches
  at once; the provider's contract suite; the walls' proof on a throwaway machine; a search of task, logs and server disk for a planted token.
- **Settled, don't reopen:** the no-gos and accepted limits in §3.
- **How to check:** builds, full tests and the machine proofs run on remote VMs, not on the box. The last check is two real servers of different
  sizes: load one, see the other chosen; cut one off mid-task, see one result; remove one, see nothing of Manta left on it.
- **Order:** #674 and #672 → tech check → PR 1 → 10 real tasks (risk 1) → PR 2 and 3 → screen → release.

# A task on a machine acts exactly as it would on the box

Status: ready to build. Read at `8dc5cae2`. "Machine" = a rented sandbox or the user's own server. "Box" = where Manta's server runs.

## 1. Decided by the user, 28 December 2026

- **The machine is a dumb executor.** It gets the task and what its instructions need, and runs them. If memory runs out, the command fails, as it would anywhere.
- **Same secrets.** A task on a machine gets the secrets it could get on the box, never more than its own project's plus the shared ones. The values are on the
  machine while the task runs. He was told that a malicious package could leak them and that this changes behaviour for every Manta user.
  **This reverses decision 5 of `docs/proposals/2026-12-23-manta-workers-rev3.md`** ("secrets stay off machines"). The end of its decision 6 (a stand-in script) goes too.

Out: growing machines, a "run elsewhere" feature, relays, memory advice, moving a task because of what its text says, any new control or setting.
The starting size of a machine doesn't change. Manta adds no machines; a user's script that rents its own will now succeed, and costs what it costs.

## 2. What a handed-off task may really do on the box

The rules are built in one place and sent unchanged to the machine (`machineRules`, `src/coordinator/runs/remoteJobs.mjs:37`), so the rights already match. The gaps are in what stands behind them.

| Right | On the box today | Source |
|---|---|---|
| Shell, files, web, skills, todo | yes | `WORKTREE_AGENT_GRANTS`, `delegate.mjs` |
| Progress, research, library, questions, publish and fetch, tracker | yes | `SPECIALIST_TASK_TOOLS`, `GIT_PUBLISH_TOOLS`, `SPECIALIST_TRACKER_TOOLS` |
| Start tasks, routines, schedules, resource snapshot, box controls | **no** (everything not listed is denied) | `buildPermissionRuleset` |
| `secret_list`, `secret_provide` | yes for a handed-off task with a shell (decided 28 December 2026); without a shell, no | `SECRET_TOOLS`, `delegate.mjs` |
| Shared secrets by path, `$(cat ~/.manta-secrets/<name>)` | yes, once the file exists | `secretsBashRules`, `autonomy.mjs` |
| Project secrets by path | only a copy of its own project's that `secret_provide` wrote under the task's session folder | `secretAccess.mjs` |

So background tasks and routines are not gaps. The resource snapshot is refused on a machine even to a task that was granted it; that one is a gap. The target is the table above.

**Where the box gives more than the agreed limit. Not copied:**
1. The rules match command text and are not a wall (the code says so). A task runs as the box's own user, so a script can read every project's secret files and any login in the home folder.
2. Fixed for handed-off tasks, on the box too: they get no older entry because of the workspace they run in, `manta-agents` included (it serves every project, so such an entry can belong to another one). Only shared entries, their conversation's own and those certainly their project's. Tasks started with explicit tool grants, and conversations that aren't handed-off tasks, keep the old rules.

## 3. Gap list

| # | Gap | Closes by | Step |
|---|---|---|---|
| 1 | The brief gives memory advice, and says "Run tests directly here, not through fs-run" (`MACHINE_WHERE`, `delegate.mjs:548`) | removed; the second once commands and secrets are there | 1, 3 |
| 2 | `question_withdraw` is allowed but its route is refused | route allowed | 1 |
| 3 | The check before a shell command is refused, so some commands the box allows are "Not run" | route allowed | 1 |
| 4 | `tracker_file` silently loses `serious` | argument allowed | 1 |
| 5 | `resource_snapshot` is refused | the worker answers it itself with the same module, `resourceSnapshot.mjs`, so the figures are the machine's own | 1 |
| 6 | Skills: `~/.claude/skills` not sent; and, found live on 29 December, a home with more than 500 skill files loses the rest | section 5, "Skills" | 2, 6 |
| 7 | The user's own commands are missing | section 5 | 2 |
| 8 | Paths written with the box's home or project folder don't exist | section 5 | 2 |
| 9 | Docker and passwordless `sudo`, when the box's user has them | section 5, rented sandboxes only | 2 |
| 10 | Secrets | section 6 | 3 |
| 11 | Brief read for box-only paths, or files attached: the task is kept on the box | section 4 | 4 |

**Already the same:** the rules, global instructions, agent definition and brief, project files at the task's commit, Node version, delivery of commits.
Shared-knowledge search and read are being added by another change (section 9).

**Can't be the same:**

| What | Why | What the user can do |
|---|---|---|
| Other files in the home folder, other projects | Copying a home folder would carry credentials silently | Put it in the repository, or keep that task on the box (the lead's existing choice) |
| Logins of command-line tools, SSH keys, variables of the box's own service | Credentials that were never given to Manta; outside the agreed limit | Save it as a Manta secret |
| Programs for another system or processor; tools installed in other ways than section 5 lists | They can't run, or can't be told from private data | Install in the project's machine setup (exists: `setup`, `system`) |
| Things that run on the box: its databases, dev servers, local network | Another computer | Start it in the project's machine setup |
| Docker and `sudo` on the user's own server | They would open every other task on it | Install in the setup |
| Memory and processor | Decided: size unchanged | - |

In each case the command fails with its ordinary error.

## 4. What treats a machine task differently today

| Today | Verdict |
|---|---|
| `MACHINE_WHERE`: "A command that ends with Killed or exit code 137… run fewer things at once" | **Goes** at once (step 1) |
| `MACHINE_WHERE`: "Run tests directly here, not through fs-run: this machine has no key for it" | **Goes** with step 3: until then the script really can't work |
| "If a commit holds a secret… don't publish" (machine text only) | **Goes** (step 1): the same words on both sides |
| "Current folder", `git_fetch` for other branches, "only its commits are sent back", "don't amend or rebase" | **Stay**: facts of delivery; without them work is lost. (The amend rule: @dev confirms that delivery needs it, else it goes) |
| `ON_MACHINE` (a later round in a fresh checkout) | **Stays**: a fact, with a twin for the box |
| "Packages did not install" notes (`runner.mjs:69`, `ownPlugin.mjs:28`) | The **fact stays**; the advice after it **goes** (step 1) |
| Refusals that say "a task that needs one runs on the box" and "use `free -h`" (`tools.mjs`, `REFUSALS`) | **Go**; the first with step 3, the second with step 1; one plain refusal is left |
| `boxOnlyPath` and its reading of sentences (`placement.mjs`) | **Goes**, about 130 lines. It decides from the text of the work (step 4) |
| `boxFiles`: attached files keep a task on the box | **Goes** once attached files are sent (section 5) |
| No worktree, not a Claude model, routine, the Architect, a round of a task that ran on the box, limits and room, `onBox` | **Stay**: what a machine can host, or the lead's choice; not a reading of the instructions |
| The extra denial of subagents (`machineRules`) | **Stays**: these tasks are denied them on the box too |
| Decision 6's stand-in script | Not in the product. Lives in one installation's settings; removed there, later |

**Consequence of removing `boxOnlyPath`:** a brief that names a file only the box has now goes to a machine and gets "no such file". The lead's existing `onBox` choice covers it. How often this happens was not measured.

## 5. Commands, paths, files

**Which commands.** The entries of the two standard personal command folders, `~/.local/bin` and `~/bin`. No list to keep, no setting.

| Entry | How it gets there |
|---|---|
| A script (starts with `#!`), 1 MiB at most; a link is followed inside the home folder | In the task's file pack: read fresh at every launch |
| A command installed by npm (its link leads to `…/node_modules/<package>`) | Same name and version installed from the public registry **when the project's image is built** |
| One executable file, same system and processor as the machine, 200 MiB at most, 500 MiB in all | Copied into the image |
| Anything else | Not sent |

Programs go in the image because sending them with every task would load the box's connection. Names, versions and hashes join the image's key, so a change rebuilds it. A failed install leaves
that command out; it never fails the image.

- **Interpreters:** Node is the box's version; shell, Python and the usual tools come with the base image. A missing one fails as usual.
- **Files a script reads:** another carried script, a skill, a project file or a secret is there. Anything else is not, on purpose.
- **PATH** gains `~/bin`, before the system folders, on both kinds of machine.

**Credentials beside commands.** Only the entries themselves are read: no subfolders, no hidden files, nothing without `#!` or an executable header. Each script passes the existing secret scanner; each
program is searched for the values of Manta's stored secrets. A hit is left out, never cleaned. Scanner unavailable: no launch on a machine, as today.
**Not silent:** the result's existing note names what was left out and why, for example "Not sent to the machine: `deploy.sh` (it looks like it holds a secret)". The same for instruction files, which today only reach the log.

**Same paths.** When the machine starts, the box's home path leads to the worker's home (a link on a sandbox, a second bind of the same folder on an own server), and the project's path leads to its checkout.
A path that already exists is never replaced: with a box that runs as `root`, `~/…` works and literal `/root/…` does not. Rules that name a home path are sent in both spellings, so no rule can be avoided by using the other one.

**Attached files** are sent by hash to the path the brief names: exactly those in the job's record. An @mention lists its files; a handoff or a follow-up lists a file only when the user attached it in the conversation handing off (its own messages) and the new text names its exact path, never a path that is merely written there.

**As built (step 2).**
- An own server still gets one file when a project is prepared. With commands to install, that file is a tar of the project bundle, the install script and the programs. A server says in `list` that it knows `commands`; one that doesn't is sent the bundle alone.
- Attached files are sent only from the uploads folder; another listed file is named in the note.
- A package marked `private` is not installed from the registry: what has its name there is someone else's.
- On an own server the box's home is bound only when it is directly under `/home`.
- A task on a machine may also open its own checkout through the project's path: the rules sent to the machine allow that path.
- The task's shell finds a personal script before a system tool of the same name, as on the box. The worker's own calls (git, tar) don't.

**Skills** (29 December 2026; replaces sending them in the file pack). Reasons and figures: `reviews/2026-12-29-fix-design-machine-skills.md`.
- The three folders (`~/.config/opencode/skills`, `~/.agents/skills`, `~/.claude/skills`) are kept on the box as one git snapshot. The project's image, or its copy on an own server, holds the snapshot of the day it was made. At each launch the machine says which one it has and gets the difference in one request: new, changed and deleted files, before the first turn.
- A changed skill doesn't rebuild an image. A machine whose copy the box doesn't know gets the whole snapshot.
- Links are followed. One that leaves the three folders is followed only when it is an entry of a skills folder and leads to a folder with a `SKILL.md`. Hidden files and `node_modules` stay out. 100 MiB a file, 500 MiB in all. The executable bit is kept.
- Each file passes the secret scanner once per content; a hit is left out and named. When a content already sent becomes suspect, the snapshot starts a new history, and that rebuilds the images.
- Known limit: a deleted skill file stays in the snapshot's history until that history starts again (saving its value as a secret does that).
- Known limit: a secret with a very common value, such as `password`, counts as public text.
- The agent's own skills, definition and brief, the global instructions, scripts and attached files stay in the file pack.

**Corrections after the first live task** (29 December 2026; they replace what this section says above).
- An executable text file without `#!` is a script too. Without the executable bit it is still not sent.
- `~/.local/bin` and `~/bin` stay at the front of a machine's PATH only when the box's PATH has them, else they go to the very end; no longer always first.
- A stored value that also occurs in the OpenCode program is public text (a region's name) and blocks no file on its way to a machine.
- The "Not sent" line names attached files, skills and scripts; entries that are no script or program are only counted.

**Docker and `sudo`.** A sandbox holds one task and is deleted. If the box's user has the docker group or passwordless `sudo`, the worker's user gets the same when the image is built. Never on an own server.

| Option | Verdict |
|---|---|
| **Standard command folders, scripts per task, programs in the image** | **Chosen**: works on any setup, nothing to declare |
| A list in the project's machine setup | No: a step for the user, and forgotten at the next script |
| Copy the home folder | No: carries credentials, gigabytes |
| Read instructions and send what they mention | No: guessing from text, and it would pick up credential files |
| Run the command on the box for the machine | No: a relay, and opens the box to the machine |

## 6. Secrets

**Who gets what.** The same on the box and on a machine: a handed-off task with a shell (not the Architect, not read-only, not one started with explicit tool grants; its record says `secretTools`) has `secret_list` and `secret_provide`, and they cover shared entries, its conversation's own and those certainly its project's (`secretAccess.mjs`; no certain project: shared only). On the box a project secret is written to `sessions/<the task's session>/.project/<name>`, the folder its command rules already open, so it can't open another project's; no rule was loosened. The copy is removed when the secret is changed or deleted, and when the task no longer runs (swept at server start and hourly). A task without these tools keeps #997's way instead (its project's files under `projects/` opened by name in its rules); a task with them is opened none of those.

For a machine the server decides from the job record and the coordinator's record of which machine holds the run. Nothing the machine sends names a session or a project.
1. Run live, held by this machine now, and the record's session and project match. Otherwise refused; asking for another run's costs the machine its credential, as today (`standing`, `gateway.mjs`).
2. The task has a shell under its rules. Otherwise none.
3. At the start of each round: the **shared** secrets whose file exists on the box now, since only those can be read there.
4. Through `secret_list` and `secret_provide`, only if the task's rules allow them: what `secretAccess` gives this session, **cut to** shared entries and entries certain to be the run's own project's. This leaves out case 2 of section 2.

**The path of a value.** Two calls, so that no value is in a message that is stored:
- `GET /worker/v1/runs/:job/:attempt/secrets` with the machine's credential → `{ secrets: [{ path, value }] }`, `no-store`. The coordinator asks the server at that moment, over loopback, and keeps nothing.
- `secret_provide` travels as an ordinary tool call and returns the path only. The worker then fetches that one with `…/secrets?key=<name>` and answers the tool once the file is there.
- Refused unless the link is encrypted. Log lines hold a count, never a name or value. Off-box calls write no file on the box.

**On the machine.** `~/.manta-secrets/<name>`, mode 0600, the same paths as on the box, in a folder kept in memory only (the worker's service has the system make one under `/run` and binds it there, so it outlives a worker restart). The files come after the project's setup and before the first turn.

| Moment | What happens |
|---|---|
| Image build | No secrets, no route to them |
| Round ends, fails or is stopped | The files are deleted **before** the result is sent and the machine is paused |
| A follow-up on the same machine | Fetched again, judged again |
| Worker or server restart mid-task | The files stay; the task goes on |
| Connection lost at the start | The worker tries for 2 minutes, then the round fails ("could not start: …"), with no fallback to the box; a follow-up can be sent. Never a silent start without them |
| The machine reaches its own time limit mid-task | The worker's own time limit ends the round first and deletes the files, and Manta's pause stops the worker's service and empties the folder (the folder stays: the engine left running holds it). The provider's own time cap (the task's limit plus 15 minutes) can still pause a machine whose worker did neither: the files then stay in its saved memory until it is deleted (7 days at most, as today) |
| Own server | The folder belongs to that workspace alone and is emptied at the end of the round and when its service stops, though the server stays |
| A secret is changed or deleted during a task | The machine keeps the old value until the round ends or `secret_provide` is called. On the box it changes at once |

**Threat model**

| Threat | Answer |
|---|---|
| A malicious package or script reads a secret while the task runs and sends it out | **Not prevented, accepted by the user.** It could do the same on the box, and reach more there. Limit: this project's and the shared ones |
| A task asks for another project's or run's secrets | Refused by the server from its own records |
| A stolen machine credential | Works while that run is held; it could then fetch that task's secrets. It dies with the run |
| Values in images, logs, stored messages | Never in the image, the run's parameters, a tool call or the engine log. A command that prints a value shows it, as on the box |
| Another task on the same own server | Separate user, private folder; tested |
| The machine's provider | Can read its machines' memory. New with this change |

## 7. Updates and other setups

- No manual step. Manta's release is part of the image key, so images are rebuilt; own servers update as today.
- **Older workers** (a paused machine, a server not yet updated) refuse unknown file paths. A worker says at connection which of `commands`, `paths`, `secrets` it knows; it is sent only those. A round on an older one runs as before.
- The brief's old text is stored in running jobs and replaced by exact match (`delegate.mjs:9056`). The old wording must still be recognised for them.
- A box on another system: scripts are sent, programs are not copied, npm ones are installed.
- No provider set up: nothing changes. A new provider needs nothing in its interface except to apply the image files and the start step.

## 8. Libraries considered

Read 28 December 2026 from npm and GitHub.

| Need | Chosen | Considered | Why |
|---|---|---|---|
| Send scripts | The existing file pack (hash, scan, limits) | `tar` 8.2.3 (28 Dec 2026, BlueOak-1.0.0, 118.8 M downloads a week) | Files are already sent one by one by hash; a second format adds nothing |
| Send skills | `git` bundles, already on both sides and already used for the project's commits. Its manual: bundles can be "both incremental and full backups" (git-scm.com, version of 21 Dec 2026, read 29 Dec 2026) | `tar`; `rsync`; fetching by hash, our own | `tar` has no difference: the whole set at each launch. `rsync` needs a login to the machine or a service on the box. Our own would be git written again. Judged from their design; only git was tried |
| Bring personal commands | Read two folders | `chezmoi` (22,709 stars, last push 27 Dec 2026, MIT) | It wants the user to manage a repository of their files: a new step |
| Install npm commands | npm, already on the machine | - | - |
| Keep values off the disk | systemd and `tmpfs`, already there | `sops` (24,169 stars, last push 28 Dec 2026, MPL-2.0) | Encrypts files at rest; the task needs the plain value, so the key would sit beside it |
| Read memory, processor, disk | The parsers of `resourceSnapshot.mjs` and three kernel files | `systeminformation` 6.6.1 (28 Dec 2026, MIT, 30.0 M a week) | Reads the whole computer; the need is one workspace and the kernel's kill counter |
| Find secrets in files | The existing `secretScan.mjs` | - | Already the gate for everything that leaves the box |

Hand-written: the choice of entries, the secrets route and the health reading. They are Manta's own rules on existing parts. No new dependency.

## 9. Work in progress elsewhere

- **"Shared knowledge search and read work in sandbox tasks"** owns `src/shared/researchTools.mjs`, `src/server/knowledge/`, the knowledge tools and their call in `src/server/index.mjs`. Its brief expects no change in `src/coordinator/`. This change owns `src/coordinator/workers/tools.mjs`. Both touch `index.mjs`, in different routes: whoever merges second updates first.
- **"Where sandbox time goes"** owns the Servers page and a reader of task records. No shared file.

## 10. Steps

One branch, four commits, in this order: each is useful alone, and the files overlap too much for two builders.
1. **Same words, same tools.** `delegate.mjs` (text), `runner.mjs`, `ownPlugin.mjs` (notes), `tools.mjs`, `loopback.mjs` (snapshot).
2. **Commands, paths, files.** `packs.mjs`, `pack.mjs`, `images.mjs`, `freestyle.mjs`, `provision.sh`, `manta-worker.service`, `scripts/worker/server/{workspace.mjs,units/walls.conf}`, `remoteJobs.mjs`.
3. **Secrets.** `secretAccess.mjs`, the secret routes in `index.mjs`, `gateway.mjs`, `tools.mjs`, `loopback.mjs`, `src/worker/index.mjs`; the last sentence of `MACHINE_WHERE`.
4. **Placement stops reading the brief.** `placement.mjs`, `remoteJobs.mjs`. Last, because it relies on 2 and 3.

**As built (step 4).**
- Gone: `boxOnlyPath` with its reading of sentences, and the "attached files" reason (`boxFiles`). With them the record's `plainBrief`, which only placement read.
- Kept, each a fact and not a reading of the text: `onBox`, no worktree, not a Claude model, routine, the Architect, a later round of a task that ran on the box; workers off, project or agent not listed, the account or server takes no task, nothing prepared, the limits, the base commit missing.
- **This step must not reach main before step 3.** Until then a task on a machine lacks the project's secrets, and a brief that needs one no longer keeps it on the box.
- A worker that doesn't know `paths` (a server not yet updated) is not sent attached files; the result's "Not sent to the machine" line names them.
- Attached files count towards the pack's 16 MiB. One that doesn't fit is named as not sent; the task still goes to the machine.

5. **Machine facts for the lead** (section 12). A branch and brief of its own; steps 1 to 4 don't wait for it, nor it for them.

6. **Skills and the corrections** (section 5). A branch of its own, after the fix of the secret tools and of the sending order. Brief and checks: `reviews/2026-12-29-fix-design-machine-skills.md`.

For steps 1 to 4: an independent security review of the whole branch, then the owner review, then the merge.

## 11. Acceptance checks (steps 1 to 4)

**A fresh sample project with made-up names, the same instruction on the box and on a machine; compare exit code, output and commit:**
1. It calls a personal script that calls a second script and an npm-installed command.
2. It uses a shared secret by its path. The value's hash matches; the value is in no log, record, transcript, image or stored message (searched for by marker).
3. It runs a command that needs more memory than there is. It is killed, the task goes on, and nothing from Manta comments on it.
4. It names a skill, and a file by the box's full home path and by the project's full path.

**Refusals and clean-up:**

5. Two projects, each with a secret of the same name: each task gets its own. Asking for the other's, another run's, or after the end is refused, also with a forged session, project or key in the call.
6. An older entry under `manta-agents` that belongs to another project is not given.
7. After the end, a failure, a stop and a follow-up: no secret file on the machine. On an own server: none after removal, and a second task can't read the first one's.
8. A credential file, a hidden file and a script holding a token, all placed in `~/.local/bin`: none arrives; the note names the script and not the token.
9. A machine with the older worker finishes a follow-up as before.

**Kept true by tests:**

10. For every tool a handed-off task's rules allow, its route and all its arguments pass `tools.mjs`, except those listed with a reason (`project` on tracker calls). A new tool without an entry fails the test.
11. The opening text differs between box and machine only in the "where" sentences, held as an exact list; so a machine's prompt says nothing about how to do the work that the box's doesn't. No product file names a script, project or provider account of one installation.
12. Placement gives the same answer whatever the brief says.

After the merge, on a real box: check 1 to 3 once on each kind of machine in use.

## 12. Machine facts for the lead (step 5)

The lead chat that started a task sees what its machine had and used. Facts only: no advice, no waking, no action, no screen, no new tool.

**Reading.** The worker reads every 5 seconds while a round runs. It also reads when a shell command ends, so a kill is pinned on that command and not on the one started just after. It reuses the parsers of `resourceSnapshot.mjs`, which the box's own page uses too.

| Figure | Sandbox (one task on the machine) | Own server (one workspace) |
|---|---|---|
| Memory in use | total less available, `/proc/meminfo` | the workspace's cgroup: `memory.current` less `inactive_file` |
| Processor | `/proc/stat`, share of all cores since the last reading | the cgroup's `cpu.stat` |
| Disk | `statfs` of the home folder | the same: it is the server's disk, and is called so |
| Memory kills | `oom_kill` in `/proc/vmstat` | `oom_kill` in the cgroup's `memory.events` |

**Memory kills.** The kernel's counter is the proof: a rise since the round began is the number of processes killed. Exit code 137 or the word "Killed" is never used alone: a plain `kill -9` looks the same.
The counter names no command. If one shell command was running when it rose, that is the command; if several, all are listed (10 at most) as "while these ran"; if none is known, only the count is given. Counter unreadable: "memory kills unknown", never "none".
Where more may have been running than is named, the list ends with "(background or helper commands may have been running too)": a command id the task's conversation doesn't hold (a helper's), a kill with no command seen, or a background command started in this round.
The highest values are the highest **readings**: a spike shorter than 5 seconds can be missed, and the line says so. The kernel's peak counter is not used: it includes the file cache.

**Contract**
```ts
interface MachineUse { memoryBytes: number | null; cpuPercent: number | null; diskBytes: number | null }  // cpuPercent: 0–100 of all cores
interface MachineHealth {
  v: 1;
  at: number;                                    // ms, the machine's clock
  size: { cpus: number | null; memoryBytes: number | null; diskBytes: number | null };
  shared: boolean;                               // an own server: size and disk are the whole server's
  now: MachineUse;
  peak: MachineUse;                              // highest readings of this round
  kills: { count: number | null; calls: { callIds: string[]; at: number }[] };   // the last 5
}
// kept with the task: { ...MachineHealth, receivedAt: number }   box clock; ages are counted from it
```
`null` = unknown, always; `0` = measured and zero. A figure that fails once keeps its earlier peak. No command text travels: the server looks it up by call id in the stored conversation. The whole command goes through the box's secret scanner, then its first line is cut to 80 characters. With no scanner, or one that can't run, the count is given without the command.

**On its way and kept.** One small message on the existing link, `machine.health`: at the first reading, then every 60 seconds, and at once after a kill. It is not journaled; each one holds the whole truth so far, so a lost one costs nothing.
The final one goes inside the round's result. A box that doesn't know the message is sent none. The worker keeps peaks and the counter's start in its profile, so its own restart loses nothing.
The server keeps **only the latest** in the task's record, per round, about 1.5 KB at most. No history. Readings are saved separately from progress: about once a minute, and at once after a kill (accepted).

**What the lead reads**, in the result of every ended, failed or stopped task, written by the server (`buildCompletionText`):

| Case | Line |
|---|---|
| All well | `Machine: 2 CPU, 4 GB memory, 32 GB disk. Highest reading (one every 5 s, short peaks are missed): memory 2.1 GB, processor 88%, disk 9 GB. No memory kills.` |
| Kills | `… 2 processes killed for lack of memory, while running: npm test` |
| Kills, others may have run | `…, while running: sleep 30 (background or helper commands may have been running too)` |
| Kills, no command known or no scanner | `… 2 processes killed for lack of memory.` |
| Some unknown | `… processor unknown … Memory kills unknown.` |
| Machine lost or silent | `Machine (last heard 3 min before the end): …` |
| Never heard, or an older worker | `Machine: no readings.` |
| Task on the box | `Machine: the box. Use per task isn't measured there.` |

**While it runs:** `delegate_list` adds the same facts to a running task, with current figures and the age of the reading: `Machine (read 12 s ago): 2 CPU, 4 GB memory, 32 GB disk. Now: memory 1 GB, processor 10%, disk 8 GB. Highest reading (one every 5 s, short peaks are missed): memory 2.1 GB, processor 88%, disk 9 GB. No memory kills.` It is the tool the lead already uses for its tasks.

**Tasks on the box.** All of them run under one service, so neither memory, processor nor kills can be told apart by task. Whole-box figures are never shown as a task's.

| Option | Verdict |
|---|---|
| **Worker reads, latest and peaks kept with the task** | **Chosen**: any provider, one record |
| Ask the provider | No: differs by provider, and has no kills |
| Extend the own servers' poll | No: it covers the whole server, and only that kind |
| Keep a history | No: nobody asked a question it would answer |

**Owned paths:** `src/shared/machineHealth.mjs` (contract, pure text) and `src/worker/health.mjs`, both new; `frames.mjs`, `src/worker/{index,runner}.mjs`, `coordinatorCore.mjs`, `remoteJobs.mjs`; `buildCompletionText`, `remoteProgress` and the job list in `delegate.mjs`; `delegate_list` in its two tool files. Not `src/server/serversApi.mjs`, the renderer or the sandbox-time files.

**Checks.** (a) A real command killed for memory on a sandbox and on an own server gives the count and the command; `kill -9` gives none. (b) Two workspaces on one server: a kill in one isn't counted in the other.
(c) Unreadable files give "unknown". (d) A machine deleted mid-task leaves the last figures with their age. (e) A stopped, a failed and a done task each carry the line once, also after a server restart. (f) A high reading wakes nobody.
(g) A worker restart keeps the peaks; a follow-up starts new ones. (h) Older worker, older box: no error. (i) A marker in a command's second line reaches no message.

## Not verified

- Skills: size and time for a whole large home, and the speed between box and sandbox (step 6 measures both).
- How often briefs name box-only files.
- Whether delivery really needs "don't amend or rebase".
- That a memory-only folder set up in the image comes back after a sandbox starts from it. First thing to try in step 3; if not, mount it at the machine's start.
- The kernel files of section 12 on a real sandbox and inside a workspace's walls. First thing to try in step 5; what can't be read is "unknown".

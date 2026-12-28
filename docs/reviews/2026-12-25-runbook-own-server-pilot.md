# Runbook: the first real task on an own server, then the 10 (#486)

By @tech-lead, 25 Dec 2026, from the code at 736a2d0e; checked again against the gate as built (af897cc4, `2026-12-25-owner-review-own-servers-pilot-gate.md`). Nothing here was switched on, joined or run for real.

**Recommendation: merge the gate first (built and signed off), then run the whole pilot on one rented, stock Ubuntu 24.04 server.**

## 1. Answers

**Your reading is right.** With the switch at `1` (no gate) and a server joined, every suitable task of every project and agent goes there first. I ran the real placement code against a fake server: two projects, two agents, both sent. Suitable means: own worktree, Claude model, not a routine or the Architect, no box-only file named. Two more effects:
- When the box is full, the server's room counts as free for tracker tasks.
- A follow-up of a Freestyle task can be sent to the server.

**Nothing that exists limits it enough**

| Option | Why not |
|---|---|
| One-place server | First come, first served: another chat can take the place |
| Prepare only some projects | A project is prepared by its first suitable task, whoever starts it |
| Connect the server only at launch | Anyone's task can start in that minute |
| Separate test box | Needs a Claude login, the projects and OpenCode on a second box, and compares with the wrong box |
| **Gate by task title (chosen)** | A few lines and no visible setting. New tasks stop by not using the word |

**Beside the separate-machines rollout: yes, with three conditions.** The pilot doesn't use `workers.json`, but both share one coordinator process, which restarts once at the first launch after the server joins.
- The pilot's projects must not be in the rollout's lists, or the box copies may run on Freestyle or the local worker. If a list is `"all"`, the pilot waits.
- Join and restart only when the rollout has no task running.
- Don't overlap with the local worker's ten measured tasks: their limits are a few points of processor.

**The 9 "refused" don't matter.** After each failed connection the attacker at once tried to take the port, and all 9 tries failed. The count also includes dropped connections, not only refused ones.

**"Its server was silent for 10 minutes": leave it for the pilot, fix it in PR 3, before release.** The work is safe; only the cause is wrong. The server already reports that its walls fail, so PR 3 should give such a server no task and name that cause.

## 2. Which server

**Rented: 4 processors, 8 GB, 80 GB, x86, stock Ubuntu 24.04, no private network.** For example Hetzner CX33: €8.49 a month before VAT (Hetzner's API, read 17 Dec), so about €1 for three days, plus the IP address. It is billed until deleted, also when off. If it is sold out, any x86 server of that size.

A Freestyle machine is good enough for the first task but weakens the ten:
- Its image already has Node, Docker and git. That hides what a user's server lacks, which is the question.
- Its account is shared with the rollout and with ronda's production.
- It costs more: about $0.16 an hour for the processors alone (price read 5 Dec), about $12 for three days.

The walls are not the problem: they passed on one. If you use it anyway: no idle timeout, not `--ephemeral`, name `dev-better-ui-os486`.

## 3. Before starting

Look up, without pasting values:
- [ ] `workers.json`: `enabled`, `projects`, `agents`, and the same under `local`. Is a Freestyle key saved? A saved key without that file means all projects.
- [ ] The box's public address starts with `https://`.
- [ ] The Manta server's service name and the folder it runs from. Below: `manta-server` and `$APP`.
- [ ] The gate is merged and on the box.

Choose two projects that have a lock file and whose tests need no Docker, private database or box-only file. A project's chat can start tasks only in its own project, so the second one needs its own chat or Manta's own conversation.

## 4. Join and prepare

`S` is the server's IP. Run the box commands in one shell.

**1. On the server**
```
ssh root@$S 'apt-get update -q && apt-get install -y -q libatomic1 xz-utils git curl'
```

**2. On the box**, with no agent trial and no rollout task running. The join command works for 15 minutes, and only after the restart.
```
mkdir -p ~/.config/systemd/user/manta-server.service.d
printf '[Service]\nEnvironment=MANTA_OWN_SERVER_TASKS=os486-\n' > ~/.config/systemd/user/manta-server.service.d/os486.conf
cd "$APP" && export J=/run/user/$(id -u)/os486.cmd URL='https://<public address of the box>'
node --input-type=module -e '
const { createOwnServers } = await import("./src/server/ownServers.mjs");
const { writeFileSync } = await import("node:fs");
const { command } = await createOwnServers({ releaseRoot: process.cwd(), boxId: () => "" }).mintCommand(process.env.URL);
writeFileSync(process.env.J, command + "\n", { mode: 0o600 });'
systemctl --user daemon-reload && systemctl --user restart manta-server
```

The value is exactly `os486-`: small letters, with the final dash, no quotes. With a value the box can't use, no task goes to the server and its log says so once. This must print nothing:
```
journalctl --user -u manta-server --since -5min --no-pager | grep MANTA_OWN_SERVER_TASKS
```

**3. When the box answers again**
```
ssh root@$S 'bash -s' < "$J"; rm "$J"
```
It must end with "This server is added". I tested the code's handling in a sandbox: refused before the restart, accepted after it.

**4. Check the server**
```
WS='/opt/manta-releases/current/node/bin/node /opt/manta-releases/current/app/scripts/worker/server/manta-workspace'
ssh root@$S "$WS readings; $WS list; journalctl -u manta-link -n 20 --no-pager"
```
Go on only with `"walls":true`, `"max"` of 1 or more (4 expected), and no "was not reached".

**5. Prepare each project.** Hand off a task titled `os486 warm up`, naming a Claude model, brief "Reply ok, change nothing". It runs on the box and starts the preparation. The project is ready when `$WS list` shows its image: one per project. Then:
```
ssh root@$S 'cat /var/lib/manta-server/images/*.json'
```
`"failed":true` means the install failed there. That is a finding: note it before going on.

**6. Check the gate.** Hand off one unmarked task in a pilot project. It must run on the box, and no new workspace may appear in `$WS list`.

## 5. The first task and its follow-up

**Every title starts with `os486 `, follow-ups included. Name a Claude model. One marked task at a time.**

- **Start it when the box has a free place:** fewer than ten tasks running and none waiting. On a full box a marked task waits for one of the box's places, even with a Claude model named and the server empty. It is not lost: it goes to the server when its turn comes.
- **Nothing else starts with that word:** no report, review or fix about the pilot. A task started without a title takes its name from the first words of its brief, so no brief starts with it either.
- **A follow-up goes where its task's branch says:** once a server round has reported its branch, every follow-up goes to the server, whatever its title.
- **After a round that was cut off and reported no branch, repeat the first title exactly.** With another `os486` title the follow-up starts a new branch without the earlier commits, which stay on the first branch. Without the word it goes on on the box, or is refused with a reason.

Round 1, title `os486 first task`:
> Create PILOT.md with the line "round 1" and commit it. Then run `head -c 8 /dev/urandom | od -An -tx1 | tr -d ' \n' > only-here.txt`. Don't commit that file and don't show its content. Report the host name and the output of `sha256sum only-here.txt`. Publish nothing.

While it runs, keep the login as a search pattern in the server's memory. It must print "ready":
```
ssh root@$S 'umask 077; sed -n "s/.*\"token\":\"\([^\"]*\)\".*/\1/p" /run/manta-login/t-*.json > /run/os486.pat; test -s /run/os486.pat && echo ready'
```

Round 2, continuing that task, title `os486 first task again`:
> Show the content of only-here.txt. Add the line "round 2" to PILOT.md and commit only that file. Publish nothing.

| Must be true | How to check |
|---|---|
| It ran on the server | The host name, and one `t-…` workspace in `$WS list` |
| The follow-up had the same workspace | `printf %s <content from round 2> \| sha256sum` equals round 1's sum; still one workspace |
| Round 1 said what is not saved | Its result says one file is in no commit, and until when it is kept |
| The commits reached the box | In the project: `git log --oneline <base>..<task branch>` shows 1 after round 1, 2 after round 2 |
| One result per round | One result card each in the chat |
| No login in a log | The searches below print nothing |

```
ssh root@$S 'grep -rlFf /run/os486.pat /var/lib/manta-server /var/log /etc/systemd /opt/manta-releases; journalctl --no-pager | grep -qFf /run/os486.pat && echo FOUND'
journalctl --user -u manta-server --since today --no-pager | grep -qFf <(ssh root@$S cat /run/os486.pat) && echo FOUND
grep -rlFf <(ssh root@$S cat /run/os486.pat) ~/.manta/coordinator-logs
ssh root@$S rm /run/os486.pat
```
Any row false: stop, and send me the job id.

## 6. The ten tasks

**First the packages.** They did not install on 25 Dec. Do the five steps "On the pilot, after merge" of `2026-12-25-fix-design-own-servers-install.md` before the first of the ten.

Write the list before the first one: five small real tasks per project, with no outside effect. Each runs twice from the same `base` commit, with the same agent, model and effort.
- Server: title `os486 <task>`, brief ends "Server copy. Publish nothing."
- Box: title `<task>, box copy`, brief ends "Box copy. Publish nothing."

Title and brief must both differ, or the second is refused as a duplicate. Keep the better branch. This doubles the model use of those ten tasks.

| Record for each run | Where |
|---|---|
| Where it really ran | A server run has a workspace in `$WS list`. A marked task that fell back to the box is not a server run: note why ("runs on the box" in the Manta server's log) and repeat it as a new task: its follow-ups stay on the box |
| Ending and cause | The result card. Cause: its own work, or the place |
| Is the work usable, did the tests run | Read the diff; list the checks that could not run |
| Time to first message | From the hand-off to the agent's first message (`read_transcript`). Leave out a run that waited in line |
| Memory on the server | `journalctl -u 'manta-ws@<workspace>' --no-pager \| grep 'memory peak' \| tail -1`. Includes file cache |
| Memory on the box | Lowest `MemAvailable` during the run. Rough, because OpenCode is shared: never a reason to stop |
| Questions asked after a cut | Count |

**The outage** is an extra task, not one of the ten. Title `os486 outage`:
> Commit a small file. Write only-here.txt and leave it uncommitted. Run `sleep 240` twice, one after the other. Then report both files. Publish nothing.

Once its commit is on the box, power the server off in the provider's console, wait 5 minutes, power it on. Expect one continuation in the same workspace and one result. A question instead of a continuation is safe: note it.

**Stop at the first:** a lost or doubled result, a missing commit, a login found, something outside the task touched, an unmarked task on the server, a live chat or task disturbed.

**Stop at the second** task that fails because of the server while its box copy succeeds. After the first one, find the cause before going on.

**PR 3 may merge** when ten pairs are done, nothing from the first list happened, and the server has no more failures than the box. Time doesn't block it: a median over 60 s slower to the first message goes into PR 3's brief (my judgement).

If a task reports "silent for 10 minutes", read the server's link first: `ssh root@$S 'journalctl -u manta-link -n 50 --no-pager'`. "The walls don't work" means the server was there and its safety check failed.

Don't update the box while a marked task runs: the server then updates itself too.

## 7. Stopping

| You want | Do | What happens |
|---|---|---|
| No new tasks there | Stop using the title, and don't follow up on a task that ran there (its follow-up goes there without the word too) | Running ones finish. No restart |
| To end a running one | Its normal Stop | Delivered commits stay on its branch. Its workspace stops and keeps its files |
| To block the server | Stop the marked tasks, then `ssh root@$S systemctl stop manta-link` | After about 40 s it gets no task, marked or not |
| The server gone at once | Avoid it: Stop first | After 10 minutes its task is reported as cut off, and may then go on once on the box or ask. Undelivered work is lost |

Don't remove the switch or the server while a marked task is running or paused: its login would no longer be renewed.

**Remove everything**

1. No marked task is running or paused, and you want nothing from the "in no commit" notes.
2. Clean the server:
```
ssh root@$S "$WS uninstall; ls -d /opt/manta-releases /var/lib/manta-server /run/manta-login; systemctl list-unit-files 'manta*'"
```
It must say `"uninstalled":true`, then three times "No such file", then 0 units. Then delete the server and its IP address at the provider.

3. Wait 2 minutes. On the box:
```
cd "$APP" && node --input-type=module -e '
const { createOwnServers } = await import("./src/server/ownServers.mjs");
const own = createOwnServers({ releaseRoot: process.cwd(), boxId: () => "" });
const all = own.list();
let ok = all.length > 0;
for (const s of all) { const r = await own.remove(s.id); console.log(s.hostname, r.ok); ok &&= r.ok; }
process.exit(ok ? 0 : 1);' && {
  rm ~/.config/systemd/user/manta-server.service.d/os486.conf
  systemctl --user daemon-reload; systemctl --user stop manta-server
  rm -f ~/.manta/coordinator-own-servers.json ~/.manta/coordinator-machines-own-srv-*.json
  systemctl --user start manta-server
}
```
It must print the server's name and `true`. `false` means it is too early: nothing else was done, run it again. It removes every own server, and this is the only one. I tested the removal in the same sandbox: refused just after the server was heard, done after 43 s of silence, and the old credential was refused after the restart.

`own-servers.json` stays, with only a hash of the ended credential. Finished tasks, branches and conversations stay too.

## 8. Risks to live work, highest first

1. **Another chat's task lands on the server.** Closed by the gate and checked in section 4, step 6. Don't start without it.
2. **The shared coordinator restarts or fails,** which touches Freestyle and local-worker tasks. They are built to reconnect. Join at a quiet moment.
3. **Two restarts of the Manta server,** for the join and the removal. The last one took about 15 s. Ordinary tasks survive; agent trials don't.
4. **Every worktree task takes one more step at launch** while a server is joined: placement is asked, then the box starts it. The gate answers before the server is asked.
5. **The Claude access token is on a rented server while a task runs,** in memory, readable by that server's root. The long-lived login never leaves the box.
6. **A cut task repeats an outside effect.** Pilot tasks publish and send nothing.
7. **More model use on the same plan:** about 27 runs in all.

## Not verified

- The live box's settings, service name and address.
- Today's price and stock.
- These commands on a real rented server. The join proves the walls and refuses if they fail.

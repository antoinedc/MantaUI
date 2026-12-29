# All of machine parity joined: one whole task on the box side, a real sandbox and a stand-in own server (29 Dec 2026)

Only made-up values, in an isolated state folder. The live box was not touched, and no real secret was opened or printed.

## Setup

Step 3's (`../2026-12-28-machine-parity-step-3/`), with one scenario (`tail.mjs.txt`). A real manta-server, job engine, coordinator, worker
and OpenCode; the model is a scripted stand-in, and the Freestyle account the test's box talks to is the fake.

- **Own server stand-in:** a systemd container joined as a user's own server, on one throwaway VM that also runs the test's box
  (`detached.sh <tree> server <log>`). 4 CPU, 7.8 GB.
- **Real sandbox:** an image built from the branch by the product's own code on the real account, and a task VM started from it
  (`sandbox.mjs <key file> <freestyle SDK> <scratch>`). 2 CPU, 3.8 GB. The test's box runs on that VM too, in its own view of `/home`
  (`whole.sh`): the image links `/home/maria` to the worker's home, and the box keeps a real `/home/maria`.
- **The task:** started through the server's own engine (`startJob`), as a specialist, in a worktree. The brief is byte-identical on every
  side (same hash) and names: a user's script by its full path (`/home/maria/.local/bin/sample-check`, also named in the project's
  `AGENTS.md`), a project secret and a shared one, an attached file, a commit, and one foreground `tail /dev/zero`.
- On the box side the stand-in model leaves out the `tail /dev/zero` step (shared box); nothing else differs.

## Runs

| | Box side (in both setups) | Real sandbox | Own server stand-in |
|---|---|---|---|
| Script by its full path, project and shared secret | same hashes, exit 0 | same | same |
| Attached file at the brief's path | read | read | read |
| Commit delivered | same tree | same tree | same tree |
| `tail /dev/zero` | not run | exit 137, task went on | exit 137, task went on |
| Machine line ends with | `Machine: the box. Use per task isn't measured there.` | `1 process killed for lack of memory, while running: tail /dev/zero` | the same |
| Result messages / end | 1, done by itself | 1, done by itself | 1, done by itself |
| Secret value in the message, task record or server log | none | none | none |

The sandbox did not freeze.

Full lines:
- sandbox: `Machine: 2 CPU, 3.8 GB memory, 31.3 GB disk. Highest reading (one every 5 s, short peaks are missed): memory 2.3 GB, processor 79%, disk 7.8 GB. 1 process killed for lack of memory, while running: tail /dev/zero`
- own server: `Machine: 4 CPU, 7.8 GB memory, 31.2 GB disk (the whole server's). Highest reading (one every 5 s, short peaks are missed): memory 3.7 GB, processor 46%, disk 8.6 GB. 1 process killed for lack of memory, while running: tail /dev/zero`

## Fault found and fixed

The first own-server run ended its line with `while these ran: tail /dev/zero; echo the task goes on`: the machine is read every 5 s, so a
command started just after the killed one was blamed with it. The worker now also reads when a shell command ends. Test in
`src/worker/runner.test.mjs`, failed without the change. Both machine runs in the table were made with it. Two commands that really run at
the same time are still both listed.

(The first run also reported no commit on the box side: a fault of the test script, which looked for the branch under another name.)

## Not covered

- A real model: the steps are scripted.
- The lead's chat starting the task with its `delegate` tool: the task is started by the engine call behind it.
- Pause, stop and follow-up with secrets: step 3's runs, not repeated here.
- The runs were made before the last merge of main (side chats, page panel, publish check), which touches no worker or coordinator code.

## Machines

All deleted: two VMs for the own-server runs (`dev-mantaui-whole-…`), and for the sandbox the image builder, the task VM and the image.

# Fix design: a command can only open the secrets its own conversation was given (2026-12-28, #997)

Reviewed: spec `docs/superpowers/specs/2026-12-28-commands-cant-read-other-secrets.md` @772ec59e, main @8dc5cae2, #73 part B @476d7dc7.
Choice: **the per-command kernel lock, with Manta's secret files moved out of the home into a folder beside it.** The lock as the spec draws it (files stay in the home) breaks ordinary commands; moving them removes that breakage. Where this note and the spec differ, this note wins.

## Problem and root cause
CONFIRMED. The only guard is text rules on the command (`src/server/autonomy.mjs`, `secretsBashRules`, `PROTECTED_FILES`); every command runs as the owner, so a script opens any file. Probe control: with no lock, all ten stand-in secrets were readable. Rival cause (wrong file modes) ruled out: files are 0600 and the reader is the owner.

## The same mistake elsewhere
The mistake: a rule on a command's words stands in for a limit on what it can open. Searched `autonomy.mjs`, the plugin's guards and `projectLock.mjs`; five places:

| Place | Verdict |
|---|---|
| Secrets rules for tasks | Fixed here |
| Protected Manta files (token, password, full list) | Fixed here |
| File tools in chats: `fileGuard.ts` checks writes only | Reads: fixed here (US-3) |
| Raw merge command, Ask/Never commands | Same shape, but accepted as best effort until #73 part C |
| Task rules deny `projects/` although `secret_provide` hands out that path | Opposite fault (FR-7), CONFIRMED by reading; fixed here |

## What the bug already saved
Nothing wrong is stored. The files must move once (step 2).

## Measured
A real Ubuntu 24.04 kernel (6.8.0-163, Landlock ABI 4) booted in an emulator on this machine, on stand-in files. Scripts and results: `evidence/2026-12-28-secrets-lock/`.

| | Files stay in the home (spec) | Files beside the home (chosen) |
|---|---|---|
| Reads that must fail: direct, link, background child, Python, process environment, `/proc/…/root`, hard link, move, copy | all refused | all refused |
| `git config --global` | **always fails** | works |
| Clone into a new home folder; new file in the home read back | **fails** | works |
| Targeted code renames the secrets folder, a later command reads it | **leaks** | refused |
| git, worktrees, local push, moves, venv, tests, tmux, ssh-agent | work | work |
| `npm install`, change and add packages, a new cache folder | not measured (no network in that run) | work |
| `lsof` / `fuser` / `ss -p` on a server **another command** started | **empty answer** | **empty answer** |

**Ubuntu 22.04's original kernel (5.15, Landlock ABI 1): the same reads are refused, but `git mv` and any direct move between folders fail**, lock on, wherever the files are. That first Landlock version always blocks moves between folders; version 2 (kernel 5.19) lifted it. So the lock needs ABI 2. Ubuntu 24.04 has 4.

Not measured: `pnpm install` failed in the emulator with and without the lock.

Also checked on the pinned OpenCode 2.6.7: the plugin's shell hook gets neither the session id nor its variable, but the swapped shell program does see `OPENCODE_SESSION_ID`, for foreground, background and `!` commands.

## Options

| Option | Verdict |
|---|---|
| A. Lock, files stay in the home | Rejected: fails US-2 (table) and the rename leak |
| **B. Lock, files in `<parent of the home>/.manta-<user>`** | **Chosen.** The parent belongs to root, so a command can't rename the folder; same disk, so the move is one atomic rename |
| C. Files under `/var/lib` | Rejected: a box that keeps only its home on a lasting disk would lose secrets |
| D. No lock; encrypt the list, delete handed files after use | Rejected: the key sits beside it, and shared paths must keep working |

**What B trades away.** Making that folder needs root once. A public install always has root. On an update Manta uses it only when it needs no password (`sudo -n`, or the box runs as root). Other existing boxes stay as they are today and the log says why, like a box without Landlock.

## The spec's open questions
1. **Reads beside a busy home:** not with files in the home; yes with B.
2. **Box token:** hide it. Manta's own readers (server, plugins, `manta pair` in the owner's terminal) run outside the lock. In commands, hand-written calls to Manta's server stop working. I couldn't count them: this machine doesn't hold the box's history. `evidence/…/count.mjs` counts them, read-only, on the box. It is not a gate for the build.
3. **From part B:** its `resolve` helper, `stage-launcher.mjs` and the release steps, from the reconciled branch `73-pr-b-reconcile-isolation-bran-job_3bf2f820-…` @66a2c9047b (lead's note, 28 Dec; I read the earlier @476d7dc7). Not its policy, socket filter, agent home or service change.

## Build brief for @dev
Size: L (the spec said medium: the file move adds about a third). Two pull requests, in order.

**PR 1 (S): a task can use its own project's secret.** Allow exactly the project files `secretAccess` gives that session, as own-session files are allowed today. Acceptance: own project's path works, another project's is refused.

**PR 2 (L): the lock.** Commits in this order:
1. **One resolver for the hidden folder** in `src/shared/paths.mjs`. `writeJsonAtomic` and the installer's token writer must write through a link, not replace it.
2. **The move**, at server start, repeatable. Create the folder (0700, the user's) with root or `sudo -n`; only when it is on the same disk as the home. Then, one by one, rename and leave a link at the old path: the secrets folder, the server-only folder, the full list, the token with its backups, the OpenCode password, the devices list. Stop at any error with the old file in place. Installer: create it on new boxes.
   **Also the password's second copy.** `upgradeV2Service.mjs` writes it in plain text in OpenCode's service file, which sits in the home and which `systemctl --user show` prints. Put it in an environment file inside the hidden folder and name that file in the service (`EnvironmentFile=`); remove the plain line and any backup of the service file that holds it. Where the hidden folder can't be made, leave the service file as it is.
3. **The launcher** in per-command mode, swapped in as `event.shell`. It limits reading file contents only. Listing, writing, creating and network stay free. It allows moves between folders everywhere, grants everything beside the hidden folder, then the exact files the box names.
4. **The allowed list.** The launcher sends the session id to a new `POST /api/agent/secret-files` (class 2). Server side: `secretAccess`, parents for subagents (FR-3), cached until a secret or project changes. No answer in 2 s: the last answer the server saved in the hidden folder, else shared only with US-4's sentence.
5. **File tools (US-3):** a read check on the real path in `fileGuard.ts`, refusing when it can't tell.
6. **One added line of output** when a port lookup comes back empty: "Manta: a command can't see which process holds a port opened by another command. Use pkill -f or the process id you saved."

- **Settled:** the lock is on only when the kernel has Landlock ABI 2 or later *and* the folder exists; then a launcher failure means the command doesn't run. Never fall back to option A. No text of the command is parsed to choose the lock.
- **Out of bounds:** the user's own logins, Docker, tmux, services, network, #73's layer 1, any screen or setting.
- **Acceptance (corpus gate):** the probe script on the 24.04 kernel, with the no-lock control first; on the 5.15 kernel commands run as today and the log says why; `pnpm install` checked on a real machine; US-1 to US-5; the password isn't in the service file or in what `systemctl --user show` prints, and OpenCode still starts with it; an interrupted move at each step loses nothing; a second start changes nothing; running tasks resume after the update's restart. **Independent case:** a saved account login (not a project secret) is refused to a script, while the account switcher still works.
- **Time per command:** measure on a real machine; limit 50 ms. Here the launcher adds about 1.3 ms before the kernel step (6.1, no Landlock); the emulator can't give the rest.
- **Running the probe:** the emulator needs no CI change and no admin rights, so this no longer waits for #73's test bed. The release steps do change CI files: the lead pushes that part (the user authorized it for #73's branch).

On return: "when @dev returns the branch, send it to @tech-lead for owner review, then @reviewer for a security pass".
**After merge, live check by the lead:** in a scratch project's chat, run a script that opens another project's stand-in secret (refused), then `git config --global --list`, a deploy dry run and `secret_provide` (all work); check the log says the lock is on.

## Accepted limits, added to the spec's
- Port lookups across commands (above). The same holds for `strace -p` and similar.
- Programs that build their own sandbox by mounting (bubblewrap, rootless podman) can't start inside a command.
- `sudo` in commands already fails today (#84), so the lock costs nothing there.
- Existing boxes where admin rights need a password stay unprotected until reinstalled.

- Boxes on a kernel older than 5.19 (Ubuntu 22.04 as first shipped) stay as they are, with a log line. A kernel update turns the lock on.

## Decisions for the user
None blocks the build. To tell the user at release: the update makes one folder beside the home, using admin rights the box already gives without a password; boxes that ask for one, or run a kernel older than 5.19, stay as they are.

## Unverified
- That systemd's service commands don't print the contents of an environment file: from its documented behaviour, not run here.
- How often commands look up ports or call Manta by hand on the box (`count.mjs`).
- Real-hardware time of the full lock.

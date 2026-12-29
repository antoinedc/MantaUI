# Fix design: the box's skills on a machine (29 December 2026)

Read at `56a42a15`. **Choice: the three skill folders travel as one git snapshot. The project's image holds a copy; each launch sends the difference in one request.**

## Problem and root cause (CONFIRMED)

`buildPack` sends skills file by file and stops at 500 files or 16 MiB (`packs.mjs:12`, `full()`). The box's log for the failed live task: 2,197 files left out, all of `~/.claude/skills` with them.
The limit isn't the real fault. One file = one list entry + one request, and that way can't carry this home at any limit:

| Ceiling | Where | For 4,300 files, 113 MB |
|---|---|---|
| The run's offer is one message, 1 MiB at most | `constants.mjs`, `MAX_FRAME_BYTES` | the list alone is about 810 KB (418 KB measured for 2,218 files); a home of about 5,500 files could not start a task |
| 1,200 requests a minute per machine | `gateway.mjs`, `GATEWAY_LIMITS` | 3.6 minutes of fetching at least |
| Files go to the coordinator as base64 in one JSON, 32 MiB at most | `link/common.mjs` | about 150 MB |
| Every file sent stays in the server's memory | `packs.mjs`, `checked` | 113 MB for good |

Five more faults in the same code, each seen on this box:
1. Files are written without their executable bit (`pack.mjs`, mode 0600). About 90 skill scripts here have it, so `./script.sh` fails on a machine.
2. A skill folder that is a link out of the home's skill folders is dropped (`store-screenshots`, about 52 MB). OpenCode follows it.
3. Folders deeper than 8 are dropped (schemas of the docx, pptx and xlsx skills).
4. Files over 1 MiB are dropped (a program and a font index of `impeccable`, five sounds of `brag`).
5. `node_modules` inside a skill is dropped and never named. None in the two folders measured.

## What the task engine needs

Read in the source of 2.0.30 (`config/plugin/skill.ts`, `compatibility.ts`, `skill.ts`); the release pins 2.6.7, not re-read.
- At start it reads **every `SKILL.md` whole**, at any depth, following links, from all three folders. The model is shown names and descriptions only. It watches the folders and reads again 0.1 s after a change.
- When a skill is used, the model gets the text already in memory and the names of 10 files. It opens the others itself with ordinary commands. **Nothing announces that**, so "fetch when used" can't work: all files must be there before the first turn.

## Measured (this box, load about 10; `~/.agents/skills` and `~/.claude/skills`, 2,218 files, 38 MB)

`~/.config/opencode` is closed to tasks by Manta's protection, so its 360 files / 27 MB are the lead's figures. `store-screenshots` (outside link) was not read. Totals for the whole home are therefore estimates.

| What | Result |
|---|---|
| Different contents | 1,195 of 2,218 files; 24.5 of 38.4 MB |
| Secret check of every text (907 contents, no stored values) | 1.0 s, 1.6 s of processor, once per content |
| Looking for 60 stored values in every file | 0.4 s |
| Reading and hashing everything | 5 to 10 s, disk mostly; only at the first pass |
| Git: first snapshot / nothing changed | 2.5 s / 34 ms |
| Git: whole snapshot (13 links kept as links) | 18.5 MB |
| Git: difference after one line and one new skill | **710 bytes, 22 ms**; on the machine 0.4 s |
| The same difference without a common history | 3.7 MB in a harsher test: the history is needed |
| Executable files kept | 89 of 89 |
| Skill files changed | on 15 days since 8 October |
| Today's launch | 16.9 s; other launches in the log 5.6 to 7.9 s. The file fetch comes after and isn't in it |

Estimates for the whole home: snapshot 70 to 100 MB (18.5 measured + about 27 + about 52 that hardly compress); image larger by about 200 MB (files + git's copy), beside the 500 MB allowed for programs.
Not measured: the network between box and sandbox. No Freestyle machine was made: a launch sends almost nothing, so the choice doesn't rest on it.

## Options

| Option | Verdict |
|---|---|
| **Git snapshot, copy in the image, difference at launch** | **Chosen.** One request. New, changed and deleted files right at every launch. Same contents stored once. Executable bit kept. Git is on both sides already |
| Higher limits | No: the ceilings above |
| Skills in the image only, part of its key | No: stale until rebuilt, or every edit of a skill rebuilds every project's image and own-server copy |
| Only missing files, by hash | Same idea, but we would write the list, the comparison, deletion and storage by hand; the 1 MiB message stays a ceiling |
| One archive per launch | No: 70 to 100 MB through the box's one connection for each task; ten tasks, 1 GB |
| Archive in the image + a list of differences | Works; it is git written again |
| Send `SKILL.md` first, the rest later | No: a skill used in the first turn finds files missing |
| Count linked duplicates once | Not enough alone (1,195 contents, 24.5 MB); comes free with git |

## Settled

- **Which files.** The three folders, links followed, any depth to 32, each real folder once per path. A link among a skills folder's own entries is followed anywhere **if it leads to a folder with a `SKILL.md`**; so a link to `~/.ssh` isn't. A link inside a skill may lead only into the same skill or the three folders. Still out: hidden files, `node_modules` (now named).
- **Limits.** 100 MiB a file, 500 MiB in all, `SKILL.md` files first. What doesn't fit is named.
- **Secret check.** Same scanner, in the coordinator, not on the server's one thread. A binary file is searched for stored values only, like programs. The bytes checked are the bytes stored: written with `git fast-import` from memory, never `git add`.
- **A verdict is kept** as the presence of the content in the snapshot repository. The repository starts again when the scanner's version changes.
- **A content already sent becomes suspect** (its value was saved as a secret later): the repository starts again with a new first commit. That first commit's id is in the image's key, so images holding the old copy are rebuilt and deleted. An ordinary skill edit is **not** in the key.
- **Unknown or no copy on the machine**: it gets the whole snapshot. Slower, never wrong.
- **The agent's own skills, definition and brief** stay in the pack: small, different per agent. They gain the executable bit.
- **Own server**: the snapshot goes in beside the programs (`commands/`, `commands.sh`), which both providers already carry. No change to `provision.sh` or `manta-workspace`.

## What else differs for a task on a machine

"Real use": 28,351 commands in the newest 60,000 stored messages of this box, counted by name.

| # | Difference | Real use | Verdict |
|---|---|---|---|
| 1 | A stored value that is public text blocks good files. All 6 programs refused here (`uv`, `restic`, `tailscale`, `tailscaled`, `sentry`, `agentsview`) contain a cloud region's name; none of the 5 accepted ones do. So does a refused skill file (`lambda.md`). Very likely a region was saved as a secret; the store was not opened | Yes: skills today; the programs rarely | **Fix**: a stored value that also occurs in the OpenCode program (it holds a cloud region's name) is public text, not looked for in what goes to a machine |
| 2 | On this box a task's PATH has **neither** `~/.local/bin` nor `~/bin`; a machine puts both first. So `gh` is `/usr/bin/gh` here and the personal wrapper there; `pytest`, `playwright` and 50 others would be starters of Python packages that aren't there | Yes: `gh` 532 | **Fix**: the two folders stay in front only when the box's PATH has them, else they go to the very end |
| 3 | Scripts without `#!` left out (`ronda-verify.sh`, `ronda-targeted*.sh`) | Yes, handed to `fs-run` | **Fix**: a text file with the executable bit counts as a script. Without the bit it stays out (that is how credential files look) |
| 4 | `fs-run` makes its scratch folder on this box's data disk; that path can't be made on a machine (read, not run) | Yes: 1,060 | **The user's script, not Manta**: fall back to the temporary folder; one line. Without it `fs-run` still fails there |
| 5 | `fs-run` reads `fs-withheld.sh` beside its real file | One project only | Leave: it stops, which is the safe side |
| 6 | 54 starters of Python packages, and `slither`, `halmos`, `solc`, `agent-reach` | None for `pytest`, `uv`, `slither`, `halmos`; `playwright` 4 | Leave; the project's machine setup can install them |
| 7 | Tools of the system: `docker` 700, `gh` 532, `rg` 483, `jq` 162, `sqlite3` 60, `ffmpeg` 29, `go` 24, `psql` 18, `xvfb-run` 10, `google-chrome` 7 | Yes | Not known which the sandbox has. **@dev lists them on the live check machine**; what is missing goes in the project's setup, not in code |
| 8 | `gh` and others are signed in here, not there | Yes | Leave: agreed limit (logins never given to Manta) |
| 9 | Files elsewhere in the home (shared notes, credentials index, `/mnt` caches) that the global instructions name | Yes | Leave: agreed limit |
| 10 | `opencode`, `claude` too large; `vastai` and `agent-hook-bridge` lead outside the home; old `.bak` copies | No | Leave |
| 11 | The user's own OpenCode plugins, commands and connected tool servers: a machine has only Manta's | Not checked: that folder is closed to this task | @dev compares the names the box's engine reports with the machine's; report, don't build |
| 12 | The "Not sent" line names 10 and is filled by `.bak` files | Yes | **Fix**: attached files, then skills and scripts; what is no script or program is only counted |

**Same mistake elsewhere** (a real home checked against a limit set on a tidy one): searched `limits`, `fileBytes`, `depth` in `src/coordinator` and `src/worker`. Three places: the pack (fixed here), programs' 500 MB total (this box is near it: without the refusals of row 1, `uv` and `tailscaled` no longer fit, so row 1's fix brings `restic`, `sentry` and `tailscale`, not `uv`; the box also has a system `uv`; leave), attached files (named when left out; right).
**What the bug saved:** nothing to repair. Pack files in the coordinator's database are only no longer read.

## Brief for @dev

**Start** after your current branch (secret tools, sending order) is in; build on it. Read this note and "Skills" in section 5 of `2026-12-28-machine-task-parity.md`.

**Build**
1. `src/coordinator/workers/skills.mjs`: walk, check, snapshot (`git fast-import`, commits in one line of history), `current()` → `{ commit, root, left }`, `bundle(commit, have)`. Look inside a file only when its size, time or inode changed; resolve only links.
2. `images.mjs`, `commands.mjs`: the whole snapshot goes in with the programs, `commands.sh` unpacks it into the home; `root` joins the key, `commit` doesn't. Also with no personal commands at all.
3. `link/serve.mjs`: before a run is stored, `params.skills = commit`, and what was left out joins the note. Scanner or secrets unreadable: the run isn't sent, as today. Not for runs beside the server.
4. `gateway.mjs`, `constants.mjs`, `knows.mjs`: `GET …/runs/:job/:attempt/skills.bundle?have=<commit>`, only for the machine that holds the run and only that run's commit; 204 when equal. New word `skills`. An older worker isn't sent them; the note says so.
5. `src/worker/`: in `prepare`, before the engine opens the task: fetch, refuse any path outside the three folders and anything but plain files, then `read-tree --reset -u`. Text conversion and filters off. A failure fails `prepare` with its reason.
6. `packs.mjs`: the three shared folders leave the pack; what is left keeps its executable bit and limits.
7. Rows 1, 2, 3 and 12 above. For row 2 check first that the server's own PATH equals its engine's; if not, say so and leave row 2 out.

**Out of bounds:** no setting, screen or step; no new dependency; no rebuild when a skill changes; no sibling-file or Python-package support; no list of names from this box in the product.

**Done when**, through the real `agent_handoff` entry point, on a made-up home built by a script like the real one (4,300 files, 113 MB; 13 linked skills; three copies of one set; 90 executable files; depth 10; a 30 MB file; a linked skill outside the home; a link to a folder of keys; a skill with a token; a cloud region's name saved as a secret; 150 commands, some without `#!`):
1. The machine's three folders equal the box's in names, contents and executable bit, except the files named in the note. The keys and the token are not there.
2. The task's first request to the model lists the same skills as the same task on the box.
3. A skill edited, one added and one deleted after the image was made are right at the next launch, with no image built. One request, under 100 KB.
4. Nothing changed: preparing skills adds at most 0.5 s on the box and 1 s on the machine; the server's one thread never stops over 100 ms for it.
5. A value saved as a secret after it was sent: the next task doesn't have that file, the image is rebuilt, the old one deleted.
6. A follow-up on the same machine, an own server, an older worker, a machine whose copy the box no longer knows: each ends right or is named.
7. Another machine asking for this run's skills is refused.
8. An agent's script, a shared secret and an attached file still arrive, with 4,300 skill files present.
9. One live task on a sandbox and one on the own server from this box: 1 and 2 on the real home. Report launch time before and after, image size, and rows 7 and 11. Delete `dev-mantaui-…` machines.

Size: medium, one branch. Related tests while building; the full check once at the end, on Freestyle.

## What the lead checks to merge without another review

- The nine points, each with its command and output, on the merged commit; points 1, 2 and 9 from the real entry point, not from a unit test.
- The note of the live task: every name on it is expected. No skill is missing without being named.
- `git diff` touches no setting, screen or `package.json`; `provision.sh` and `manta-workspace` unchanged.
- The security pass (another agent, short): the new route's holder check, the two link rules, row 1's rule.
- Back to @tech-lead only if one of these fails, or if the machine keeps its own list of files instead of git's.

## Unverified

- Size and time for the whole home; box-to-sandbox speed; that OpenCode 2.6.7 loads skills as 2.0.30 does (point 2 proves it).
- That the blocked value is a cloud region's name: inferred from which files were refused.
- That the server's PATH equals its engine's.

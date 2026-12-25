# Fix design: a project's packages install on an own server (#486) (2026-12-25)

By @tech-lead. Read at 89a44ac9. **Choice: use the lock file the project last committed, fetch bun only for projects that need it, and tell the agent and the result when an install failed.** All in the code that chooses the install, plus one field in the server's answer.

## Problem and root cause

General cause: **the install is chosen by a fixed order of file names, without asking which lock file is in use or whether its tool exists; its failure is written down and read by nobody.**

Three obstacles for this project, one behind the other:

| # | Obstacle | State |
|---|---|---|
| 1 | `bun` is not on the server. `INSTALLS` (`ownPlugin.mjs:17-24`) puts `bun.lock` before `package-lock.json` | CONFIRMED (your record; reproduced) |
| 2 | With bun present it **still fails**: `bun.lock` is from June and no longer matches `package.json` ("lockfile had changes, but lockfile is frozen") | CONFIRMED (bun 1.5.0) |
| 3 | `npm ci` then fails on a server without a compiler: `node-pty` has no ready-made Linux build. It needs python3, make and g++ | CONFIRMED with a `/usr/bin` without them; not read on the pilot server |

**pnpm and yarn are not affected.** The preparation already installs corepack into the project's copy (`workspace.mjs`, `PREPARE`), so they are missing from the server's PATH but present in the task's. pnpm 9 and 12, yarn 1 and 4 all installed, and the project's own `test` command ran afterwards.

**Why the record says `"setup":"true"`.** It is deliberate: `true` is the shell command that does nothing. Each task runs the recorded command after its checkout; repeating a failing install would end the task before it starts. So the task starts without packages, as decided. What is missing is telling anyone: the server's answer to `prepare` carries `failed`, but `buildImage` drops it and `list` doesn't have it.

**Is a failed copy prepared again?** Only when its key changes: Manta's release, the lock files or the install command. So yes after this fix, at the first launch after the update. That launch itself still uses the old copy. No in every other case: a registry outage, or a compiler added to the server later, is not tried again. By hand: `manta-workspace drop <image>`.

## Options

| Option | This repo | Other projects | Cost | Verdict |
|---|---|---|---|---|
| Delete `bun.lock` | Yes | No | None | Not the fix; harmless tidying |
| Prefer the lock file whose tool is present | Yes | A bun-only project still fails; a stale lock of a present tool still wins | Must ask the server | No |
| Run bun through npx | No (2) | Installs, but the agent then has no `bun` command | Small | No |
| **Last committed lock file, bun when needed, failure told** | Yes, with a compiler | Yes | About 25 lines; about 250 MB per copy, bun projects only | **Chosen** |
| Retry without install scripts when the install fails | Partly | Partly | Small | No: half-installed packages would look like a success |

This changes one recorded decision of mine ("bun only if the server has it"): the spec promises bun (FR-7), and it costs one line.

**Proof:** `evidence/own-servers-install-2026-12-25/` (script and result): ten rows with only `/usr/bin` and the bundled Node tools on PATH. Independent cases: pnpm, yarn 1, yarn 4 and a bun-only project. With a compiler, this repo's full `npm ci` passed in 20 s, and a node test file and a vitest file passed after it. The rows ran **without** the server's walls.

**Can the agent run the project's commands?** Yes: the tools live in the task's own home, first on its PATH, and stay in the prepared copy.

## Brief for @dev (launch as written)

**Title:** Own servers: a project's packages install, and a failed install is told

- **Goal:** on a user's own server a project is installed with the lock file it really uses, bun projects included; when the install failed, the agent and the result both say so.
- **Start from:** main at 89a44ac9 or later. **Read first:** this note; `src/coordinator/runs/ownPlugin.mjs`; `prepare`, `PREPARE` and `taskSetup` in `scripts/worker/server/workspace.mjs`; `prepared` in `src/coordinator/machines/ownServer.mjs`.
- **Build**
  1. `installOf` (`ownPlugin.mjs`): with more than one lock file listed, take the one committed last: `git log -1 --no-merges --relative --format= --name-only HEAD -- <the listed files>`. Several names in that commit, or no answer: the order of `INSTALLS`, as today. One lock file: no extra git call.
  2. Both bun rows of `INSTALLS`: `command -v bun >/dev/null || npm install -g --no-audit --no-fund --allow-scripts=bun --prefix "$HOME/.local" bun; bun install --frozen-lockfile`. (The flag: npm 12 runs no install script without it.)
  3. `workspace.mjs`, `list`: each image also gives `failed`. `ownServer.mjs`, `prepared`: returns `{ setup, failed }`; its only caller is `ownPlugin.submitted`. An older server gives no `failed`: treat as not failed.
  4. `ownPlugin.submitted`: when the copy `failed` and the job has no workspace yet (`set.plugin.holds(job)` is false, read before `set.plugin.submitted`), put `installFailed: true` on the run's row and add the agent's text to `params.session.prompt.text`, after a blank line, in the transaction that sets `setup`. A row that has the mark already is not given the text again.
  5. `ownPlugin.result`: for a marked run, add the result's text to `note`, after the note there is (unsaved work, a lost server). **Except** when there is no note and `workLeftOn(row.git)` is true: add nothing, because any note replaces the box's own warning about unsaved files (`keptNote`, `delegate.mjs`).
- **Texts**
  - Agent: "Note from Manta: this project's packages did not install when its copy for this server was prepared, so they may be missing. If your work needs them, run `<install command>` first and read its error. If they still can't be installed, say so in your report and name the checks you could not run."
  - Result: "The project's packages did not install on the server, so checks that need them may not have run."
- **Settled:** no error text is passed on (the agent sees it by running the command). A follow-up in a kept workspace gets no text: the agent may have installed the packages. No protocol, `delegate.mjs` or `runner.mjs` change. Leave `bun.lock` in place: it is the real test case.
- **Out of bounds:** automatic retries, installing system packages, the servers screen, any control or setting, the rest of PR 3, Freestyle's preparation, the pilot server.
- **Tests** (each must fail without its change)
  - `ownPlugin.test.mjs`, `installOf` on real temporary git repos: an old `bun.lock` with a newer `package-lock.json` gives npm; the reverse gives bun; `package-lock.json` replaced by a newer `pnpm-lock.yaml` with both kept gives pnpm; both in one commit gives today's order; one file; none gives `true`; a project in a subfolder of its repo.
  - `ownPlugin.test.mjs`, a failed copy: a new task has the text once, also when submitted twice; a follow-up on its kept workspace has none; a good copy changes nothing; the result's text alone, after an unsaved-work note, after the lost-server note, and left out in the exception of step 5.
  - `workspace.test.mjs`: `list` gives `failed` true and false (one existing assertion changes). `ownServer.test.mjs`: `prepared` passes it on, and copes with a server that doesn't send it.
- **Check commands** (here, not through fs-run)
  ```
  npm run test:file -- src/coordinator/runs/*.test.mjs src/coordinator/machines/*.test.mjs scripts/worker/server/*.test.mjs
  npm run typecheck
  bash docs/reviews/evidence/own-servers-install-2026-12-25/install-matrix.sh . /tmp/opencode/matrix
  ```
  If the bun command differs from the one above, change `BUN` in the script to match. Expected: every row exits 0 except `bun-today` (no bun), `this-repo-bun` (stale lock) and `this-repo-npm` (no compiler). Commit the new result beside the old one and explain any other change.
- **Done when:** the tests above pass; the matrix is as expected; `installOf` on this repo returns `npm ci`; nothing changes for a project with one npm, pnpm or yarn lock file.
- **Report:** branch, commit, results, deviations, cases left open. Commit; no pull request, no merge (main is closed for 1.6.0).
- **On return:** send the branch to @tech-lead for owner review.
- **Size:** S.

## PR 3 points

**In this change:** none of the points already recorded for PR 3. They concern choosing, joining and removing servers. Telling about a failed install was promised for PR 2.

**Waiting, already recorded:** a server whose walls fail gets no task and that cause is named; a waiting Claude task is offered to the server; a cut round keeps its branch name; removing the pilot's title gate; a failed save at a server's first call; the servers list, its change event and stored removal.

**New for PR 3, found here:**
1. A failed install is tried again after a while, not only at the next release or lock change.
2. A task whose lock file differs from its copy's installs at its start. If that fails, only a log on the server knows. The agent must be told; that needs the worker, so it is not in this change.
3. HYPOTHESIS: on Debian that same install may not find npm, because it runs in a login shell and Debian's profile resets PATH. Check on Debian 12.

## On the pilot, after merge (the lead)

Order matters: a compiler added after the new copy is prepared changes nothing.

1. On the server: `apt-get install -y -q build-essential python3`. The box needs the same tools for this project, so the comparison stays fair. Record it as a finding: a user's server may lack them.
2. Update the box; the server follows.
3. Run the runbook's warm-up again. It may still use the old copy and should then say the install failed: that is the live check of the message.
4. Wait until a record in `/var/lib/manta-server/images/` has `"failed":false` and a `setup` with `npm ci`. If the new one failed, read the journal, fix, `drop` it, warm up again.
5. Run one marked task that runs `npm run test:file -- src/coordinator/runs/ownPlugin.test.mjs` and `npx vitest run src/shared/paths.test.ts`: both pass, and its result has no install note. Only then start the ten.

## For the user, separately (not in scope)

Projects with native packages need a compiler on the server. Recommendation: nothing now; the agent and the result will say when an install failed. If the pilot shows it often, propose naming the missing tools when a server is added.

## Unverified

- Installs inside the server's walls with bun; npm and pnpm passed there in PR 2.
- Whether the pilot server has python3, make and g++.

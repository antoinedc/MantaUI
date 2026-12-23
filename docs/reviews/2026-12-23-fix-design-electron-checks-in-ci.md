# Fix design: run the Electron checks on pull requests (2026-12-23)

Item #342. Reviewed: the eight `scripts/visual/*-electron*.cjs`, `ci.yml`, `dep-audit-nightly.yml`, `agentMerge.mjs` at origin/main 6eae1f772e.
Choice: **run all eight in one CI job on pull requests that touch the desktop UI. Not required at first; required after a two-week trial if it proves stable.** No nightly run.

## Problem and root cause (CONFIRMED)
Nothing runs these checks, so a change can break one without its author knowing: #2068 merged with every CI check green while the chrome check was red. All eight, run on main (`evidence/item-342/results.txt`):

| Check | Result on main | Time |
|---|---|---|
| chrome | 804 pass, the 4 known stale failures (#303, being built) | 470 s |
| chrome-overlays, pages, pins, polish, research | green in all 7 runs each | 3-74 s |
| inline | green with a fresh app profile (6 of 6, plus 2 of 2 in the parallel run); **fails with 0 checks run after chrome-overlays in the same profile (3 of 3)** | 85-92 s |
| electron-probe | green in 16 of 17 runs; **hung once until the 20-minute limit** | 4-7 s |

So the siblings are not stale, but two defects would make a CI job unreliable:
1. **Shared profile.** chrome-overlays saves a dead server address (`wm-chrome-overlays-electron.cjs:128`). Electron keeps it in the default profile, and the inline check then loads its frames from that address.
2. **Hang instead of failure.** The probe calls the gallery's test hook (`wm-electron-probe.cjs:60`) before React has set it (`PrimitivesGallery.tsx:29`). It has no error handler or time limit, so the error leaves the process running. The hung run stopped at exactly that call, after 10 passes.

With a fresh profile each, all eight at once on 4 cores took about 8 min; three rounds gave no failure except #303's four.

## Options
| Option | Catches a #2068 | Cost | Verdict |
|---|---|---|---|
| Nightly run on main | A day late, and only if someone looks. **The existing nightly has been red every night since 3 August** (screenshot job), about 4.5 months | Low | Rejected |
| **Pull-request job, UI changes only, not required, then required** | Yes, on the author's own PR | About 10 min of a free runner, for 88 of the last 205 merges | **Chosen** |
| Required from day one | Yes | One flake blocks UI merges; the earlier Electron smoke job was removed for flakiness | Later, on evidence |
| Steps inside the required job | Yes | More than doubles the 7-minute gate, for every PR | Rejected |

- Cost: standard runners are free and unlimited for public repositories, with 4 cores and 16 GB (GitHub docs, read 2026-12-23).
- The 2026-08 removal of the screenshot gates (BET-602) does not apply: those compared the app with its own past pictures. These checks assert behaviour and have no baselines to regenerate.
- **Weak point of the trial:** Manta's merge step looks only at required checks, so it merges past a red one and does not say so. Two of the last 60 merged PRs had a red macOS check, one a red duplication check. That is why the trial has an end date.

## Build brief for @dev
- **Goal:** a PR that breaks an Electron check shows a red check with the failing lines; a PR that can't affect them is not slowed.
- **Order:** build now; merge only after #303's fix is on main, or the job starts red.
- **Build:**
  1. A runner, `scripts/visual/electron-all.mjs` (`npm run visual:electron [-- name]`), used by CI and on test machines. It finds `*-electron*.cjs` by pattern, so a new check is included automatically. It runs them at once, each with its own profile folder (`XDG_CONFIG_HOME`), its own `xvfb-run` display (1600x1000x24) and a 12-minute limit that kills the whole process group. It prints each check's FAIL lines, then one summary line per check. It fails on a non-zero exit, a timeout, or zero PASS lines. It stops with a clear message if the build, the Electron binary, `xdotool` or `openssl` is missing.
  2. The probe: wait for the gallery hook before using it, and exit 1 on any thrown error.
  3. A job `electron-checks` in `ci.yml`: pull requests only, `ubuntu-24.04` (pinned, so a runner upgrade can't change rendering), 20-minute limit, read-only permissions, same Node and `node_modules` cache steps as the other jobs. Install `xdotool` and Electron's libraries (list in `evidence/item-303/job.sh`), build, run. On failure only, upload logs and screenshots, kept 3 days (artifact storage is 500 MB).
  4. Decide relevance in a **step**, like the dependency audit does, not with `on.paths`: GitHub leaves a path-skipped workflow "pending", which would block every other PR once the check is required. Run it when a non-test, non-`.md` file changes in: `src/renderer`, `src/shared`, `src/preload`, `src/main`, `src/server/work`, `src/server/{widgets,framedHtml,htmlHeaders,pinScript,pageEndScript}.mjs`, `scripts/visual`, `package-lock.json`, `electron.vite.config.ts`, the Tailwind and PostCSS configs, `ci.yml`. If the diff can't be read, run.
  5. Docs: `ci-and-merge.md` (third job, not required, authors and reviewers treat red as theirs to explain), and the checks' header comments point to the runner.
- **Out of bounds:** `required-checks.json` and the GitHub ruleset; automatic retries (they hide flakes); a nightly or main-branch run; the non-Electron `wm-*.mjs` scripts; rewriting checks; app changes.
- **Settled:** a server file outside the list that the UI also imports can slip through until the next UI PR. Accepted: running on all of `src/` would nearly double the runs (171 of 205 merges).
- **Acceptance:**
  - on GitHub's runner, not only a test machine: five runs of the same commit, all green; report the times;
  - trigger case: with #2068's stale assertions put back temporarily, the job is red and names them;
  - independent case: a temporary fault in the inline card's height cap (`InlineHtml.tsx` and its CSS) turns only the inline check red;
  - a check that never exits is killed and reported as a timeout, and one that prints no PASS is red (runner tests with fake scripts and a short limit);
  - chrome-overlays then inline through the runner: both green;
  - a docs-only PR: the job succeeds without installing or building.
- **Size:** M, one PR.
- **On return:** @reviewer checks the branch, including the five GitHub runs and the two faults.

## After the trial
A dated tracker item asks for the decision two weeks out. Recommend "required" if every red in that time traces to a real change; otherwise fix the flake first. Making it required is a GitHub ruleset change, so the user decides. UI PRs would then wait about 10 min instead of 7.

## Decisions for the user
None now. Later: make the check required (recommended if the trial is clean).

## Unverified
- Nothing ran on GitHub's own runner; timings come from a Freestyle VM pinned to 4 cores.
- The probe's error text was not captured; the cause is read from where it stopped.
- macOS and Windows behaviour: all runs are Linux.

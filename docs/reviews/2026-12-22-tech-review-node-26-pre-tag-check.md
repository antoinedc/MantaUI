# Node 26 before the next server tag — #251 (2026-12-22)

Tested: main c09c98e82 + #240's build (e2f0ffc14, **not merged yet**). Control: the same main on Node 24.19.0.
Evidence: `evidence/251/` (raw results); the update-check script now lives in `scripts/smoke/box-update.sh`.

**Verdict: Node 26 itself is fine to merge. Do not push a server tag yet.** Two things stand in the way:
1. The x64 release build is broken for a reason unrelated to Node (#260). It would ship boxes without terminals again.
2. A real ARM machine and a real Mac have not run this. No existing check can do it.

## What the item asked for
| Requirement | Result |
|---|---|
| Staging build passes on all three platforms | **Not run.** Packing passes on Linux x64 (Ubuntu 24.04 VM) and Linux arm64 (emulated). macOS not packed |
| Box updated from the current release runs 26.15.1 | Yes, on a throwaway x64 VM: published 1.5.0 installer, then the server's own update action |
| Opens a terminal | Yes, after the update and after a restart; resize works |
| Answers a chat | Yes, 0.6–0.7 s with a fake model (no provider was called) |
| No more memory after 2 minutes | Node 26 uses less than Node 24 on the same code, but the new code uses more than 1.5.0 (below) |

The staging box itself was not used: it refuses this session's SSH key. The VMs stand in for it. Nothing was published to staging: the
branch-publishing tool was not available in this session.

Server memory (RSS, MB), two fresh starts each:

| Running | 60 s | 150 s |
|---|---|---|
| 1.5.0, Node 24 (both VMs) | 450–452 | 183–185 |
| main, Node 24 | 494–499 | 209–212 |
| main, Node 26 | 194–198 | 195–200 |

So the 12–15 MB over 1.5.0 comes from the new code; Node 26 takes back about 13 MB of the ~26 MB it added. Not a reason to stop.

Also checked on both: 10 stops and starts (stop at most 146 ms, no timeout, no crash, no deprecation warning), tmux sessions and pairing survive the
update, rollback to 1.5.0 brings back Node 24 and chat works.

**Linux arm64 (emulated, not real hardware):** packs, the terminal binding compiles and opens a terminal, the server starts, answers, stops.
**macOS (static only, nothing ran):** checksum good, same minimum macOS as today (13.5), same system libraries. The terminal binding is a prebuilt file that
uses only Node's stable interface; all 38 functions it needs are in Node 26.

## Found on the way
**1. Blocking, #260: 1.5.0 on Linux x64 cannot open a terminal on Ubuntu 24.04.** Reproduced on 4 of 4 fresh VMs.
- Cause (CONFIRMED): the x64 build uses `ubuntu-latest` (`server-tarball-deploy.yml:163`). GitHub moved that from 24.04 (1.4.0, 6 Nov) to 26.04 (1.5.0,
  19 Nov). The compiled terminal binding now needs glibc 2.42; Ubuntu 24.04 has 2.39.
- Every x64 release from 1.0.0 to 1.4.0 needs 2.34. The arm64 build is pinned to 24.04 and is fine.
- The packer's "does it load" check (`pack.mjs`, `runPrebuiltDeps`) runs on the build machine, so it cannot see this.
- Updating to a build made on 24.04 repaired all 4 VMs. How many users are affected is unknown.

**2. Not blocking, #261: the updater reports failure after a successful update.** Its last check counts "sign-in required" (401) as "down". 8 of 8
updates and rollbacks here ended that way, on both Node versions. Until it is fixed, don't read the update's exit code as a result.

## The general problem and the choice
A release is only ever checked on the machine that built it. The macOS install check always uses the last *published* runtime, and is red on
pull requests because main has nine packages 1.5.0 lacks, so no code since 1.5.0 has run on a Mac box.

| Option | Catches | Cost | Verdict |
|---|---|---|---|
| A. Update check in CI: pack, install the published release, update to the pack, use it; on x64, ARM and Mac | wrong runtime, broken binding, broken updater, before merge | one workflow plus the script written here; free runners | **chosen** |
| B. Publish to staging and check by hand | the same, if someone does it | staging box is x64 only, no Mac; by hand at each release | no |
| C. Only pin the build machine | #260 only | one line | do it, but not enough |

## Build brief for @dev
Goal: a server release is tested as an update on all three platforms before it is tagged. Put it on #240's branch, so that #240's own PR runs it.
Read first: this note, `evidence/251/box-update.sh`, `macos-install-smoke.yml`.

1. `server-tarball-deploy.yml`: build x64 on `ubuntu-24.04`, not `ubuntu-latest`. One comment with the reason. (Closes the cause of #260.)
2. `scripts/release/pack.mjs`: on Linux, after the load check, fail if any shipped `node_modules/**/*.node` for that platform needs a glibc newer than
   2.35 (Ubuntu 22.04). Read the `GLIBC_x.y` names from the file; no new tool. Unit test: one name above the floor fails, 2.34 passes.
3. Move the scripts from `evidence/251/` to `scripts/smoke/` and make them work on macOS (LaunchAgents; no `systemctl`, no `/proc`). Drop the variant patch:
   it tests the checkout it runs in.
4. New workflow, not a required check: `ubuntu-24.04`, `ubuntu-24.04-arm`, `macos-15`. Runs by hand, and on PRs that touch `pack.mjs`,
   `server-tarball-deploy.yml`, `self-update.sh` or `scripts/lib/release.sh`. It publishes nothing and must not reach the production gateway.
   Fail on: running Node differs from the packed one, no terminal, no chat answer, no answer after a restart. Print memory at 150 s before and after; don't
   fail on it.

- The "before" terminal check on x64 fails on published 1.5.0. Report it; only the "after" result decides.
- Out of bounds: the staging and production publish steps, the updater's health check (#261), Electron, any user-facing change.
- Done when: all three jobs are green on #240's PR (link the run), and the glibc check fails on the published 1.5.0 x64 binding (independent case, already
  known bad) and passes on 1.4.0 x64 and 1.5.0 arm64.
- Report: branch, commit, run link, memory table per platform.
- On return: "send the branch to @tech-lead for owner review".

## After merge (lead)
1. Run the staging tarball build; all three packs and the publish check must pass.
2. Then the server tag may go out. Live check on one updated x64 box: Node 26.15.1 and a terminal opens.

## Decisions for the user (recommendation first)
- **Ship the next server release soon rather than waiting for features:** x64 users on Ubuntu 24.04 have no terminals since 19 November, and only a
  release fixes that. If Node 26 is delayed, ship step 1 alone on Node 24.

## Assumed or unverified
- glibc floor 2.35 assumes Ubuntu 22.04 is the oldest supported system; the installer accepts any Debian or Ubuntu without a version.
- Real ARM and Mac hardware, a real AI provider, real load, and running for days.

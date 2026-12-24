# Node 26 before the next server tag, round 2 — #251 (2026-12-24)

Reviewed: main `e8101ca7`. Round 1: `2026-12-22-tech-review-node-26-pre-tag-check.md`.

**Verdict: SIGN OFF on Node 26 on all three platforms. The server tag still waits for one staging release and one box update.**
No build is left under this item. Terminal and sign-in checks are built under #478.

## Requirements
| Requirement | State | Evidence |
|---|---|---|
| Packs on x64, arm64, macOS | Done | "Server update check" 51604227524 (24 Dec): all three jobs green on native machines |
| 1.5.0 updates to it, runs the packed Node, answers a chat, survives a restart | Done in CI (fake model) | Same run; the script fails if any of these is false |
| Same, after the later updater change (#2300) | Done, in two parts (below) | 51611555958 (x64, arm64), 51611556164 (macOS) |
| Opens a terminal | x64 only | Below |
| The release workflow itself (staging) | **Not run** | Its last run was 1.5.0, 19 Nov |
| Staging box updated from 1.5.0, real chat, memory | **Not run** | Needs GitHub sign-in and access to the box; this session has neither |

## What I checked
- **The red check on #2300 is not a failure of the code.** x64 and arm64 passed. The Mac job was cancelled three times after 15 minutes without
  getting a machine; it never ran a step.
- **The Mac gap from #2300 is small.** A 1.5.0 Mac updates with its own old script plus the new release's helper file. That old script never calls the
  helper #2300 changed, so the green Mac run just before it still covers 1.5.0 to new. The next hop, new to newer, passed on a real Mac after #2300
  ("a real update outlives the server restart it causes"). This is from reading the code; no single run covers 1.5.0 to current main on a Mac.
- **The release workflow has gained steps since it last ran,** and the update check does not run one of them (the packed-release smoke test). I ran
  pack and that smoke test for x64 on `e8101ca7`: both pass, including starting and stopping the packed server. Not run on arm64 or macOS.
- **Terminal:** with that x64 pack, Node 26.15.1 opened a shell, ran a command and saw a resize. This used the terminal library directly, not the server.
  Linux CI also loads the library on Ubuntu 22.04 and Debian 12. On arm64 and macOS the CI log holds the answer ("terminal OK"), but logs need a
  GitHub sign-in, and the check stays green without a terminal (#478).

## Memory: the criterion as written will fail, and should be changed
Round 1, 150 s after a start: 1.5.0 used 183-185 MB, the new code on Node 26 195-200 MB, the new code on Node 24 209-212 MB. The increase comes from
new features; Node 26 lowers it. More than 100 commits landed since and I could not re-measure.
Decision: on the staging box, up to 230 MB passes (round 1 plus 15%). Above that, take a second reading at 10 minutes and find the cause before tagging.
The 15% is a judgement, not a measured limit.

## What is left, for the lead
Use one commit for all of it. If main moves in a way that touches packing, the updater or dependencies, repeat steps 1 and 2 on the commit to be tagged.

1. Run "Server update check" by hand on that commit. On all three platforms read `terminal OK` under both `after` and `after-restart`. Green alone is not enough
   until #478 is merged. If no Mac machine is free, run it again; do not count a cancelled job as a pass.
2. Staging release: `gh workflow run server-tarball-deploy.yml -f channel=staging`. All three packs and "publish + verify" must pass.
3. Staging box (disposable). Confirm it runs 1.5.0; if not, reinstall from mantaui.com. Note its memory 150 s after a restart. Then set
   `MANTA_RELEASE_HOST=https://mantaui.com/staging` on its server service, reload, restart, and update from the app.
   Pass: release commit is the staged one, the server process runs v26.15.1, a terminal opens, Claude sign-in shows its link, a chat with a real model
   answers, all again after a restart, and memory is within the limit above.
4. Remove that setting afterwards, or the box stays on staging.
5. Bump the version, then tag. Main still says 1.5.0.

Stop the release if 2 or 3 fails. #478 need not hold it, provided step 1 is read by eye.

## Not verified
A real model, real load, days of running, the staging box, terminals through the server on arm64 and macOS.

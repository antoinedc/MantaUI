# Owner review: the six wording changes of the recovery screens, #565

Reviewed: **4aaee61a** (one commit, 21 files), applied on main 228240ac.

```
VERDICT (merge, recovery off): SIGN OFF
VERDICT (switch-on): nothing in this commit blocks it. It still waits for "Send the rest" on a routine (job_597768d8), reviewed separately
UNVERIFIED: no screen rendered; no real box with recovery on
```

## Findings

No blocking finding.

**1. Merge note.** The branch as it stands conflicts with main in `needsCards.ts`: it was cut before the desktop screens were squashed. The single commit 4aaee61a applies to main with no conflict. Merge that commit alone (cherry-pick or rebase onto main).

**2. The switch-on commit changed since the last review.** Main got a new capability, `project-start-1` (#2353), in the same two lists. New exact content below.

**3. Minor: red words can come back in the chat, Sessions and Seats after a fresh start.** When the box continues a run, the old one is marked as replaced and its chat line and panel say "stopped". When it has to start afresh (the session is gone), the old run isn't marked, so once recovery lets go of it, it says "failed" / "didn't finish" again. This follows the Designer's rule ("any other failed run keeps today's words"), and project status and counts are right. Read in the code, not run.

## The five points

1. **Recovery off, or an older box: unchanged.** All five screen changes read the state through two hooks that answer nothing without `failure-recovery-1`. The confirmation line needs a failure question, which only a box with recovery on sends. The Earlier change needs the box's recovery view, which is not built when off. Commit tests cover off for the chat line, job panel, Sessions row and Earlier; the probe covers the hooks.
2. **No new request, poll or store write.** The state is computed inside the existing `setJobs` write. When nothing changed it keeps the same object: a second identical list caused 0 extra renders (probed). No transcript, chat panel or message row file is touched; each chat line reads one plain word by job id.
3. **It doesn't stay on "Recovering".** The state is rebuilt from the whole list each time, never merged. Probed: asking, acting, replaced, ended, gone from the list, capability lost: each followed at once. The list is read again when a job's status changes, and at worst every 30 s, so the words can lag by up to 30 s while the box is reachable.
4. **The two Overview tests: change nothing, in either commit.** They fail only if `failure-recovery-1` is added to the default test box (`testHarness.tsx`); I reproduced exactly those 2. The switch doesn't touch that list, so with the real switch-on edit they pass. They are the check that a box without recovery keeps today's words. The words with recovery on are tested in `recoveryViews.test.ts`.
5. **Both leftovers are minor; I agree.** The approved design names the surfaces, and Sessions isn't one. "N finished" counts sessions whose run did end, and "ended at" is true of that run. Neither says "failed", and the row says "Recovering".

## The switch-on commit (exact content, replaces the earlier version)

After "Send the rest" is signed off and merged, one commit with only:

1. `src/server/work/recovery/flag.mjs`: `export const FAILURE_RECOVERY = true;`
2. `src/server/boxCapabilities.test.mjs`: add `"failure-recovery-1"` at the end of `LATER_IDS`, after `"project-start-1"`.
3. `docs/superpowers/specs/2026-10-28-ios-desktop-parity/00-master.md`, a row after `project-start-1`:

```
| `failure-recovery-1` | failed tasks | `recovery` on tasks, routines and runs, `failure` on Needs-you entries; sent only while recovery is on | desktop, iPhone | today's screens |
```

If another capability lands first, add the id after the last one in both places. No Overview or test harness edit. Then the full suite once, expecting 0 failures.

## What ran (separate machine unless noted; main + this commit)

| Run | Result |
|---|---|
| Typecheck and lint | pass |
| Renderer, off | 7,654 pass, 0 fail |
| Server, off | 14,323 pass, 0 fail |
| Renderer, switch on | 7,654 pass, 0 fail |
| Server, switch on, without the two list edits | 14,319 pass, 4 fail: only the capability list |
| Capability tests, switch on, with both edits (this machine) | 15 of 15 pass |
| Earlier / feed tests, switch on (this machine) | 36 of 36 pass |
| Renderer, with the capability added to the default test box | 2 fail: the two Overview tests |

The renderer counts include one throwaway probe, not committed.

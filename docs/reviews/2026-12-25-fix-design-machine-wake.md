# Fix design: a paused task machine that missed four wakes (2026-12-25)

Read at 85df80c0. Live facts are the lead's (this pass ran on another machine, with no access to the box or the provider account). Probes ran on the real code with the fake provider.
**Choice:** after a missed wake, delete the machine if nothing unsaved is on it; otherwise pause it again. Keep 20 s. Small.

## Answers
1. **Why the first wake missed 20 s: not decidable.**
   - Proven: all four wakes passed the preparation calls (the worker is marked `waking` only after them, `machines.mjs:256`), and no hello was accepted (one always moves a worker out of `waking`). So the time went in the start, the worker's own start-up, or a hello that was refused; a version or kind refusal is not logged (`coordinatorCore.mjs:241`).
   - Inferred: slowness is possible. New machines missed the limit that morning too, and 3 of about 20 wakes took 25 s to over 120 s in our 14 Dec measurement. Four misses in a row while other machines woke points more to this machine.
2. **The stale `waking` did not cause the later failures (proven).** Probe: failed wake, state stays `waking`, next wake with a hello succeeds and the worker is online. "wake in waking" is only a warning.
   - It sticks because `paused` is accepted only from `pausing` (`workerLinkReducer.mjs:103`).
   - The 5-minute timer never fires because it is never set (proven): the reducer asks for it, but `onLink` (`coordinatorCore.mjs:154`) handles no timer effect; only runs do (`:120`).
3. **20 s is right.** Machine part of a launch: 4-8 s (`remoteJobs.mjs:8`, Dec 2026); worker online 1.7 s after a resume (23 Dec). The whole launch has 45 s and the box's part takes 6-17 s, so a much longer wait would hit that limit.
   - **The defect (proven):** a missed wake keeps the same machine for the job, so every later round tries it again. Moving the round to the box does not delete it either (probe on the real coordinator process).
   - This machine held nothing unsaved (inferred: its deletion at 13:09 is the 4 h term; unsaved work gets 7 days).

## Options
| Option | Verdict |
|---|---|
| Longer limit, or a second try at once | No: does not fit in 45 s, and does not help a machine that never comes up |
| Only repair the state, or connect the timer | No: no wake succeeds because of it. A connected timer would mark a paused machine unreachable, then lost |
| **Delete if nothing is unsaved, else pause again** | **Yes:** the next round gets a new machine by the path that exists for a gone one. Cost: ignored files and caches on that disk, which go after 4 h anyway |

## Brief for @dev
**Goal:** one missed wake never costs the later rounds, and unsaved work is never deleted.
1. `src/coordinator/machines/machines.mjs`, the `catch` in `resume`: `rec.keep` → `pauseRecord` as now, with its old `deleteAt`. Otherwise → `discard(rec)`, time-boxed at 5 s and logged as in `acquire`'s `catch`. Rethrow in both cases.
2. Same file: the time-out of `resume` says what it was waiting for: `no machine within 20 s (preparing it | starting it | waiting for its worker)`. The text must be made when the time is up. The start of the sentence stays.
3. `src/shared/workerProtocol/workerLinkReducer.mjs`: `paused` also acts from `waking`. Remove the worker's `wake` timer (set, clear, `onTimer`, imports). Keep the `timers` field (stored rows have it) and the run's own wake timer.
4. Tests: replace "a resume with no hello pauses the machine again and fails" with the one below; update the wake test in `workerLinkReducer.test.mjs`.

**Out of bounds:** the 20 s and 45 s limits, the provider interface, settings, screens, the daily limit, a retry within the same round.

**Failing first** (in `machines.test.mjs`; run on today's code, it fails on the message, on the deletion and on the state):
```js
test("a wake with no hello: a machine with nothing unsaved is deleted; one kept for unsaved work is paused again on its old terms and wakes later", async () => {
  for (const keep of [false, true]) {
    const store = memStore();
    const core = createCoordinatorCore({ store, transmit: () => {}, close: () => {}, host: {}, accept: { min: "0.0.0", max: "9.0.0" }, desired: { build: "x", sha256: "x", url: "x" }, kinds: ["freestyle-task"], setTimer: () => {}, clearTimer: () => {} });
    const w = world({ core });
    const { workerId, vmId } = await w.acquire();
    await w.m.pause("job-1:1", { keep, git: keep ? LEFT : SAVED });
    const { deleteAt } = w.saved().machines["job-1:1"];
    w.t += HOUR;
    await assert.rejects(w.m.resume("job-1:1", { runKey: "job-1:2", login: LOGIN, limitMs: HOUR }), /no machine within .*worker/);
    assert.equal(w.f.vms.has(vmId), keep);
    if (!keep) {
      assert.deepEqual(w.saved().machines, {});
      assert.equal(core.linkState(workerId), "revoked");
      continue;
    }
    assert.equal(w.saved().machines["job-1:2"].deleteAt, deleteAt);
    assert.equal(core.linkState(workerId), "paused");
    w.f.hooks.startVm = () => void setImmediate(() => w.m.onWorker("online", workerId));
    assert.equal((await w.m.resume("job-1:2", { runKey: "job-1:3", login: LOGIN, limitMs: HOUR })).vmId, vmId);
  }
});
```
`npm run test:file -- src/coordinator/machines/machines.test.mjs`

**Done when:** it passes, and so do `src/shared/workerProtocol/workerLinkReducer.test.mjs`, `src/coordinator/runs/plugin.test.mjs` and `src/coordinator/runs/giveUp.test.mjs`. Report branch, commit, results, deviations.
**On return:** send the branch to @tech-lead for owner review.
**Live check:** at the next missed wake, the log names the step, and the job's next round on a machine has a new machine id (same id if work was unsaved).

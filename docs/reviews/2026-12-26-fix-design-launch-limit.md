# Fix design: cloud task machines that miss the 20 s limit (2026-12-26)

Read at 7b647d6f, and Dev's `own-servers-give-a-task-time` at 2525365531.
**Choice:** log how long each step of a launch takes, and give a cloud machine 30 s instead of 20. The whole launch keeps its 45 s. Small.
**The cause is not proven.** The likely one is the machine reading its image from a slow disk. The log lines settle it.

## 1. How often

| | |
|---|---|
| Misses, 23 Dec to 26 Dec 00:56 | 158; 84 of them in the last 22 h (measured) |
| New machine or wake | Since 25 Dec 12:29, when wakes got their own message: 7 wakes, the rest new machines (measured) |
| Share, 25 Dec 16:27 to 26 Dec 00:56 | 15 of 51 first launches missed; one of the 15 was meant for the user's own server. The task list is pruned, so this is a sample |

## 2. Where the seconds go

No existing record says which step was slow in a real miss. What is known:

| Suspect | Finding | |
|---|---|---|
| Our worker's start | It loads Node and starts the whole OpenCode engine **before** it says hello. On an ordinary disk: 0.8 s warm, 1.0 to 1.25 s cold | Measured, 3 starts each |
| The machine's disk | That start reads **about 180 MB**. Engine up after 4.4 s at 40 MB/s, 8.7 s at 20 MB/s, **17.5 s at 10 MB/s** | Measured with the disk slowed on purpose |
| Is a real machine's disk that slow at first? | It fits: a new machine may fetch its image as it is read. The first task on a new image took 21.7 s in run B of 25 Dec, the next nine 4.5 to 7.8 s | **Inferred** |
| Only the first start of a new image | No. Every logged rebuild of Project B's image has failed since 25 Dec 18:52, and launches from it kept both succeeding and missing | Measured |
| This box under load | Not the server's own delays: in a miss's minute p99 was 114 ms (median), against 83 ms overall. The box's disk and processor are not in the data | Measured in part |
| The engine waiting for the network | No: 0.9 s with no network at all | Measured |
| The account's list, making the machine, the login rule check, joining the box | Not timed in a miss | Unknown |

The successes don't stop well short of the limit. For Project B, creation to submission took 6.5 s to 21.3 s in a spread, and the box's own part is 1 to 4 s in most misses. So some good launches used about 15 to 20 s of machine time, and some misses were probably close (inferred).

**Not done:** timing machines started from a real `manta-snap-…` image. That needs its id, and my call to list the images was refused by this session's permissions. One ordinary machine was used, through `fs-run.sh`.

## 3. Options

| Option | Verdict |
|---|---|
| Only name the slow step | Safe, but with a 20 s cut we would never see whether a machine needed 21 s or 200 |
| **Name the steps, and 30 s** | **Yes.** Fits in 45 s: the box's part was at most 12.6 s in 14 of 15 misses, 15 s in the other. Costs at most 10 s more on a miss, nothing on a success |
| 45 s or more per machine | No: the launch limit would have to grow too, and every hopeless launch would wait that long |
| A second machine when the first is slow | Not yet: useless if the slowness is per image, and it costs a machine |
| Spare machines kept ready, or a smaller image read | Not yet: right only if the disk is proven |

This changes my decision of 25 Dec to keep 20 s. It rested on 12 misses beside 102 delivered rounds; there are now 84 in 22 h. It is one number and easy to put back.

**Cost of doing nothing:** no work is lost. At this rate about 90 launches a day wait 20 s and then run on this box, which is short of memory and disk, and we still won't know why.

## 4. Brief for @dev

**Start from** `own-servers-give-a-task-time` (or main once it is merged): it passes the limit per provider. Its 2 minutes and 2.5 minutes for own servers stay.

**Build**
1. `src/coordinator/machines/machines.mjs`: the default `acquireMs` becomes 30000. It covers new machines and wakes. Change that branch's test "without a server's own limit a make is given up after 20 s" to 30 s.
2. Same file, `acquire`: the time-out names the step, as `wake` does: `no machine within 30 s (asking the account | making it | checking it | starting its worker | waiting for its worker | waiting for its engine)`.
   - "making it" ends at `made`; "checking it" ends when `make` returns; "waiting for its worker" ends when the worker has enrolled.
   - A second make after a full account goes back to "making it". The text is made when the time is up.
3. The enrolment signal: `workers/gateway.mjs` calls an optional `host.enrolled(workerId)` after a good enrolment; `main.mjs` passes it to `plugin.worker?.("enrolled", workerId)`; `onWorker` only notes the time and changes nothing else. Check that `ownPlugin.mjs` hands it on.
4. One log line per new machine or wake, success or failure, with the run's key: `run <key>: machine ready in 7.2 s (account 0.3, made 0.6, checked 0.2, started 1.1, enrolled 1.4, engine 3.6)`; on a failure `no machine after 30.0 s (…)`, with the steps reached. A wake lists its own steps: prepared, started, engine. Durations only: no login, code or address.

**Out of bounds:** the 45 s launch limit, own servers' limits, retries, spare machines, the image, the order of the worker's start, the provider interface, settings, screens, the daily limit.

**Failing first** (`machines.test.mjs`; today all four give the bare message, checked):
```js
test("a new machine that is too late says which step it was at, and is removed", async () => {
  const never = () => new Promise(() => {});
  for (const [hook, step] of [["createVm", "making it"], ["listRules", "checking it"], ["exec", "starting its worker"], [null, "waiting for its worker"]]) {
    const w = world({ hello: false, acquireMs: 100 });
    if (hook) w.f.hooks[hook] = never;
    await assert.rejects(w.acquire(), (e) => e.message.endsWith(`(${step})`));
    assert.equal(w.f.vms.size, 0);
  }
});
```

**Also passes when**
- `listVms` never answers: "asking the account", and nothing is recorded or made.
- Enrolled but no hello: "waiting for its engine".
- Independent case: a hello at 25 s of mocked time gives the task its machine; at 30 s it is refused once and the machine is deleted.
- A success and a failure each write exactly one timing line, with no `MARKER` text in it.
- An own server still has its 2 minutes.
- `src/coordinator/machines/`, `src/coordinator/workers/`, `src/coordinator/link/` and `src/coordinator/runs/` tests pass; the full check once at the end, on a Freestyle machine.

**Size:** small. Report branch, commit, results, deviations. **On return:** send it to @tech-lead for owner review.

## 5. After the merge (lead)

Set up a one-off check 2 days after this box is updated, or at 100 cloud launches if later. Read the timing lines and decide:

| What they show | Then |
|---|---|
| Launches ready between 20 and 30 s are at least a quarter of all that pass 20 s | Keep 30 s |
| Fewer than a quarter | Back to 20 s; the time was wasted |
| Slow in "started", "enrolled" and "engine" together | The disk is the cause: next, make the worker read less before it says hello, or read ahead |
| Slow in "account", "made" or "checked" | The provider: take the times to Freestyle |
| Slow in "enrolled" only | The machine's network or our front door |

## 6. Also seen
Project B's image can't be rebuilt while its folder is on no branch, so its machines keep running the Manta release and packages of the last good build. That did not cause the misses.

## Evidence
`evidence/2026-12-26-launch-limit/`: the timing script and its output, the log analysis. In the timing output the "first dial" column never matched and is not used; runs named `warm450` are the warm ones.

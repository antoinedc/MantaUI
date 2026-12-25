# Owner review: a missed wake no longer ties a job to one machine

```
VERDICT: CHANGES NEEDED (one, small)
COMMIT: 234927f29c2a40f81329df3acdf7434b7f34e0f0
RAN: machines 46, worker link 11, runs plugin 40, give-up 4: all pass. Plus probes on the real coordinator process with the fake provider.
UNVERIFIED: how often the provider refuses or delays a delete after a missed wake.
```

## Blocking
1. **When the delete fails too, giving the round up brings the machine back for 7 days.** Every failed launch is given up right after (`remoteJobs.mjs:238`). `putBack` (`runs/plugin.mjs:122`) takes any record that isn't running as "paused already", and `pause` (`machines.mjs:233`) then pauses the `doomed` one with no `git`, so as `keep`.
   - Probe, delete refused, or hung past 5 s and then failed, while pause works: `doomed` → `paused`, kept 168 h, "could not be checked". The sweep leaves it. Its credential is already revoked, so rounds 3 and 4 each waited 20 s and failed. That is the original defect, for 7 days instead of 4 h.
   - The design missed this path too.
   - **Smallest fix**, in `pause`, before its `return`: `if (rec.state === "doomed") return discard(rec).then(() => ({ note: null }));`. Tried on a copy: the test below passes, and so do the four `runs` and `machines` test files.
   - **Passes when** this is in `runs/plugin.test.mjs` (as built it fails: 0 machines counted, expected 1):

```js
test("a failed wake whose delete fails too: giving the round up doesn't bring the machine back, and the next round gets a new one", LONG, async (t) => {
  const { box } = await submittedBox(t);
  const [vm] = box.vms();
  await endRound(box);
  await until(() => box.vms()[0].state === "paused");
  box.control({ fail: { startVm: "no start", deleteVm: "no delete" } });
  await assert.rejects(box.submit("j1", 2));
  await box.link.abandon("j1:2");
  await until(() => box.sql("SELECT status FROM run WHERE key = 'j1:2'")[0].status === "terminal");
  await sleep(500);
  assert.equal((await box.link.capacity()).machines, 1, "still counted as a machine to delete");
  box.control({});
  await box.sweep();
  assert.equal(box.vms().length, 0);
  assert.deepEqual(await box.submit("j1", 3), { ok: true, key: "j1:3", fresh: true });
  assert.notEqual(box.vms()[0].id, vm.id);
});
```

## The four questions
1. **Data loss: none found.** Only a paused machine is woken, and every pause sets `keep` from the last result (no result or an unreadable one = keep). Failures before the wake starts leave the record as it was. A cut wake or a slow pause is paused again first, with `keep` worked out anew. Two operations at once: the second is refused, and a delete still running after 5 s leaves the machine marked for deletion, so it can't be woken.
2. **The added hello is right.** Without it the link stays `booting`, which a real one never is after a result. The test still proves the design: it fails on the old code, with the old link rule alone, with always delete, with always pause, and with a fresh 7-day term.
3. **Delete after any failed wake: accept.** It costs ignored files and caches that go after 4 h anyway. In an outage or a refusal the delete fails too, and the sweep does it later. No error list to maintain.
4. **Failed or hung delete:** counted in machines and spending, and swept, except through finding 1.

**Next:** @dev makes the change and adds the test, runs the four files, then the full check once. @tech-lead re-reads only that diff. The live check in the design stands.

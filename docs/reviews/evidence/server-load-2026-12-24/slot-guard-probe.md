# Probe: launches prepared for nothing (2026-12-24, main @ 356fc43f, task machine, Node 24)

Append to a copy of `src/server/tracker/engine.test.mjs`, run with `--import ./scripts/testSandbox.mjs --test --test-name-pattern=PROBE`, delete the copy.
Launches are stubbed (every one refused for want of a slot): this counts attempts, not CPU. `box.free = true` is what the engine is told when machines are on.

```js
for (const [name, machines] of [["guard works (no machines)", false], ["machines on, all busy", true]]) test("PROBE " + name, async (t) => {
  const { w, box } = await waitingForSlot(t, 200);
  box.free = machines;
  await w.engine.dispatchDue();
  const one = w.launches.length;
  w.launches.length = 0;
  for (let m = 0; m < 60; m++) { w.now += 60_000; if (m % 6 === 0) await w.engine.jobEnded({ id: "job_chat" + m, status: "done" }); await w.engine.dispatchDue(); }
  console.log(name, one, w.launches.length);
});
```

| 200 rows waiting, box full, a pass a minute, a chat task ending every 6 minutes | one pass | one hour |
|---|---|---|
| guard works | 0 | 0 |
| machines on, all busy | 20 | 1,200 (20 a minute) |

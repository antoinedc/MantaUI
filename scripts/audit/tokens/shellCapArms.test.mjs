import { test } from "node:test";
import assert from "node:assert/strict";
import { renderShellCapArms, shellCapStampOfSession, splitByShellCapArm } from "./shellCapArms.mjs";

const meta = (arm, extra = {}) => JSON.stringify({ manta: arm ? { shellCap: arm, ...extra } : {} });

test("the stamp of a session is read from its metadata; no arm, a bad value or unreadable metadata is no stamp", () => {
  assert.deepEqual(shellCapStampOfSession(meta("on", { shellCapTask: "t1", shellCapRound: "r1", shellCapItem: "itm_1" })), { arm: "on", task: "t1", round: "r1", item: "itm_1" });
  assert.deepEqual(shellCapStampOfSession({ manta: { shellCap: "off" } }), { arm: "off", task: null, round: null, item: null });
  assert.equal(shellCapStampOfSession(meta(null)), null);
  assert.equal(shellCapStampOfSession(JSON.stringify({ manta: { shellCap: "maybe" } })), null);
  assert.equal(shellCapStampOfSession("{not json"), null);
  assert.equal(shellCapStampOfSession(undefined), null);
});

test("per arm and per JOB: a job's resumed sessions, subagents and follow-up round count once; cost and calls are the job's sum; other tools and unstamped sessions are left out", () => {
  const metas = {
    a1: meta("on", { shellCapTask: "jobA", shellCapRound: "jobA" }), // job A, first session
    a1resumed: meta("on", { shellCapTask: "jobA", shellCapRound: "jobA" }), // …resumed: a new session of the same job
    a1sub: meta("on", { shellCapTask: "jobA", shellCapRound: "jobA" }), // …a subagent that inherited the stamp
    a2: meta("on", { shellCapTask: "jobB", shellCapRound: "jobB" }),
    b1: meta("off", { shellCapTask: "jobC", shellCapRound: "jobC" }),
    chat: meta(null),
  };
  const reqs = [
    { s: "a1", cost: 1 }, { s: "a1resumed", cost: 1 }, { s: "a1sub", cost: 1 }, { s: "a2", cost: 3 }, // on: 4 calls, $6, 2 jobs
    { s: "b1", cost: 6 }, { s: "b1", cost: 2 }, { s: "b1", cost: 2 }, { s: "b1", cost: 2 }, // off: 4 calls, $12, 1 job
    { s: "chat", cost: 100 },
  ];
  const tools = [
    { s: "a1", seq: 1, name: "shell", out: 12_000 }, { s: "a2", seq: 1, name: "bash", out: 8_000 },
    { s: "b1", seq: 1, name: "shell", out: 50_000 },
    { s: "a1", seq: 2, name: "read", out: 99_999 }, { s: "chat", seq: 1, name: "shell", out: 77_777 },
  ];
  const arms = splitByShellCapArm({ reqs, tools, metaOf: (sid) => metas[sid], carry: (_s, _seq, chars) => chars / 1000 });
  assert.deepEqual(arms.on, { jobs: 2, calls: 4, usd: 6, usdPerJob: 3, callsPerJob: 2, shellResults: 2, shellChars: 20_000, shellCarryUsd: 20, items: 0, rounds: 0, roundsPerItem: 0 });
  assert.deepEqual(arms.off, { jobs: 1, calls: 4, usd: 12, usdPerJob: 12, callsPerJob: 4, shellResults: 1, shellChars: 50_000, shellCarryUsd: 50, items: 0, rounds: 0, roundsPerItem: 0 });
  assert.match(renderShellCapArms(arms).join("\n"), /on vs off: \$\/job -75\.0%, calls\/job -50\.0%/);
});

test("a session with an arm but no task key takes its nearest ancestor's task, else it is its own job", () => {
  const metas = { top: meta("on", { shellCapTask: "T" }), kid: meta("on"), loose1: meta("off"), loose2: meta("off") };
  const parents = { kid: "top" };
  const reqs = ["top", "kid", "loose1", "loose2"].map((s) => ({ s, cost: 1 }));
  const arms = splitByShellCapArm({ reqs, tools: [], metaOf: (sid) => metas[sid], parentOf: (sid) => parents[sid] ?? null, carry: () => 0 });
  assert.equal(arms.on.jobs, 1, "top and kid are one job");
  assert.equal(arms.off.jobs, 2, "two unrelated stamped sessions are two jobs");
});

test("the report gives a 95% interval for each on-vs-off figure, resampling jobs ($, calls) and tracker items (rounds)", () => {
  const stamp = (arm, task, item, round) => meta(arm, { shellCapTask: task, shellCapRound: round, shellCapItem: item });
  const metas = {
    // on: three jobs of $1 / 1 call each; every job is its own round of its own item (1 round per item)
    on1: stamp("on", "j1", "i1", "j1"), on2: stamp("on", "j2", "i2", "j2"), on3: stamp("on", "j3", "i3", "j3"),
    // off: two jobs of $2 / 2 calls; item i4 has two rounds, item i5 has one
    off1: stamp("off", "j4", "i4", "j4"), off2: stamp("off", "j5", "i4", "j5"), off3: stamp("off", "j6", "i5", "j6"),
  };
  const reqs = [
    { s: "on1", cost: 1 }, { s: "on2", cost: 1 }, { s: "on3", cost: 1 },
    { s: "off1", cost: 1 }, { s: "off1", cost: 1 }, { s: "off2", cost: 1 }, { s: "off2", cost: 1 }, { s: "off3", cost: 1 }, { s: "off3", cost: 1 },
  ];
  const arms = splitByShellCapArm({ reqs, tools: [], metaOf: (sid) => metas[sid], carry: () => 0 });
  assert.deepEqual(arms.samples.on, { usd: [1, 1, 1], calls: [1, 1, 1], rounds: [1, 1, 1] });
  assert.deepEqual(arms.samples.off, { usd: [2, 2, 2], calls: [2, 2, 2], rounds: [2, 1] });
  // $ and calls are constant per job, so their interval has no width: the printed bounds are the point value (-50%).
  // Rounds: off has two items of 2 and 1 rounds, so a resample's mean is 1, 1.5 or 2 (1 / 1.5 / 2 against on's constant 1):
  // the ratio is at best 1/2 - 1 = -50% and at worst 1/1 - 1 = 0%, and those are the interval's ends.
  const text = renderShellCapArms(arms).join("\n");
  assert.match(text, /95% CI of on vs off[^\n]*\$\/job -50\.0%…-50\.0%, calls\/job -50\.0%…-50\.0%, rounds\/item -50\.0%…\+0\.0%/);
});

test("rounds per tracker item, per arm: a round is one job record (its resumed sessions and subagents count once); an item is a tracker item", () => {
  const stamp = (arm, item, round) => meta(arm, { shellCapTask: round, shellCapRound: round, shellCapItem: item });
  const metas = {
    on1: stamp("on", "itm_1", "r1"), on1b: stamp("on", "itm_1", "r1"), on2: stamp("on", "itm_1", "r2"), on3: stamp("on", "itm_2", "r3"), // 3 rounds over 2 items
    off1: stamp("off", "itm_3", "r4"), off2: stamp("off", "itm_3", "r5"), off3: stamp("off", "itm_3", "r6"), off4: stamp("off", "itm_4", "r7"), // 4 rounds over 2 items
    plain: meta("off", { shellCapTask: "r8", shellCapRound: "r8" }), // a job with no tracker item has no rounds
  };
  const arms = splitByShellCapArm({ reqs: Object.keys(metas).map((s) => ({ s, cost: 1 })), tools: [], metaOf: (sid) => metas[sid], carry: () => 0 });
  assert.deepEqual([arms.on.rounds, arms.on.items, arms.on.roundsPerItem], [3, 2, 1.5]);
  assert.deepEqual([arms.off.rounds, arms.off.items, arms.off.roundsPerItem], [4, 2, 2]);
  assert.match(renderShellCapArms(arms).join("\n"), /rounds\/item -25\.0%/);
});

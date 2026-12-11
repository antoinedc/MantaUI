import { test } from "node:test";
import assert from "node:assert/strict";
import { makeLive, job, NOW, HOUR, DAY } from "./liveKit.mjs";
import { urlsIn } from "./links.mjs";

const run = async (spec, fn) => {
  const w = makeLive(spec);
  try {
    await fn(w);
  } finally {
    w.close();
  }
};
const finished = (id, over = {}) => job(id, { status: "done", finishedAt: NOW - HOUR, branch: `agent/${id}`, worktree: `/wt/${id}`, ...over });
const pr = (n) => ({ ok: true, prs: [{ number: n, title: `Fix ${n}`, url: `https://github.com/o/r/pull/${n}`, state: "merged" }] });

test("a finished job with a branch asks the forge once for the pull requests of that head, and the answer becomes a forge link", async () => {
  await run({ jobs: [finished("j1")], forge: () => pr(12) }, async (w) => {
    w.topic("t_a", { messages: ["m1"] });
    w.live.linkJob("j1", "t_a", NOW - 2 * HOUR);
    const r = await w.engine.refreshLinks("t_a");
    assert.deepEqual(w.rec.forge, [{ cwd: "/wt/j1", branch: "agent/j1" }]);
    assert.deepEqual(w.live.linksOf("t_a").map((l) => ({ ...l })), [{ kind: "pr", url: "https://github.com/o/r/pull/12", label: "#12 Fix 12", source: "forge" }]);
    assert.equal(r.rateLimited, false);
  });
});

test("the forge is asked at most every ten minutes while the topic is not Done, and once more at Done", async () => {
  await run({ jobs: [finished("j1")], forge: () => pr(12) }, async (w) => {
    w.topic("t_a", { messages: ["m1"] });
    w.live.linkJob("j1", "t_a", NOW - 2 * HOUR);
    await w.engine.linkSweep();
    await w.engine.linkSweep();
    assert.equal(w.rec.forge.length, 1, "cached");
    w.clock.now += 9 * 60_000;
    await w.engine.linkSweep();
    assert.equal(w.rec.forge.length, 1, "inside the window");
    w.clock.now += 2 * 60_000;
    await w.engine.linkSweep();
    assert.equal(w.rec.forge.length, 2, "past ten minutes");
    w.live.setDone({ id: "t_a", at: w.clock.now, kind: "done" });
    await w.engine.linkSweep();
    assert.equal(w.rec.forge.length, 3, "once more at Done");
    await w.engine.linkSweep();
    w.clock.now += DAY;
    await w.engine.linkSweep();
    assert.equal(w.rec.forge.length, 3, "and no more after that");
  });
});

test("a rate-limited answer keeps what is cached and is asked again at the next window", async () => {
  let limited = false;
  await run({ jobs: [finished("j1")], forge: () => (limited ? { rateLimited: true } : pr(12)) }, async (w) => {
    w.topic("t_a", { messages: ["m1"] });
    w.live.linkJob("j1", "t_a", NOW - 2 * HOUR);
    await w.engine.refreshLinks("t_a");
    limited = true;
    const r = await w.engine.refreshLinks("t_a", { final: true });
    assert.equal(r.rateLimited, true);
    assert.equal(w.live.linksOf("t_a").length, 1, "the cached link stays");
    assert.equal(w.live.linkCheck("t_a").final, 0, "a check that could not be made does not count as the final one");
  });
});

test("a forge that can't answer (no forge, not connected, nothing pushed) leaves no link: nothing is invented", async () => {
  await run({ jobs: [finished("j1")], forge: () => ({ ok: false, reason: "not_connected" }) }, async (w) => {
    w.topic("t_a", { messages: ["m1"] });
    w.live.linkJob("j1", "t_a", NOW - 2 * HOUR);
    await w.engine.refreshLinks("t_a");
    assert.deepEqual(w.live.linksOf("t_a"), []);
  });
  await run({ jobs: [finished("j1")], forge: () => ({ ok: true, prs: [] }) }, async (w) => {
    w.topic("t_a", { messages: ["m1"] });
    w.live.linkJob("j1", "t_a", NOW - 2 * HOUR);
    w.live.replaceLinks("t_a", "forge", [{ kind: "pr", url: "https://github.com/o/r/pull/1", label: "stale" }]);
    await w.engine.refreshLinks("t_a");
    assert.deepEqual(w.live.linksOf("t_a"), [], "a branch with no pull request any more has no link");
  });
});

test("a job that is still running, or has no branch, asks nothing", async () => {
  await run({ jobs: [job("run", { branch: "agent/run", worktree: "/wt/run" }), finished("nobranch", { branch: undefined })], forge: () => pr(1) }, async (w) => {
    w.topic("t_a", { messages: ["m1"] });
    w.live.linkJob("run", "t_a", NOW);
    w.live.linkJob("nobranch", "t_a", NOW);
    await w.engine.refreshLinks("t_a");
    assert.equal(w.rec.forge.length, 0);
  });
});

test("URLs in an agent's report are kept apart (source report), labelled as the report's, and never read as deployed", async () => {
  const j = finished("j1", { result: "Done. See https://staging.example.com/addresses and the PR https://github.com/o/r/pull/5." });
  await run({ jobs: [j], forge: () => ({ ok: false, reason: "no_forge" }) }, async (w) => {
    w.topic("t_a", { messages: ["m1"] });
    w.live.linkJob("j1", "t_a", NOW - 2 * HOUR);
    await w.engine.refreshLinks("t_a");
    assert.deepEqual(w.live.linksOf("t_a").map((l) => [l.kind, l.url, l.source, l.label]).sort(), [
      ["pr", "https://github.com/o/r/pull/5", "report", "Link in the agent's report"],
      ["url", "https://staging.example.com/addresses", "report", "Link in the agent's report"],
    ]);
    assert.deepEqual(urlsIn("a https://x.io/a, b (https://y.io/b)."), ["https://x.io/a", "https://y.io/b"]);
  });
});

test("a forge that never answers does not hang a refresh: the budget ends it and the cache stays", async () => {
  await run({ jobs: [finished("j1")], forge: () => new Promise(() => {}) }, async (w) => {
    w.topic("t_a", { messages: ["m1"] });
    w.live.linkJob("j1", "t_a", NOW - 2 * HOUR);
    const r = await w.engine.refreshLinks("t_a", { budgetMs: 20 });
    assert.equal(r.rateLimited, true);
  });
});

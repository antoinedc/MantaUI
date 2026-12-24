// W7, the load gate (spec 2026-12-18-work-modes-backend §8 A9.2 and A9.4, §9): ONE test over every work-modes read and write at ten times today's volume, composed
// as the box composes them (loadWorld.mjs). It reports each read's p95 cold and from cache, each write's time, and the main thread's event-loop delay while a burst
// of reads runs together, and FAILS if any read is over 10 ms p95 cold (or a cached read over 1 ms), if any write is (spec §9.5: writers are small; a write holds the main
// thread just as a read does), or if 100 writes to one project send more than 2 hints. The event-loop figures are reported, not judged: they depend on the burst's shape.
//
// Measured on a Freestyle VM, never on the shared dev box: `WORK_TIMING=1 node --test src/server/work/loadGate.test.mjs`. Without it only the always-on check runs: the
// world builds, and every channel and every writer answers once, so the harness can't rot.
import { test } from "node:test";
import assert from "node:assert/strict";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { setImmediate as nextTurn, setTimeout as sleep } from "node:timers/promises";
import { artifactId, buildLoadWorld } from "./loadWorld.mjs";
import { projectOfIndex, SCALE_PROJECTS } from "./scaleFixture.mjs";

const NOW = 1_800_000_000_000;
const MEASURE = process.env.WORK_TIMING === "1";
const COLD_MS = 10;
const WARM_MS = 1;
const WRITE_MS = 10;
const COLD_RUNS = 100;
const WARM_RUNS = 300;
const WARMUP_RUNS = 20; // cold calls made before the counted ones: the box is a long-lived process, and the first requests after a boot are not its p95
const WRITE_RUNS = 200;
const CLIENTS = 8;
const ITEMS = 9_000;

const sorted = (xs) => [...xs].sort((a, b) => a - b);
const p95 = (xs) => sorted(xs)[Math.ceil(xs.length * 0.95) - 1];
const median = (xs) => sorted(xs)[xs.length >> 1];
const ms = (n) => `${n.toFixed(n < 10 ? 2 : 1)}`;
const timed = async (fn) => { const t0 = process.hrtime.bigint(); const out = await fn(); return [Number(process.hrtime.bigint() - t0) / 1e6, out]; };

/**
 * Every read the screens make, by channel. `prep(i)` makes the next call cold (it moves what the read is cached against; it is not timed), `args(i)` are the
 * call's input; `cached: false` is a read that is not memoized by design (a row by key, a stat), which has a cold budget only.
 */
function readsOf(w) {
  const { handlers: rpc, versions, needsStamp, churn } = w;
  const touch = (i) => { versions.touch([projectOfIndex(i)]); };
  const status = (i) => { needsStamp.n += 1; touch(i); };
  const artifacts = (i) => churn(projectOfIndex(i));
  const spread = (i) => ({ project: projectOfIndex(i) });
  const read = (name, channel, args, prep, { cached = true } = {}) => ({ name, call: (i) => rpc[channel](args(i)), prep, cached });
  const itemN = (i) => (i * SCALE_PROJECTS + 3) % ITEMS + 1; // (item n belongs to project n % 37)
  const item = (i) => ({ item: `itm_${itemN(i)}` });
  const getOf = (rem) => (i) => ({ id: artifactId(rem + 4 * (1 + (i % 100))) });
  const contextOf = (rem) => (i) => ({ key: `a:${artifactId(rem + 10 * (1 + (i % 100)))}` });
  return [
    read("work:counts", "work:counts", () => ({}), status),
    read("work:home", "work:home", () => ({}), status),
    read("work:overview", "work:overview", () => ({}), status, { cached: false }),
    read("work:project", "work:project", spread, touch),
    read("work:activity (limit 50)", "work:activity", (i) => ({ ...spread(i), limit: 50 }), touch),
    read("work:activity (limit 100)", "work:activity", (i) => ({ ...spread(i), limit: 100 }), touch),
    read("work:activity (since the last look)", "work:activity", (i) => ({ ...spread(i), after: NOW - 6 * 3_600_000, limit: 100 }), touch),
    read("work:item", "work:item", item, (i) => versions.touch([projectOfIndex(itemN(i))])),
    read("artifacts:ready (box)", "artifacts:ready", () => ({}), artifacts),
    read("artifacts:ready (project)", "artifacts:ready", spread, artifacts),
    read("artifacts:all (box)", "artifacts:all", () => ({}), artifacts),
    read("artifacts:all (project)", "artifacts:all", (i) => ({ projects: [projectOfIndex(i)] }), artifacts),
    read("artifacts:all (project, two kinds)", "artifacts:all", (i) => ({ projects: [projectOfIndex(i)], kinds: ["file", "link"] }), artifacts),
    read("artifacts:all (page 2, box)", "artifacts:all", () => ({ before: `${NOW - 50 * 60_000}:${artifactId(50)}` }), artifacts),
    read("artifacts:get (text)", "artifacts:get", getOf(0), null, { cached: false }),
    read("artifacts:get (report)", "artifacts:get", getOf(3), null, { cached: false }),
    read("artifacts:get (file)", "artifacts:get", getOf(2), null, { cached: false }),
    read("artifacts:get (link)", "artifacts:get", getOf(1), null, { cached: false }),
    read("needs:context (written)", "needs:context", contextOf(0), null, { cached: false }),
    read("needs:context (agent's own words)", "needs:context", contextOf(5), null, { cached: false }),
    read("needs:context (not written yet)", "needs:context", contextOf(1), null, { cached: false }),
  ];
}

/** Event-loop delay (the main thread's block) while `fn` runs. The 1 ms probe timer means an idle loop reads about 1 ms. */
async function loopDelay(fn) {
  const probe = monitorEventLoopDelay({ resolution: 1 });
  probe.enable();
  await sleep(20); // (the probe needs a first tick of its own, or a block right at the start is not seen)
  const t0 = performance.now();
  await fn();
  const wallMs = performance.now() - t0;
  await sleep(20); // (a delay is recorded when the probe's timer finally fires)
  probe.disable();
  return { wallMs, maxMs: probe.max / 1e6, p99Ms: probe.percentile(99) / 1e6, meanMs: probe.mean / 1e6 };
}

/** Every read of every project at once: what a burst of clients (or one screen opening on a big box) asks. */
function burstCalls(w) {
  const rpc = w.handlers;
  const calls = [() => rpc["work:counts"]({}), () => rpc["work:home"]({}), () => rpc["artifacts:ready"]({}), () => rpc["artifacts:all"]({})];
  for (let i = 0; i < SCALE_PROJECTS; i++) {
    const project = projectOfIndex(i);
    calls.push(() => rpc["work:project"]({ project }), () => rpc["work:activity"]({ project, limit: 50 }), () => rpc["work:item"]({ item: `itm_${(i * SCALE_PROJECTS + 3) % ITEMS + 1}` }),
      () => rpc["artifacts:ready"]({ project }), () => rpc["artifacts:all"]({ projects: [project] }));
  }
  return calls;
}
const coldBox = (w) => { w.versions.touch([]); w.needsStamp.n += 1; w.churn("proj-0"); };

/** `clients` take turns: each runs its share of `calls` and yields to the loop between them, as requests arriving separately do. */
async function interleaved(calls, clients, { alongside = null } = {}) {
  const lanes = Array.from({ length: clients }, (_, c) => calls.filter((_, i) => i % clients === c));
  const runLane = async (lane) => { for (const call of lane) { await call(); await nextTurn(); } };
  await Promise.all([...lanes.map(runLane), ...(alongside ? [alongside()] : [])]);
}

test("the load world builds and every channel and writer answers once", async (t) => {
  const w = buildLoadWorld({ now: NOW, runsInWindow: 20_000 });
  t.after(() => w.close());
  await w.warmTracker();
  const count = (sql, ...a) => w.handle.get(sql, ...a).n;
  assert.equal(count("SELECT COUNT(*) AS n FROM artifact"), 10_000);
  assert.equal(count("SELECT COUNT(*) AS n FROM context_text"), 2_000);
  assert.equal(count("SELECT COUNT(DISTINCT kind) AS n FROM artifact"), 4);
  for (const r of readsOf(w)) {
    const out = await r.call(1);
    assert.ok(out && typeof out === "object", `${r.name} answered`);
  }
  const home = await w.handlers["work:home"]({});
  assert.equal(home.projects.length, SCALE_PROJECTS);
  assert.equal((await w.handlers["work:project"]({ project: "proj-3" })).project, "proj-3");
  assert.equal((await w.handlers["artifacts:get"]({ id: artifactId(4) })).availability, "available", "a text artifact has its body");
  assert.equal((await w.handlers["artifacts:get"]({ id: artifactId(2) })).availability, "available", "a file artifact has its file");
  assert.equal((await w.handlers["needs:context"]({ key: `a:${artifactId(10)}` })).state, "written");
  // the writers: each leaves what it should in the store
  const runs = count("SELECT COUNT(*) AS n FROM item_run");
  for (const i of [0, 1, 2]) assert.ok((await w.writers.bind(i)).item.id, `bind ${i} gives the run an item`); // named, continues, filed
  assert.equal(count("SELECT COUNT(*) AS n FROM item_run"), runs + 3);
  assert.deepEqual(w.handle.all("SELECT how FROM item_run WHERE job_id LIKE 'job_load_%' ORDER BY rowid").map((r) => r.how), ["named", "continues", "filed"]);
  assert.equal((await w.writers.end()).ended, true);
  const artifacts = count("SELECT COUNT(*) AS n FROM artifact");
  assert.equal((await w.writers.artifact(1)).created, true);
  assert.equal(count("SELECT COUNT(*) AS n FROM artifact"), artifacts + 1);
  const [first, second] = w.readyIds(2);
  assert.equal((await w.writers.seen(first)).row.ready, false);
  assert.equal((await w.writers.dismiss(second)).row.ready, false);
  assert.ok((await w.writers.looked("proj-1", NOW - 1000)).lastLookedAt >= NOW - 1000);
});

test(`A9.2 + A9.4 the load gate: every work-modes read and write at ten times today's volume (reads ≤ ${COLD_MS} ms p95 cold, ≤ ${WARM_MS} ms cached, writes ≤ ${WRITE_MS} ms)`, { skip: !MEASURE && "measured on a Freestyle VM: WORK_TIMING=1" }, async (t) => {
  const over = [];
  const lines = [];
  // (the live store has 48 % of its watched items chased within 48 h; 100 % is the worst case)
  for (const { inWindow, chased } of [{ inWindow: 5_000, chased: 0.5 }, { inWindow: 20_000, chased: 0.5 }, { inWindow: 20_000, chased: 1 }]) {
    const w = buildLoadWorld({ now: NOW, runsInWindow: inWindow, chased });
    try {
    await w.warmTracker();
    const label = `${inWindow}, ${Math.round((w.chasedItems / w.watched) * 100)}% chased`;
    const head = `[load ${inWindow} runs in the 7-day window of 50k · 157k+ events · 9k items (${w.watched} watched, ${w.chasedItems} chased in the last 48 h) · 10k artifacts]`;
    lines.push("", head);

    // ---- reads: p95 cold (each call after what a write would have moved) and cached (the same call again) ----
    lines.push(`${"read".padEnd(40)} ${"cold p95".padStart(9)} ${"median".padStart(8)} ${"max".padStart(8)} ${"cached p95".padStart(11)}`);
    for (const r of readsOf(w)) {
      for (let i = -WARMUP_RUNS; i < 0; i++) { r.prep?.(i + WARMUP_RUNS + 1000); await r.call(i + WARMUP_RUNS + 1000); } // (opens statements, warms the page cache and the JIT: not counted)
      const cold = [];
      for (let i = 1; i <= COLD_RUNS; i++) {
        r.prep?.(i);
        cold.push((await timed(() => r.call(i)))[0]);
      }
      let cachedText = "n/a (a row by key)";
      if (r.cached) {
        await r.call(1);
        const warm = [];
        for (let i = 0; i < WARM_RUNS; i++) warm.push((await timed(() => r.call(1)))[0]);
        cachedText = ms(p95(warm)).padStart(7) + " ms";
        if (p95(warm) > WARM_MS) over.push(`${label}: ${r.name} cached p95 ${ms(p95(warm))} ms > ${WARM_MS} ms`);
      }
      if (p95(cold) > COLD_MS) over.push(`${label}: ${r.name} cold p95 ${ms(p95(cold))} ms > ${COLD_MS} ms`);
      lines.push(`${r.name.padEnd(40)} ${(`${ms(p95(cold))} ms`).padStart(9)} ${(`${ms(median(cold))} ms`).padStart(8)} ${(`${ms(Math.max(...cold))} ms`).padStart(8)} ${cachedText.padStart(11)}`);
    }

    // ---- writes: one call each, the way the box makes it (a launch, a run ending, a file sent, a Ready row seen or dismissed, the mark) ----
    const writes = { "run binding (named / continues / filed)": [], "run end": [], "artifact recording": [], "artifacts:seen": [], "artifacts:dismiss": [], "work:looked": [] };
    const ready = w.readyIds(2 * WRITE_RUNS);
    assert.ok(ready.length >= 2 * WRITE_RUNS, `the fixture has ${2 * WRITE_RUNS} Ready rows to mark (${ready.length})`);
    for (let i = 0; i < WRITE_RUNS; i++) {
      writes["run binding (named / continues / filed)"].push((await timed(() => w.writers.bind(i)))[0]);
      writes["artifact recording"].push((await timed(() => w.writers.artifact(i)))[0]);
      writes["artifacts:seen"].push((await timed(() => w.writers.seen(ready[i])))[0]);
      writes["artifacts:dismiss"].push((await timed(() => w.writers.dismiss(ready[WRITE_RUNS + i])))[0]);
      writes["work:looked"].push((await timed(() => w.writers.looked(projectOfIndex(i), NOW - 1000 + i)))[0]);
      writes["run end"].push((await timed(() => w.writers.end()))[0]);
    }
    lines.push("", `${"write".padEnd(40)} ${"p95".padStart(9)} ${"median".padStart(8)} ${"max".padStart(8)}`);
    for (const [name, xs] of Object.entries(writes)) if (p95(xs) > WRITE_MS) over.push(`${label}: ${name} p95 ${ms(p95(xs))} ms > ${WRITE_MS} ms`);
    for (const [name, xs] of Object.entries(writes)) lines.push(`${name.padEnd(40)} ${(`${ms(p95(xs))} ms`).padStart(9)} ${(`${ms(median(xs))} ms`).padStart(8)} ${(`${ms(Math.max(...xs))} ms`).padStart(8)}`);

    // ---- the main thread: event-loop delay while a burst of reads runs together ----
    const idle = await loopDelay(() => sleep(300));
    coldBox(w);
    const same = await loopDelay(() => Promise.all(burstCalls(w).map((call) => call())));
    coldBox(w);
    const spread = await loopDelay(() => interleaved(burstCalls(w), CLIENTS));
    coldBox(w);
    let writesDone = 0;
    const mixed = await loopDelay(() => interleaved(burstCalls(w), CLIENTS, {
      alongside: async () => { for (let i = 0; i < 60; i++) { await w.writers.bind(i); await w.writers.artifact(i); writesDone += 2; await nextTurn(); await w.writers.end(); writesDone += 1; await nextTurn(); } },
    }));
    const calls = burstCalls(w).length;
    lines.push("", `event-loop delay (1 ms probe; idle ${ms(idle.maxMs)} ms max)       ${"max".padStart(8)} ${"p99".padStart(8)} ${"mean".padStart(8)} ${"wall".padStart(9)}`);
    for (const [name, d] of [[`${calls} cold reads in one tick`, same], [`${calls} cold reads, ${CLIENTS} clients taking turns`, spread], [`same + ${writesDone} writes alongside`, mixed]]) {
      lines.push(`${name.padEnd(51)} ${(`${ms(d.maxMs)} ms`).padStart(8)} ${(`${ms(d.p99Ms)} ms`).padStart(8)} ${(`${ms(d.meanMs)} ms`).padStart(8)} ${(`${ms(d.wallMs)} ms`).padStart(9)}`);
    }

    // ---- A9.4: a hundred writes to one project send at most two hints of each kind ----
    await sleep(1_200); // (a trailing hint from the writes above goes out first)
    w.hints.length = 0;
    const target = "proj-5";
    for (let i = 0; i < 100; i++) {
      if (i % 2) await w.writers.looked(target, NOW - 500 + i); else w.churn(target); // (50 moves of the mark, 50 artifacts recorded)
    }
    await sleep(1_200);
    const sent = (kind) => w.hints.filter((e) => e.kind === kind && (e.payload.project === target || e.payload.projects?.[0] === target)).length;
    lines.push("", `100 writes to ${target}: ${sent("work.changed")} work.changed hint(s), ${sent("artifacts.changed")} artifacts.changed hint(s) (at most 2 each)`);
    if (sent("work.changed") > 2) over.push(`${label}: 100 writes to one project sent ${sent("work.changed")} work.changed hints (> 2)`);
    if (sent("artifacts.changed") > 2) over.push(`${label}: 100 writes to one project sent ${sent("artifacts.changed")} artifacts.changed hints (> 2)`);
    } finally { w.close(); }
  }
  console.log(lines.join("\n"));
  assert.deepEqual(over, []); // (everything is measured and printed first, so one slow read doesn't hide the others)
});

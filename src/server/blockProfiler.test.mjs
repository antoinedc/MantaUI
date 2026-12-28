// The real mechanism, in a real child process: the watchdog worker, an inspector session on the frozen main thread, the profile file.
// (The reported length is the 3 s spin minus what starting the profiler cost, so it reads 2.x or 3.x.)
// Thresholds are scaled down (a "freeze" is a few hundred ms) so the cases stay fast; the production values are the defaults.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const MODULE = pathToFileURL(new URL("./blockProfiler.mjs", import.meta.url).pathname).href;
const WORKER = new URL("./blockWatchdog.worker.mjs", import.meta.url).href;
const BASE = { thresholdMs: 500, startAfterMs: 200, heartbeatMs: 50, pollMs: 50, maxWindowMs: 5000, samplingIntervalUs: 1000, limits: { minFreeBytes: 0 } };

/**
 * The real watchdog worker, which also leaves a mark once the profiler it started is running: the only thing a frozen thread can look for.
 * How long that start takes depends on the machine (over 1 s on a loaded one), so no fixed freeze length is sure to be sampled.
 */
async function markingWorker(tmp, mark) {
  const file = join(tmp, "marking.worker.mjs");
  await writeFile(file, `
    import { Session } from "node:inspector";
    import { writeFileSync } from "node:fs";
    const post = Session.prototype.post;
    Session.prototype.post = function (method, params, done) {
      return post.call(this, method, params, (...answer) => {
        if (method === "Profiler.start") writeFileSync(${JSON.stringify(mark)}, "");
        done(...answer);
      });
    };
    await import(${JSON.stringify(WORKER)});
  `);
  return pathToFileURL(file).href;
}

/**
 * Run a child that starts the profiler and then freezes its own main thread for each of `spins` ms (a function called busySpinForTest).
 * `untilSampled`: each freeze also lasts until the profiler has been sampling it for a while, and the next one waits for its log line.
 */
async function run({ spins, options = {}, env = {}, untilSampled = false }) {
  const tmp = await mkdtemp(join(tmpdir(), "blockprofiler-"));
  const dir = join(tmp, "profiles"); // does not exist yet: the profiler creates it
  const mark = join(tmp, "sampling");
  const workerUrl = untilSampled ? await markingWorker(tmp, mark) : undefined;
  const code = `
    import { existsSync, rmSync } from "node:fs";
    import { startBlockProfiler } from ${JSON.stringify(MODULE)};
    let logged = 0;
    const out = (l) => { if (l.startsWith("[cpu-profile] main thread")) logged++; console.log(l); };
    const cfg = JSON.parse(process.env.CFG);
    const stop = startBlockProfiler({ ...cfg, log: out, warn: out, ...(cfg.workerUrl ? { workerUrl: new URL(cfg.workerUrl) } : {}) });
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const rows = { rows: Array.from({ length: 1500 }, (_, i) => ({ id: i, name: "row" + i, tags: ["a", "b"] })) };
    function busySpinForTest(ms) {
      const t = Date.now(); let n = 0, sampledAt = 0;
      const sampled = () => { if (!sampledAt && existsSync(cfg.mark)) sampledAt = Date.now(); return sampledAt && Date.now() - sampledAt >= 600; };
      while (Date.now() - t < ms || (cfg.mark && !sampled() && Date.now() - t < 20000)) n += JSON.parse(JSON.stringify(rows)).rows.length;
      return n;
    }
    await sleep(400);
    for (const [i, ms] of cfg.spins.entries()) {
      if (cfg.mark) rmSync(cfg.mark, { force: true });
      busySpinForTest(ms);
      await sleep(700);
      for (const t = Date.now(); cfg.mark && logged <= i && Date.now() - t < 10000; ) await sleep(50);
    }
    await sleep(600);
    stop();
    console.log("child-done");
    process.exit(0);
  `;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], {
    encoding: "utf8",
    timeout: 60_000,
    env: { ...process.env, ...env, CFG: JSON.stringify({ ...BASE, ...options, dir, spins, workerUrl, mark: untilSampled ? mark : null }) },
  });
  assert.equal(r.status, 0, `child failed: ${r.stderr}\n${r.stdout}`);
  assert.match(r.stdout, /child-done/);
  const files = (await readdir(dir).catch(() => [])).filter((n) => n.endsWith(".cpuprofile"));
  const lines = r.stdout.split("\n").filter((l) => l.startsWith("[cpu-profile]"));
  return { dir, files, lines };
}

test("a freeze past the threshold writes a profile that names the function that froze the thread, and logs one line about it", async () => {
  const { dir, files, lines } = await run({ spins: [3000] });
  assert.equal(files.length, 1, `files: ${files}`);
  assert.match(files[0], /^cpu-\d{8}T\d{6}Z-\d+ms\.cpuprofile$/);
  const profile = JSON.parse(await readFile(join(dir, files[0]), "utf8"));
  assert.ok(profile.nodes.some((n) => n.callFrame.functionName === "busySpinForTest"), `the frozen function is in the profile; it has: ${[...new Set(profile.nodes.map((n) => n.callFrame.functionName))]}; log: ${lines}`);
  assert.equal(lines.length, 1, lines.join("\n"));
  assert.match(lines[0], /^\[cpu-profile\] main thread frozen [23]\.\d+s(?: \(starting the profiler cost \d+ms, not counted\))?; sampled .*top self time: busySpinForTest /);
  assert.equal((await stat(join(dir, files[0]))).mode & 0o777, 0o600);
  assert.equal((await stat(dir)).mode & 0o777, 0o700);
});

test("a freeze under the threshold leaves no file and no line, and a healthy process leaves nothing at all", async () => {
  const short = await run({ spins: [300] });
  assert.deepEqual(short.files, []);
  assert.deepEqual(short.lines, []);
  const idle = await run({ spins: [] });
  assert.deepEqual(idle.files, []);
  assert.deepEqual(idle.lines, []);
});

test("no budget: two freezes 1 s apart are both profiled, two files and two lines, none saying cap or cooldown", async () => {
  const { files, lines } = await run({ spins: [1200, 1200], untilSampled: true });
  assert.equal(files.length, 2, `files: ${files}\n${lines.join("\n")}`);
  assert.equal(lines.length, 2, lines.join("\n"));
  for (const l of lines) assert.match(l, /^\[cpu-profile\] main thread frozen \d+\.\ds.*top self time: .*file=.*\.cpuprofile/);
  assert.equal(lines.some((l) => /cap|cooldown|not profiled/.test(l)), false);
});

test("with no room on the disk only the file is skipped: the profiler still samples and the summary line is logged", async () => {
  const { files, lines } = await run({ spins: [3000], options: { limits: { minFreeBytes: 1e18 } } });
  assert.deepEqual(files, []);
  assert.equal(lines.length, 1, lines.join("\n"));
  assert.match(lines[0], /top self time: busySpinForTest .*file=not written \(no room: free \d+MB at .*needs/);
});

test("MANTA_BLOCK_PROFILER=off starts nothing", async () => {
  const { files, lines } = await run({ spins: [1200], env: { MANTA_BLOCK_PROFILER: "off" } });
  assert.deepEqual(files, []);
  assert.deepEqual(lines, []);
});

test("capture() takes a profile on demand from the worker: the file names the function the thread was busy in, and the line is logged", async () => {
  const dir = join(await mkdtemp(join(tmpdir(), "blockprofiler-cap-")), "profiles");
  const code = `
    import { startBlockProfiler } from ${JSON.stringify(MODULE)};
    const out = (l) => console.log(l);
    const cfg = JSON.parse(process.env.CFG);
    const stop = startBlockProfiler({ ...cfg, log: out, warn: out });
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const rows = { rows: Array.from({ length: 1500 }, (_, i) => ({ id: i, name: "row" + i, tags: ["a", "b"] })) };
    function busySpinForTest(ms) { const t = Date.now(); let n = 0; while (Date.now() - t < ms) n += JSON.parse(JSON.stringify(rows)).rows.length; return n; }
    await sleep(300);
    const first = stop.capture({ seconds: 2, intervalUs: 500 });
    await sleep(500);
    const second = await stop.capture({ seconds: 1, intervalUs: 500 }); // while the first runs
    out("SECOND " + JSON.stringify(second));
    busySpinForTest(1000);
    out("FIRST " + JSON.stringify(await first));
    stop();
    process.exit(0);
  `;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], { encoding: "utf8", timeout: 60_000, env: { ...process.env, CFG: JSON.stringify({ ...BASE, dir }) } });
  assert.equal(r.status, 0, `child failed: ${r.stderr}\n${r.stdout}`);
  const second = JSON.parse(r.stdout.split("\n").find((l) => l.startsWith("SECOND ")).slice(7));
  assert.equal(second.busy, true, r.stdout);
  assert.equal(second.current.kind, "capture");
  const first = JSON.parse(r.stdout.split("\n").find((l) => l.startsWith("FIRST ")).slice(6));
  assert.match(first.file, /^.*cpu-\d{8}T\d{6}Z-2000ms\.cpuprofile$/);
  const profile = JSON.parse(await readFile(first.file, "utf8"));
  assert.ok(profile.nodes.some((n) => n.callFrame.functionName === "busySpinForTest"), r.stdout);
  assert.match(first.line, /^\[cpu-profile\] capture 2s at 500µs.*top self time: .*; 1 freeze during the capture \(\d+\.\ds\)$/);
  assert.ok(r.stdout.split("\n").includes(first.line), "the capture's line is in the journal too");
  assert.equal((await stat(first.file)).mode & 0o777, 0o600);
});

test("capture() with the profiler switched off rejects with the reason instead of doing nothing", async () => {
  const mod = await import(MODULE);
  const stop = mod.startBlockProfiler({ env: { MANTA_BLOCK_PROFILER: "off" } });
  await assert.rejects(() => stop.capture({ seconds: 1, intervalUs: 1000 }), /off \(MANTA_BLOCK_PROFILER=off\)/);
});

test("capture() after the worker has crashed fails at once with the worker-stopped error instead of hanging", async () => {
  const dir = await mkdtemp(join(tmpdir(), "blockprofiler-dead-"));
  const crash = join(dir, "crash.worker.mjs");
  await writeFile(crash, `throw new Error("boom");\n`);
  const mod = await import(MODULE);
  const stop = mod.startBlockProfiler({ dir: join(dir, "profiles"), warn: () => {}, workerUrl: pathToFileURL(crash) });
  await new Promise((r) => setTimeout(r, 1000)); // the worker has thrown and exited
  const t0 = Date.now();
  await assert.rejects(() => stop.capture({ seconds: 1, intervalUs: 1000 }), /the CPU profiler worker stopped/);
  assert.ok(Date.now() - t0 < 1000, `rejected after ${Date.now() - t0} ms`);
  stop();
});

test("capture() whose answer never comes fails at its length plus the margin instead of hanging", async () => {
  const dir = await mkdtemp(join(tmpdir(), "blockprofiler-mute-"));
  const mute = join(dir, "mute.worker.mjs");
  await writeFile(mute, `setInterval(() => {}, 1000);\n`);
  const mod = await import(MODULE);
  const stop = mod.startBlockProfiler({ dir: join(dir, "profiles"), warn: () => {}, workerUrl: pathToFileURL(mute), captureMarginMs: 200 });
  const t0 = Date.now();
  await assert.rejects(() => stop.capture({ seconds: 1, intervalUs: 1000 }), /did not answer within 1s \+ 0\.2s/);
  const took = Date.now() - t0;
  assert.ok(took >= 1100 && took < 3000, `rejected after ${took} ms`);
  stop();
});

// The real mechanism, in a real child process: the watchdog worker, an inspector session on the frozen main thread, the profile file.
// (The reported length is the 3 s spin minus what starting the profiler cost, so it reads 2.x or 3.x.)
// Thresholds are scaled down (a "freeze" is a few hundred ms) so the cases stay fast; the production values are the defaults.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, readdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const MODULE = pathToFileURL(new URL("./blockProfiler.mjs", import.meta.url).pathname).href;
const BASE = { thresholdMs: 500, startAfterMs: 200, heartbeatMs: 50, pollMs: 50, maxWindowMs: 5000, samplingIntervalUs: 1000, minGapMs: 0, limits: { minFreeBytes: 0 } };

/** Run a child that starts the profiler and then freezes its own main thread for each of `spins` ms (a function called busySpinForTest). */
async function run({ spins, options = {}, env = {} }) {
  const dir = join(await mkdtemp(join(tmpdir(), "blockprofiler-")), "profiles"); // does not exist yet: the profiler creates it
  const code = `
    import { startBlockProfiler } from ${JSON.stringify(MODULE)};
    const out = (l) => console.log(l);
    const cfg = JSON.parse(process.env.CFG);
    const stop = startBlockProfiler({ ...cfg, log: out, warn: out });
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const rows = { rows: Array.from({ length: 1500 }, (_, i) => ({ id: i, name: "row" + i, tags: ["a", "b"] })) };
    function busySpinForTest(ms) { const t = Date.now(); let n = 0; while (Date.now() - t < ms) n += JSON.parse(JSON.stringify(rows)).rows.length; return n; }
    await sleep(400);
    for (const ms of cfg.spins) { busySpinForTest(ms); await sleep(700); }
    await sleep(600);
    stop();
    console.log("child-done");
    process.exit(0);
  `;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], {
    encoding: "utf8",
    timeout: 60_000,
    env: { ...process.env, ...env, CFG: JSON.stringify({ ...BASE, ...options, dir, spins }) },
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

test("a second freeze inside the cooldown is not profiled: one file for two freezes, and a line saying the second was not profiled", async () => {
  const { files, lines } = await run({ spins: [1200, 1200], options: { limits: { minFreeBytes: 0, cooldownMs: 60_000 } } });
  assert.equal(files.length, 1, `files: ${files}`);
  assert.equal(lines.length, 2, lines.join("\n"));
  assert.match(lines[0], /main thread frozen \d+\.\ds.*top self time/);
  assert.match(lines[1], /^\[cpu-profile\] main thread frozen 1\.\ds \(not profiled: cooldown\)$/); // the second freeze is not profiled, but it is not silent either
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

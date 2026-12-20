import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { execFile as nodeExecFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { promisify } from "node:util";
import { callerFromStack, installSpawnCounter, programOf, withSpawnSource } from "./spawnCounter.mjs";
import { createLatencyRecorder, MAX_KEYS } from "./latencyStats.mjs";

const require = createRequire(import.meta.url);

/** A recorder stand-in that keeps what was observed. */
function spy() {
  const seen = [];
  return { seen, observe: (kind, name, ms) => seen.push({ kind, name, ms }) };
}

/** A fake clock: every read returns the next value; `fakeCp` calls advance it by `costMs` while the call runs. */
function fakeWorld(costMs) {
  let t = 1000;
  const now = () => t;
  const cp = {
    spawn: (...args) => ((t += costMs), { pid: 7, args }),
    execFile: (...args) => ((t += costMs), { pid: 8, args }),
    exec: (...args) => cp.execFile(...args),
  };
  return { cp, now };
}

test("the synchronous cost of one spawn is recorded under the calling src file and line, and the call passes through unchanged", () => {
  const { cp, now } = fakeWorld(42);
  const rec = spy();
  const origSpawn = cp.spawn;
  installSpawnCounter({ cp, recorder: rec, now });
  assert.notEqual(cp.spawn, origSpawn);
  const holder = { cp };
  const out = holder.cp.spawn("git", ["status"], { cwd: "/x" });
  assert.deepEqual(out, { pid: 7, args: ["git", ["status"], { cwd: "/x" }] });
  assert.equal(rec.seen.length, 1);
  assert.equal(rec.seen[0].kind, "spawn");
  assert.equal(rec.seen[0].ms, 42);
  assert.match(rec.seen[0].name, /^server\/spawnCounter\.test\.mjs:\d+ git$/);
});

test("a throwing call: the error reaches the caller and the failed start is still counted", () => {
  let t = 0;
  const cp = {
    spawn() {
      t += 5;
      throw new TypeError("bad args");
    },
    execFile: () => {},
    exec: () => {},
  };
  const rec = spy();
  installSpawnCounter({ cp, recorder: rec, now: () => t });
  assert.throws(() => cp.spawn("x"), /bad args/);
  assert.equal(rec.seen.length, 1);
  assert.equal(rec.seen[0].ms, 5);
});

test("exec runs execFile through the module object: one start is one sample, not two", () => {
  const { cp, now } = fakeWorld(10);
  const rec = spy();
  installSpawnCounter({ cp, recorder: rec, now });
  cp.exec("git status --short", {}, () => {});
  assert.equal(rec.seen.length, 1);
  assert.match(rec.seen[0].name, /server\/spawnCounter\.test\.mjs:\d+ git$/);
  assert.equal(rec.seen[0].ms, 10);
});

test("a label set with withSpawnSource wins over the stack and follows the async chain", async () => {
  const { cp, now } = fakeWorld(3);
  const rec = spy();
  installSpawnCounter({ cp, recorder: rec, now });
  await withSpawnSource("knowledge/gitRunner.mjs git rev-parse", async () => {
    await new Promise((r) => setTimeout(r, 1));
    cp.spawn("git", ["rev-parse"]);
  });
  cp.spawn("git", ["rev-parse"]);
  assert.equal(rec.seen[0].name, "knowledge/gitRunner.mjs git rev-parse");
  assert.match(rec.seen[1].name, /^server\/spawnCounter\.test\.mjs:\d+ git$/, "outside the label the stack names the caller again");
});

test("the time spent naming the caller is not counted as the cost of the spawn", () => {
  let reads = 0;
  const cp = { spawn: () => ({}), execFile: () => ({}), exec: () => ({}) };
  const rec = spy();
  installSpawnCounter({ cp, recorder: rec, now: () => (reads++ === 0 ? 100 : 100.25) });
  cp.spawn("tmux");
  assert.equal(reads, 2, "the clock is read exactly twice: before and right after the original call");
  assert.equal(rec.seen[0].ms, 0.25);
});

test("promisify(execFile) still resolves {stdout, stderr}, rejects with stdout/stderr on it, and each start is counted once", async () => {
  const real = require("node:child_process");
  const cp = { spawn: real.spawn, execFile: real.execFile, exec: real.exec };
  const rec = spy();
  const uninstall = installSpawnCounter({ cp, recorder: rec });
  const run = promisify(cp.execFile);
  const ok = await run(process.execPath, ["-e", "process.stdout.write('out'); process.stderr.write('err')"]);
  assert.deepEqual(ok, { stdout: "out", stderr: "err" });
  await assert.rejects(run(process.execPath, ["-e", "process.stdout.write('o'); process.stderr.write('e'); process.exit(3)"]), (e) => e.code === 3 && e.stdout === "o" && e.stderr === "e");
  const withChild = run(process.execPath, ["-e", ""]);
  assert.equal(typeof withChild.child.pid, "number", "the promise carries .child as Node's own does");
  await withChild;
  const viaExec = await promisify(cp.exec)(`${JSON.stringify(process.execPath)} -e "process.stdout.write('x')"`);
  assert.equal(viaExec.stdout, "x");
  assert.equal(rec.seen.length, 4);
  assert.ok(rec.seen.every((s) => s.kind === "spawn" && /^server\/spawnCounter\.test\.mjs:\d+ /.test(s.name)));
  uninstall();
  assert.equal(cp.execFile, real.execFile);
});

test("uninstall puts the originals back", () => {
  const { cp, now } = fakeWorld(1);
  const originals = { ...cp };
  const rec = spy();
  const uninstall = installSpawnCounter({ cp, recorder: rec, now });
  uninstall();
  assert.deepEqual(cp, originals);
});

test("callerFromStack: the first src/ frame that is not the seam's own", () => {
  const stack = [
    "Error",
    "    at wrapped (file:///home/u/manta/src/server/spawnCounter.mjs:70:9)",
    "    at spawnRun (file:///home/u/manta/src/server/tmux.mjs:47:15)",
    "    at async poll (file:///home/u/manta/src/server/status.mjs:300:5)",
  ].join("\n");
  assert.equal(callerFromStack(stack), "server/tmux.mjs:47");
  assert.equal(callerFromStack("Error\n    at x (node:internal/child_process:1:1)\n    at y (/home/u/manta/node_modules/simple-git/dist/index.js:5:5)"), null);
  assert.equal(callerFromStack(undefined), null);
});

test("programOf: the program, never the arguments; exec takes the first word of the command line", () => {
  assert.equal(programOf("spawn", ["/usr/bin/git", ["-C", "/secret/dir"]]), "git");
  assert.equal(programOf("execFile", ["tmux", ["list-windows"]]), "tmux");
  assert.equal(programOf("exec", ["git log --oneline"]), "git");
  assert.equal(programOf("spawn", [undefined]), "?");
});

test("the minute's [latency] spawn line: top 12 callers by cost, one decimal, the rest folded", () => {
  const r = createLatencyRecorder();
  for (let i = 0; i < 14; i++) r.observe("spawn", `server/m${i}.mjs:1 git`, 1 + i * 0.5);
  const lines = [];
  r.flush((l) => lines.push(l));
  assert.equal(lines.length, 1);
  const parts = lines[0].split(" | ");
  assert.equal(parts[0], "[latency] spawn 60s");
  assert.equal(parts.length, 1 + 12 + 1);
  assert.equal(parts[1], "server/m13.mjs:1 git n=1 p50=7.5ms p95=7.5ms max=7.5ms sum=7.5ms");
  assert.match(parts[13], /^\(rest\) names=2 n=2 max=1\.5ms sum=2\.5ms$/);
  assert.ok(MAX_KEYS >= 14);
});

test("boot wiring: spawnSeam is index.mjs's first import, and a module imported after it sees the counted spawn (real child_process)", async () => {
  const index = readFileSync(new URL("./index.mjs", import.meta.url), "utf8");
  const firstImport = /^import\s.*$/m.exec(index)[0];
  assert.equal(firstImport, 'import "./spawnSeam.mjs";');

  const script = `
    import "./spawnSeam.mjs";
    import { promisify } from "node:util";
    import { execFile } from "node:child_process";
    import { latency } from "./latencyStats.mjs";
    const run = promisify(execFile); // bound at module level, after the seam, like server modules do
    await run(process.execPath, ["-e", ""]);
    const rows = latency.drain().spawn ?? [];
    console.log(JSON.stringify(rows.map((r) => ({ name: r.name, n: r.n }))));
  `;
  const { stdout } = await promisify(nodeExecFile)(process.execPath, ["--input-type=module", "-e", script], { cwd: new URL(".", import.meta.url).pathname });
  const rows = JSON.parse(stdout);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].n, 1);
  assert.equal(rows[0].name, "(no src frame) node", "an eval'd script has no src/ frame; the program is named, never its arguments");
});

test("simple-git starts git from node_modules: the knowledge git runner's label names the start (real simple-git, real git)", async () => {
  const script = `
    import "./spawnSeam.mjs";
    import { createGitRunner } from "./knowledge/gitRunner.mjs";
    import { latency } from "./latencyStats.mjs";
    const out = await createGitRunner({ defaultCwd: process.cwd() }).run(["version"]);
    const rows = latency.drain().spawn ?? [];
    console.log(JSON.stringify({ out: out.trim().slice(0, 11), names: rows.map((r) => r.name) }));
  `;
  const { stdout } = await promisify(nodeExecFile)(process.execPath, ["--input-type=module", "-e", script], { cwd: new URL(".", import.meta.url).pathname });
  const got = JSON.parse(stdout);
  assert.equal(got.out, "git version");
  assert.deepEqual(got.names, ["knowledge/gitRunner.mjs git version"]);
});

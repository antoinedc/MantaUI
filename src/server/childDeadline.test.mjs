// childDeadline: a child that finished while manta-server's own main thread was frozen is NOT timed out. Real children, no tmux.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { armChildDeadline, GRACE_MS } from "./childDeadline.mjs";
import { spawnRun } from "./tmux.mjs";
import { spawnGitLong } from "./local.mjs";
import { createGitRunner } from "./gitExec.mjs";
import { createRequire } from "node:module";
import { installSpawnHelper } from "./spawnHelper.mjs";

const NODE = process.execPath;
const FAST = "process.stdout.write('hello')";
const HANG = "setTimeout(() => {}, 30000)";

/** Block the main thread, as the stalls on the box do. */
function stall(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) { /* busy */ }
}

/** Run `script` under the bare primitive; resolves with how it ended. */
function underDeadline(script, ms, { stdio = ["ignore", "pipe", "pipe"] } = {}) {
  const t0 = Date.now();
  const child = spawn(NODE, ["-e", script], { stdio });
  let out = "";
  child.stdout.on("data", (b) => (out += b));
  return {
    child,
    result: new Promise((resolve) => {
      const d = armChildDeadline(child, ms, {
        label: "test",
        onExpire() { child.kill("SIGKILL"); resolve({ expired: true, ms: Date.now() - t0 }); },
      });
      child.on("close", (code) => { d.clear(); resolve({ expired: false, code, out, ms: Date.now() - t0 }); });
    }),
  };
}

function captureWarn() {
  const lines = [];
  const orig = console.warn;
  console.warn = (...a) => lines.push(a.join(" "));
  return { lines, restore: () => { console.warn = orig; } };
}

const closed = (child) => new Promise((r) => (child.exitCode != null || child.signalCode != null ? r() : child.once("exit", r)));

test("a fast child is read as finished when the thread was frozen past the limit (10 runs)", async () => {
  for (let i = 0; i < 10; i++) {
    const p = spawnRun(NODE, ["-e", FAST], 1000);
    stall(1500);
    const r = await p;
    assert.equal(r.stdout, "hello", `run ${i}`);
  }
});

test("spawnGitLong: a fast git is read as finished when the thread was frozen past the limit", async () => {
  for (let i = 0; i < 3; i++) {
    const p = spawnGitLong({ cwd: tmpdir(), args: ["--version"], timeoutMs: 1000 });
    stall(1500);
    assert.match((await p).stdout, /^git version/, `run ${i}`);
  }
});

test("gitRun: a fast git is read as finished when the thread was frozen past the limit", async () => {
  const git = createGitRunner();
  for (let i = 0; i < 3; i++) {
    const p = git(["--version"], { timeoutMs: 1000 });
    stall(1500);
    assert.match((await p).stdout, /^git version/, `run ${i}`);
  }
});

test("a hung child with no stall is killed at the limit, no grace, no log line", async () => {
  const warn = captureWarn();
  try {
    const { child, result } = underDeadline(HANG, 1000);
    const r = await result;
    await closed(child);
    assert.equal(r.expired, true);
    assert.ok(r.ms >= 950 && r.ms < 1800, `expired after ${r.ms} ms`);
    assert.equal(child.signalCode, "SIGKILL");
    assert.deepEqual(warn.lines, []);
  } finally { warn.restore(); }
});

test("a hung child with a stall is killed only after the grace, with one late-deadline line", async () => {
  const warn = captureWarn();
  try {
    const { child, result } = underDeadline(HANG, 1000);
    stall(2500); // timer fires 1.5 s late (the design's threshold is more than 1 s)
    const r = await result;
    await closed(child);
    assert.equal(r.expired, true);
    assert.ok(r.ms >= 2500 + GRACE_MS - 100, `expired after ${r.ms} ms, before the grace was over`);
    assert.ok(r.ms < 2500 + GRACE_MS + 1500, `expired after ${r.ms} ms`);
    assert.equal(child.signalCode, "SIGKILL");
    assert.equal(warn.lines.length, 1);
    assert.equal(warn.lines[0], "[test] deadline fired 2s late (main thread busy); waiting 2s more");
  } finally { warn.restore(); }
});

test("a child that exited but whose pipe a grandchild holds open: expires after the grace, never hangs", async () => {
  // unref'd, or the parent itself would stay alive waiting for it
  const script = `require("child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 7000)"], { stdio: ["ignore", "inherit", "inherit"] }).unref()`;
  const { child, result } = underDeadline(script, 1000);
  const r = await result;
  child.stdout.destroy(); // let the test process go; the grandchild ends by itself
  assert.equal(r.expired, true);
  assert.ok(r.ms >= 1000 + GRACE_MS - 100 && r.ms < 5500, `expired after ${r.ms} ms`);
});

test("an exited child is never killed by the deadline", async () => {
  let kills = 0;
  const child = { exitCode: 0, signalCode: null, kill() { kills++; } };
  await new Promise((resolve) => {
    armChildDeadline(child, 50, { label: "test", onExpire() { resolve(); } });
  });
  // onExpire is the caller's; the primitive itself never calls kill
  assert.equal(kills, 0);
});

test("clear() before the limit stops the deadline", async () => {
  let fired = false;
  const d = armChildDeadline({ exitCode: null, signalCode: null }, 30, { onExpire() { fired = true; } });
  d.clear();
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(fired, false);
});

test("spawnGitLong: a hung git rejects 'timed out' at the limit and the child is killed", async () => {
  let child;
  const t0 = Date.now();
  await assert.rejects(
    spawnGitLong({
      cwd: tmpdir(), args: ["status"], timeoutMs: 1000,
      // stdin is /dev/null here, so no real git hangs on demand: a hung node stands in for it
      spawn: (_cmd, _args, o) => (child = spawn(NODE, ["-e", HANG], o)),
    }, { errorPrefix: "git push" }),
    /^Error: git push timed out after 1s$/,
  );
  assert.ok(Date.now() - t0 < 2500);
  await closed(child);
  assert.equal(child.signalCode, "SIGKILL");
});

test("gitRun: a hung git rejects 'git <sub> timed out' at the limit and the child is killed", async () => {
  let child;
  const { execFile } = await import("node:child_process");
  const git = createGitRunner({ execFileImpl: (...a) => (child = execFile(...a)) });
  const t0 = Date.now();
  await assert.rejects(git(["hash-object", "--stdin"], { timeoutMs: 1000 }), /^Error: git hash-object timed out after 1s$/);
  assert.ok(Date.now() - t0 < 2500);
  await closed(child);
  assert.equal(child.signalCode, "SIGKILL");
});

test("spawnRun: a hung command rejects 'timed out' at the limit", async () => {
  const t0 = Date.now();
  await assert.rejects(spawnRun(NODE, ["-e", HANG], 500), /timed out after 0\.5s$/);
  assert.ok(Date.now() - t0 < 2500);
});

test("spawnRun: a tmux timeout names the subcommand", async () => {
  const bin = mkdtempSync(join(tmpdir(), "childdeadline-bin-"));
  writeFileSync(join(bin, "tmux"), "#!/bin/sh\nexec sleep 30\n", { mode: 0o755 });
  const oldPath = process.env.PATH;
  process.env.PATH = `${bin}:${oldPath}`;
  try {
    await assert.rejects(spawnRun("tmux", ["new-window", "-t", "=s:"], 300), /^Error: tmux new-window timed out after 0\.3s$/);
  } finally {
    process.env.PATH = oldPath;
    rmSync(bin, { recursive: true, force: true });
  }
});

// On Node 22 the server starts children through the spawn helper (spawnHelper.mjs): the request only leaves this process once
// its loop runs again, so after a freeze the child may not even have started when the deadline fires.
test("through the spawn helper: a fast git is not timed out by a freeze that ends just past the limit", async (t) => {
  const real = createRequire(import.meta.url)("node:child_process");
  const cp = { spawn: real.spawn, execFile: real.execFile }; // a copy: the real module is never patched
  const helper = installSpawnHelper({ cp, log: () => {}, cleanupOnExit: false });
  t.after(() => helper.stop());
  const until = Date.now() + 8000;
  while (helper.status().state !== "ready") {
    assert.ok(Date.now() < until, "the helper did not become ready");
    await new Promise((r) => setTimeout(r, 20));
  }
  const warn = captureWarn();
  t.after(warn.restore);
  const git = createGitRunner({ execFileImpl: cp.execFile });
  for (const run of [
    () => git(["--version"], { timeoutMs: 1000 }),
    () => spawnGitLong({ cwd: tmpdir(), args: ["--version"], timeoutMs: 1000, spawn: cp.spawn }),
  ]) {
    const p = run();
    stall(1500); // 0.5 s late: under LATE_MS
    assert.match((await p).stdout, /^git version/);
  }
  assert.equal(helper.status().proxied, 2, "both calls really went through the helper");
});

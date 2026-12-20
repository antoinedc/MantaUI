// Behaviour of the spawn helper against the REAL child_process and a REAL helper process (no mocks of the thing under test): the
// proxied call must look like a direct one — bytes, exit codes, errors, kill, timeouts, process groups — and every way the helper can be
// missing or die must end in a direct spawn or a loud failure, never a hang.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { execFile as realExecFileImport } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { installSpawnHelper, needsHelper, planSpawn } from "./spawnHelper.mjs";

const require = createRequire(import.meta.url);
const real = require("node:child_process");
const NODE = process.execPath;
const HERE = new URL(".", import.meta.url).pathname;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function until(fn, what, ms = 8000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const v = await fn();
    if (v) return v;
    await sleep(20);
  }
  assert.fail(`timed out waiting for ${what}`);
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === "EPERM";
  }
};

/** A helper installed on a COPY of child_process (the real module is never patched by this file), ready to use. */
async function withHelper(t, opts = {}) {
  const baseDir = mkdtempSync(join(tmpdir(), "spawn-helper-test-"));
  const logs = [];
  const cp = { spawn: real.spawn, execFile: real.execFile };
  const h = installSpawnHelper({ cp, baseDir, log: (m) => logs.push(m), cleanupOnExit: false, ...opts });
  t.after(() => {
    h.stop();
    rmSync(baseDir, { recursive: true, force: true });
  });
  if (!opts.helperPath) await until(() => h.status().state === "ready", "the helper to be ready");
  return { cp, h, logs, baseDir };
}

/** Everything a caller can observe of a child: bytes, events in order, how it ended. */
function observe(child) {
  const o = { events: [], stdout: [], stderr: [], code: undefined, signal: undefined, error: null };
  for (const ev of ["spawn", "error", "exit", "close"]) {
    child.on(ev, (...a) => {
      o.events.push(ev);
      if (ev === "error") o.error = a[0];
      if (ev === "close") [o.code, o.signal] = a;
    });
  }
  child.stdout?.on("data", (b) => o.stdout.push(b));
  child.stderr?.on("data", (b) => o.stderr.push(b));
  o.done = new Promise((res) => child.on("close", () => res(o)));
  return o;
}
const bytes = (chunks) => Buffer.concat(chunks);

test("a proxied spawn delivers stdout/stderr bytes exactly, the exit code, and 'spawn', 'exit', 'close' in that order", async (t) => {
  const { cp, h } = await withHelper(t);
  const prog = "process.stdout.write(Buffer.from(Array.from({length:256},(_,i)=>i))); process.stderr.write('oops'); process.exit(3)";
  const child = cp.spawn(NODE, ["-e", prog], { stdio: ["ignore", "pipe", "pipe"] });
  const o = observe(child);
  await o.done;
  assert.deepEqual(bytes(o.stdout), Buffer.from(Array.from({ length: 256 }, (_, i) => i)));
  assert.equal(bytes(o.stderr).toString(), "oops");
  assert.equal(o.code, 3);
  assert.equal(o.signal, null);
  assert.deepEqual(o.events, ["spawn", "exit", "close"]);
  assert.equal(typeof child.pid, "number");
  assert.equal(child.exitCode, 3);
  assert.equal(child.stdin, null, "stdio 'ignore' on stdin gives no stdin stream, as Node does");
  assert.equal(h.status().proxied, 1, "this call really went through the helper");
});

test("a large output (6 MB) arrives complete and in order", async (t) => {
  const { cp } = await withHelper(t);
  const child = cp.spawn(NODE, ["-e", "for(let i=0;i<6;i++) process.stdout.write(Buffer.alloc(1<<20, 65+i))"]);
  const o = observe(child);
  await o.done;
  const out = bytes(o.stdout);
  assert.equal(out.length, 6 << 20);
  for (let i = 0; i < 6; i++) assert.equal(out[i * (1 << 20) + 12345], 65 + i);
});

test("a child killed by a signal ends with exit(null, signal), like a direct one", async (t) => {
  const { cp } = await withHelper(t);
  const o = observe(cp.spawn(NODE, ["-e", "process.kill(process.pid,'SIGTERM'); setTimeout(()=>{},5000)"]));
  await o.done;
  assert.equal(o.code, null);
  assert.equal(o.signal, "SIGTERM");
});

test("ENOENT is an 'error' event with Node's fields, then 'close' with -2 and no 'exit' — identical to a direct spawn", async (t) => {
  const { cp, h } = await withHelper(t);
  const direct = observe(real.spawn("no-such-binary-b2", ["a", "b"], { stdio: ["ignore", "pipe", "pipe"] }));
  await direct.done;
  const proxied = observe(cp.spawn("no-such-binary-b2", ["a", "b"], { stdio: ["ignore", "pipe", "pipe"] }));
  await proxied.done;
  const fields = (e) => ({ message: e.message, code: e.code, errno: e.errno, syscall: e.syscall, path: e.path, spawnargs: e.spawnargs });
  assert.deepEqual(fields(proxied.error), fields(direct.error));
  assert.deepEqual(proxied.events, direct.events);
  assert.equal(proxied.code, direct.code);
  assert.equal(h.status().proxied, 1);
});

test("stdin: bytes written and then end() reach the child", async (t) => {
  const { cp } = await withHelper(t);
  const child = cp.spawn("cat");
  const o = observe(child);
  child.stdin.write("hello ");
  child.stdin.end(Buffer.from([0xff, 0x00, 0x41]));
  await o.done;
  assert.deepEqual(bytes(o.stdout), Buffer.concat([Buffer.from("hello "), Buffer.from([0xff, 0x00, 0x41])]));
  assert.equal(o.code, 0);
});

test("kill(): the child ends with the signal, `killed` is true, and kill() after the end returns false", async (t) => {
  const { cp } = await withHelper(t);
  const child = cp.spawn("sleep", ["30"]);
  const o = observe(child);
  await until(() => child.pid, "the pid");
  assert.equal(child.kill("SIGKILL"), true);
  assert.equal(child.killed, true);
  await o.done;
  assert.equal(o.signal, "SIGKILL");
  assert.equal(alive(child.pid), false);
  assert.equal(child.kill(), false);
});

test("the spawn `timeout` option kills the child with killSignal", async (t) => {
  const { cp } = await withHelper(t);
  const t0 = Date.now();
  const o = observe(cp.spawn("sleep", ["30"], { timeout: 150 }));
  await o.done;
  assert.equal(o.signal, "SIGTERM");
  assert.ok(Date.now() - t0 < 5000);
});

test("detached: the child leads its own process group and a group kill by pid reaches its descendants", async (t) => {
  const { cp } = await withHelper(t);
  const child = cp.spawn("sh", ["-c", "sleep 30 & echo $!; wait"], { detached: true });
  const o = observe(child);
  const grandchild = Number(await until(() => bytes(o.stdout).toString().trim(), "the grandchild pid"));
  const pgid = (await promisify(realExecFileImport)("ps", ["-o", "pgid=", "-p", String(child.pid)])).stdout.trim();
  assert.equal(Number(pgid), child.pid, "setsid/setpgid happened in the helper: the child is its group's leader");
  process.kill(-child.pid, "SIGTERM");
  await o.done;
  await until(() => !alive(grandchild), "the grandchild to die with its group");
});

test("the environment is the caller's, not the helper's: an explicit env and the server's own process.env at call time", async (t) => {
  const { cp } = await withHelper(t);
  process.env.B2_TEST_LATE = "late-value"; // set AFTER the helper started
  t.after(() => delete process.env.B2_TEST_LATE);
  const a = observe(cp.spawn(NODE, ["-e", "process.stdout.write(process.env.B2_TEST_LATE ?? 'unset')"]));
  await a.done;
  assert.equal(bytes(a.stdout).toString(), "late-value");
  const b = observe(cp.spawn(NODE, ["-e", "process.stdout.write(JSON.stringify(process.env.B2_X)+process.cwd())"], { env: { B2_X: "1", PATH: process.env.PATH }, cwd: "/tmp" }));
  await b.done;
  assert.equal(bytes(b.stdout).toString(), '"1"/tmp');
});

// --- execFile -------------------------------------------------------------------------------------------------------------------

/** What a caller of execFile can see, as plain data, from either implementation. */
function execOutcome(execFile, file, args, options) {
  return new Promise((resolve) => {
    execFile(file, args, options, (err, stdout, stderr) =>
      resolve({
        err: err && { code: err.code, killed: err.killed, signal: err.signal, cmd: err.cmd, message: String(err.message).split("\n")[0], errcode: err.code },
        stdout: Buffer.isBuffer(stdout) ? ["buffer", stdout.toString("hex")] : stdout,
        stderr: Buffer.isBuffer(stderr) ? ["buffer", stderr.toString("hex")] : stderr,
      }),
    );
  });
}

test("execFile through the helper gives the same callback results and errors as Node's (success, exit code, ENOENT, timeout, maxBuffer, buffer encoding)", async (t) => {
  const { cp, h } = await withHelper(t);
  const cases = [
    [NODE, ["-e", "process.stdout.write('out'); process.stderr.write('err')"], {}],
    [NODE, ["-e", "process.stdout.write('o'); process.stderr.write('e'); process.exit(2)"], {}],
    ["no-such-binary-b2", ["x"], {}],
    ["sleep", ["30"], { timeout: 150 }],
    [NODE, ["-e", "process.stdout.write('x'.repeat(5000))"], { maxBuffer: 100 }],
    [NODE, ["-e", "process.stdout.write(Buffer.from([0xff,0x00,0x41]))"], { encoding: "buffer" }],
    [NODE, ["-e", "process.stdout.write('é')"], { encoding: "utf8", env: { PATH: process.env.PATH } }],
  ];
  for (const [file, args, options] of cases) {
    const want = await execOutcome(real.execFile, file, args, options);
    const got = await execOutcome(cp.execFile, file, args, options);
    assert.deepEqual(got, want, `execFile ${file} ${JSON.stringify(options)}`);
  }
  assert.equal(h.status().proxied, cases.length, "every one of them went through the helper");
});

test("execFile argument shapes and promisify: (file, cb), (file, args, cb), (file, options, cb), promisify → {stdout, stderr} and a rejection carrying stdout/stderr", async (t) => {
  const { cp } = await withHelper(t);
  const r1 = await new Promise((res) => cp.execFile("true", (e, so, se) => res({ e, so, se })));
  assert.deepEqual(r1, { e: null, so: "", se: "" });
  const r2 = await new Promise((res) => cp.execFile("echo", ["hi"], (e, so) => res({ e, so })));
  assert.deepEqual(r2, { e: null, so: "hi\n" });
  const r3 = await new Promise((res) => cp.execFile("pwd", { cwd: "/tmp" }, (e, so) => res({ e, so })));
  assert.deepEqual(r3, { e: null, so: "/tmp\n" });
  const run = promisify(cp.execFile);
  assert.deepEqual(await run("echo", ["p"]), { stdout: "p\n", stderr: "" });
  await assert.rejects(run(NODE, ["-e", "process.stdout.write('o'); process.stderr.write('e'); process.exit(4)"]), (e) => e.code === 4 && e.stdout === "o" && e.stderr === "e");
  const p = run("cat");
  assert.equal(typeof p.child.pid === "number" || p.child.pid === undefined, true);
  p.child.stdin.end("via child.stdin");
  assert.equal((await p).stdout, "via child.stdin");
});

// --- what is not proxied -----------------------------------------------------------------------------------------------------------

test("planSpawn: what may be proxied and what must go to the real child_process", () => {
  const ok = (file, args, o) => planSpawn(file, args, o) !== null;
  assert.equal(ok("git", ["status"], undefined), true);
  assert.equal(ok("git", [], { stdio: ["ignore", "pipe", "pipe"], env: {}, cwd: "/", timeout: 5, killSignal: "SIGKILL", windowsHide: true }), true);
  assert.equal(ok("git", [], { detached: true }), true, "detached with pipes: a group leader the caller reads from");
  assert.equal(ok("git", [], { stdio: "inherit" }), false);
  assert.equal(ok("git", [], { stdio: ["pipe", "pipe", "inherit"] }), false);
  assert.equal(ok("git", [], { stdio: [0, 1, 2] }), false);
  assert.equal(ok("git", [], { stdio: ["pipe", "pipe"] }), false);
  assert.equal(ok("git", [], { shell: true }), false);
  assert.equal(ok("git", [], { uid: 1000 }), false);
  assert.equal(ok("git", [], { signal: new AbortController().signal }), false);
  assert.equal(ok("git", [], { argv0: "x" }), false);
  assert.equal(ok("git", [], { detached: true, stdio: "ignore" }), false, "a daemon must outlive the server and so its helper");
  assert.equal(ok("git", [], { detached: true, stdio: ["ignore", "ignore", "ignore"] }), false);
  assert.equal(ok("", [], {}), false);
  assert.equal(ok("git", [1], {}), false, "bad arguments reach the real spawn, which throws its own error");
  assert.equal(ok("git\0", [], {}), false);
  assert.equal(ok("git", [], { cwd: new URL("file:///tmp") }), false);
  assert.equal(planSpawn("git", [], { stdio: "ignore" }).stdio.join(), "false,false,false");
  assert.equal(planSpawn("git", [], { stdio: ["ignore", "pipe", null] }).stdio.join(), "false,true,true");
});

test("calls that cannot be proxied still work, directly, and are not counted as proxied", async (t) => {
  const { cp, h } = await withHelper(t);
  const inherit = observe(cp.spawn(NODE, ["-e", ""], { stdio: "inherit" }));
  await inherit.done;
  assert.equal(inherit.code, 0);
  const shell = observe(cp.spawn("echo shell-ok", { shell: true }));
  await shell.done;
  assert.equal(bytes(shell.stdout).toString(), "shell-ok\n");
  const daemon = cp.spawn("true", [], { detached: true, stdio: "ignore" });
  await new Promise((res) => daemon.on("close", res));
  const numeric = observe(cp.spawn("echo", [1]));
  await numeric.done;
  assert.equal(bytes(numeric.stdout).toString(), "1\n", "a non-string argument is Node's to coerce: it goes to the real spawn");
  assert.equal(h.status().proxied, 0);
  assert.equal(h.status().direct, 4);
  assert.throws(() => cp.spawn("echo", ["a\0b"]), { code: "ERR_INVALID_ARG_VALUE" }, "an invalid call throws synchronously, as a direct one does");
});

test("needsHelper: Linux with libuv < 1.53 only", () => {
  assert.equal(needsHelper({ uv: "1.51.0" }, "linux"), true);
  assert.equal(needsHelper({ uv: "1.52.9" }, "linux"), true);
  assert.equal(needsHelper({ uv: "1.53.0" }, "linux"), false);
  assert.equal(needsHelper({ uv: "1.53.1" }, "linux"), false);
  assert.equal(needsHelper({ uv: "2.0.0" }, "linux"), false);
  assert.equal(needsHelper({ uv: "1.51.0" }, "darwin"), false, "macOS already uses posix_spawn");
  assert.equal(needsHelper({}, "linux"), true, "an unknown version takes the helper");
});

// --- the helper missing, dying, outliving ------------------------------------------------------------------------------------------

test("helper missing: spawn and execFile fall back to the real child_process, with a loud log line, and nothing hangs", async (t) => {
  const { cp, h, logs } = await withHelper(t, { helperPath: join(HERE, "no-such-helper.mjs"), restartDelayMs: () => 3_600_000 });
  await until(() => h.status().state === "down", "the failed helper to be noticed");
  assert.match(logs.join("\n"), /\[spawn-helper\] exited/);
  const o = observe(cp.spawn("echo", ["direct"]));
  await o.done;
  assert.equal(bytes(o.stdout).toString(), "direct\n");
  assert.deepEqual(await promisify(cp.execFile)("echo", ["x"]), { stdout: "x\n", stderr: "" });
  assert.equal(h.status().proxied, 0);
});

test("helper crash mid-run: what it had started is killed (exit signal SIGKILL), calls go direct meanwhile, the helper comes back and serves again", async (t) => {
  const { cp, h, logs } = await withHelper(t, { restartDelayMs: () => 300 });
  const child = cp.spawn("sleep", ["30"]);
  const o = observe(child);
  await until(() => child.pid, "the pid");
  const pid = child.pid;
  const helperPid = h.helperPid();
  process.kill(helperPid, "SIGKILL");
  await o.done;
  assert.equal(o.signal, "SIGKILL");
  await until(() => !alive(pid), "the orphaned child to be gone");
  assert.match(logs.join("\n"), /\[spawn-helper\] exited .*started directly/);
  assert.equal(h.status().state, "down");
  const during = observe(cp.spawn("echo", ["during"]));
  await during.done;
  assert.equal(bytes(during.stdout).toString(), "during\n");
  await until(() => h.status().state === "ready", "the helper to restart");
  assert.notEqual(h.helperPid(), helperPid);
  const after = observe(cp.spawn("echo", ["after"]));
  await after.done;
  assert.equal(bytes(after.stdout).toString(), "after\n");
  assert.equal(h.status().proxied, 2, "the long child and the one after the restart; the one in between was direct");
  assert.ok(h.status().restarts >= 1);
});

test("a call whose helper vanished before the process started fails loudly (error event ESPAWNHELPER), not silently", async (t) => {
  const { cp, h } = await withHelper(t, { restartDelayMs: () => 3_600_000 });
  process.kill(h.helperPid(), "SIGKILL");
  // the helper's death is not noticed yet in this tick: the connection is refused
  const o = observe(cp.spawn("echo", ["x"]));
  await o.done;
  if (o.error) {
    assert.equal(o.error.code, "ESPAWNHELPER");
    assert.match(o.error.message, /spawn helper was lost before the process started/);
  } else {
    assert.equal(bytes(o.stdout).toString(), "x\n"); // the death was already noticed: it went direct
  }
});

function harness(body) {
  const script = `
    import { installSpawnHelper } from "./spawnHelper.mjs";
    import { createRequire } from "node:module";
    const real = createRequire(import.meta.url)("node:child_process");
    const cp = { spawn: real.spawn, execFile: real.execFile };
    const h = installSpawnHelper({ cp, baseDir: process.env.B2_BASE, log: () => {}, cleanupOnExit: true });
    const until = async (f) => { while (!f()) await new Promise((r) => setTimeout(r, 20)); };
    await until(() => h.status().state === "ready");
    ${body}
  `;
  return script;
}

test("the server dying (SIGKILL) takes the helper and its children with it", async (t) => {
  const baseDir = mkdtempSync(join(tmpdir(), "spawn-helper-test-"));
  t.after(() => rmSync(baseDir, { recursive: true, force: true }));
  const server = real.spawn(NODE, ["--input-type=module", "-e", harness(`
    const c = cp.spawn("sleep", ["60"]);
    await until(() => c.pid);
    console.log(JSON.stringify({ helper: h.helperPid(), child: c.pid }));
    setInterval(() => {}, 1000);
  `)], { cwd: HERE, env: { ...process.env, B2_BASE: baseDir }, stdio: ["ignore", "pipe", "inherit"] });
  t.after(() => server.kill("SIGKILL"));
  let out = "";
  server.stdout.on("data", (b) => (out += b));
  const { helper, child } = JSON.parse(await until(() => out.trim().split("\n").find((l) => l.startsWith("{")), "the harness report"));
  assert.ok(alive(helper) && alive(child));
  server.kill("SIGKILL");
  await until(() => !alive(helper), "the helper to exit", 5000);
  await until(() => !alive(child), "its child to be killed", 5000);
});

test("a stale socket directory of a dead server is swept at start; a live server's is left", async (t) => {
  const baseDir = mkdtempSync(join(tmpdir(), "spawn-helper-test-"));
  t.after(() => rmSync(baseDir, { recursive: true, force: true }));
  const dead = real.spawn("true");
  await new Promise((r) => dead.on("close", r));
  const stale = join(baseDir, `manta-spawn-${dead.pid}-abc123`);
  const live = join(baseDir, `manta-spawn-${process.ppid}-abc123`);
  mkdirSync(stale);
  mkdirSync(live);
  const cp = { spawn: real.spawn, execFile: real.execFile };
  const h = installSpawnHelper({ cp, baseDir, log: () => {}, cleanupOnExit: false });
  t.after(() => h.stop());
  assert.equal(existsSync(stale), false);
  assert.equal(existsSync(live), true);
  await until(() => h.status().state === "ready", "ready");
  const mine = readdirSync(baseDir).filter((n) => n.startsWith(`manta-spawn-${process.pid}-`));
  assert.equal(mine.length, 1);
  h.stop();
  assert.equal(readdirSync(baseDir).filter((n) => n.startsWith(`manta-spawn-${process.pid}-`)).length, 0, "stop() removes the directory");
  assert.equal(cp.spawn, real.spawn, "and puts the real functions back");
});

test("unref(): a script whose only live child is unref'd exits on its own, and the helper goes with it", async (t) => {
  const baseDir = mkdtempSync(join(tmpdir(), "spawn-helper-test-"));
  t.after(() => rmSync(baseDir, { recursive: true, force: true }));
  const t0 = Date.now();
  const r = await promisify(realExecFileImport)(NODE, ["--input-type=module", "-e", harness(`
    const c = cp.spawn("sleep", ["30"]);
    await until(() => c.pid);
    c.unref();
    console.log(JSON.stringify({ helper: h.helperPid(), child: c.pid }));
  `)], { cwd: HERE, env: { ...process.env, B2_BASE: baseDir }, timeout: 15000 });
  assert.ok(Date.now() - t0 < 12000, "it did not wait for the 30 s child");
  const { helper, child } = JSON.parse(r.stdout.trim().split("\n").pop());
  await until(() => !alive(helper), "the helper to exit with the script", 5000);
  await until(() => !alive(child), "the unref'd child to be killed with it", 5000);
});

test("through the server's seam: tmux.mjs's spawnRun and the knowledge git runner (simple-git) are started by the helper", async () => {
  const script = `
    import { spawnHelper } from "./spawnSeam.mjs";
    if (!spawnHelper) { console.log(JSON.stringify({ skipped: true })); process.exit(0); }
    const until = async (f) => { while (!f()) await new Promise((r) => setTimeout(r, 20)); };
    await until(() => spawnHelper.status().state === "ready");
    const { spawnRun } = await import("./tmux.mjs");
    const { createGitRunner } = await import("./knowledge/gitRunner.mjs");
    const a = await spawnRun("echo", ["via-tmux-helper"]);
    const afterTmux = spawnHelper.status().proxied;
    const g = await createGitRunner({ defaultCwd: process.cwd() }).run(["version"]);
    console.log(JSON.stringify({ a: a.stdout.trim(), afterTmux, git: g.trim().slice(0, 11), total: spawnHelper.status().proxied }));
    process.exit(0);
  `;
  const { stdout } = await promisify(realExecFileImport)(NODE, ["--input-type=module", "-e", script], { cwd: HERE, timeout: 20000 });
  const got = JSON.parse(stdout.trim().split("\n").pop());
  if (got.skipped) return; // a runtime with libuv >= 1.53 spawns directly and needs no helper
  assert.equal(got.a, "via-tmux-helper");
  assert.equal(got.afterTmux, 1);
  assert.equal(got.git, "git version");
  assert.equal(got.total, 2);
});

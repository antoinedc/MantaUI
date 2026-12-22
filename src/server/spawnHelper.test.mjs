// Behaviour of the spawn helper against the REAL child_process and a REAL helper process (no mocks of the thing under test): the
// proxied call must look like a direct one — bytes, exit codes, errors, kill, timeouts, process groups — and every way the helper can be
// missing or die must end in a direct spawn or a loud failure, never a hang.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { execFile as realExecFileImport } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

// The deadlock itself (nodejs/node#66171) shows in about 1 exit in 1000 under load, so what is pinned here is what makes it rare
test("the helper runs without V8's background compilers: with them its exit can deadlock, leaving it running for good", async (t) => {
  const { h } = await withHelper(t);
  const argv = readFileSync(`/proc/${h.helperPid()}/cmdline`, "utf8").split("\0");
  const flags = argv.slice(1, argv.findIndex((a) => a.endsWith("spawnHelper.mjs")));
  assert.deepEqual(flags, ["--no-maglev", "--no-concurrent-sparkplug"]);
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

test("helper crash mid-run: what it had started gets SIGTERM (exit signal SIGTERM), calls go direct meanwhile, the helper comes back and serves again", async (t) => {
  const { cp, h, logs } = await withHelper(t, { restartDelayMs: () => 300 });
  const child = cp.spawn("sleep", ["30"]);
  const o = observe(child);
  await until(() => child.pid, "the pid");
  const pid = child.pid;
  const helperPid = h.helperPid();
  process.kill(helperPid, "SIGKILL");
  await o.done;
  assert.equal(o.signal, "SIGTERM");
  await until(() => !alive(pid), "the orphaned child to be gone");
  // the call's connection can close before the server has seen the helper process exit: wait for that exit to be noticed
  await until(() => /\[spawn-helper\] exited .*started directly/.test(logs.join("\n")), "the helper's exit to be logged");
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

/** A stand-in helper for `installSpawnHelper({ helperPath })`: it listens like the real one and then misbehaves as `behaviour` says. */
function fakeHelper(t, behaviour) {
  const dir = mkdtempSync(join(tmpdir(), "spawn-helper-fake-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "fake-helper.mjs");
  writeFileSync(
    path,
    `import net from "node:net";
     net.createServer((s) => { s.on("error", () => {}); s.on("data", () => { ${behaviour} }); }).listen(process.argv[3], () => process.stdout.write("ready\\n"));
     process.stdin.on("end", () => process.exit(0)); process.stdin.resume();`,
  );
  return path;
}

test("a request that reached the helper, which then lost it before the process started, fails loudly (error event ESPAWNHELPER): a second start could run it twice", async (t) => {
  const { cp, h } = await withHelper(t, { helperPath: fakeHelper(t, "s.destroy();"), restartDelayMs: () => 3_600_000 });
  await until(() => h.status().state === "ready", "the stand-in helper to be ready");
  const o = observe(cp.spawn("echo", ["x"]));
  await o.done;
  assert.equal(o.error?.code, "ESPAWNHELPER");
  assert.match(o.error.message, /spawn helper was lost before the process started/);
  assert.equal(o.code, -1);
});

test("a connection the helper refuses delivered nothing: the call starts directly (20 of 20 calls made while the server is busy after the helper died succeed, stdin included)", async (t) => {
  const { cp, h } = await withHelper(t, { restartDelayMs: () => 3_600_000 });
  process.kill(h.helperPid(), "SIGKILL");
  const until50 = Date.now() + 50; // the server is busy: it has not processed the helper's exit yet
  while (Date.now() < until50);
  assert.equal(h.status().state, "ready", "the death is not known yet");
  const results = await Promise.all(
    Array.from({ length: 20 }, (_, i) => {
      if (i === 0) {
        const child = cp.spawn("cat");
        const o = observe(child);
        child.stdin.write("fed ");
        child.stdin.end("through stdin");
        return o.done.then(() => (o.error ? o.error.code : `${bytes(o.stdout)}|${o.code}|${o.events.join()}`));
      }
      return new Promise((res) => cp.execFile("true", [], (e) => res(e?.code ?? "ok")));
    }),
  );
  assert.deepEqual([...new Set(results.slice(1))], ["ok"]);
  assert.equal(results[0], "fed through stdin|0|spawn,exit,close");
  assert.equal(h.status().direct, 20, "counted as started directly");
  assert.equal(h.status().proxied, 0);
});

test("a hung helper (stopped, not dead): a call with a 1 s timeout still ends, the helper is declared down and restarted, later calls work", async (t) => {
  const { cp, h, logs } = await withHelper(t, { restartDelayMs: () => 200 });
  const frozen = h.helperPid();
  process.kill(frozen, "SIGSTOP");
  t.after(() => {
    try {
      process.kill(frozen, "SIGKILL");
    } catch {
      /* gone */
    }
  });
  const t0 = Date.now();
  const plain = observe(cp.spawn("true", [], { stdio: ["ignore", "pipe", "pipe"] }));
  const timed = await new Promise((res) => cp.execFile("sleep", ["30"], { timeout: 1000 }, (e) => res({ ms: Date.now() - t0, killed: e?.killed, signal: e?.signal })));
  assert.ok(timed.ms < 4500, `the call ended after ${timed.ms} ms, not never`);
  assert.deepEqual([timed.killed, timed.signal], [true, "SIGTERM"], "ended as Node's own timeout would end it");
  await Promise.race([plain.done, sleep(2500).then(() => assert.fail("a plain spawn is still pending after 4.5 s"))]);
  assert.equal(plain.error?.code, "ESPAWNHELPER", "it may have reached the helper: it fails loudly, it is not started a second time");
  assert.match(logs.join("\n"), /\[spawn-helper\] did not confirm a start within 2000 ms/);
  await until(() => !alive(frozen), "the frozen helper to be killed");
  await until(() => h.status().state === "ready" && h.helperPid() !== frozen, "the helper to restart");
  const after = observe(cp.spawn("echo", ["back"]));
  await after.done;
  assert.equal(bytes(after.stdout).toString(), "back\n");
  assert.ok(h.status().restarts >= 1);
});

test("a kill the helper never answers ends the call with that signal after the grace, and the server signals the child itself", async (t) => {
  const { cp, h } = await withHelper(t, { restartDelayMs: () => 3_600_000, killGraceMs: 300, startDeadlineMs: 60_000 });
  const child = cp.spawn("sleep", ["30"]);
  const o = observe(child);
  await until(() => child.pid, "the pid");
  const pid = child.pid;
  const frozen = h.helperPid();
  process.kill(frozen, "SIGSTOP");
  t.after(() => process.kill(frozen, "SIGKILL"));
  const t0 = Date.now();
  child.kill("SIGTERM");
  await o.done;
  assert.equal(o.signal, "SIGTERM");
  assert.ok(Date.now() - t0 < 3000);
  // its parent, the stopped helper, cannot reap it: a dead child shows as a zombie
  const state = () => {
    try {
      return readFileSync(`/proc/${pid}/stat`, "utf8").replace(/^.*\) /, "")[0];
    } catch {
      return "gone";
    }
  };
  await until(() => state() === "Z" || state() === "gone", "the child to get the signal from the server directly");
});

function harness(body) {
  const script = `
    import { installSpawnHelper } from "./spawnHelper.mjs";
    import { createRequire } from "node:module";
    const real = createRequire(import.meta.url)("node:child_process");
    const cp = { spawn: real.spawn, execFile: real.execFile };
    const h = installSpawnHelper({ cp, baseDir: process.env.B2_BASE, log: () => {}, cleanupOnExit: true, ...JSON.parse(process.env.B2_OPTS ?? "{}") });
    const until = async (f) => { while (!f()) await new Promise((r) => setTimeout(r, 20)); };
    await until(() => h.status().state === "ready");
    ${body}
  `;
  return script;
}

/** A harness "server" that starts `children` (name → [file, args, how]), reports pids, and is SIGKILLed by the test. Returns what it reported. */
async function killedServer(t, body, opts = {}) {
  const baseDir = mkdtempSync(join(tmpdir(), "spawn-helper-test-"));
  t.after(() => rmSync(baseDir, { recursive: true, force: true }));
  const server = real.spawn(NODE, ["--input-type=module", "-e", harness(body)], {
    cwd: HERE,
    env: { ...process.env, B2_BASE: baseDir, B2_OPTS: JSON.stringify(opts) },
    stdio: ["ignore", "pipe", "inherit"],
  });
  t.after(() => server.kill("SIGKILL"));
  let out = "";
  server.stdout.on("data", (b) => (out += b));
  const report = JSON.parse(await until(() => out.trim().split("\n").find((l) => l.startsWith("{")), "the harness report"));
  const killedAt = Date.now();
  server.kill("SIGKILL");
  return { ...report, baseDir, killedAt };
}

// B2 owner review, finding 1: a restart or self-update must not cut a command in half (an interrupted `git add` leaves .git/index.lock)
test("the server dying (SIGKILL): a running command finishes and the helper goes away when the last one has", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "spawn-helper-work-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const r = await killedServer(t, `
    const c = cp.spawn("sh", ["-c", "sleep 1.2 && touch ${work}/mark"], { stdio: ["ignore", "pipe", "pipe"] });
    await until(() => c.pid);
    console.log(JSON.stringify({ helper: h.helperPid(), child: c.pid }));
    setInterval(() => {}, 1000);
  `);
  await sleep(500);
  assert.ok(alive(r.child), "the command is still running half a second after the server died");
  assert.equal(existsSync(`${work}/mark`), false);
  await until(() => existsSync(`${work}/mark`), "the command to finish its work", 6000);
  await until(() => !alive(r.helper), "the helper to exit once its last command ended", 6000);
});

test("the server dying: a command past its own timeout gets SIGTERM, so it can clean up its lock, rather than SIGKILL", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "spawn-helper-work-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  // what git does: take a lock, remove it when told to stop
  const script = `trap "rm -f ${work}/lock; touch ${work}/cleaned; exit 143" TERM; touch ${work}/lock; sleep 5 & wait $!`;
  const r = await killedServer(t, `
    cp.execFile("sh", ["-c", ${JSON.stringify(script)}], { timeout: 700 }, () => {});
    await until(() => h.status().proxied === 1);
    await new Promise((res) => setTimeout(res, 300)); // the lock is taken
    console.log(JSON.stringify({ helper: h.helperPid() }));
    setInterval(() => {}, 1000);
  `);
  assert.equal(existsSync(`${work}/lock`), true);
  await sleep(300);
  assert.equal(existsSync(`${work}/lock`), true, "not stopped at once when the server died");
  await until(() => existsSync(`${work}/cleaned`), "SIGTERM to reach the command", 6000);
  assert.equal(existsSync(`${work}/lock`), false, "the lock is gone: the command cleaned up");
  await until(() => !alive(r.helper), "the helper to exit", 6000);
});

test("the server dying: a command with no timeout is given the ceiling, then SIGTERM, then SIGKILL if it ignores that", async (t) => {
  const r = await killedServer(t, `
    const c = cp.spawn("sh", ["-c", "trap '' TERM; while true; do sleep 1; done"], { stdio: ["ignore", "pipe", "pipe"] });
    await until(() => c.pid);
    console.log(JSON.stringify({ helper: h.helperPid(), child: c.pid }));
    setInterval(() => {}, 1000);
  `, { helperCeilingMs: 600, helperKillDelayMs: 600 });
  t.after(() => { try { process.kill(r.child, "SIGKILL"); } catch { /* gone */ } });
  await sleep(250);
  assert.ok(alive(r.child), "inside the ceiling it is left alone");
  await sleep(700);
  assert.ok(alive(r.child), "SIGTERM was ignored");
  await until(() => !alive(r.child), "SIGKILL after the grace", 4000);
  await until(() => !alive(r.helper), "the helper to exit", 4000);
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

test("unref(): a script whose only live child is unref'd exits on its own, the child runs to its end, and the helper goes once it has", async (t) => {
  const baseDir = mkdtempSync(join(tmpdir(), "spawn-helper-test-"));
  t.after(() => rmSync(baseDir, { recursive: true, force: true }));
  const t0 = Date.now();
  // the script's exit, not the closing of its pipes: the helper outlives it and holds its stderr
  const script = real.spawn(NODE, ["--input-type=module", "-e", harness(`
    const c = cp.spawn("sleep", ["4"]);
    await until(() => c.pid);
    c.unref();
    console.log(JSON.stringify({ helper: h.helperPid(), child: c.pid }));
  `)], { cwd: HERE, env: { ...process.env, B2_BASE: baseDir }, stdio: ["ignore", "pipe", "ignore"] });
  t.after(() => script.kill("SIGKILL"));
  let out = "";
  script.stdout.on("data", (b) => (out += b));
  await new Promise((res) => script.on("exit", res));
  assert.ok(Date.now() - t0 < 3500, "it did not wait for the 4 s child");
  const { helper, child } = JSON.parse(out.trim().split("\n").pop());
  assert.ok(alive(child), "the child outlives the script that started it, as a direct one does");
  await until(() => !alive(child), "the unref'd child to end on its own", 6000);
  await until(() => !alive(helper), "the helper to exit after its last child", 6000);
});

// B2 owner review round 2, F1: the server's OWN freeze, in the tick of a call, is not the helper hanging
test("the server freezing for 3 s right after a call does not condemn a healthy helper: the call succeeds, no restart, a command already running exits normally", async (t) => {
  const baseDir = mkdtempSync(join(tmpdir(), "spawn-helper-test-"));
  t.after(() => rmSync(baseDir, { recursive: true, force: true }));
  const script = harness(`
    const busy = (ms) => { const end = Date.now() + ms; while (Date.now() < end); };
    const running = cp.spawn("sleep", ["4"], { stdio: ["ignore", "pipe", "pipe"] });
    const ran = new Promise((res) => running.on("close", (code, signal) => res({ code, signal })));
    await until(() => running.pid);
    // 1. a start requested, then the server is busy for 3 s before it can send it
    const echoed = new Promise((res) => cp.execFile("echo", ["ok"], (e, so) => res(e ? "err " + e.code : so.trim())));
    busy(3000);
    const first = await echoed;
    // 2. a timeout that fires in the same stall: the kill must be sent, and answered, before anything is called late
    const timed = new Promise((res) => cp.execFile("sleep", ["30"], { timeout: 100 }, (e) => res({ signal: e?.signal, killed: e?.killed })));
    busy(3000);
    const second = await timed;
    console.log(JSON.stringify({ first, second, ran: await ran, status: h.status() }));
    h.stop(); // no process.exit(): on Node < 26.15.1 it can deadlock (nodejs/node#66171)
  `);
  const r = await promisify(realExecFileImport)(NODE, ["--input-type=module", "-e", script], { cwd: HERE, env: { ...process.env, B2_BASE: baseDir }, timeout: 60000 });
  const got = JSON.parse(r.stdout.trim().split("\n").pop());
  assert.equal(got.first, "ok");
  assert.deepEqual(got.second, { signal: "SIGTERM", killed: true });
  assert.deepEqual(got.ran, { code: 0, signal: null }, "the command that was running through the helper was not cut");
  assert.equal(got.status.restarts, 0, "the helper was never declared down");
  assert.equal(got.status.state, "ready");
});

// B2 owner review round 3, R3-1: a timeout ends the call as it does when the command is direct, even when a child of the command keeps
// the output pipe open (ssh under a hung git ls-remote): at the command's exit, not at a clock
test("a timed-out command that left a child running ends the call at the command's exit, not when the child ends", async (t) => {
  const { cp, h } = await withHelper(t);
  const t0 = Date.now();
  const r = await new Promise((res) => cp.execFile("bash", ["-c", "sleep 20 & wait"], { timeout: 500 }, (e) => res({ signal: e?.signal, killed: e?.killed, ms: Date.now() - t0 })));
  assert.deepEqual([r.signal, r.killed], ["SIGTERM", true]);
  assert.ok(r.ms < 1500, `the call ended after ${r.ms} ms`);
  assert.equal(h.status().proxied, 1);
  assert.equal(h.status().restarts, 0, "the helper is healthy: nothing was declared down");
});

// Item #188: a command slower than the kill grace to die is reported ended when it has really exited, with its real result
test("a command that takes longer than the kill grace to die ends the call at its real exit: its own code, its cleanup done, its trap run once", async (t) => {
  const { cp } = await withHelper(t, { killGraceMs: 400 });
  const work = mkdtempSync(join(tmpdir(), "spawn-helper-work-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const script = `trap 'echo x >> ${work}/traps; sleep 3; rm -f ${work}/lock; exit 1' TERM; touch ${work}/lock; sleep 8 & wait`;
  const t0 = Date.now();
  const r = await new Promise((res) =>
    cp.execFile("bash", ["-c", script], { timeout: 300 }, (e) => res({ code: e?.code, signal: e?.signal, killed: e?.killed, ms: Date.now() - t0, lock: existsSync(`${work}/lock`) })),
  );
  assert.deepEqual([r.code, r.signal, r.killed], [1, null, true], "the command's own exit code, not an invented signal");
  assert.ok(r.ms >= 3000 && r.ms < 5000, `ended after ${r.ms} ms: when the 3 s cleanup ended`);
  assert.equal(r.lock, false, "the cleanup had finished (the lock was removed) when the callback ran");
  await sleep(1200); // the old behaviour signalled a second time after the grace
  assert.equal(readFileSync(`${work}/traps`, "utf8"), "x\n", "the command was told to stop once");
});

test("execFile's timeout kills the command once: the look-alike does not run a second timeout clock of its own", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "spawn-helper-fake-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const killsFile = join(dir, "kills");
  const path = join(dir, "kill-counting-helper.mjs");
  // a stand-in helper that speaks the protocol: it starts nothing, counts the kill requests, acknowledges, and "exits" 600 ms after
  writeFileSync(
    path,
    `import net from "node:net"; import { appendFileSync } from "node:fs";
     const send = (s, type, body = "") => { const h = Buffer.alloc(5); h[0] = type; h.writeUInt32BE(Buffer.byteLength(body), 1); s.write(Buffer.concat([h, Buffer.from(body)])); };
     net.createServer((s) => {
       s.on("error", () => {});
       let buf = Buffer.alloc(0);
       s.on("data", (d) => {
         buf = Buffer.concat([buf, d]);
         while (buf.length >= 5 && buf.length >= 5 + buf.readUInt32BE(1)) {
           const type = buf[0];
           buf = buf.subarray(5 + buf.readUInt32BE(1));
           if (type === 0x53) send(s, 0x50, JSON.stringify({ pid: process.pid }));
           if (type === 0x4b) { appendFileSync(${JSON.stringify(killsFile)}, "k"); send(s, 0x41); setTimeout(() => { send(s, 0x59, '{"code":1,"signal":null}'); send(s, 0x58, '{"code":1,"signal":null}'); s.end(); }, 600); }
         }
       });
     }).listen(process.argv[3], () => process.stdout.write("ready\\n"));
     process.stdin.on("end", () => process.exit(0)); process.stdin.resume();`,
  );
  const { cp, h } = await withHelper(t, { helperPath: path, killGraceMs: 200, restartDelayMs: () => 3_600_000 });
  await until(() => h.status().state === "ready", "the stand-in helper to be ready");
  const r = await new Promise((res) => cp.execFile("whatever", [], { timeout: 150 }, (e) => res({ code: e?.code, killed: e?.killed, signal: e?.signal })));
  assert.deepEqual(r, { code: 1, killed: true, signal: null }, "ended at the (stand-in) command's exit, 600 ms after the kill, not at the 200 ms grace");
  assert.equal(readFileSync(killsFile, "utf8"), "k", "one kill request");
});

test("a `spawn` with a timeout and ignored stdio reports 'exit' at the command's real exit after a slow cleanup, once", async (t) => {
  const { cp } = await withHelper(t, { killGraceMs: 300 });
  const exits = [];
  const t0 = Date.now();
  const child = cp.spawn("bash", ["-c", "trap 'sleep 1.5; exit 4' TERM; sleep 8 & wait"], { stdio: "ignore", timeout: 200 });
  child.on("exit", (code, signal) => exits.push({ code, signal, ms: Date.now() - t0 }));
  await new Promise((res) => child.on("close", res));
  await sleep(300);
  assert.equal(exits.length, 1);
  assert.deepEqual([exits[0].code, exits[0].signal], [4, null]);
  assert.ok(exits[0].ms >= 1600 && exits[0].ms < 4000, `exit came after ${exits[0].ms} ms`);
});

test("a `spawn` caller still reading gets 'exit' at the command's exit and 'close' only when a child holding the pipe ends, as with Node", async (t) => {
  const { cp } = await withHelper(t);
  const run = (spawn) => {
    const t0 = Date.now();
    const at = {};
    const child = spawn("bash", ["-c", "sleep 2 & wait"], { timeout: 300 });
    child.stdout.on("data", () => {});
    child.on("exit", (code, signal) => (at.exit = { code, signal, ms: Date.now() - t0 }));
    return new Promise((res) =>
      child.on("close", () => {
        at.close = Date.now() - t0;
        res(at);
      }),
    );
  };
  const want = await run(real.spawn);
  const got = await run(cp.spawn);
  assert.deepEqual([got.exit.code, got.exit.signal], [want.exit.code, want.exit.signal]);
  assert.ok(got.exit.ms < 1200, `exit after ${got.exit.ms} ms`);
  assert.ok(got.close >= 1800, `close after ${got.close} ms: the pipe was held for 2 s`);
});

test("the helper going away after the command exited, with its pipe still held: the call ends with the command's real code and nothing is signalled", async (t) => {
  const { cp, h } = await withHelper(t, { restartDelayMs: () => 3_600_000 });
  const child = cp.spawn("sh", ["-c", "sleep 3 & exit 3"]);
  child.stdout.on("data", () => {});
  const ended = new Promise((res) => child.on("close", (code, signal) => res({ code, signal })));
  await new Promise((res) => child.on("exit", res));
  process.kill(h.helperPid(), "SIGKILL");
  assert.deepEqual(await ended, { code: 3, signal: null });
});

// the helper side of an abandoned call
test("the server dying while a killed command cleans up: the cleanup is not cut short (no second SIGTERM, no SIGKILL) and the helper leaves once the command has exited", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "spawn-helper-work-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const script = `trap "sleep 2; rm -f ${work}/lock; touch ${work}/cleaned; exit 143" TERM; touch ${work}/lock; sleep 6 & wait $!`;
  const r = await killedServer(t, `
    cp.execFile("sh", ["-c", ${JSON.stringify(script)}], { timeout: 400 }, () => {});
    await until(() => h.status().proxied === 1);
    await new Promise((res) => setTimeout(res, 1000)); // the kill was sent at 400 ms: the cleanup is running
    console.log(JSON.stringify({ helper: h.helperPid() }));
    setInterval(() => {}, 1000);
  `, { helperKillDelayMs: 300 });
  assert.equal(existsSync(`${work}/lock`), true);
  await until(() => existsSync(`${work}/cleaned`), "the cleanup to finish", 6000);
  assert.equal(existsSync(`${work}/lock`), false, "the lock is gone: the cleanup was not cut");
  await until(() => !alive(r.helper), "the helper to exit when the command did, though a child of it still holds the pipe", 3500);
});

// B2 owner review, finding 4: a reader that stops reading holds the command back, as a pipe does, instead of filling both processes
test("a paused reader holds a 120 MB output back: neither the server nor the helper grows by 20 MiB, and every byte arrives once it reads", async (t) => {
  const baseDir = mkdtempSync(join(tmpdir(), "spawn-helper-test-"));
  t.after(() => rmSync(baseDir, { recursive: true, force: true }));
  const total = 120 * 2 ** 20;
  const script = harness(`
    const rssOf = (pid) => Number(execFileSync("ps", ["-o", "rss=", "-p", String(pid)]).toString().trim()) * 1024;
    const helperBefore = rssOf(h.helperPid());
    const before = process.memoryUsage().rss;
    const c = cp.spawn("head", ["-c", "${total}", "/dev/zero"], { stdio: ["ignore", "pipe", "pipe"] });
    c.stdout.pause();
    await new Promise((r) => setTimeout(r, 2500));
    const grew = { server: process.memoryUsage().rss - before, helper: rssOf(h.helperPid()) - helperBefore, buffered: c.stdout.readableLength };
    let n = 0;
    c.stdout.on("data", (b) => (n += b.length));
    c.stdout.resume();
    await new Promise((r) => c.on("close", r));
    console.log(JSON.stringify({ ...grew, received: n }));
    h.stop(); // no process.exit(): on Node < 26.15.1 it can deadlock (nodejs/node#66171)
  `).replace('import { createRequire }', 'import { execFileSync } from "node:child_process";\n    import { createRequire }');
  const r = await promisify(realExecFileImport)(NODE, ["--input-type=module", "-e", script], { cwd: HERE, env: { ...process.env, B2_BASE: baseDir }, timeout: 60000 });
  const got = JSON.parse(r.stdout.trim().split("\n").pop());
  const MiB = 2 ** 20;
  assert.ok(got.server < 20 * MiB, `the server grew ${Math.round(got.server / MiB)} MiB`);
  assert.ok(got.helper < 20 * MiB, `the helper grew ${Math.round(got.helper / MiB)} MiB`);
  assert.ok(got.buffered < 4 * MiB, `${Math.round(got.buffered / MiB)} MiB sat in the stream`);
  assert.equal(got.received, total);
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
  // this child must call process.exit() (what it imports keeps it alive), so it takes the helper's flags against the exit deadlock
  const { stdout } = await promisify(realExecFileImport)(NODE, ["--no-maglev", "--no-concurrent-sparkplug", "--input-type=module", "-e", script], { cwd: HERE, timeout: 20000 });
  const got = JSON.parse(stdout.trim().split("\n").pop());
  if (got.skipped) return; // a runtime with libuv >= 1.53 spawns directly and needs no helper
  assert.equal(got.a, "via-tmux-helper");
  assert.equal(got.afterTmux, 1);
  assert.equal(got.git, "git version");
  assert.equal(got.total, 2);
});

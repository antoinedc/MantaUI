// The hung-server watcher and the exits that must not wait for a debugger (docs/superpowers/specs/2026-12-24-server-hang-recovery.md,
// §9 checks 1–7). Real child processes; the limit is shortened where a case waits for it.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const moduleUrl = (name) => JSON.stringify(new URL(name, import.meta.url).href);
const SHORT = { limitMs: 2000, tickMs: 100 };
const WATCHER_LINE = /\[hang-watch\] main thread silent for \d+s \(.*\); ending the server on purpose/;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A child that runs `body` with the watcher imported; its output and how it ended. */
function startChild(body, { env = {}, args = [] } = {}) {
  const code = `
    import { startHangWatchdog } from ${moduleUrl("./hangWatchdog.mjs")};
    import { startBlockProfiler } from ${moduleUrl("./blockProfiler.mjs")};
    import { installShutdownFlush } from ${moduleUrl("./shutdownFlush.mjs")};
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const busy = (ms) => { const t = Date.now(); while (Date.now() - t < ms); };
    ${body}
  `;
  const child = spawn(process.execPath, [...args, "--input-type=module", "-e", code], { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  const c = { child, out: "" };
  child.stdout.on("data", (d) => (c.out += d));
  child.stderr.on("data", (d) => (c.out += d));
  c.ended = new Promise((resolve) => child.on("close", (code, signal) => resolve({ code, signal })));
  c.waitFor = async (pattern, ms = 15_000) => {
    const until = Date.now() + ms;
    while (!pattern.test(c.out)) {
      assert.ok(Date.now() < until && child.exitCode === null && child.signalCode === null, `never printed ${pattern}:\n${c.out}`);
      await sleep(20);
    }
    return c.out.match(pattern);
  };
  return c;
}

/** How the child ended, or a failure (and no child left behind) when it is still there after `ms`. */
async function endedWithin(c, ms) {
  let timer;
  const hung = new Promise((resolve) => (timer = setTimeout(() => resolve(null), ms)));
  const end = await Promise.race([c.ended, hung]);
  clearTimeout(timer);
  if (!end) c.child.kill("SIGKILL");
  assert.ok(end, `still running after ${ms} ms:\n${c.out}`);
  return end;
}

const ENDLESS = `
  startBlockProfiler({ dir: process.env.PROFILES });
  startHangWatchdog(${JSON.stringify(SHORT)});
  await sleep(500);
  console.log("looping");
  for (;;);
`;

for (const profiler of ["on", "off"]) {
  test(`an endless loop is ended by the watcher, with its log line (freeze profiler ${profiler})`, async () => {
    const PROFILES = await mkdtemp(join(tmpdir(), "hangwatch-"));
    const c = startChild(ENDLESS, { env: { PROFILES, MANTA_BLOCK_PROFILER: profiler === "off" ? "off" : "" } });
    assert.equal((await endedWithin(c, 20_000)).signal, "SIGKILL", c.out);
    assert.match(c.out, WATCHER_LINE);
  });
}

test("freezes of half the limit, with a recovery between, leave the server running", async () => {
  const c = startChild(`
    startHangWatchdog(${JSON.stringify(SHORT)});
    await sleep(500);
    for (let i = 0; i < 3; i++) { busy(${SHORT.limitMs / 2}); await sleep(500); }
    console.log("survived");
    process.exit(0);
  `);
  assert.deepEqual(await endedWithin(c, 20_000), { code: 0, signal: null }, c.out);
  assert.match(c.out, /survived/);
  assert.doesNotMatch(c.out, WATCHER_LINE);
});

// Far above any real stall of a busy machine, which the watcher rightly counts, and far below the hour one clock reading jumps by.
const WIDE_LIMIT_MS = 30_000;

test("every clock jumping hours ahead between two checks (a long sleep) does not end the server", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hangwatch-sleep-"));
  const jumpy = join(dir, "jumpy.worker.mjs"); // the real watcher, in a thread where every reading of a clock is an hour after the last
  await writeFile(
    jumpy,
    `let ms = Date.now();
     const jump = () => (ms += 3_600_000);
     Date.now = jump;
     performance.now = jump;
     process.hrtime.bigint = () => BigInt(jump()) * 1_000_000n;
     await import(${moduleUrl("./hangWatchdog.worker.mjs")});`,
  );
  const c = startChild(`
    startHangWatchdog({ ...${JSON.stringify(SHORT)}, limitMs: ${WIDE_LIMIT_MS}, workerUrl: new URL(${JSON.stringify(pathToFileURL(jumpy).href)}) });
    await sleep(500);
    busy(${SHORT.limitMs / 4}); // some checks see no new heartbeat
    await sleep(500);
    console.log("survived");
    process.exit(0);
  `);
  assert.deepEqual(await endedWithin(c, 20_000), { code: 0, signal: null }, c.out);
  assert.match(c.out, /survived/);
  assert.doesNotMatch(c.out, /\[hang-watch\]/);
});

test("a watcher that dies leaves the server running and logs one line", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hangwatch-dead-"));
  const crash = join(dir, "crash.worker.mjs");
  await writeFile(crash, `throw new Error("boom");\n`);
  const c = startChild(`
    startHangWatchdog({ workerUrl: new URL(${JSON.stringify(pathToFileURL(crash).href)}) });
    await sleep(1500);
    console.log("survived");
    process.exit(0);
  `);
  assert.deepEqual(await endedWithin(c, 20_000), { code: 0, signal: null }, c.out);
  assert.equal(c.out.split("\n").filter((l) => l.startsWith("[hang-watch]")).length, 1, c.out);
  assert.match(c.out, /\[hang-watch\] the watcher stopped.*boom/);
});

// ---- exits after the debugger port was opened (checks 4–6) ----

// The server's own set-up, with the production limit: the watcher must play no part in these.
const SERVER = `
  startBlockProfiler({ dir: process.env.PROFILES });
  installShutdownFlush({ flush: async () => {} });
  startHangWatchdog();
  process.on("SIGWINCH", () => { throw new Error("uncaught-on-purpose"); });
  process.on("SIGHUP", () => { Promise.reject(new Error("rejected-on-purpose")); });
  setInterval(() => {}, 1000);
  await sleep(700);
  console.log("ready");
`;

const EXITS = [
  { name: "stop signal", signal: "SIGTERM", expect: { code: null, signal: "SIGKILL" } },
  { name: "uncaught error", signal: "SIGWINCH", expect: { code: 1, signal: null }, message: "uncaught-on-purpose" },
  { name: "unhandled rejection", signal: "SIGHUP", expect: { code: 1, signal: null }, message: "rejected-on-purpose" },
];

for (const attached of [false, true]) {
  for (const exit of EXITS) {
    test(`after a profiling session, with the debugger ${attached ? "still attached" : "gone"}, a ${exit.name} ends the process at once`, async () => {
      const PROFILES = await mkdtemp(join(tmpdir(), "hangwatch-exit-"));
      // its own inspector port, so SIGUSR1 never meets another process's
      const c = startChild(SERVER, { env: { PROFILES }, args: ["--inspect-port=0"] });
      await c.waitFor(/ready/);
      c.child.kill("SIGUSR1");
      const [url] = await c.waitFor(/ws:\/\/\S+/);
      const debug = new globalThis.WebSocket(url);
      await new Promise((resolve, reject) => ((debug.onopen = resolve), (debug.onerror = reject)));
      const answered = new Promise((resolve) => (debug.onmessage = resolve));
      debug.send(JSON.stringify({ id: 1, method: "Runtime.enable" }));
      await answered;
      if (!attached) {
        debug.close();
        await sleep(500);
      }
      c.child.kill(exit.signal);
      assert.deepEqual(await endedWithin(c, 10_000), exit.expect, c.out);
      debug.close();
      assert.doesNotMatch(c.out, WATCHER_LINE);
      if (exit.message) assert.match(c.out, new RegExp(`\\[fatal\\] Error: ${exit.message}\\n\\s+at `));
    });
  }
}

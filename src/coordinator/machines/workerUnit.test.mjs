// The shipped worker service under a real systemd: `systemctl restart` ends the daemon, not the engine it started, and a process of
// it killed for memory does not stop it.
// Installs a throwaway unit, so only where asked for: as root on a disposable machine, with MANTA_SYSTEMD_TEST=1.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const skip = process.env.MANTA_SYSTEMD_TEST === "1" ? false : "needs root and systemd on a throwaway machine (MANTA_SYSTEMD_TEST=1)";
const systemctl = (...a) => execFileSync("systemctl", a, { stdio: "pipe" });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// stand-ins for the daemon and its engine: the engine gets its own process group; a daemon that finds it alive attaches
const DAEMON = `
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
const dir = process.argv[2];
let pid = existsSync(dir + "/pid") ? Number(readFileSync(dir + "/pid")) : 0;
let did = "attached";
try { if (!pid) throw 0; process.kill(pid, 0); } catch {
  const engine = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
  engine.unref();
  pid = engine.pid;
  writeFileSync(dir + "/pid", String(pid));
  did = "started";
}
appendFileSync(dir + "/log", did + " " + pid + "\\n");
setInterval(() => {}, 1000);
`;

/** Start the unit, restart it, and return what the two daemons did. */
async function restart(unitText) {
  const dir = mkdtempSync(join(tmpdir(), "manta-unit-"));
  const name = `manta-worker-test-${process.pid}.service`;
  const file = `/etc/systemd/system/${name}`;
  writeFileSync(join(dir, "daemon.mjs"), DAEMON);
  writeFileSync(file, unitText.replace(/^ExecStart=.*$/m, `ExecStart=${process.execPath} ${dir}/daemon.mjs ${dir}`).replace(/^User=.*$/m, "").replace(/^WorkingDirectory=.*$/m, `WorkingDirectory=${dir}`));
  const lines = async (n) => {
    for (let i = 0; i < 200; i++) {
      const got = existsSync(join(dir, "log")) ? readFileSync(join(dir, "log"), "utf8").trim().split("\n") : [];
      if (got.length >= n) return got;
      await sleep(50);
    }
    throw new Error("the daemon did not start");
  };
  try {
    systemctl("daemon-reload");
    systemctl("start", name);
    const [first] = await lines(1);
    systemctl("restart", name);
    const [, second] = await lines(2);
    return { first: first.split(" "), second: second.split(" ") };
  } finally {
    systemctl("stop", name);
    rmSync(file);
    systemctl("daemon-reload");
    for (const line of existsSync(join(dir, "log")) ? readFileSync(join(dir, "log"), "utf8").trim().split("\n") : []) {
      try {
        process.kill(Number(line.split(" ")[1]), "SIGKILL");
      } catch {
        // already dead
      }
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

// a daemon whose child fills memory, once: what runs under the worker when a task's tests do
const HUNGRY = `
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
const dir = process.argv[2];
appendFileSync(dir + "/log", "started " + process.pid + "\\n");
if (!existsSync(dir + "/hogged")) {
  writeFileSync(dir + "/hogged", "");
  const hog = spawn(process.execPath, ["-e", "const held = []; for (;;) held.push(Buffer.alloc(16 * 1048576, 1))"], { stdio: "ignore" });
  hog.on("exit", (code, signal) => appendFileSync(dir + "/log", "child " + signal + "\\n"));
}
setInterval(() => {}, 1000);
`;

/** Start the unit with little memory, let its child run out, and return what was logged 5 s after that. */
async function outOfMemory(unitText) {
  const dir = mkdtempSync(join(tmpdir(), "manta-unit-"));
  const name = `manta-worker-oom-test-${process.pid}.service`;
  const file = `/etc/systemd/system/${name}`;
  writeFileSync(join(dir, "daemon.mjs"), HUNGRY);
  writeFileSync(
    file,
    unitText
      .replace(/^ExecStart=.*$/m, `ExecStart=${process.execPath} ${dir}/daemon.mjs ${dir}`)
      .replace(/^User=.*$/m, "")
      .replace(/^WorkingDirectory=.*$/m, `WorkingDirectory=${dir}`)
      .replace(/^\[Service\]$/m, "[Service]\nMemoryMax=200M\nMemorySwapMax=0"),
  );
  const logged = () => (existsSync(join(dir, "log")) ? readFileSync(join(dir, "log"), "utf8").trim().split("\n") : []);
  try {
    systemctl("daemon-reload");
    systemctl("start", name);
    // the kill: the child's end is seen by its daemon, or the daemon is started a second time
    for (let i = 0; logged().length < 2; i++) {
      if (i > 600) throw new Error("memory did not run out");
      await sleep(50);
    }
    await sleep(5000);
    return logged().map((line) => line.split(" "));
  } finally {
    systemctl("stop", name);
    rmSync(file);
    systemctl("daemon-reload");
    rmSync(dir, { recursive: true, force: true });
  }
}

const UNIT = readFileSync(new URL("../../../scripts/worker/snapshot/manta-worker.service", import.meta.url), "utf8");

test("the engine outlives `systemctl restart manta-worker` and the new daemon attaches to it", { skip }, async () => {
  const { first, second } = await restart(UNIT);
  assert.equal(first[0], "started");
  assert.deepEqual(second, ["attached", first[1]]);
});

test("control: without KillMode=process the restart takes the engine with it", { skip }, async () => {
  const { first, second } = await restart(UNIT.replace(/^KillMode=.*$/m, ""));
  assert.equal(second[0], "started");
  assert.notEqual(second[1], first[1]);
});

test("a child killed for memory leaves the same worker running", { skip }, async () => {
  const log = await outOfMemory(UNIT);
  assert.deepEqual(log.slice(1), [["child", "SIGKILL"]]); // and no second start
});

test("control: without OOMPolicy=continue the kill takes the worker down and it starts again", { skip }, async () => {
  const log = await outOfMemory(UNIT.replace(/^OOMPolicy=.*$/m, ""));
  assert.equal(log.filter(([what]) => what === "started").length, 2);
});

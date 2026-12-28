// The Claude Code updater as a real process tree, against a fake `claude` in a throwaway HOME: it is stopped
// when it hangs, and the upgrade lock stays with it for as long as it lives, whoever started it.

import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createClaudeAutoUpdate } from "./claudeAutoUpdate.mjs";
import { pidFileHeld } from "./claudeUpgradeLock.mjs";
import { createCliDetector, runUpgrade } from "./cliUpdates.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const roots = [];
const started = []; // process groups started by the tests
after(() => {
  for (const pid of started) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* gone, as it should be */
    }
  }
  roots.forEach((r) => rmSync(r, { recursive: true, force: true }));
});

// `claude update` hangs, ignores the polite signal and has a child that does the same. With `release` the
// test can let it finish instead.
// Every test is bounded, so an updater that is never stopped fails its own test.
const BOUND = { timeout: 20_000 };

const HANGING_CLAUDE = `#!/bin/sh
[ "$1" = "--version" ] && echo "2.1.0 (Claude Code)" && exit 0
trap '' TERM
sleep 30 &
echo "$$ $!" > "$HOME/pids"
while [ ! -e "$HOME/release" ]; do sleep 0.05; done
kill -KILL $!
exit 0
`;

function box() {
  const root = mkdtempSync(join(tmpdir(), "manta-claude-proc-"));
  roots.push(root);
  const bin = join(root, ".local", "bin");
  mkdirSync(bin, { recursive: true });
  mkdirSync(join(root, ".manta"));
  writeFileSync(join(bin, "claude"), HANGING_CLAUDE);
  chmodSync(join(bin, "claude"), 0o755);
  return {
    root,
    env: { HOME: root, MANTA_STATE_HOME: root, PATH: `${bin}:/usr/bin:/bin` },
    lock: join(root, ".manta", "claude-upgrade.lock"),
    state: join(root, ".manta", "claude-auto-update.json"),
    release: () => writeFileSync(join(root, "release"), ""),
  };
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function until(what, check, ms = 10_000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

async function updaterPids(b) {
  const file = join(b.root, "pids");
  await until("the updater to start", () => existsSync(file) && readFileSync(file, "utf8").endsWith("\n"));
  const pids = readFileSync(file, "utf8").trim().split(" ").map(Number);
  started.push(...pids);
  return pids;
}

/** An auto-updater on this box, with real processes and only the registry faked. */
function autoUpdater(b, limits) {
  const detector = createCliDetector({
    env: b.env,
    fetchJson: async () => ({ version: "2.1.4" }),
    getNpmGlobalRoot: async () => null,
  });
  return createClaudeAutoUpdate({
    detector,
    record: () => {},
    statePath: b.state,
    lockPath: b.lock,
    serverUpdatePidPath: join(b.root, ".manta", "self-update.pid"),
    upgradeDeps: { env: b.env },
    limits,
    warn: () => {},
  });
}

test("a hanging updater and its children are killed, the lock is released and the attempt counts as failed", BOUND, async () => {
  const b = box();
  const done = autoUpdater(b, { timeoutMs: 1000, graceMs: 1000 }).tick();
  const pids = await updaterPids(b);
  await done;
  await until("the updater's processes to die", () => !pids.some(alive), 2000);
  assert.equal(existsSync(b.lock), false);
  assert.equal(JSON.parse(readFileSync(b.state, "utf8")).failedDays, 1);
});

/** Start `script` as its own process (the server, or a server update), then kill it mid-upgrade. */
async function killedMidUpgrade(b, args) {
  const parent = spawn(process.execPath, args, { env: b.env, stdio: "ignore" });
  started.push(parent.pid);
  const exited = new Promise((r) => parent.on("close", r));
  const pids = await updaterPids(b);
  // The updater can report in before the parent has named it in the lock.
  await until("the lock to be handed over", () => !existsSync(b.lock) || readFileSync(b.lock, "utf8").trim() !== String(parent.pid));
  parent.kill("SIGKILL");
  await exited;
  return pids;
}

/** A node program that runs `body` with the modules under test imported. */
const program = (body) => [
  "--input-type=module",
  "-e",
  `import { createClaudeAutoUpdate } from ${JSON.stringify(join(HERE, "claudeAutoUpdate.mjs"))};
   import { createCliDetector, runUpgrade } from ${JSON.stringify(join(HERE, "cliUpdates.mjs"))};
   ${body}`,
];

const serverProgram = (b) =>
  program(`
    const detector = createCliDetector({ fetchJson: async () => ({ version: "2.1.4" }), getNpmGlobalRoot: async () => null });
    await createClaudeAutoUpdate({
      detector, record: () => {}, statePath: ${JSON.stringify(b.state)}, lockPath: ${JSON.stringify(b.lock)},
      serverUpdatePidPath: ${JSON.stringify(join(b.root, ".manta", "self-update.pid"))},
    }).tick();`);

const serverUpdateStep = (b) => {
  const script = join(HERE, "..", "..", "scripts", "upgrade-clis.mjs");
  const offline = "data:text/javascript,globalThis.fetch=async()=>{throw new Error('offline')}";
  return ["--import", offline, script, `--state-file=${join(b.root, "cli.state")}`];
};

for (const [name, parentArgs] of [
  ["the server restarts", serverProgram],
  ["a server update is killed", serverUpdateStep],
]) {
  test(`when ${name} mid-upgrade, no second upgrade starts until the updater has exited`, BOUND, async () => {
    const b = box();
    const [updater] = await killedMidUpgrade(b, parentArgs(b));
    assert.ok(alive(updater), "the updater lives on");

    const pressed = await autoUpdater(b).update();
    assert.equal(pressed.ok, false);
    assert.match(pressed.error, /already running/);

    b.release();
    await until("the updater to exit", () => !alive(updater) && !pidFileHeld(b.lock));
    writeFileSync(join(b.root, "pids"), "");
    assert.equal((await autoUpdater(b).update()).ok, true);
  });
}

test("the time limit still applies to an updater whose starter has died", BOUND, async () => {
  const b = box();
  const claude = join(b.root, ".local", "bin", "claude");
  const pids = await killedMidUpgrade(
    b,
    program(`await runUpgrade([${JSON.stringify(claude)}, "update"], { timeoutMs: 1000, graceMs: 1000 });`),
  );
  await until("the orphaned updater to be stopped", () => !pids.some(alive), 8000);
});

test("an updater that finishes in time leaves nothing behind", BOUND, async () => {
  const b = box();
  b.release();
  const t0 = Date.now();
  await runUpgrade([join(b.root, ".local", "bin", "claude"), "update"], { env: b.env, timeoutMs: 60_000 });
  assert.ok(Date.now() - t0 < 10_000);
});

// What `claude update` does on an npm install, measured with the real one: npm moves the installed package
// aside and removes the `claude` link before it downloads, so stopping it there leaves no `claude` at all.
const NPM_STYLE_CLAUDE = `#!/bin/sh
[ "$1" = "--version" ] && echo "2.1.0 (Claude Code)" && exit 0
trap '' TERM
mv "$HOME/lib/claude-code" "$HOME/lib/.claude-code-retired"
rm "$HOME/.local/bin/claude"
echo "$$" > "$HOME/pids"
sleep 30
`;

function npmBox() {
  const b = box();
  const pkg = join(b.root, "lib", "claude-code", "bin");
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, "claude.exe"), NPM_STYLE_CLAUDE);
  chmodSync(join(pkg, "claude.exe"), 0o755);
  const link = join(b.root, ".local", "bin", "claude");
  rmSync(link);
  symlinkSync("../../lib/claude-code/bin/claude.exe", link);
  b.version = () => spawnSync(link, ["--version"], { encoding: "utf8" }).stdout?.trim() ?? null;
  return b;
}

test("an interrupted upgrade leaves a working claude", BOUND, async () => {
  const b = npmBox();
  await autoUpdater(b, { timeoutMs: 1000, graceMs: 1000 }).tick();
  assert.equal(b.version(), "2.1.0 (Claude Code)");
  assert.equal(existsSync(join(b.root, ".manta", "claude-previous")), false, "the spare copy is gone");
  assert.equal(JSON.parse(readFileSync(b.state, "utf8")).failedDays, 1);
});

test("an upgrade interrupted after the server died is repaired by the next check", BOUND, async () => {
  const b = npmBox();
  const [updater] = await killedMidUpgrade(b, serverProgram(b));
  process.kill(updater, "SIGKILL");
  await until("the updater to exit", () => !alive(updater));
  assert.equal(b.version(), null, "claude is gone");
  await autoUpdater(b).tick();
  assert.equal(b.version(), "2.1.0 (Claude Code)");
});

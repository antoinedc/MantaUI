// The coordinator process and the data volume's scratch folder (tracker #1134). Its own file: it needs no machines and no load rig.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startCoordinator } from "./client.mjs";

const temp = (t) => {
  const dir = mkdtempSync(join(tmpdir(), "manta-scratch-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

/** Starts the real process and notes what it was started with. */
async function started(t, dir, scratchDir) {
  const seen = { logged: [] };
  const spawnProcess = (command, args, options) => {
    seen.tmpdirVariable = options.env.TMPDIR;
    const child = spawn(command, args, options);
    const write = child.stdin.write.bind(child.stdin);
    child.stdin.write = (line) => ((seen.tmpDir = JSON.parse(line).tmpDir), write(line));
    return child;
  };
  const config = { dbPath: join(dir, "c.sqlite"), tmpDir: join(dir, "own-tmp"), scratchDir, api: "http://127.0.0.1:9", accept: { min: "1.0.0", max: "1.0.0" }, desired: { build: "1.0.0", sha256: "a".repeat(64), url: "x" } };
  const coordinator = startCoordinator({ config, spawnProcess, log: (level, message) => seen.logged.push([level, message]) });
  t.after(() => coordinator.close());
  await coordinator.ready();
  return seen;
}

test("the coordinator's temporary files go to the data volume's scratch folder", async (t) => {
  const dir = temp(t);
  const scratch = join(dir, "scratch");
  const seen = await started(t, dir, scratch);
  assert.deepEqual([seen.tmpdirVariable, seen.tmpDir], [scratch, scratch]);
});

test("a data volume that can't be written to is logged, and the coordinator starts with the usual temporary folders", async (t) => {
  const dir = temp(t);
  writeFileSync(join(dir, "not-a-folder"), "");
  const scratch = join(dir, "not-a-folder", "scratch");
  const seen = await started(t, dir, scratch);
  assert.equal(seen.tmpdirVariable, process.env.TMPDIR);
  assert.equal(seen.tmpDir, join(dir, "own-tmp"));
  assert.ok(seen.logged.some(([level, message]) => level === "error" && message.includes(scratch)), JSON.stringify(seen.logged));
});

test("the coordinator starts when its scratch folder and the usual temp folder are both missing", async (t) => {
  const dir = temp(t);
  writeFileSync(join(dir, "not-a-folder"), "");
  const before = process.env.TMPDIR;
  t.after(() => (before === undefined ? delete process.env.TMPDIR : (process.env.TMPDIR = before)));
  process.env.TMPDIR = join(dir, "missing");
  const seen = await started(t, dir, join(dir, "not-a-folder", "scratch"));
  assert.equal(seen.tmpdirVariable, join(dir, "missing"));
});

test("starting removes the preparation folders an earlier run left, and nothing else", async (t) => {
  const dir = temp(t);
  const scratch = join(dir, "scratch");
  const gone = spawnSync(process.execPath, ["-e", ""]).pid;
  const folder = (name) => {
    mkdirSync(join(scratch, name), { recursive: true });
    writeFileSync(join(scratch, name, "project.bundle"), "x");
    return join(scratch, name);
  };
  const left = [folder("manta-prepare-AbC123"), folder(`manta-prepare-${gone}-AbC123`)];
  // another process that still runs is preparing this one
  const kept = [folder(`manta-prepare-${process.pid}-AbC123`), folder("manta-skills-AbC123")];
  await started(t, dir, scratch);
  assert.deepEqual([...left, ...kept].map((path) => existsSync(path)), [false, false, true, true]);
});

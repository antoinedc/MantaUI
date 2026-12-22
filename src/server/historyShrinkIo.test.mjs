import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { runRebuildChild, killLeftoverRebuild, waitUntilAnswering } from "./historyShrinkIo.mjs";

function smallDb(dir) {
  const path = join(dir, "opencode.db");
  const db = new DatabaseSync(path);
  db.exec("CREATE TABLE session_message (id TEXT PRIMARY KEY, data TEXT); INSERT INTO session_message VALUES ('a', 'x'), ('b', 'y');");
  db.close();
  return path;
}

test("the rebuild child returns the result line and reports its pid", async () => {
  const dir = mkdtempSync(join(tmpdir(), "shrink-io-"));
  try {
    const src = smallDb(dir);
    const pids = [];
    const r = await runRebuildChild({ src, dest: join(dir, "new.db"), timeoutMs: 30_000, onPid: (p) => pids.push(p) });
    assert.equal(r.ok, true);
    assert.equal(r.tables.session_message, 2);
    assert.equal(pids.length, 1);
    assert.ok(existsSync(join(dir, "new.db")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a rebuild that finds a difference rejects with its reason", async () => {
  const dir = mkdtempSync(join(tmpdir(), "shrink-io-"));
  try {
    await assert.rejects(() => runRebuildChild({ src: join(dir, "missing.db"), dest: join(dir, "new.db"), timeoutMs: 30_000 }), /unable to open|no such|SQLITE|cannot open/i);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("FR-006: a rebuild that outlives its budget is killed and rejects", async () => {
  const dir = mkdtempSync(join(tmpdir(), "shrink-io-"));
  try {
    const script = join(dir, "hang.mjs");
    writeFileSync(script, "setInterval(() => {}, 1000);\n");
    const t0 = Date.now();
    await assert.rejects(() => runRebuildChild({ src: "a", dest: "b", timeoutMs: 300, script }), /did not finish within .* minutes and was stopped/);
    assert.ok(Date.now() - t0 < 5000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a child that dies without a result line rejects with how it ended", async () => {
  const dir = mkdtempSync(join(tmpdir(), "shrink-io-"));
  try {
    const script = join(dir, "crash.mjs");
    writeFileSync(script, "console.error('boom'); process.exit(3);\n");
    await assert.rejects(() => runRebuildChild({ src: "a", dest: "b", timeoutMs: 30_000, script }), /ended without a result \(exit 3\): boom/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a leftover rebuild process is killed only when it really is the rebuild script", async () => {
  const killed = [];
  const exec = (cmd, args, cb) => cb(null, args.at(-1) === "111" ? "node /app/src/server/historyShrinkRebuild.mjs a b\n" : "/usr/bin/some-other-program\n");
  await killLeftoverRebuild(111, { exec, kill: (pid, sig) => killed.push([pid, sig]) });
  await killLeftoverRebuild(222, { exec, kill: (pid, sig) => killed.push([pid, sig]) });
  assert.deepEqual(killed, [[111, "SIGKILL"]]);
});

test("waiting for opencode to answer: true once a probe succeeds, false when the time runs out", async () => {
  let clock = 0;
  let n = 0;
  const base = { sleep: async (ms) => void (clock += ms), now: () => clock, pollMs: 1000 };
  assert.equal(await waitUntilAnswering({ ...base, timeoutMs: 10_000, probe: async () => { if (++n < 3) throw new Error("refused"); } }), true);
  assert.equal(n, 3);
  clock = 0;
  assert.equal(await waitUntilAnswering({ ...base, timeoutMs: 5000, probe: async () => { throw new Error("refused"); } }), false);
});

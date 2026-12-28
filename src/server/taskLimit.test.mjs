// The task limit as Settings → Servers saves it: into the box's config.json, read back by `jobLimit.mjs` with no restart.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { statePath } from "../shared/paths.mjs";
import { maxRunningJobs } from "./jobLimit.mjs";
import { configGet, configUpdate, setTaskLimit, taskLimitState } from "./local.mjs";

// (the state folder here is the test's sandbox)
const file = statePath("config.json");

test("saved beside the other settings and in force at once; a broken file is never written over", async (t) => {
  t.after(() => rmSync(file, { force: true }));
  mkdirSync(dirname(file), { recursive: true });
  rmSync(file, { force: true });
  await configUpdate({ cacheTtl: "1h" });
  assert.deepEqual(await setTaskLimit(4), { ok: true });
  assert.equal(maxRunningJobs(), 4);
  assert.equal((await configGet()).maxRunningJobs, 4);
  assert.equal(JSON.parse(readFileSync(file, "utf8")).cacheTtl, "1h");
  // lowered and raised again
  assert.deepEqual(await setTaskLimit(12), { ok: true });
  assert.equal(maxRunningJobs(), 12);

  writeFileSync(file, "{ not json");
  assert.equal(taskLimitState(), "unreadable");
  const res = await setTaskLimit(5);
  assert.deepEqual([res.ok, res.code], [false, "failed"]);
  assert.match(res.message, /can’t be read, so nothing was changed/);
  assert.equal(readFileSync(file, "utf8"), "{ not json");
});

test("no file is fine; a value out of bounds is refused and a failed write is said without its error", async () => {
  const dir = mkdtempSync(join(tmpdir(), "m-limit-"));
  assert.equal(taskLimitState(join(dir, "config.json")), "editable");
  rmSync(dir, { recursive: true });
  const written = [];
  const update = async (patch) => void written.push(patch);
  for (const value of [2, 101, 3.5, "5", null]) {
    const res = await setTaskLimit(value, { update });
    assert.deepEqual([res.ok, res.code], [false, "invalid"], String(value));
  }
  assert.deepEqual(written, []);
  const logged = [];
  const res = await setTaskLimit(5, {
    state: () => "editable",
    update: async () => {
      throw Object.assign(new Error("/secret ENOSPC"), { code: "ENOSPC" });
    },
    log: (l) => logged.push(l),
  });
  assert.deepEqual(res, { ok: false, code: "failed", message: "Your box didn’t save this: its disk is full." });
  assert.match(logged.join("\n"), /ENOSPC/);
});

// The two Freestyle limits of Settings → Servers: saving changes one value of `workers.json` and nothing else.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createFreestyleLimits } from "./freestyleLimits.mjs";

const SETTINGS = { enabled: true, agents: ["dev"], maxMachines: 8, dailyUsd: 30, keyFile: "/k", projects: { web: { setup: "npm ci" } }, local: { enabled: false } };

function box(t, { text, key = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "limits-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "workers.json");
  const keyCopy = join(dir, "freestyle-key");
  if (text !== undefined) writeFileSync(file, text, { mode: 0o644 });
  if (key) writeFileSync(keyCopy, "k");
  const logged = [];
  const limits = createFreestyleLimits({ file, keyCopy, log: (l) => logged.push(l) });
  return { dir, file, limits, logged, read: () => JSON.parse(readFileSync(file, "utf8")) };
}

test("saving one limit keeps everything else in the file, readable by the owner only", async (t) => {
  for (const [key, value] of [["maxMachines", 30], ["dailyUsd", 120.5]]) {
    const b = box(t, { text: JSON.stringify(SETTINGS) });
    assert.deepEqual(await b.limits.set(key, value), { ok: true });
    assert.deepEqual(b.read(), { ...SETTINGS, [key]: value });
    assert.equal(statSync(b.file).mode & 0o777, 0o600);
    assert.deepEqual(readdirSync(b.dir), ["workers.json"]);
    assert.equal(b.limits.state(), "editable");
  }
});

test("two saves at once both stay", async (t) => {
  const b = box(t, { text: JSON.stringify(SETTINGS) });
  await Promise.all([b.limits.set("maxMachines", 30), b.limits.set("dailyUsd", 120)]);
  assert.deepEqual(b.read(), { ...SETTINGS, maxMachines: 30, dailyUsd: 120 });
});

test("with a saved key and no file, a save creates the file of what a key turns on, with the one value changed", async (t) => {
  const b = box(t, { key: true });
  assert.equal(b.limits.state(), "editable");
  assert.deepEqual(await b.limits.set("dailyUsd", 20), { ok: true });
  assert.deepEqual(b.read(), { enabled: true, projects: "all", agents: "all", maxMachines: 5, dailyUsd: 20 });
  assert.equal(statSync(b.file).mode & 0o777, 0o600);
});

test("with no file and no key there is nothing to edit, and no file is made", async (t) => {
  const b = box(t);
  assert.equal(b.limits.state(), undefined);
  const res = await b.limits.set("maxMachines", 3);
  assert.deepEqual([res.ok, res.code], [false, "failed"]);
  assert.match(res.message, /API key/);
  assert.equal(existsSync(b.file), false);
});

test("a file that can't be parsed is never overwritten, and the answer says so", async (t) => {
  for (const text of ["{ not json", "[1]", "null", ""]) {
    const b = box(t, { text, key: true });
    assert.equal(b.limits.state(), "unreadable");
    const res = await b.limits.set("maxMachines", 3);
    assert.deepEqual([res.ok, res.code], [false, "failed"]);
    assert.match(res.message, /can’t be read.*nothing was changed/);
    assert.equal(readFileSync(b.file, "utf8"), text);
  }
});

test("a value out of bounds, or not a number, or another setting is refused and nothing is written", async (t) => {
  const text = JSON.stringify(SETTINGS);
  const b = box(t, { text });
  for (const [key, value] of [["maxMachines", 0], ["maxMachines", 101], ["maxMachines", 2.5], ["maxMachines", "3"], ["dailyUsd", 0], ["dailyUsd", 1001], ["dailyUsd", NaN], ["dailyUsd", null], ["keyFile", 1], ["__proto__", 1]]) {
    const res = await b.limits.set(key, value);
    assert.deepEqual([res.ok, res.code], [false, "invalid"], `${key}=${String(value)}`);
  }
  assert.equal(readFileSync(b.file, "utf8"), text);
});

test("a write that fails is said, with no path or error text", { skip: process.getuid?.() === 0 }, async (t) => {
  const b = box(t, { text: JSON.stringify(SETTINGS) });
  chmodSync(b.dir, 0o500);
  const res = await b.limits.set("maxMachines", 3).finally(() => chmodSync(b.dir, 0o700));
  assert.deepEqual([res.ok, res.code], [false, "failed"]);
  assert.match(res.message, /couldn’t write/);
  assert.ok(!res.message.includes(b.dir) && !/EACCES/.test(res.message));
  assert.match(b.logged.join("\n"), /EACCES/);
});

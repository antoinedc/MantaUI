import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EMPTY_SETUP, createSetupReader, parseSetup } from "./setup.mjs";

const good = { labels: [{ name: "A", handlers: ["some-agent"], next: ["B"], oneAtATime: true }, { name: "B", handlers: ["manta"] }], rules: [{ kind: "code-version", while: "A", add: "B" }] };

test("a valid setup is read with defaults filled in", () => {
  assert.deepEqual(parseSetup(JSON.stringify(good)), { labels: [{ name: "A", handlers: ["some-agent"], next: ["B"], oneAtATime: true }, { name: "B", handlers: ["manta"], next: [], oneAtATime: false }], rules: good.rules });
  assert.deepEqual(parseSetup('{"labels":[]}'), { labels: [], rules: [] });
});

test("a setup that is wrong says where, and is never half-read", () => {
  const bad = (data, why) => assert.throws(() => parseSetup(typeof data === "string" ? data : JSON.stringify(data)), why);
  bad("not json", /isn't valid JSON/);
  bad({}, /wrong at the top/);
  bad({ labels: [{ name: "" }] }, /wrong at \/labels\/0\/name/);
  bad({ labels: [{ name: "A", extra: 1 }] }, /wrong at \/labels\/0/);
  bad({ labels: [{ name: "A", handlers: ["Bad Name"] }] }, /wrong at \/labels\/0\/handlers\/0/);
  bad({ labels: [{ name: "A" }, { name: "a" }] }, /names the label "a" twice/);
  bad({ labels: [{ name: "A", next: ["Z"] }] }, /followed by "Z", which isn't listed/);
  bad({ labels: [{ name: "A" }], rules: [{ kind: "code-version", while: "A", add: "Z" }] }, /rule names "Z"/);
  bad({ labels: [{ name: "A" }], rules: [{ kind: "something-else", while: "A", add: "A" }] }, /wrong at \/rules\/0/);
});

test("no file is an empty setup; an unreadable or invalid file throws instead of reading as empty", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "tracker-setup-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.equal(await createSetupReader({ path: join(dir, "missing.json") })(), EMPTY_SETUP);
  const file = join(dir, "setup.json");
  writeFileSync(file, JSON.stringify(good));
  assert.equal((await createSetupReader({ path: file })()).labels.length, 2);
  writeFileSync(file, "{ broken");
  await assert.rejects(createSetupReader({ path: file })(), /isn't valid JSON/);
  mkdirSync(join(dir, "a-folder"));
  await assert.rejects(createSetupReader({ path: join(dir, "a-folder") })(), /couldn't be read/);
});

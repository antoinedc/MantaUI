import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REDACTED, createSecretScanner } from "./secretScan.mjs";

// A fake secretlint: flags `AKIA…` style tokens.
const fakeLint = async () => ({
  preset: { meta: { id: "fake-preset" } },
  lintSource: async ({ source }) => {
    const messages = [];
    for (const m of source.content.matchAll(/AKIA[A-Z0-9]{16}/g)) messages.push({ type: "message", ruleId: "aws", range: [m.index, m.index + m[0].length] });
    return { messages };
  },
});

test("flags library hits and exact matches against the secrets store", async () => {
  const s = createSecretScanner({ loadLint: fakeLint, secretValues: () => ["correct-horse-battery"] });
  const r = await s.scan("key AKIAABCDEFGHIJKLMNOP and pw correct-horse-battery done");
  assert.equal(r.clean, false);
  assert.deepEqual(r.hits.map((h) => h.source).sort(), ["secretlint", "store"]);
  assert.equal((await s.scan("nothing here")).clean, true);
});

test("redact replaces every hit, merging overlaps", async () => {
  const s = createSecretScanner({ loadLint: fakeLint, secretValues: () => ["hunter2hunter2"] });
  const r = await s.redact("a AKIAABCDEFGHIJKLMNOP b hunter2hunter2 c hunter2hunter2");
  assert.equal(r.text, `a ${REDACTED} b ${REDACTED} c ${REDACTED}`);
  assert.equal(r.redacted, 3);
});

test("fails closed when the library cannot load: not clean, unavailable", async () => {
  const s = createSecretScanner({
    loadLint: async () => {
      throw new Error("missing");
    },
    secretValues: () => [],
  });
  const r = await s.scan("hello");
  assert.equal(r.clean, false);
  assert.equal(r.unavailable, true);
  assert.equal((await s.redact("hello")).unavailable, true);
});

test("the real secretlint recommended preset flags a GitHub token (skipped when the package isn't installed)", async (t) => {
  let ok = true;
  try {
    await import("@secretlint/core");
  } catch {
    ok = false;
  }
  if (!ok) return t.skip("@secretlint/core is not installed in this checkout");
  const s = createSecretScanner({ secretValues: () => [] });
  const token = `ghp_${"a1B2c3D4e5F6g7H8i9J0".repeat(2).slice(0, 36)}`;
  const hit = await s.scan(`export TOKEN=${token}`);
  assert.equal(hit.unavailable, false);
  assert.equal(hit.clean, false);
  assert.ok(hit.hits.some((h) => h.source === "secretlint"));
  const hidden = await s.scan(`/* secretlint-disable */\nexport TOKEN=${token} // secretlint-disable-line\n`);
  assert.ok(hidden.hits.some((h) => h.source === "secretlint"), "a comment in the text can't switch the check off");
  const red = await s.redact(`export TOKEN=${token}\n`);
  assert.ok(!red.text.includes("ghp_"));
  assert.equal((await s.scan("Run npm test and read the README.")).clean, true);
});

// ---- the secrets store is read STRICTLY: a store that can't be read is not "no secrets" ----

function withStore(content, fn) {
  const dir = mkdtempSync(join(tmpdir(), "secretscan-"));
  const path = join(dir, "secrets.json");
  if (content != null) writeFileSync(path, content);
  const quiet = console.warn;
  console.warn = () => {};
  return Promise.resolve(fn(path)).finally(() => { console.warn = quiet; rmSync(dir, { recursive: true, force: true }); });
}

test("a corrupt secrets file makes the scanner unavailable (not clean) instead of scanning against no secrets", () => withStore("{ this is not json", async (secretsPath) => {
  const s = createSecretScanner({ loadLint: fakeLint, secretsPath });
  const r = await s.scan("pw correct-horse-battery");
  assert.deepEqual([r.clean, r.unavailable], [false, true]);
  assert.deepEqual([(await s.redact("pw correct-horse-battery")).unavailable], [true]);
  assert.equal((await s.snapshot().scan("x")).unavailable, true);
}));

test("a secrets file of the wrong shape is unavailable too, and a missing file is simply no secrets", async () => {
  await withStore(JSON.stringify({ secrets: [{ value: "no-key-here-at-all" }] }), async (secretsPath) => {
    assert.equal((await createSecretScanner({ loadLint: fakeLint, secretsPath }).scan("x")).unavailable, true);
  });
  await withStore(null, async (secretsPath) => {
    const r = await createSecretScanner({ loadLint: fakeLint, secretsPath }).scan("nothing");
    assert.deepEqual([r.clean, r.unavailable], [true, false]);
  });
});

test("the store's values are read from the file and matched", () => withStore(JSON.stringify({ secrets: [{ key: "K", value: "correct-horse-battery" }, { key: "S", value: "short" }] }), async (secretsPath) => {
  const r = await createSecretScanner({ loadLint: fakeLint, secretsPath }).redact("pw correct-horse-battery and short");
  assert.equal(r.text, `pw ${REDACTED} and short`, "values under 8 characters are never treated as secrets");
}));

test("a snapshot reads the secret values once, however many texts it checks", async () => {
  let reads = 0;
  const s = createSecretScanner({ loadLint: fakeLint, secretValues: () => (reads++, ["hunter2hunter2"]) });
  const sc = s.snapshot();
  const out = await Promise.all(["a hunter2hunter2", "b", "c hunter2hunter2"].map((t) => sc.redact(t)));
  assert.deepEqual([reads, out.map((o) => o.redacted)], [1, [1, 0, 1]]);
  await s.scan("x");
  assert.equal(reads, 2, "a one-off scan still reads for itself");
});

test("a scanner that can't run never logs what it was reading", async () => {
  const logged = [];
  await withStore("correct-horse-battery", async (secretsPath) => {
    console.warn = (...a) => logged.push(a.join(" ")); // withStore puts the real one back
    await createSecretScanner({ loadLint: fakeLint, secretsPath }).scan("x");
    const lintSource = async ({ source }) => { throw new Error(`cannot read ${source.content}`); };
    await createSecretScanner({ loadLint: async () => ({ ...(await fakeLint()), lintSource }), secretValues: () => [] }).scan("pw correct-horse-battery");
  });
  assert.equal(logged.length, 2);
  assert.ok(!/correct|horse|battery/.test(logged.join("\n")), logged.join("\n"));
});

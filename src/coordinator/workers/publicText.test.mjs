import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createMachineValues } from "./publicText.mjs";

test("a stored value that also stands in the OpenCode program is public text; everything else is searched for", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "manta-public-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const program = join(dir, "opencode");
  // the value lies across the pieces the file is read in
  writeFileSync(program, `${"x".repeat((1 << 20) - 4)}made-up-region-1${"x".repeat(100)}`);
  const stored = ["made-up-region-1", "made-up-secret-value-1"];
  const machine = createMachineValues({ program, read: () => stored });
  assert.deepEqual(machine.values(), stored, "not looked up yet: a secret");
  await machine.ready();
  assert.deepEqual(machine.values(), ["made-up-secret-value-1"]);
  const logs = [];
  const without = createMachineValues({ program: join(dir, "none"), read: () => stored, log: (_l, m) => logs.push(m) });
  await without.ready();
  assert.deepEqual(without.values(), stored);
  assert.equal(logs.length, 1);
  assert.ok(!logs[0].includes("made-up"));
});

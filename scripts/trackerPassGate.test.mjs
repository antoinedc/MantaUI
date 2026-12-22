// trackerPassGate.test.mjs — the gate script must not leave its ~100 MB state copy in the temp dir when it dies.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const script = join(dirname(fileURLToPath(import.meta.url)), "tracker-pass-gate.mjs");

test("a failing run removes its temp copy", () => {
  const tmp = mkdtempSync(join(tmpdir(), "gate-test-tmp-"));
  try {
    // The source file does not exist, so the script throws after it has made its temp dir.
    const r = spawnSync(process.execPath, [script, join(tmp, "missing.sqlite")], { env: { ...process.env, TMPDIR: tmp }, encoding: "utf8" });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /ENOENT/);
    assert.deepEqual(readdirSync(tmp), []);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

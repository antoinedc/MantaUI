// The snapshot's last install step: unit B's `recordSetup`, found in the release on the machine. A stand-in release until the join.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("../../../scripts/worker/snapshot/record-setup.mjs", import.meta.url));
function release(runner) {
  const dir = mkdtempSync(join(tmpdir(), "d-r-"));
  mkdirSync(join(dir, "src/worker"), { recursive: true });
  writeFileSync(join(dir, "src/worker/runner.mjs"), runner);
  writeFileSync(join(dir, "setup.sh"), "npm ci && npm run 'x y'");
  return dir;
}
const run = (dir) => execFileSync(process.execPath, [SCRIPT, dir, join(dir, "project"), join(dir, "setup.sh")], { stdio: "pipe" });

test("the release's recordSetup gets the project and the recipe's command, character for character", () => {
  const dir = release(`import { writeFileSync } from "node:fs";
export const recordSetup = async (path, setup) => writeFileSync(new URL("../../called.json", import.meta.url), JSON.stringify([path, setup]));`);
  run(dir);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "called.json"), "utf8")), [join(dir, "project"), "npm ci && npm run 'x y'"]);
});

test("a release that can't record it fails the snapshot build", () => {
  assert.throws(() => run(release("export const other = 1;")), /recordSetup is not a function/);
});

test("provision.sh records it as the worker's user, after the install", () => {
  const sh = readFileSync(new URL("../../../scripts/worker/snapshot/provision.sh", import.meta.url), "utf8");
  const install = sh.indexOf('bash -eo pipefail \'$IN/setup.sh\'');
  const record = sh.indexOf('as_user node /opt/manta/scripts/worker/snapshot/record-setup.mjs /opt/manta "$H/project" "$IN/setup.sh"');
  assert.ok(install > 0 && record > install);
});

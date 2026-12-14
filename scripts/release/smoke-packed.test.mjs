// smoke-packed.sh against a miniature packed release (a tarball of the real bin/manta, src/cli/manta.mjs and
// worker-unit files around the test's own Node): the script passes on a good one and fails loudly when
// the manifest hash is wrong or a file is missing.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SCRIPT = join(REPO, "scripts", "release", "smoke-packed.sh");

// Build dist/manta-1.0.0-linux-x64.tar.gz (+ .txt) and return its dir. `mutate(stageDir)` runs before tarring;
// `manifestBinSha` overrides the recorded hash.
function pack({ mutate = () => {}, manifestBinSha } = {}) {
  const dist = mkdtempSync(join(tmpdir(), "smoke-packed-"));
  const stage = join(dist, "stage", "manta-1.0.0");
  for (const f of [
    "bin/manta", "src/cli/manta.mjs", "scripts/install/render-worker-unit.mjs", "scripts/install/captured-env.schema.json",
    "scripts/systemd/manta-worker.service", "scripts/launchd/com.mantaui.worker.plist",
  ]) {
    mkdirSync(dirname(join(stage, f)), { recursive: true });
    cpSync(join(REPO, f), join(stage, f));
  }
  mkdirSync(join(stage, "src/server"), { recursive: true });
  writeFileSync(join(stage, "src/server/index.mjs"), "");
  writeFileSync(join(stage, "package.json"), '{"version":"1.0.0"}');
  mkdirSync(join(stage, "runtime/node/bin"), { recursive: true });
  symlinkSync(process.execPath, join(stage, "runtime/node/bin/node"));
  chmodSync(join(stage, "bin/manta"), 0o755);
  mutate(stage);
  const tar = join(dist, "manta-1.0.0-linux-x64.tar.gz");
  assert.equal(spawnSync("tar", ["-czf", tar, "-C", join(dist, "stage"), "manta-1.0.0"]).status, 0);
  const sha = manifestBinSha ?? createHash("sha256").update(readFileSync(join(stage, "bin/manta"))).digest("hex");
  writeFileSync(join(dist, "manta-1.0.0-linux-x64.txt"), `version=1.0.0\nfile_linux_x64=manta-1.0.0-linux-x64.tar.gz\nsha256_linux_x64=0\nsha256_bin_manta_linux_x64=${sha}\n`);
  rmSync(join(dist, "stage"), { recursive: true, force: true });
  return dist;
}

const smoke = (dist) => spawnSync("bash", [SCRIPT, dist], { encoding: "utf8" });

test("a good packed release passes: hash matches, the three --version commands work", () => {
  const dist = pack();
  try {
    const r = smoke(dist);
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.match(r.stdout, /bin\/manta sha256 matches the manifest/);
    for (const args of ["--version", "coordinator --version", "worker --version"]) assert.ok(r.stdout.includes(`bin/manta ${args} → manta 1.0.0`), args);
  } finally {
    rmSync(dist, { recursive: true, force: true });
  }
});

test("a manifest hash that is not bin/manta's fails the smoke", () => {
  const dist = pack({ manifestBinSha: "0".repeat(64) });
  try {
    const r = smoke(dist);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /does not match the manifest/);
  } finally {
    rmSync(dist, { recursive: true, force: true });
  }
});

test("a tarball without src/cli/manta.mjs fails the smoke", () => {
  const dist = pack({ mutate: (stage) => rmSync(join(stage, "src/cli/manta.mjs")) });
  try {
    const r = smoke(dist);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /missing src\/cli\/manta\.mjs/);
  } finally {
    rmSync(dist, { recursive: true, force: true });
  }
});

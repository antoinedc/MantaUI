// upgrade-clis.test.mjs — the release PINS opencode; the generic CLI upgrader must never run
// `opencode upgrade` (slice C3). Static: the script is a side-effecting CLI, so importing it to
// run main() would spawn real upgrades.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PINNED_CLIS } from "./upgrade-clis.mjs";

const SRC = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "upgrade-clis.mjs"), "utf8");

test("opencode is pinned, and the loop skips every pinned CLI before it prints or runs anything", () => {
  assert.ok(PINNED_CLIS.includes("opencode"));
  const skip = SRC.indexOf("if (PINNED_CLIS.includes(r.id)) continue;");
  assert.ok(skip > 0, "the pinned-CLI skip exists");
  assert.ok(skip < SRC.indexOf("MANTA_PROGRESS ${progressStep}"), "…and comes before the progress line / runUpgrade");
  assert.ok(skip < SRC.indexOf("await runUpgrade("));
});

test("importing the module does not run the upgrader", () => {
  // If main() ran on import this file would have spawned real upgrade commands (and written a state file).
  assert.match(SRC, /if \(process\.argv\[1\] && import\.meta\.url === new URL\(`file:\/\/\$\{process\.argv\[1\]\}`\)\.href\) main\(\);/);
});

// The CLI step of self-update.sh, run for real against a throwaway HOME: fake `claude`, `codex`, `kimi` and
// `curl` log what they are asked to do; the registry is unreachable.
function runStep({ lockPid } = {}) {
  const root = mkdtempSync(join(tmpdir(), "manta-upgrade-clis-"));
  try {
    const bin = join(root, ".local", "bin");
    mkdirSync(bin, { recursive: true });
    const calls = join(root, "calls.log");
    for (const name of ["claude", "codex", "kimi", "curl"]) {
      writeFileSync(join(bin, name), `#!/bin/sh\n[ "$1" = "--version" ] && echo 1.0.0 && exit 0\necho "${name} $*" >> '${calls}'\n`);
      chmodSync(join(bin, name), 0o755);
    }
    mkdirSync(join(root, ".manta"));
    const lock = join(root, ".manta", "claude-upgrade.lock");
    if (lockPid) writeFileSync(lock, `${lockPid}\n`);
    const script = join(dirname(fileURLToPath(import.meta.url)), "upgrade-clis.mjs");
    const offline = "data:text/javascript,globalThis.fetch=async()=>{throw new Error('offline')}";
    const r = spawnSync(process.execPath, ["--import", offline, script, `--state-file=${join(root, "state")}`], {
      env: { HOME: root, MANTA_STATE_HOME: root, PATH: `${bin}:/usr/bin:/bin` },
      encoding: "utf8",
      timeout: 60_000,
    });
    assert.equal(r.status, 0, r.stderr);
    return {
      calls: existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : [],
      lockLeft: existsSync(lock),
      out: r.stdout,
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("the server update upgrades Claude Code only, even with the codex and kimi binaries installed", () => {
  const r = runStep();
  assert.deepEqual(r.calls, ["claude update"]);
  assert.equal(r.lockLeft, false);
});

test("…and leaves Claude Code alone while the background update is running", () => {
  const r = runStep({ lockPid: process.pid });
  assert.deepEqual(r.calls, []);
  assert.match(r.out, /already being updated/);
});

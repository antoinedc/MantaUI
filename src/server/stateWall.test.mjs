// stateWall.test.mjs — a test process with no sandbox must refuse to resolve the box's state folder (#168).
//
// A bare `node --test src/server/x.test.mjs` (no `--import ./scripts/testSandbox.mjs`) used to resolve every store to the
// live `~/.manta`, and wrote fixture ids into the real internal-sessions / model-prefs stores. These tests run real child
// node processes against a tiny test file and read their exit code and output; the child env has the sandbox stripped so it
// looks like a person typing the bare command.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const PATHS_URL = pathToFileURL(fileURLToPath(new URL("../shared/paths.mjs", import.meta.url))).href;
const SANDBOX = fileURLToPath(new URL("../../scripts/testSandbox.mjs", import.meta.url));
const MODEL_PREFS_URL = pathToFileURL(fileURLToPath(new URL("./modelPrefs.mjs", import.meta.url))).href;

/** The environment of a person's shell: no sandbox, no test-runner markers. */
function bareEnv(home) {
  const env = { ...process.env, HOME: home };
  for (const k of ["MANTA_STATE_HOME", "MANTA_STATE_HOME_OWNER", "NODE_TEST_CONTEXT", "MANTA_FREEZE_SNAPSHOTS"]) delete env[k];
  return env;
}

function withTestFile(body, fn) {
  const dir = mkdtempSync(join(tmpdir(), "state-wall-"));
  try {
    const file = join(dir, "probe.test.mjs");
    writeFileSync(file, body);
    return fn(file, dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const PROBE = `
import { test } from "node:test";
import assert from "node:assert/strict";
import { statePath } from ${JSON.stringify(PATHS_URL)};
test("resolves a state path", () => { assert.ok(statePath("x").endsWith("x")); console.log("RESOLVED " + statePath("x")); });
`;

test("bare `node --test` on a test file refuses with the command to use", () => {
  withTestFile(PROBE, (file, dir) => {
    const r = spawnSync(process.execPath, ["--test", file], { env: bareEnv(dir), encoding: "utf8" });
    assert.notEqual(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout + r.stderr, /testSandbox\.mjs/);
    assert.match(r.stdout + r.stderr, /npm run test:file/);
    assert.doesNotMatch(r.stdout, /RESOLVED/);
  });
});

test("`node file.test.mjs` run directly refuses too", () => {
  withTestFile(PROBE, (file, dir) => {
    const r = spawnSync(process.execPath, [file], { env: bareEnv(dir), encoding: "utf8" });
    assert.notEqual(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout + r.stderr, /testSandbox\.mjs/);
  });
});

test("the same file with the sandbox import runs and resolves under the sandbox, not the home", () => {
  withTestFile(PROBE, (file, dir) => {
    const r = spawnSync(process.execPath, ["--import", SANDBOX, "--test", file], { env: bareEnv(dir), encoding: "utf8" });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const m = /RESOLVED (.+)/.exec(r.stdout);
    assert.ok(m, r.stdout);
    assert.ok(!m[1].startsWith(dir), `resolved to the home ${dir}: ${m[1]}`);
    assert.match(m[1], /manta-test-home-/);
  });
});

test("a non-test process (the box server) still resolves to the home", () => {
  const dir = mkdtempSync(join(tmpdir(), "state-wall-"));
  try {
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", `import { statePath } from ${JSON.stringify(PATHS_URL)}; console.log(statePath("auth.json"));`], {
      env: bareEnv(dir), encoding: "utf8",
    });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim(), join(dir, ".manta", "auth.json"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the model-prefs store test, run bare, refuses instead of writing ~/.manta/model-prefs.json", () => {
  withTestFile(`
import { test } from "node:test";
import { STORE_PATH } from ${JSON.stringify(MODEL_PREFS_URL)};
test("store path", () => console.log("RESOLVED " + STORE_PATH));
`, (file, dir) => {
    const r = spawnSync(process.execPath, ["--test", file], { env: bareEnv(dir), encoding: "utf8" });
    assert.notEqual(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout + r.stderr, /npm run test:file/);
    assert.doesNotMatch(r.stdout, /RESOLVED/);
  });
});

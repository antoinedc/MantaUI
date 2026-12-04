// stateSandbox.test.mjs — the canary that keeps the suite off the live box.
//
// Server modules resolve their stores at import time (`const STORE_PATH =
// statePath("auth.json")`). In production that lands in `$HOME/.manta`; under
// the test runners it must land in the throwaway dir that
// scripts/testSandbox.mjs creates and exports through MANTA_STATE_HOME.
//
// This file asserts the WIRING rather than any behaviour, because the wiring is
// what failed: with the stores pointing at `$HOME`, the only protection was
// every test injecting its own I/O, and one auth test that didn't call
// `revoke()` with the real writers deleted `~/.manta/auth.json` and minted a
// fresh box identity on every `npm test` — silently re-keying the maintainer's
// box (whose CI runner is that same machine) and locking every manta-native AI
// tool out of it. If someone drops the `--import ./scripts/testSandbox.mjs`
// flag from package.json, that exposure comes back invisibly. These assertions
// make it come back RED instead.

import { test } from "node:test";
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { sep } from "node:path";
import { stateHome, statePath } from "../shared/paths.mjs";
import { STORE_PATH as AUTH_STORE_PATH } from "./auth.mjs";
import { STORE_PATH as USAGE_STOP_STORE_PATH } from "./stoppedStore.mjs";
import { STORE_PATH as MODEL_PREFS_STORE_PATH } from "./modelPrefs.mjs";
import { cardsStore, ledgerStore } from "./ctoStores.mjs";
import { internalSessionsStore } from "./internalSessions.mjs";
import { activeSessionsStore } from "./backgroundModelRunner.mjs";
import { CREDENTIALS_PATH } from "./claudeAuth.mjs";

test("the test run has a sandboxed state home", () => {
  const sandbox = process.env.MANTA_STATE_HOME;
  assert.ok(
    sandbox && sandbox.trim() !== "",
    "MANTA_STATE_HOME is unset — run the suite via `npm test` / `npm run test:server` " +
      "(they pass --import ./scripts/testSandbox.mjs). Without it, any test that " +
      "forgets to inject its I/O reads and WRITES the live box's stores.",
  );
  assert.notEqual(sandbox, homedir(), "the sandbox must not be the real home directory");
  assert.equal(stateHome(), sandbox);
});

test("store paths resolve inside the sandbox, not the live box", () => {
  const sandbox = process.env.MANTA_STATE_HOME;
  // The auth store is the one that actually got destroyed, so pin it by name
  // rather than only checking the generic resolver.
  assert.ok(
    AUTH_STORE_PATH.startsWith(sandbox + sep),
    `auth store resolved to ${AUTH_STORE_PATH}, which is outside the sandbox ${sandbox}`,
  );
  assert.ok(!AUTH_STORE_PATH.startsWith(homedir() + sep + ".manta"));
  assert.ok(statePath("secrets.json").startsWith(sandbox + sep));
  // The usage-stopped store must land inside the sandbox the same way
  // (BET-1047) — a fresh store pointing at $HOME re-opens the data-loss hole
  // for this record and no other canary would notice.
  assert.ok(
    USAGE_STOP_STORE_PATH.startsWith(sandbox + sep),
    `usage-stopped store resolved to ${USAGE_STOP_STORE_PATH}, outside the sandbox ${sandbox}`,
  );
  assert.ok(!USAGE_STOP_STORE_PATH.startsWith(homedir() + sep + ".manta"));
  // The model-prefs store (BET-1279) must land inside the sandbox the same way.
  assert.ok(
    MODEL_PREFS_STORE_PATH.startsWith(sandbox + sep),
    `model-prefs store resolved to ${MODEL_PREFS_STORE_PATH}, outside the sandbox ${sandbox}`,
  );
  assert.ok(!MODEL_PREFS_STORE_PATH.startsWith(homedir() + sep + ".manta"));
  // The CTO stores (BET-1469) — cards.json is the file the engine tests used
  // to write through `defaultGetCounts()`, so pin it (and the ledger) the same
  // way: any store module resolving to the live ~/.manta/cto/ root from a test
  // re-opens the production-write hole for the whole Adaptive CTO suite.
  for (const [label, path] of [
    ["cto cards", cardsStore.path],
    ["cto ledger", ledgerStore.path],
    // The stores that moved out of the CTO folder must stay sandboxed too.
    ["internal sessions", internalSessionsStore.path],
    ["background runner", activeSessionsStore.path],
  ]) {
    assert.ok(
      path.startsWith(sandbox + sep),
      `${label} store resolved to ${path}, outside the sandbox ${sandbox}`,
    );
    assert.ok(!path.startsWith(homedir() + sep + ".manta"));
  }
});

// The box's LIVE Claude login (`~/.claude/.credentials.json`) is not under the
// state home: `CREDENTIALS_PATH` is built from CLAUDE_CONFIG_DIR / homedir(). The Claude
// connect flow (`startClaudeLogin`, started by rpc.test.mjs) COPIES that file, so an
// unsandboxed suite left thousands of `.credentials.json.bak.<epoch>` copies of the real
// login on the box. The sandbox points CLAUDE_CONFIG_DIR inside itself.
test("the live Claude login path resolves inside the sandbox, never at ~/.claude", () => {
  const sandbox = process.env.MANTA_STATE_HOME;
  assert.ok(process.env.CLAUDE_CONFIG_DIR, "CLAUDE_CONFIG_DIR is unset — scripts/testSandbox.mjs must set it");
  assert.ok(
    CREDENTIALS_PATH.startsWith(sandbox + sep),
    `CREDENTIALS_PATH resolved to ${CREDENTIALS_PATH}, outside the sandbox ${sandbox}`,
  );
  assert.ok(CREDENTIALS_PATH.endsWith(`${sep}.credentials.json`));
  assert.ok(!CREDENTIALS_PATH.startsWith(homedir() + sep + ".claude"), "the real login must not be reachable from a test");
});

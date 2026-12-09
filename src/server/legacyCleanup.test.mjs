// legacyCleanup.test.mjs — the one-time removal of what the retired CTO feature left on the box: its state folder and
// conversation uploads, and its agent blocks in opencode.jsonc. Hermetic: injected remove / config text / reload.

import "./testStateGuard.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeLegacyCtoData, removeLegacyCtoAgents } from "./legacyCleanup.mjs";
import { parse } from "jsonc-parser";

const quiet = { warn() {} };

// ---- data ------------------------------------------------------------------------------------------------------

test("removeLegacyCtoData deletes the CTO state folder and the conversation uploads, and leaves their neighbours alone", async () => {
  const root = await mkdtemp(join(tmpdir(), "manta-legacy-cleanup-"));
  try {
    const state = join(root, ".manta", "cto");
    const uploads = join(root, ".manta-uploads", "__manta_cto_conversation__");
    const neighbourState = join(root, ".manta", "knowledge");
    const neighbourUploads = join(root, ".manta-uploads", "some-batch");
    for (const dir of [state, uploads, neighbourState, neighbourUploads]) await mkdir(dir, { recursive: true });
    await writeFile(join(state, "ledger.jsonl"), "x");
    await writeFile(join(uploads, "a.png"), "x");
    await writeFile(join(neighbourState, "state.sqlite"), "x");
    await writeFile(join(neighbourUploads, "b.png"), "x");

    const result = await removeLegacyCtoData({ paths: [state, uploads], log: quiet });

    assert.deepEqual(result, { ok: true });
    assert.equal(existsSync(state), false);
    assert.equal(existsSync(uploads), false);
    assert.equal(existsSync(join(neighbourState, "state.sqlite")), true);
    assert.equal(existsSync(join(neighbourUploads, "b.png")), true);
    // a box with nothing to delete (every later boot) is a plain success
    assert.deepEqual(await removeLegacyCtoData({ paths: [state, uploads], log: quiet }), { ok: true });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("removeLegacyCtoData never throws: a failed delete is reported and retried on the next boot", async () => {
  const warnings = [];
  const result = await removeLegacyCtoData({
    paths: ["/x/one", "/x/two"],
    remove: async () => {
      throw new Error("EBUSY");
    },
    log: { warn: (...a) => warnings.push(a.join(" ")) },
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /EBUSY/);
  assert.match(warnings[0], /will retry on the next start/);
});

// ---- opencode.jsonc ---------------------------------------------------------------------------------------------

const CTO_BLOCK = `{
      "mode": "primary",
      "description": "CTO orchestrator",
      "permission": { "*": "deny", "cto_cto": "allow", "notify_notify": "allow" },
      "prompt": "{file:/home/x/.manta/cto/prompt.md}"
    }`;

function configHarness(text) {
  const state = { text, writes: 0, reloads: 0 };
  return {
    state,
    deps: {
      readText: async () => state.text,
      writeText: async (next) => {
        state.writes += 1;
        state.text = next;
      },
      reload: async () => {
        state.reloads += 1;
        return { ok: true, reloaded: true };
      },
      log: quiet,
    },
  };
}

const WITH_CTO = `{
  // keep me
  "provider": { "p": { "name": "P" } },
  "agent": {
    "manta-plan": { "mode": "primary", "description": "Plan" },
    "cto-plan": ${CTO_BLOCK},
    "cto": ${CTO_BLOCK},
    "dev": { "mode": "subagent", "model": "p/m" }
  }
}
`;

test("removeLegacyCtoAgents drops the cto and cto-plan blocks and reloads once; every other block and comment survives", async () => {
  const h = configHarness(WITH_CTO);
  const result = await removeLegacyCtoAgents(h.deps);
  assert.deepEqual(result, { ok: true, changed: true });
  const cfg = parse(h.state.text);
  assert.deepEqual(Object.keys(cfg.agent), ["manta-plan", "dev"]);
  assert.deepEqual(cfg.agent["manta-plan"], { mode: "primary", description: "Plan" });
  assert.deepEqual(cfg.agent.dev, { mode: "subagent", model: "p/m" });
  assert.deepEqual(cfg.provider, { p: { name: "P" } });
  assert.ok(h.state.text.includes("// keep me"));
  assert.equal(h.state.writes, 1);
  assert.equal(h.state.reloads, 1);
});

test("removeLegacyCtoAgents on a config without them is a no-op: no write, no reload (every later boot)", async () => {
  const text = `{ "agent": { "dev": { "mode": "subagent" } } }\n`;
  const h = configHarness(text);
  assert.deepEqual(await removeLegacyCtoAgents(h.deps), { ok: true, changed: false });
  assert.equal(h.state.text, text);
  assert.equal(h.state.writes, 0);
  assert.equal(h.state.reloads, 0);
});

test("removeLegacyCtoAgents leaves a user's own agent that happens to be called cto alone", async () => {
  const text = `{ "agent": { "cto": { "mode": "subagent", "model": "p/m", "permission": { "read": "allow" } } } }\n`;
  const h = configHarness(text);
  assert.deepEqual(await removeLegacyCtoAgents(h.deps), { ok: true, changed: false });
  assert.equal(h.state.text, text);
  assert.equal(h.state.reloads, 0);
});

test("removeLegacyCtoAgents reports an unreadable config and never throws, so the next boot tries again", async () => {
  const warnings = [];
  const h = configHarness("{ not json");
  const result = await removeLegacyCtoAgents({ ...h.deps, log: { warn: (...a) => warnings.push(a.join(" ")) } });
  assert.equal(result.ok, false);
  assert.equal(h.state.writes, 0);
  assert.match(warnings[0], /couldn't remove the retired CTO agent/);
});

test("removeLegacyCtoAgents reports a failed reload (the file is already clean, so opencode reads it when it starts)", async () => {
  const h = configHarness(WITH_CTO);
  const warnings = [];
  const result = await removeLegacyCtoAgents({
    ...h.deps,
    reload: async () => ({ ok: false, error: "opencode is down" }),
    log: { warn: (...a) => warnings.push(a.join(" ")) },
  });
  assert.deepEqual(result, { ok: false, changed: true, error: "opencode is down" });
  assert.equal(parse(h.state.text).agent.cto, undefined);
  assert.match(warnings[0], /opencode is down/);
});

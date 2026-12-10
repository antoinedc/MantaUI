import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { statePath } from "../shared/paths.mjs";

// Sandboxed state dir (testSandbox.mjs). The config is seeded BEFORE local.mjs is imported, because it caches the first load.
const CONFIG = statePath("config.json");

test("a stored cacheTtl 5m (written by the box itself, never a provable choice) is dropped ONCE and persisted; a later deliberate 5m sticks", async () => {
  mkdirSync(dirname(CONFIG), { recursive: true });
  writeFileSync(CONFIG, JSON.stringify({ projects: [], handoffMode: "suggest", handoffModeDefaultMigrated: true, cacheTtl: "5m", cacheTtlDefaultMigrated: true, groqApiKey: "k" }));
  const { configGet, configUpdate } = await import("./local.mjs");
  const cfg = await configGet();
  assert.equal("cacheTtl" in cfg, false, "never chosen = absent");
  assert.equal(cfg.groqApiKey, "k");
  const onDisk = JSON.parse(readFileSync(CONFIG, "utf8"));
  assert.equal("cacheTtl" in onDisk, false, "the drop is persisted");
  assert.equal(onDisk.cacheTtlChoiceMigrated, true, "marker and value are written together");
  await configUpdate({ cacheTtl: "5m" });
  const after = JSON.parse(readFileSync(CONFIG, "utf8"));
  assert.equal(after.cacheTtl, "5m");
  assert.equal(after.cacheTtlChoiceMigrated, true, "a deliberate 5m carries the marker, so the next boot leaves it");
});

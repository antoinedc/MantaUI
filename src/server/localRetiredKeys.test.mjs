import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { statePath } from "../shared/paths.mjs";

// Sandboxed state dir (testSandbox.mjs). The config is seeded BEFORE local.mjs
// is imported, because it caches the first load.
const CONFIG = statePath("config.json");

test("retired log-ingest keys load fine and are removed from the saved config", async () => {
  mkdirSync(dirname(CONFIG), { recursive: true });
  // Already carries every other migration marker, so only the retired keys can cause the write.
  writeFileSync(CONFIG, JSON.stringify({
    projects: [], groqApiKey: "k", shareAnalytics: false, axiomToken: "fake", axiomDataset: "fake",
    cacheTtlDefaultMigrated: true, handoffModeDefaultMigrated: true, cacheTtlChoiceMigrated: true,
  }));
  const { configGet } = await import("./local.mjs");
  const cfg = await configGet();
  assert.equal(cfg.groqApiKey, "k");
  const onDisk = JSON.parse(readFileSync(CONFIG, "utf8"));
  for (const saved of [cfg, onDisk]) {
    assert.equal("axiomToken" in saved, false);
    assert.equal("axiomDataset" in saved, false);
  }
  assert.equal(onDisk.groqApiKey, "k");
  assert.equal(onDisk.shareAnalytics, false, "an older desktop's opt-out stays");
});

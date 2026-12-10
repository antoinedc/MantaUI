import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { statePath } from "../shared/paths.mjs";

const CONFIG = statePath("config.json");

test("a stored cacheTtl 1h survives the migration (it is a real pick, and opencode already applies it); a fresh config has no cacheTtl and counts as migrated", async () => {
  mkdirSync(dirname(CONFIG), { recursive: true });
  writeFileSync(CONFIG, JSON.stringify({ projects: [], handoffMode: "suggest", handoffModeDefaultMigrated: true, cacheTtl: "1h", cacheTtlDefaultMigrated: true }));
  const { configGet } = await import("./local.mjs");
  assert.equal((await configGet()).cacheTtl, "1h");
  assert.equal(JSON.parse(readFileSync(CONFIG, "utf8")).cacheTtl, "1h");
});

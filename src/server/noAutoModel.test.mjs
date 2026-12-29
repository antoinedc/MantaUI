// The automatic model choice is gone (spec 2026-12-29-no-auto-model §9 point 6): no production source may bring back
// its entry point or its setting. The setting's name survives only where an old box or an older app still carries it.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

// The migration reads the stored value once and clears it; `config:update` drops it from an older app's save.
const SETTING_ALLOWED = new Set(["src/server/namedModelsMigration.mjs", "src/server/rpc.mjs", "src/server/index.mjs"]);

function sources(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory()) return e.name === "node_modules" ? [] : sources(path);
    return /\.(mjs|cjs|ts|tsx|mts)$/.test(e.name) && !/\.(test|check)\./.test(e.name) ? [path] : [];
  });
}

const files = ["src", "scripts", join("docs", "opencode-tools"), join("docs", "opencode-plugins-v2")]
  .flatMap((d) => sources(join(ROOT, d)))
  .map((path) => [relative(ROOT, path).split(sep).join("/"), readFileSync(path, "utf8")]);

const naming = (pattern) => files.filter(([, text]) => pattern.test(text)).map(([file]) => file);

test("nothing chooses a model: chooseModel is gone", () => {
  assert.ok(files.length > 500, "the scan reads the sources");
  assert.deepEqual(naming(/\bchooseModel\b/), []);
});

test("the retired modelRouting setting is named only where it is read to be cleared or dropped", () => {
  assert.deepEqual(naming(/\bmodelRouting\b/).filter((file) => !SETTING_ALLOWED.has(file)), []);
});

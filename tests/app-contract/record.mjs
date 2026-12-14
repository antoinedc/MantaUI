#!/usr/bin/env node
// record.mjs — record the contract from TODAY's server.
//
//   node tests/app-contract/record.mjs [--only <area|case,…>] [--keep] [--verbose]
//
// Boots a sandboxed stack (lib/harness.mjs: a throwaway HOME / state dir / tmux socket, a real opencode on the scripted model, the real
// manta-server — never the box's own :8787 / :4096 / ~/.manta), seeds the fixture through the server's own API (fixture/seed.mjs), runs
// every case in order and writes recordings/<case>.json (+ schemas.json, which inventory.mjs folds into inventory.json).
//
// A full record needs a full run: later cases depend on what earlier ones did. `--only` is for fix loops and merges into the
// recordings already there; re-record everything before committing.

import { mkdirSync, writeFileSync } from "node:fs";
import { startStack } from "./lib/harness.mjs";
import { createClient } from "./lib/client.mjs";
import { seedFixture } from "./fixture/seed.mjs";
import { SCHEMAS_PATH, describeError, describeFixture, mergeSchemas, runCase, schemasOfSteps, selectCases, writeRecording } from "./lib/runner.mjs";
import { readFileSync, existsSync } from "node:fs";

const args = process.argv.slice(2);
const flag = (n) => args.includes(n);
const val = (n) => (args.includes(n) ? args[args.indexOf(n) + 1] : undefined);
const only = val("--only");
const verbose = flag("--verbose");

const cases = selectCases(only);
const log = (m) => console.log(`[record] ${m}`);
const stack = await startStack({ log, keepRoot: flag("--keep") });
let failed = 0;
try {
  log(`sandbox root ${stack.root} (HOME and state dir inside it); real ~/.manta is not used`);
  const client = createClient({ baseUrl: stack.baseUrl, token: stack.token });
  const t0 = Date.now();
  await seedFixture(client, stack.fixture);
  log(`fixture seeded in ${Math.round((Date.now() - t0) / 1000)}s`);
  const fixtureInfo = await describeFixture(client, {});
  const schemas = !only && existsSync(SCHEMAS_PATH) ? {} : existsSync(SCHEMAS_PATH) ? JSON.parse(readFileSync(SCHEMAS_PATH, "utf8")) : {};
  for (const testCase of cases) {
    const r = await runCase(testCase, { baseUrl: stack.baseUrl, token: stack.token, fixtureInfo });
    if (r.error) {
      failed++;
      console.log(`  FAIL ${testCase.id} (${r.ms} ms): ${describeError(r.error)}`);
      if (verbose) console.log(r.error.stack);
      continue;
    }
    writeRecording(testCase, r);
    mergeSchemas(schemas, schemasOfSteps(r.steps));
    console.log(`  ok   ${testCase.id} — ${r.steps.length} steps, ${r.exercised.length} surfaces (${r.ms} ms)`);
  }
  mkdirSync(new URL("./", import.meta.url).pathname, { recursive: true });
  const sorted = Object.fromEntries(Object.keys(schemas).sort().map((k) => [k, schemas[k]]));
  writeFileSync(SCHEMAS_PATH, `${JSON.stringify(sorted, null, 2)}\n`);
  stack.assertRealStateUntouched();
  log(`real ~/.manta untouched; recordings written for ${cases.length - failed}/${cases.length} cases`);
} finally {
  await stack.stop();
}
process.exit(failed ? 1 : 0);

#!/usr/bin/env node
// run.mjs — replay the contract against any server and fail on any difference from the recordings.
//
//   node tests/app-contract/run.mjs --base-url <url> --token <boxToken> [--only <area|case,…>] [--seed] [--root <dir>]
//   node tests/app-contract/run.mjs --local [--only …]       boot a sandboxed stack of THIS checkout's server, seed it, replay
//
// The server must hold the fixture (fixture/build.mjs + fixture/seed.mjs: projects alpha and beta with the seeded chats, jobs, …); pass
// --seed to seed an empty box through its API. The cases drive the apps' own wire (/rpc, /api/*, /events, /pty) and tool calls through a
// scripted model, so the server under test must run opencode against the scripted model (scripts/opencode-v2/mock-anthropic.mjs) —
// `--local` does that for you.
//
// Exit 0 = the contract holds. Exit 1 = a readable list of what differs, per case, per step.

import { startStack } from "./lib/harness.mjs";
import { createClient } from "./lib/client.mjs";
import { seedFixture } from "./fixture/seed.mjs";
import { compareCase, describeError, describeFixture, readRecording, runCase, selectCases } from "./lib/runner.mjs";

const args = process.argv.slice(2);
const flag = (n) => args.includes(n);
const val = (n) => (args.includes(n) ? args[args.indexOf(n) + 1] : undefined);
const only = val("--only");
const local = flag("--local");
const verbose = flag("--verbose");

let baseUrl = val("--base-url");
let token = val("--token");
let stack = null;
if (!local && (!baseUrl || !token)) {
  console.error("usage: run.mjs --base-url <url> --token <boxToken> [--only <area|case>] [--seed] [--root <dir>]   |   run.mjs --local [--only …]");
  process.exit(2);
}

let failed = 0;
const failures = [];
try {
  if (local) {
    stack = await startStack({ log: (m) => verbose && console.log(`[stack] ${m}`) });
    baseUrl = stack.baseUrl;
    token = stack.token;
    console.log(`[run] sandbox root ${stack.root}; real ~/.manta is not used`);
  }
  const client = createClient({ baseUrl, token });
  if (local || flag("--seed")) {
    const info = stack?.fixture ?? null;
    if (!info) throw new Error("--seed needs the fixture folders on the target machine (use --local, or seed with fixture/seed.mjs from a script that knows them)");
    const t0 = Date.now();
    await seedFixture(client, info);
    console.log(`[run] fixture seeded in ${Math.round((Date.now() - t0) / 1000)}s`);
  }
  const fixtureInfo = await describeFixture(client, { root: val("--root") });
  console.log(`[run] replaying against ${baseUrl}`);
  // a case that unpairs the whole box would destroy the identity of a real install (U14's migrated copy): only with --include-reset, always with --local
  for (const testCase of selectCases(only, { skipReset: !local && !flag("--include-reset") })) {
    const recorded = readRecording(testCase.id);
    if (!recorded) {
      failed++;
      failures.push({ id: testCase.id, problems: [`no recording: run record.mjs`] });
      console.log(`  FAIL ${testCase.id}: no recording`);
      continue;
    }
    const r = await runCase(testCase, { baseUrl, token, fixtureInfo });
    const problems = [];
    if (r.error) problems.push(`the case itself failed: ${describeError(r.error)}`);
    else problems.push(...compareCase(recorded, r.steps));
    if (problems.length) {
      failed++;
      failures.push({ id: testCase.id, problems });
      console.log(`  FAIL ${testCase.id} (${r.ms} ms)`);
    } else console.log(`  ok   ${testCase.id} — ${r.steps.length} steps (${r.ms} ms)`);
  }
  if (stack) stack.assertRealStateUntouched();
} finally {
  if (stack) await stack.stop();
}
if (failed) {
  console.log(`\n${failed} case(s) differ from the recorded contract:\n`);
  for (const f of failures) {
    console.log(`── ${f.id}`);
    for (const p of f.problems) console.log(`  • ${p}`);
  }
  process.exit(1);
}
console.log("\ncontract holds: every case matches its recording");

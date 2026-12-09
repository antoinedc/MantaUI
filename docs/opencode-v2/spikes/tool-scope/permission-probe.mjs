#!/usr/bin/env node
// Permission probe (docs/audits/token-footprint-2026-12-09.md, finding 1): does OpenCode 2.0.30 leave a tool out of the outgoing request when the
// session's permission rules deny it? Sandbox + mock Anthropic; no paid call.
//   node docs/opencode-v2/spikes/tool-scope/permission-probe.mjs
// Two sessions with the same plugin tools (keep_me, drop_me): one with no rules, one created with deny-all then allow `read` and `keep_me`.
// Result on 2.0.30 (last-run-permission.txt): the second request carries exactly `keep_me,read`.
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureBinary } from "../../../../scripts/opencode-v2/fetch-binary.mjs";
import { startSandbox } from "../../../../scripts/opencode-v2/sandbox.mjs";
import { startMockAnthropic } from "../../../../scripts/opencode-v2/mock-anthropic.mjs";
import { runOneTurn } from "../../../../scripts/opencode-v2/sandbox-turn.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const mock = await startMockAnthropic();
const sb = await startSandbox({
  binary: await ensureBinary({ log() {} }),
  plugins: [{ src: join(HERE, "tool-scope-probe.ts"), name: "p.ts" }],
  config: { provider: { anthropic: { options: { baseURL: `${mock.url}/v1`, apiKey: "mock" } } } },
  env: { ANTHROPIC_API_KEY: "mock", SCOPE_MODE: "noop" },
});
for (const [label, permissions] of [["none", undefined], ["deny-all then allow read+keep_me", [{ action: "*", resource: "*", effect: "deny" }, { action: "read", resource: "*", effect: "allow" }, { action: "keep_me", resource: "*", effect: "allow" }]]]) {
  const { main } = await runOneTurn(sb, mock, permissions ? { session: { permissions } } : {});
  console.log(label, "→", main.body.tools.map((t) => t.name).sort().join(","));
}
await sb.stop(); await mock.close();

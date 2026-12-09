#!/usr/bin/env node
// Tool-scope spike (docs/specs/token-optimisation.md, step 2). Sandbox + mock Anthropic; no paid calls.
//   SCOPE_MODE=delete node docs/opencode-v2/spikes/tool-scope/run.mjs
//   SCOPE_MODE=assign node docs/opencode-v2/spikes/tool-scope/run.mjs
// Prints, per mode: the shape of `event.tools` in the context hook, and which of the two spike tools (and how many tools
// in total) the REAL outgoing provider request carried, captured by the mock server after every hook ran.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureBinary } from "../../../../scripts/opencode-v2/fetch-binary.mjs";
import { startSandbox } from "../../../../scripts/opencode-v2/sandbox.mjs";
import { startMockAnthropic } from "../../../../scripts/opencode-v2/mock-anthropic.mjs";
import { runOneTurn } from "../../../../scripts/opencode-v2/sandbox-turn.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const mode = process.env.SCOPE_MODE ?? "delete";
const scratch = mkdtempSync(join(tmpdir(), "manta-tool-scope-spike-"));
const LOG = join(scratch, "probe.jsonl");
writeFileSync(LOG, "");

const mock = await startMockAnthropic();
const sb = await startSandbox({
  binary: await ensureBinary({ log: console.log }),
  plugins: [{ src: join(HERE, "tool-scope-probe.ts"), name: "tool-scope-probe.ts" }],
  config: { provider: { anthropic: { options: { baseURL: `${mock.url}/v1`, apiKey: "mock" } } } },
  env: { ANTHROPIC_API_KEY: "mock", SCOPE_LOG: LOG, SCOPE_MODE: mode },
});
const out = { mode };
try {
  await runOneTurn(sb, mock);
  const main = mock.requests.filter((r) => (r.body.tools ?? []).length > 0);
  out.requests = mock.requests.length;
  out.mainRequests = main.map((r) => {
    const names = (r.body.tools ?? []).map((t) => t.name);
    return { toolCount: names.length, keepMe: names.includes("keep_me"), dropMe: names.includes("drop_me"), names };
  });
} finally {
  out.probe = readFileSync(LOG, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  console.log(JSON.stringify(out, null, 2));
  writeFileSync(join(HERE, `last-run-${mode}.json`), JSON.stringify(out, null, 2));
  await sb.stop();
  await mock.close();
}

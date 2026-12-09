#!/usr/bin/env node
// Permission probe (docs/audits/token-footprint-2026-12-09.md, finding 1): does OpenCode 2.0.30 leave a tool out of the outgoing request when the
// session's permission rules deny it? Sandbox + mock Anthropic; no paid call.
//   node docs/opencode-v2/spikes/tool-scope/permission-probe.mjs
// Two sessions with the same plugin tools (keep_me, drop_me): one with no rules, one created with deny-all then allow `read` and `keep_me`.
// Result on 2.0.30 (last-run-permission.txt): the second request carries exactly `keep_me,read`.
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const HERE = dirname(fileURLToPath(import.meta.url));
import { ensureBinary } from "../../../../scripts/opencode-v2/fetch-binary.mjs";
import { startSandbox } from "../../../../scripts/opencode-v2/sandbox.mjs";
import { startMockAnthropic } from "../../../../scripts/opencode-v2/mock-anthropic.mjs";
const mock = await startMockAnthropic();
const sb = await startSandbox({
  binary: await ensureBinary({ log() {} }),
  plugins: [{ src: join(HERE, "tool-scope-probe.ts"), name: "p.ts" }],
  config: { provider: { anthropic: { options: { baseURL: `${mock.url}/v1`, apiKey: "mock" } } } },
  env: { ANTHROPIC_API_KEY: "mock", SCOPE_MODE: "noop" },
});
const api = async (m, p, b) => { const r = await fetch(sb.url + p, { method: m, headers: { authorization: sb.auth, "content-type": "application/json" }, body: b === undefined ? undefined : JSON.stringify(b) }); const t = await r.text(); if (!r.ok) throw new Error(`${m} ${p} ${r.status} ${t.slice(0,200)}`); return t ? JSON.parse(t) : undefined; };
for (const [label, permissions] of [["none", undefined], ["deny-all then allow read+keep_me", [{ action: "*", resource: "*", effect: "deny" }, { action: "read", resource: "*", effect: "allow" }, { action: "keep_me", resource: "*", effect: "allow" }]]]) {
  const sid = (await api("POST", "/api/session", { location: { directory: sb.projectDir }, model: { providerID: "anthropic", id: "claude-haiku-4-5" }, ...(permissions ? { permissions } : {}) })).data.id;
  const from = mock.requests.length;
  await api("POST", `/api/session/${sid}/prompt`, { text: "Reply with exactly these words: one" });
  await api("POST", `/api/experimental/session/${sid}/wait`);
  await new Promise((r) => setTimeout(r, 400));
  const main = mock.requests.slice(from).find((r) => (r.body.tools ?? []).length > 0);
  console.log(label, "→", main.body.tools.map((t) => t.name).sort().join(","));
}
await sb.stop(); await mock.close();

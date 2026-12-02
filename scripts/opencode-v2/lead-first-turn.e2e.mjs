#!/usr/bin/env node
// Proof on the PINNED OpenCode V2 binary (mock Anthropic, no paid call, sandboxed; the live opencode is never touched) of the order of
// events the lead brief depends on: when a person's message arrives in an idle session, is it already in the session's timeline — the
// read the box makes to decide "the person has written in this routine run's chat" — by the time the `context` hook runs for that turn?
//
//   node scripts/opencode-v2/lead-first-turn.e2e.mjs
//
// Exits 1 when the message is NOT in the timeline at the first context hook (the first lead turn would then miss the brief).
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { ensureBinary } from "./fetch-binary.mjs";
import { startSandbox } from "./sandbox.mjs";
import { startMockAnthropic } from "./mock-anthropic.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const MARKER = "TAKEOVER_MARKER_5d3f";
const scratch = mkdtempSync(join(tmpdir(), "manta-lead-first-turn-"));
const LOG = join(scratch, "probe.jsonl");
const CFG = join(scratch, "cfg.json");
writeFileSync(LOG, "");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const mock = await startMockAnthropic();
const sb = await startSandbox({
  binary: await ensureBinary({ log: console.log }),
  plugins: [{ src: join(HERE, "lead-first-turn-probe-plugin.ts"), name: "lead-first-turn-probe-plugin.ts" }],
  config: { provider: { anthropic: { options: { baseURL: `${mock.url}/v1`, apiKey: "mock" } } } },
  env: { ANTHROPIC_API_KEY: "mock", PROBE_LOG: LOG, PROBE_CFG: CFG },
});
writeFileSync(CFG, JSON.stringify({ url: sb.url, auth: sb.auth, marker: MARKER }));
const api = async (method, path, body) => {
  const res = await fetch(sb.url + path, { method, headers: { authorization: sb.auth, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : undefined;
};

let ok = false;
try {
  const sid = (await api("POST", "/api/session", { location: { directory: sb.projectDir }, model: { providerID: "anthropic", id: "claude-haiku-4-5" } })).data.id;
  await api("POST", `/api/session/${sid}/prompt`, { text: "Reply with the word: first" }); // the "run" turn (not the marker)
  await api("POST", `/api/experimental/session/${sid}/wait`);
  await sleep(500);
  writeFileSync(LOG, ""); // only the takeover turn counts
  await api("POST", `/api/session/${sid}/prompt`, { text: `${MARKER} move the work to the agents` }); // the person writes in the finished chat
  await api("POST", `/api/experimental/session/${sid}/wait`);
  await sleep(500);
  const rows = readFileSync(LOG, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.sessionID === sid);
  console.log(JSON.stringify(rows, null, 1));
  const first = rows.find((r) => r.what === "context");
  ok = !!first && first.httpStatus === 200 && first.inTimeline === true;
  console.log(ok ? "OK: the person's message is in the timeline at the first context hook of its turn" : "FAIL: the message is not in the timeline at the first context hook");
} finally {
  await sb.stop();
  await mock.stop?.();
}
process.exit(ok ? 0 : 1);

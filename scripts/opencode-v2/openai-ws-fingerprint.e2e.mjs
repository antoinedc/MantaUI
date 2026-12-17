#!/usr/bin/env node
// Sandbox proof for token-savings 7 (docs/superpowers/specs/2026-12-16-token-savings-wave1.md, AC7.2): on the PINNED OpenCode V2 binary an
// OpenAI (ChatGPT Codex) session's primary requests travel over a WebSocket, the plugin's `experimental.ws.send` / `.receive` hooks see
// them, and the request fingerprint log gets one line per request WITH the response's cached / uncached tokens.
//
//   node scripts/opencode-v2/openai-ws-fingerprint.e2e.mjs
//
// A mock Responses WebSocket server (the `ws` package) stands in for chatgpt.com; a harness plugin re-points the handshake at it. FAKE
// credentials only; HTTP(S) to anywhere but loopback goes to a dead proxy. The live opencode (:4096) and manta-server (:8787) are never contacted.

import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";
import { ensureBinary } from "./fetch-binary.mjs";
import { startSandbox } from "./sandbox.mjs";
import { startFakeMantaServer } from "./fake-manta-server.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const CLAUDE_MAX = join(HERE, "..", "..", "docs", "opencode-plugins-v2", "manta-claude-max");
const MODEL = "gpt-6.2-sol";
const TOKEN = "ef56".repeat(8);
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
const FAKE_JWT = `${b64({ alg: "none" })}.${b64({ "https://api.openai.com/auth": { chatgpt_account_id: "sandbox-acct", chatgpt_plan_type: "plus" }, exp: Math.floor(Date.now() / 1000) + 3600 })}.sig`;

const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? "  ok " : "FAIL "} ${name}${!ok && detail ? `\n       ${String(detail).slice(0, 1200)}` : ""}`);
};

// ---- the mock Responses WebSocket ----
const frames = [];
let n = 0;
const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
await new Promise((r) => wss.once("listening", r));
wss.on("connection", (ws) => {
  ws.on("message", (data) => {
    const text = data.toString();
    let j = null;
    try { j = JSON.parse(text); } catch { /* recorded as null */ }
    frames.push(j);
    const id = `resp_${++n}`;
    const msg = { type: "message", id: `msg_${n}`, role: "assistant", status: "completed", content: [{ type: "output_text", text: "ok" }] };
    const send = (e) => ws.send(JSON.stringify(e));
    const base = { id, object: "response", model: MODEL, output: [] };
    send({ type: "response.created", response: { ...base, status: "in_progress" } });
    send({ type: "response.output_item.added", output_index: 0, item: { ...msg, status: "in_progress", content: [] } });
    send({ type: "response.output_text.delta", output_index: 0, item_id: msg.id, content_index: 0, delta: "ok" });
    send({ type: "response.output_item.done", output_index: 0, item: msg });
    send({ type: "response.completed", response: { ...base, status: "completed", output: [msg], usage: { input_tokens: 1000, input_tokens_details: { cached_tokens: 900 }, output_tokens: 3, total_tokens: 1003 } } });
  });
});
const wsUrl = `ws://127.0.0.1:${wss.address().port}`;

const binary = await ensureBinary({ log: (m) => console.log(`[binary] ${m}`) });
const fake = await startFakeMantaServer({ token: TOKEN });
const dir = await mkdtemp(join(tmpdir(), "openai-ws-"));
const shapesFile = join(dir, "shapes.jsonl");
const sb = await startSandbox({
  binary,
  config: { provider: { openai: { models: { [MODEL]: {} } } }, agent: {} },
  plugins: [{ src: CLAUDE_MAX, name: "manta-claude-max" }, { src: join(HERE, "harness-ws-redirect-plugin.ts"), name: "zzz-harness-ws-redirect.ts" }],
  env: {
    HTTPS_PROXY: "http://127.0.0.1:9", HTTP_PROXY: "http://127.0.0.1:9", NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost",
    MANTA_WS_REDIRECT: wsUrl, MANTA_WS_SHAPES: shapesFile, MANTA_SERVER_URL: fake.url, MANTA_BOX_TOKEN: TOKEN,
  },
});
const api = async (method, path, body) => {
  const r = await fetch(sb.url + path, { method, headers: { authorization: sb.auth, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  if (!r.ok) throw new Error(`${method} ${path} → ${r.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : {};
};
const lines = async (file) => (await readFile(file, "utf8").catch(() => "")).split("\n").filter(Boolean).map((l) => JSON.parse(l));
try {
  const deadline = Date.now() + 30_000;
  let method;
  while (Date.now() < deadline && !method) {
    const r = await api("GET", "/api/integration/openai").catch(() => null);
    method = r?.data?.methods?.find((m) => m.type === "oauth");
    if (!method) await new Promise((r) => setTimeout(r, 500));
  }
  await api("POST", "/api/credential", { integrationID: "openai", activate: true, value: { type: "oauth", methodID: "chatgpt-browser", access: FAKE_JWT, refresh: "sandbox-refresh", expires: Date.now() + 3_600_000, metadata: { accountID: "sandbox-acct" } } });
  const session = (await api("POST", "/api/session", { location: { directory: sb.projectDir }, model: { providerID: "openai", id: MODEL } })).data.id;
  for (const [i, text] of ["say ok", "say ok again"].entries()) {
    await api("POST", `/api/session/${session}/prompt`, { text });
    const until = Date.now() + 40_000;
    while (Date.now() < until && frames.length < i + 1) await new Promise((r) => setTimeout(r, 300));
    await new Promise((r) => setTimeout(r, 1500)); // the line is written once the response is complete
  }
  const fpFile = join(sb.root, "home", ".manta", "request-fingerprints.jsonl");
  const fp = await lines(fpFile);
  const shapes = await lines(shapesFile);
  console.log(`[shapes] ${shapes.slice(0, 4).map((s) => JSON.stringify(s)).join("\n[shapes] ")}`);
  console.log(`[fingerprints] ${fp.map((l) => JSON.stringify(l)).join("\n[fingerprints] ")}`);
  check("the mock WebSocket received the session's primary requests (they do not use HTTP)", frames.length >= 2, `${frames.length} frames`);
  check("the frame hook hands over the frame as a string", shapes.some((s) => s.hook === "send" && s.frameType === "string"), JSON.stringify(shapes.filter((s) => s.hook === "send")));
  check("the event carries sessionID, agent and model", shapes.some((s) => s.hook === "send" && s.sessionID === "string" && s.agent !== undefined && s.model), JSON.stringify(shapes.find((s) => s.hook === "send")));
  const mine = fp.filter((l) => l.sid === session && l.prov === "openai");
  check("one fingerprint line per WebSocket request, provider openai, kind primary", mine.length >= 2 && mine.every((l) => l.kind === "primary" && l.model === MODEL), JSON.stringify(mine));
  check("each line carries the response's cached and uncached tokens (900 read, 100 uncached)", mine.length >= 2 && mine.every((l) => l.out?.cr === 900 && l.out?.in === 100), JSON.stringify(mine.map((l) => l.out)));
  check("the lines carry the context fields (proc, gen, agent)", mine.every((l) => typeof l.proc === "number" && typeof l.gen === "number" && typeof l.agent === "string"), JSON.stringify(mine[0]));
  check("the file holds no message text", !(await readFile(fpFile, "utf8")).includes("say ok"));
  const log = await readFile(sb.logPath, "utf8").catch(() => "");
  check("the plugin reported no hook registration error", !log.includes("ws_hook_error"), log.split("\n").filter((l) => l.includes("ws_hook_error")).join("\n"));
} catch (e) {
  check("sandbox ran", false, e.stack ?? e.message);
} finally {
  await sb.stop();
  await fake.stop?.();
  wss.close();
  await rm(dir, { recursive: true, force: true });
}
const failed = results.filter((r) => !r.ok);
console.log(failed.length ? `\n${failed.length} of ${results.length} checks FAILED` : `\nall ${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);

#!/usr/bin/env node
// Evidence for docs/reviews/2026-12-24-fix-design-chatgpt-on-task-machines.md (tracker #440). Not a test of the suite.
// The PINNED OpenCode, signed in with a PLACEHOLDER ChatGPT login, behind a stand-in for Freestyle's edge on loopback. The stand-in
// answers POST /backend-api/codex/responses only (the one path a rule would sign; anything else gets 401 and is listed), records what the
// guest sent there, and treats a WebSocket as told:
//   drop    accept it, close it without a close frame after 2 ms (what the trial of 23 Dec saw)
//   refuse  answer the upgrade 401 (what a rule limited to POST should give: the placeholder reaches OpenAI)
// It reproduces the trial's observation; it is not Freestyle, and nothing here reaches OpenAI.
//
//   node docs/reviews/evidence/2026-12-24-chatgpt-sandbox-http/probe.mjs
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { zstdDecompressSync } from "node:zlib";
import { WebSocketServer } from "ws";
import { ensureBinary } from "../../../../scripts/opencode-v2/fetch-binary.mjs";
import { loginFakeChatgpt, sandboxApi } from "../../../../scripts/opencode-v2/openai-sandbox-kit.mjs";
import { startSandbox } from "../../../../scripts/opencode-v2/sandbox.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
const MODEL = "gpt-6.2-sol";
const PATH = "/backend-api/codex/responses";
const PLACEHOLDER = "placeholder-replaced-at-the-edge";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const binary = await ensureBinary({ log: (m) => console.log(`[binary] ${m}`) });

async function scenario(name, { ws, transport, plugin, loginFile }) {
  const seen = { upgrades: 0, posts: [], other: [] };
  let n = 0;
  const http = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks);
    const body = JSON.parse((req.headers["content-encoding"] === "zstd" ? zstdDecompressSync(raw) : raw).toString() || "null");
    const signed = req.method === "POST" && req.url.split("?")[0] === PATH;
    const guest = { auth: req.headers.authorization, acct: req.headers["chatgpt-account-id"] };
    if (!signed) return seen.other.push(`${req.method} ${req.url}`), res.writeHead(401).end("{}");
    const compact = JSON.stringify(body.input.at(-1)).includes("compaction_trigger");
    seen.posts.push({ guest, encoding: req.headers["content-encoding"] ?? null, wire: raw.length, plain: JSON.stringify(body).length, sessionId: !!req.headers["session-id"], limit: "max_output_tokens" in body, previous: "previous_response_id" in body, compact, main: !!body.tools?.length });
    const text = JSON.stringify(body.input).includes("<template>") ? "## Objective\n- say ok" : "ok";
    const k = ++n;
    const item = compact ? { type: "compaction", id: `cmp_${k}`, encrypted_content: `enc:${k}` } : { type: "message", id: `msg_${k}`, role: "assistant", status: "completed", content: [{ type: "output_text", text }] };
    const base = { id: `resp_${k}`, object: "response", model: MODEL, output: [] };
    const events = [
      { type: "response.created", response: { ...base, status: "in_progress" } },
      { type: "response.output_item.added", output_index: 0, item: compact ? item : { ...item, status: "in_progress", content: [] } },
      ...(compact ? [] : [{ type: "response.output_text.delta", output_index: 0, item_id: item.id, content_index: 0, delta: text }]),
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response: { ...base, status: "completed", output: [item], usage: { input_tokens: 1000, input_tokens_details: { cached_tokens: 900 }, output_tokens: 3, total_tokens: 1003 } } },
    ];
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""));
  });
  await new Promise((r) => http.listen(0, "127.0.0.1", r));
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0, verifyClient: () => (seen.upgrades++, ws !== "refuse") });
  await new Promise((r) => wss.once("listening", r));
  wss.on("connection", (s) => setTimeout(() => s.terminate(), 2));

  const settings = transport ? { settings: { transport } } : {};
  const plugins = [{ src: join(ROOT, "scripts/opencode-v2/harness-ws-redirect-plugin.ts"), name: "zzz-harness-ws-redirect.ts" }];
  if (plugin) plugins.unshift({ src: join(ROOT, "docs/opencode-plugins-v2/manta-claude-max"), name: "manta-claude-max" });
  const sb = await startSandbox({
    binary,
    plugins,
    // what provision.sh would write: OpenCode imports it when it makes its database
    files: loginFile ? [{ path: "xdg/data/opencode/auth.json", content: JSON.stringify({ openai: { type: "oauth", access: PLACEHOLDER, refresh: "placeholder", expires: 4102444800000, accountId: PLACEHOLDER } }) }] : [],
    config: { providers: { openai: { ...settings, models: { [MODEL]: {} } } } },
    env: {
      HTTPS_PROXY: "http://127.0.0.1:9", HTTP_PROXY: "http://127.0.0.1:9", NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost",
      MANTA_WS_REDIRECT: `ws://127.0.0.1:${wss.address().port}`, MANTA_HTTP_REDIRECT: `http://127.0.0.1:${http.address().port}`,
      MANTA_SERVER_URL: "http://127.0.0.1:9", MANTA_BOX_TOKEN: "none",
    },
  });
  try {
    const api = sandboxApi(sb);
    if (!loginFile) await loginFakeChatgpt(api);
    const sid = (await api("POST", "/api/session", { location: { directory: sb.projectDir }, model: { providerID: "openai", id: MODEL } })).data.id;
    const step = async (label, path, body) => {
      const from = { up: seen.upgrades, posts: seen.posts.length };
      const t = Date.now();
      await api("POST", `/api/session/${sid}/${path}`, body);
      await sleep(300);
      const wait = await Promise.race([api("POST", `/api/experimental/session/${sid}/wait`).then(() => "ended"), sleep(150_000).then(() => "STILL RUNNING after 150 s")]);
      const ms = Date.now() - t;
      const messages = (await api("GET", `/api/session/${sid}/message?limit=50&order=desc`)).data;
      const last = messages.find((m) => m.type === (path === "compact" ? "compaction" : "assistant"));
      const posts = seen.posts.slice(from.posts).filter((p) => p.main);
      console.log(`  ${label}: ${wait} in ${ms} ms; upgrades ${seen.upgrades - from.up}, signed posts ${posts.length}, ${last?.error ? `ERROR ${last.error.message}` : `finish ${last?.finish ?? last?.status}`}`);
      for (const p of posts) console.log(`     ${JSON.stringify({ ...p, guest: { auth: p.guest.auth === `Bearer ${PLACEHOLDER}` ? "placeholder" : "the kit's fake login", acct: p.guest.acct } })}`);
      return wait === "ended";
    };
    console.log(`\n== ${name}`);
    if (await step("turn 1", "prompt", { text: "say ok" }))
      if (await step("turn 2", "prompt", { text: "say ok again" })) await step("compaction", "compact", {});
    if (seen.other.length) console.log(`  requests outside the rule: ${[...new Set(seen.other)].join(", ")}`);
    const log = await readFile(sb.logPath, "utf8").catch(() => "");
    const notes = log.split("\n").filter((l) => /session websocket|using http|retry/i.test(l)).map((l) => l.slice(0, 220));
    for (const l of notes.slice(0, 8)) console.log(`  log: ${l}`);
  } finally {
    await sb.stop();
    wss.close();
    http.closeAllConnections();
    http.close();
  }
}

await scenario("A. default (WebSocket), the edge drops it", { ws: "drop" });
await scenario("B. default (WebSocket), the upgrade is refused with 401", { ws: "refuse" });
await scenario("C. settings.transport = http, the edge would drop a WebSocket", { ws: "drop", transport: "http" });
await scenario("D. as C, with the Claude add-on a task machine carries", { ws: "drop", transport: "http", plugin: true });
await scenario("E. as D, the login is only a placeholder file in the image", { ws: "drop", transport: "http", plugin: true, loginFile: true });
process.exit(0);

#!/usr/bin/env node
// Guard on the pinned binary, run at every OpenCode version bump: what OpenCode V2 sends to OpenAI's Responses API. The system prompt is one
// leading `developer` message of `input`, there is no `instructions` (GPT-6.2+ bills `instructions` as uncached input), the message is the
// same from turn to turn, and (with --plugin) `manta-claude-max` leaves the body byte for byte as OpenCode built it.
//
//   node scripts/opencode-v2/gpt62-body.e2e.mjs [--plugin] [--model gpt-6.2-sol] [--codex-model gpt-6.2-sol] [--out <dir>]
//
// Three sandboxes, each a real pinned OpenCode V2 server with a local recording server standing in for OpenAI, two turns in one session:
//   (a) the ChatGPT Codex endpoint: an OAuth credential for `openai` (FAKE tokens). The request goes to
//       https://chatgpt.com/backend-api/codex/responses, which a harness plugin re-points at the recorder;
//   (b) an API-key OpenAI provider on a custom host: `provider.openai.options.baseURL` = the recorder;
//   (c) an API-key OpenAI provider on the default api.openai.com URL, re-pointed like (a).
// The capture plugin (zz-harness-capture) sees the FINAL request each plugin produced, the `000-` one the request before them. With --plugin
// the real `manta-claude-max` is loaded too (a fake manta-server answers its seat lookups: no seat → the live login).
//
// SAFETY: sandbox only (sandbox.mjs); no real credential is read, copied or sent; the live opencode (:4096) and
// manta-server (:8787) are never contacted. Prints bodies' shape, never a token.

import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureBinary } from "./fetch-binary.mjs";
import { startSandbox } from "./sandbox.mjs";
import { startFakeMantaServer } from "./fake-manta-server.mjs";
import { firstInputText, hasNativeSystemShape } from "./openai-shape.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..");
const CLAUDE_MAX = join(ROOT, "docs", "opencode-plugins-v2", "manta-claude-max");
const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i < 0 ? dflt : process.argv[i + 1];
};
const WITH_PLUGIN = process.argv.includes("--plugin");
const MODEL = arg("model", "gpt-6.2-sol");
const CODEX_MODEL = arg("codex-model", "gpt-6.2-sol");
const OUT = arg("out", null);
const TOKEN = "ab12".repeat(8);
// A JWT-shaped FAKE ChatGPT access token (header.claims.signature, no real signature): OpenCode reads the claims to decide it is a plan login.
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
const FAKE_JWT = `${b64({ alg: "none" })}.${b64({ "https://api.openai.com/auth": { chatgpt_account_id: "sandbox-acct", chatgpt_plan_type: "plus" }, exp: Math.floor(Date.now() / 1000) + 3600 })}.sig`;

// ---- the local recording server standing in for OpenAI ----
const sse = (events) => events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
const reply = (res) => {
  const response = { id: "resp_probe", object: "response", status: "completed", model: MODEL, output: [], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } };
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.end(
    sse([
      { type: "response.created", response: { ...response, status: "in_progress" } },
      { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_probe", role: "assistant", status: "in_progress", content: [] } },
      { type: "response.content_part.added", output_index: 0, item_id: "msg_probe", content_index: 0, part: { type: "output_text", text: "" } },
      { type: "response.output_text.delta", output_index: 0, item_id: "msg_probe", content_index: 0, delta: "ok" },
      { type: "response.output_text.done", output_index: 0, item_id: "msg_probe", content_index: 0, text: "ok" },
      { type: "response.output_item.done", output_index: 0, item: { type: "message", id: "msg_probe", role: "assistant", status: "completed", content: [{ type: "output_text", text: "ok" }] } },
      { type: "response.completed", response: { ...response, output: [{ type: "message", id: "msg_probe", role: "assistant", status: "completed", content: [{ type: "output_text", text: "ok" }] }] } },
    ]),
  );
};
// sha256 of each body as it arrived, i.e. after every plugin (all three legs end here)
const received = [];
const recorder = createServer(async (req, res) => {
  const hash = createHash("sha256");
  for await (const chunk of req) hash.update(chunk);
  if (req.method === "POST") received.push(hash.digest("hex")); // a GET (model listing) has no body to compare
  reply(res);
});
await new Promise((r) => recorder.listen(0, "127.0.0.1", r));
const recorderUrl = `http://127.0.0.1:${recorder.address().port}`;

const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? "  ok " : "FAIL "} ${name}${!ok && detail ? `\n       ${String(detail).slice(0, 800)}` : ""}`);
};

const binary = await ensureBinary({ log: (m) => console.log(`[binary] ${m}`) });
const fake = WITH_PLUGIN ? await startFakeMantaServer({ token: TOKEN }) : null;
const captured = {};

/** Boot a sandbox, run two turns in one session, return the captured outgoing OpenAI requests. */
async function run(label, { oauth, model, defaultUrl = false }) {
  const dir = await mkdtemp(join(tmpdir(), "gpt62-body-"));
  const captureFile = join(dir, "capture.jsonl");
  received.length = 0;
  const beforeFile = join(dir, "before.jsonl");
  const jsonl = async (file) => (await readFile(file, "utf8").catch(() => "")).split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const config = oauth
    ? { provider: { openai: { models: { [model]: {} } } }, agent: {} }
    : defaultUrl
      ? { provider: { openai: { models: { [model]: {} } } }, agent: {} } // the real api.openai.com URL (an env key): the redirect plugin re-points it at the recorder
      : { provider: { openai: { models: { [model]: {} }, options: { baseURL: `${recorderUrl}/v1`, apiKey: "sk-fake-sandbox-key" } } }, agent: {} };
  const plugins = [
    { src: join(HERE, "harness-before-plugin.ts"), name: "000-harness-before.ts" },
    ...(WITH_PLUGIN ? [{ src: CLAUDE_MAX, name: "manta-claude-max" }] : []),
    { src: join(HERE, "harness-capture-plugin.ts"), name: "zz-harness-capture.ts" },
    { src: join(HERE, "harness-openai-redirect-plugin.ts"), name: "zzz-harness-openai-redirect.ts" },
  ];
  const sb = await startSandbox({
    binary,
    config,
    plugins,
    env: {
      MANTA_CAPTURE_FILE: captureFile,
      MANTA_BEFORE_FILE: beforeFile,
      // Nothing may leave the machine even if a transport ignores the redirect: every outbound connection but loopback goes to a dead proxy.
      HTTPS_PROXY: "http://127.0.0.1:9",
      HTTP_PROXY: "http://127.0.0.1:9",
      NO_PROXY: "127.0.0.1,localhost",
      no_proxy: "127.0.0.1,localhost",
      ...(defaultUrl ? { OPENAI_API_KEY: "sk-fake-sandbox-key" } : {}),
      MANTA_OPENAI_REDIRECT: recorderUrl,
      MANTA_RAW_FILE: join(dir, "raw.jsonl"),
      ...(fake ? { MANTA_SERVER_URL: fake.url, MANTA_BOX_TOKEN: TOKEN } : {}),
    },
  });
  const api = async (method, path, body) => {
    const r = await fetch(sb.url + path, { method, headers: { authorization: sb.auth, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    if (!r.ok) throw new Error(`${method} ${path} → ${r.status} ${text.slice(0, 300)}`);
    return text ? JSON.parse(text) : {};
  };
  try {
    if (oauth) {
      const deadline = Date.now() + 30_000;
      let method;
      while (Date.now() < deadline && !method) {
        const r = await api("GET", "/api/integration/openai").catch(() => null);
        method = r?.data?.methods?.find((m) => m.type === "oauth");
        if (!method) await new Promise((r) => setTimeout(r, 500));
      }
      await api("POST", "/api/credential", {
        integrationID: "openai",
        activate: true,
        value: { type: "oauth", methodID: "chatgpt-browser", access: FAKE_JWT, refresh: "sandbox-refresh", expires: Date.now() + 3_600_000, metadata: { accountID: "sandbox-acct" } },
      });
    }
    const models = (await api("GET", "/api/model")).data ?? [];
    const names = models.filter((m) => /gpt-6/.test(m.id ?? m.modelID ?? "")).map((m) => `${m.providerID ?? m.provider}/${m.id ?? m.modelID}`);
    console.log(`[${label}] gpt-6 models listed: ${names.join(", ") || "(none)"}`);
    const session = (await api("POST", "/api/session", { location: { directory: sb.projectDir }, model: { providerID: "openai", id: model } })).data.id;
    for (const text of ["say ok", "say ok again"]) {
      await api("POST", `/api/session/${session}/prompt`, { text });
      await new Promise((r) => setTimeout(r, 500));
      await api("POST", `/api/experimental/session/${session}/wait`);
      await new Promise((r) => setTimeout(r, 1000));
    }
    const errors = ((await api("GET", `/api/session/${session}/message?limit=20`)).data ?? []).map((m) => m.error?.message).filter(Boolean);
    if (errors.length) console.log(`[${label}] session errors: ${errors.join(" | ").slice(0, 600)}`);
    const lines = await jsonl(captureFile);
    // The Codex endpoint may take a zstd-compressed body: the capture plugin cannot read it, the redirect plugin decodes it.
    const rawLines = await jsonl(join(dir, "raw.jsonl"));
    const reqs = lines.filter((l) => l.t === "request").map((l, i) => ({ ...l, body: l.body ?? rawLines[i]?.decoded ?? null, wire: rawLines[i] ? { contentEncoding: rawLines[i].contentEncoding, headers: rawLines[i].headers, decodeVia: rawLines[i].decodeVia, canCompress: rawLines[i].canCompress, runtime: rawLines[i].runtime } : undefined }));
    captured[label] = reqs;
    return { requests: reqs, responses: lines.filter((l) => l.t === "response"), before: (await jsonl(beforeFile)).map((l) => l.sha256), after: [...received] };
  } finally {
    await sb.stop();
    await rm(dir, { recursive: true, force: true });
  }
}

/** Shape of an OpenAI Responses body: where the system text is, never its content. */
export function shape(b) {
  const input = Array.isArray(b?.input) ? b.input : [];
  return {
    keys: Object.keys(b ?? {}),
    instructionsChars: typeof b?.instructions === "string" ? b.instructions.length : null,
    inputRoles: input.map((i) => (i.role ? `${i.role}` : i.type)),
    firstInput: input[0] ? { role: input[0].role ?? null, type: input[0].type ?? null, chars: JSON.stringify(input[0].content ?? "").length } : null,
    tools: Array.isArray(b?.tools) ? b.tools.length : 0,
    store: b?.store,
    stream: b?.stream,
  };
}

try {
  for (const [label, oauth, defaultUrl] of [["codex", true, false], ["apikey", false, false], ["apikey-default-url", false, true]]) {
    const { requests, responses, before, after } = await run(label, { oauth, defaultUrl, model: oauth ? CODEX_MODEL : MODEL }).catch((e) => {
      check(`${label}: sandbox ran`, false, e.message);
      return { requests: [], responses: [], before: [], after: [] };
    });
    for (const [i, r] of requests.entries()) console.log(`[${label}] request ${i + 1}: ${r.url.replace(recorderUrl, "<recorder>")} ${JSON.stringify(shape(r.body))}`);
    if (requests[0]?.wire) console.log(`[${label}] wire: ${JSON.stringify(requests[0].wire)}`);
    const primary = requests.filter((r) => r.body?.tools?.length); // the title request has no tools
    const shapes = primary.map((r) => JSON.stringify(shape(r.body))).join("\n");
    check(`${label}: OpenCode sent a model request for each of the two turns`, primary.length >= 2, `${primary.length} of ${requests.length}`);
    check(`${label}: each has the system prompt as its one leading developer message, and no \`instructions\``, primary.length >= 2 && primary.every((r) => hasNativeSystemShape(r.body)), shapes);
    check(`${label}: that message is byte-identical across the session's requests`, primary.length >= 2 && firstInputText(primary[0].body) && new Set(primary.map((r) => JSON.stringify(r.body.input[0]))).size === 1, shapes);
    if (WITH_PLUGIN) check(`${label}: the body after the plugin is byte-identical to the body before it`, before.length >= 2 && JSON.stringify([...before].sort()) === JSON.stringify([...after].sort()), JSON.stringify({ before, after }));
    check(`${label}: the provider answered 200 to every request`, responses.length >= 2 && responses.every((r) => r.status === 200), responses.map((r) => r.status).join(","));
  }
  if (OUT) {
    await mkdir(OUT, { recursive: true });
    await writeFile(join(OUT, `gpt62-bodies${WITH_PLUGIN ? "-plugin" : ""}.json`), JSON.stringify(captured, null, 2));
    console.log(`bodies written to ${OUT}`);
  }
} finally {
  recorder.close();
  await fake?.stop?.();
}
const failed = results.filter((r) => !r.ok);
console.log(failed.length ? `\n${failed.length} of ${results.length} checks FAILED` : `\nall ${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);

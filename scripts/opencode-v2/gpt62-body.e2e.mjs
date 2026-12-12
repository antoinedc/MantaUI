#!/usr/bin/env node
// Sandbox proof for Brief R2 (docs/specs/token-optimisation.md F3): what the pinned OpenCode V2 sends for a
// GPT-6.2 model, and (with --plugin) what `manta-claude-max` makes of it.
//
//   node scripts/opencode-v2/gpt62-body.e2e.mjs [--plugin [--enable gpt-6.2|off] [--reject-developer]] [--model gpt-6.2-sol] [--out <dir>] [--fixture <file>]
//
// --reject-developer (needs --plugin; Codex leg only): the recorder answers 400 to any body whose first input item is a developer message, the
// way an endpoint that stopped accepting the R2 rewrite would. The plugin must resend the original body, the turn must complete, only the
// FIRST model request may carry the developer message (the plugin then pauses the rewrite), and the pause line must show in OpenCode's log
// without MANTA_CLAUDE_MAX_DEBUG. OpenCode hands a response hook the FINAL request, which here would be the redirect plugin's replacement,
// so two extra harness pieces (harness-restore-plugin.ts, loaded first, and a fetch re-point in the redirect plugin for the plugin's own
// resend) keep the plugin under test in the situation it has in production; both are on only with this flag.
//
// Two sandboxes, each a real pinned OpenCode V2 server with a local recording server standing in for OpenAI:
//   (a) the ChatGPT Codex endpoint: an OAuth credential for `openai` (FAKE tokens). The request goes to
//       https://chatgpt.com/backend-api/codex/responses, which a harness plugin re-points at the recorder;
//   (b) an API-key OpenAI provider: `provider.openai.options.baseURL` = the recorder.
// Defaults with --plugin and no --enable: the Codex leg is rewritten (gpt-6.2+), the API-key legs are NOT (that path is off until an explicit
// --enable; see docs/repo-notes/release-box-runtime.md).
// The capture plugin (zz-harness-capture) sees the FINAL request each plugin produced. With --plugin the real
// `manta-claude-max` is loaded too (a fake manta-server answers its seat lookups: no seat → the live login).
//
// SAFETY: sandbox only (sandbox.mjs); no real credential is read, copied or sent; the live opencode (:4096) and
// manta-server (:8787) are never contacted. Prints bodies' shape, never a token.

import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import zlib from "node:zlib";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureBinary } from "./fetch-binary.mjs";
import { startSandbox } from "./sandbox.mjs";
import { startFakeMantaServer } from "./fake-manta-server.mjs";
import { OPENCODE_V2_VERSION } from "./version.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..");
const CLAUDE_MAX = join(ROOT, "docs", "opencode-plugins-v2", "manta-claude-max");
const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i < 0 ? dflt : process.argv[i + 1];
};
const WITH_PLUGIN = process.argv.includes("--plugin");
const REJECT_DEVELOPER = process.argv.includes("--reject-developer");
if (REJECT_DEVELOPER && !WITH_PLUGIN) throw new Error("--reject-developer needs --plugin");
const ENABLE = arg("enable", null); // the plugin's allow-list override; absent = the plugin's own defaults (Codex: `gpt-6.2`, on; API key: off); `off` = switched off
const CODEX_ON = ENABLE !== "off"; // Codex path: on by default and with any explicit value other than `off`
const API_ON = ENABLE !== null && ENABLE !== "off"; // API-key path: only an explicit value turns it on
const at62 = (m) => { const v = /^gpt-(\d+)(?:\.(\d+))?(?=$|-)/.exec(m); return !!v && (Number(v[1]) > 6 || (Number(v[1]) === 6 && Number(v[2] ?? 0) >= 2)); };
const MODEL = arg("model", "gpt-6.2-sol");
// The model id the Codex run asks for; it needs to be a 6.2+ id for the default-on check to run (pass an older one to see the nothing-moves branch).
const CODEX_MODEL = arg("codex-model", "gpt-6.2-sol");
const OUT = arg("out", null);
const FIXTURE = arg("fixture", null);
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
/** What the recorder received, in order (--reject-developer): the first input role and the status it answered. */
const recorderSeen = [];
const decodeRequestBody = (buf, encoding) => {
  const bytes = encoding === "zstd" ? zlib.zstdDecompressSync(buf) : buf;
  return JSON.parse(Buffer.from(bytes).toString("utf8"));
};
const recorder = createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  if (!REJECT_DEVELOPER) return reply(res);
  let body = null;
  try {
    body = decodeRequestBody(Buffer.concat(chunks), req.headers["content-encoding"]);
  } catch (e) {
    console.log(`[recorder] could not read a request body: ${e.message}`);
  }
  const firstRole = body?.input?.[0]?.role ?? null;
  const rejected = firstRole === "developer";
  recorderSeen.push({ firstRole, tools: Array.isArray(body?.tools) ? body.tools.length : 0, instructionsChars: typeof body?.instructions === "string" ? body.instructions.length : 0, status: rejected ? 400 : 200 });
  if (rejected) {
    res.writeHead(400, { "content-type": "application/json" });
    return res.end(JSON.stringify({ detail: "Instructions are not valid" }));
  }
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

/** Boot a sandbox, send two prompts in one session, return the captured outgoing OpenAI requests. */
async function run(label, { oauth, model, defaultUrl = false }) {
  const dir = await mkdtemp(join(tmpdir(), "gpt62-body-"));
  const captureFile = join(dir, "capture.jsonl");
  const config = oauth
    ? { provider: { openai: { models: { [model]: {} } } }, agent: {} }
    : defaultUrl
      ? { provider: { openai: { models: { [model]: {} } } }, agent: {} } // the real api.openai.com URL (an env key): the redirect plugin re-points it at the recorder
      : { provider: { openai: { models: { [model]: {} }, options: { baseURL: `${recorderUrl}/v1`, apiKey: "sk-fake-sandbox-key" } } }, agent: {} };
  const plugins = [
    ...(REJECT_DEVELOPER ? [{ src: join(HERE, "harness-restore-plugin.ts"), name: "aa-harness-restore.ts" }] : []),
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
      // Nothing may leave the machine even if a transport ignores the redirect: every outbound connection but loopback goes to a dead proxy.
      HTTPS_PROXY: "http://127.0.0.1:9",
      HTTP_PROXY: "http://127.0.0.1:9",
      NO_PROXY: "127.0.0.1,localhost",
      no_proxy: "127.0.0.1,localhost",
      ...(defaultUrl ? { OPENAI_API_KEY: "sk-fake-sandbox-key" } : {}),
      MANTA_OPENAI_REDIRECT: recorderUrl,
      ...(REJECT_DEVELOPER ? { MANTA_OPENAI_REDIRECT_RESTORE: "1" } : {}),
      MANTA_RAW_FILE: join(dir, "raw.jsonl"),
      ...(WITH_PLUGIN && ENABLE ? { MANTA_OPENAI_SYSTEM_AS_DEVELOPER: ENABLE } : {}),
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
      const deadline = Date.now() + 40_000;
      let n = 0;
      while (Date.now() < deadline) {
        const lines = (await readFile(captureFile, "utf8").catch(() => "")).split("\n").filter(Boolean);
        n = lines.filter((l) => JSON.parse(l).t === "response").length;
        if (n >= (text === "say ok" ? 1 : 2)) break;
        await new Promise((r) => setTimeout(r, 400));
      }
    }
    const lines = (await readFile(captureFile, "utf8").catch(() => "")).split("\n").filter(Boolean).map((l) => JSON.parse(l));
    // The Codex endpoint takes a zstd-compressed body: the capture plugin cannot read it, the redirect plugin decodes it.
    const rawLines = (await readFile(join(dir, "raw.jsonl"), "utf8").catch(() => "")).split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const reqs = lines.filter((l) => l.t === "request").map((l, i) => ({ ...l, body: l.body ?? rawLines[i]?.decoded ?? null, wire: rawLines[i] ? { contentEncoding: rawLines[i].contentEncoding, headers: rawLines[i].headers, decodeVia: rawLines[i].decodeVia, canCompress: rawLines[i].canCompress, runtime: rawLines[i].runtime } : undefined }));
    captured[label] = reqs;
    const serveLog = await readFile(sb.logPath, "utf8").catch(() => "");
    return { requests: reqs, responses: lines.filter((l) => l.t === "response"), serveLog };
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
    if (REJECT_DEVELOPER && label !== "codex") continue;
    const { requests, responses, serveLog = "" } = await run(label, { oauth, defaultUrl, model: oauth ? CODEX_MODEL : MODEL }).catch((e) => {
      check(`${label}: sandbox ran`, false, e.message);
      return { requests: [], responses: [] };
    });
    if (REJECT_DEVELOPER) {
      console.log(`[codex] recorder saw: ${JSON.stringify(recorderSeen)}`);
      if (!recorderSeen.length) console.log(`[codex] the recorder saw nothing; OpenCode's log tail:\n${serveLog.split("\n").slice(-25).join("\n")}`);
      const model = recorderSeen.filter((r) => r.tools > 0);
      check("reject: the first model request reached the endpoint rewritten (developer message) and was refused with 400", model[0]?.firstRole === "developer" && model[0]?.status === 400, JSON.stringify(model));
      check("reject: the very next request is the original body (user first, system text in `instructions`) and was accepted", model[1]?.firstRole === "user" && model[1].instructionsChars > 5_000 && model[1].status === 200, JSON.stringify(model));
      check("reject: after that the rewrite is paused: no further developer message, however many model requests follow", model.filter((r) => r.firstRole === "developer").length === 1 && model.length >= 3, JSON.stringify(model));
      check("reject: OpenCode only ever saw 200s (the turns completed)", responses.length >= 2 && responses.every((r) => r.status === 200), responses.map((r) => r.status).join(","));
      check("reject: the fallback and the pause are logged without MANTA_CLAUDE_MAX_DEBUG", /\[manta-claude-max\] system_as_developer_fallback .*"via":"live".*"status":400,"fallbackStatus":200/.test(serveLog) && /\[manta-claude-max\] system_as_developer_paused \{"until":"/.test(serveLog), serveLog.split("\n").filter((l) => l.includes("manta-claude-max")).join("\n"));
      continue;
    }
    check(`${label}: OpenCode sent at least one request`, requests.length >= 1, `${requests.length}`);
    for (const [i, r] of requests.entries()) console.log(`[${label}] request ${i + 1}: ${r.url.replace(recorderUrl, "<recorder>")} ${JSON.stringify(shape(r.body))}`);
    if (requests[0]?.wire) console.log(`[${label}] wire: ${JSON.stringify(requests[0].wire)}`);
    if (WITH_PLUGIN) {
      const primary = requests.filter((r) => r.body?.tools?.length);
      const moved = (r) => r.body.input?.[0]?.role === "developer" && (r.body.input[0].content?.[0]?.text ?? "").length > 5_000;
      const labelModel = oauth ? CODEX_MODEL : MODEL;
      const listOn = oauth ? CODEX_ON : API_ON;
      if (label === "apikey" && listOn) {
        // a custom baseURL (a proxy, not api.openai.com): out of scope on purpose
        check(`${label}: a custom host is left alone even with the allow-list on`, primary.length >= 1 && primary.every((r) => r.body.input?.[0]?.role === "user" && r.body.instructions?.length > 5_000));
      } else if (listOn && at62(labelModel)) {
        check(`${label}: with the allow-list on, every model request carries the system text as the first developer message`, primary.length >= 1 && primary.every(moved), primary.map((r) => JSON.stringify(shape(r.body))).join("\n"));
        check(`${label}: the turn still completed (the provider answered 200)`, responses.length >= 1 && responses.every((r) => r.status === 200), responses.map((r) => r.status).join(","));
        if (primary.length > 1) check(`${label}: the developer message is byte-identical across the session's requests`, new Set(primary.map((r) => JSON.stringify(r.body.input[0]))).size === 1);
      } else {
        check(`${label}: with the allow-list off for this path (the API-key default), or a model below 6.2, nothing moves`, primary.length >= 1 && primary.every((r) => r.body.input?.[0]?.role === "user" && r.body.instructions?.length > 5_000));
      }
    }
    console.log(`[${label}] response statuses: ${responses.map((r) => r.status).join(",")}`);
  }
  if (FIXTURE) {
    // The model requests (the ones with tools) only, minus anything session-shaped: what the rewrite's unit tests replay.
    const fixture = { recordedWith: `opencode ${OPENCODE_V2_VERSION}, model ${MODEL}`, note: "bodies as the harness plugin saw them; the Codex ones were zstd-compressed on the wire and are shown decoded" };
    for (const [label, reqs] of Object.entries(captured)) {
      if (label === "apikey") continue; // a custom baseURL: same body as the default-URL run, plus a port
      fixture[label] = reqs
        .filter((r) => r.body?.tools?.length)
        .map((r) => ({ url: r.url, contentEncoding: r.wire?.contentEncoding ?? null, body: { ...r.body, prompt_cache_key: "ses_FIXTURE" } }));
    }
    await mkdir(dirname(FIXTURE), { recursive: true });
    await writeFile(FIXTURE, JSON.stringify(fixture, null, 2) + "\n");
    console.log(`fixture written to ${FIXTURE}`);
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

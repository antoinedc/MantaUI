#!/usr/bin/env node
// Sandbox proof for the OpenCode Go subscription (docs/superpowers/specs/2026-12-17-opencode-go-subscription.md §10).
//
//   node scripts/opencode-v2/opencode-go.e2e.mjs
//
// A real pinned OpenCode V2 (sandbox.mjs: fresh HOME + XDG dirs, random password, free port; the live opencode on
// :4096 and manta-server on :8787 are never touched) with a local MOCK Go server standing in for opencode.ai. A
// harness-only plugin (harness-go-redirect-plugin.ts) re-points opencode's Go requests at the mock. Manta's own code
// runs for real against the sandbox (the provider-auth channel, the credential reader, the usage adapter, the stop
// classifier fed by the real event stream, the resume engine, the routing exhaustion rule). The Go key is FAKE; the
// real service is never contacted, and no real key is read, copied or sent.
//
// The usage and error payloads the mock serves are the ones captured from the real Go API (fixtures in
// src/server/fixtures/opencodeGo/); the 429 cap envelope has not been captured, so the mock uses the spec's shape.

import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { ensureBinary } from "./fetch-binary.mjs";
import { startSandbox } from "./sandbox.mjs";
import { sandboxApi } from "./sandbox-turn.mjs";
import { OPENCODE_V2_VERSION } from "./version.mjs";
import * as oc from "../../src/server/opencode.mjs";
import { buildHandlers, providerAuthStart } from "../../src/server/rpc.mjs";
import { stubRpcDeps } from "../../src/server/fixtures/rpcStubDeps.mjs";
import { opencodeGoAdapter } from "../../src/server/usageAdapters/opencodeGo.mjs";
import { recheckAdapterAtLimit, createUsagePoller } from "../../src/server/usage.mjs";
import { createEndpointHealth, createEndpointHealthStore } from "../../src/server/endpointHealth.mjs";
import { createEndpointAttemptRecorder, createEndpointAttemptsStore } from "../../src/server/endpointAttempts.mjs";
import { createProviderHealth } from "../../src/server/providerHealth.mjs";
import { buildAccountRowStates } from "../../src/server/accountsRowState.mjs";
import { modelUsability } from "../../src/shared/modelRouter.mjs";
import { createUsageStopEngine } from "../../src/server/usageStopEnroll.mjs";
import { createUsageResumeEngine, KEEP_GOING_PROMPT } from "../../src/server/usageResume.mjs";
import { accountsFromSnapshots } from "../../src/server/routingServices.mjs";
import { marginalCost } from "../../src/shared/marginalCost.mjs";
import { createLifecycleAdapter } from "../../src/shared/opencodeV2.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURES = join(HERE, "..", "..", "src", "server", "fixtures", "opencodeGo");
const USAGE_FIXTURE = JSON.parse(readFileSync(join(FIXTURES, "usage.json"), "utf8"));
const UNAUTHORIZED_FIXTURE = JSON.parse(readFileSync(join(FIXTURES, "unauthorized.json"), "utf8"));
const FAKE_KEY = "oc_sk_FAKE_E2E_KEY_do_not_log_9f3a1c77d2";

const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? "  ok " : "FAIL "} ${name}${!ok && detail ? `\n       ${String(detail).slice(0, 900)}` : ""}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (what, fn, timeoutMs = 30_000, stepMs = 300) => {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await fn();
    if (last) return last;
    await sleep(stepMs);
  }
  throw new Error(`timed out waiting for ${what}`);
};

// ---- everything this process prints is captured, so the run can prove the key was never logged ----
const printed = [];
for (const m of ["log", "info", "warn", "error", "debug"]) {
  const orig = console[m].bind(console);
  console[m] = (...args) => {
    printed.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
    orig(...args);
  };
}
const quiet = async (fn) => {
  // Run `fn` and return what it printed (still captured in `printed` and shown).
  const from = printed.length;
  await fn();
  return printed.slice(from).join("\n");
};

// ---- the mock Go server ----
const sse = (event, data) => `${event ? `event: ${event}\n` : ""}data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`;
const mock = await (async () => {
  const state = {
    usage: { status: 200, body: structuredClone(USAGE_FIXTURE) },
    cap: false, // inference answers a 429: "go" (the cap error), "plain" (a throttle with no Go type), "free" (the free-model limit)
  };
  const requests = []; // inference requests: never the key itself, only whether it was the expected one
  const usageRequests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    let body = {};
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    } catch {
      /* not JSON */
    }
    const path = req.url.split("?")[0];
    // OpenAI-format requests carry the key as a Bearer token; the Anthropic SDK sends it as x-api-key.
    const auth = String(req.headers.authorization ?? "");
    const apiKey = String(req.headers["x-api-key"] ?? "");
    const authOk = auth === `Bearer ${FAKE_KEY}` || apiKey === FAKE_KEY;
    if (req.method === "GET" && path === "/inference/go/v1/usage") {
      usageRequests.push({ authOk });
      if (!authOk) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify(UNAUTHORIZED_FIXTURE));
        return;
      }
      res.writeHead(state.usage.status, { "content-type": "application/json" });
      res.end(JSON.stringify(state.usage.body));
      return;
    }
    // The live catalogue points at /inference/go/openai/v1 and /inference/go/anthropic/v1; the pinned opencode's bundled
    // catalogue at /inference/go/v1. Both are served.
    const isChat = req.method === "POST" && /^\/inference\/go\/(openai\/)?v1\/chat\/completions$/.test(path);
    const isMessages = req.method === "POST" && /^\/inference\/go\/(anthropic\/)?v1\/messages$/.test(path);
    if (!isChat && !isMessages) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ type: "error", error: { type: "NotFound", message: `mock: ${req.method} ${path}` } }));
      return;
    }
    requests.push({
      path,
      model: body.model,
      authScheme: auth ? auth.split(" ")[0] : apiKey ? "x-api-key" : null,
      authOk,
      opencodeSession: req.headers["x-opencode-session"] ?? null,
      opencodeClient: req.headers["x-opencode-client"] ?? null,
      userAgent: req.headers["user-agent"] ?? null,
      cap: state.cap,
    });
    if (state.cap) {
      const errors = {
        go: { type: "error", error: { type: "GoUsageLimitError", message: "Go usage limit exceeded" }, metadata: { limitName: "weekly" } },
        plain: { type: "error", error: { type: "RateLimitError", message: "Too many requests" } },
        // the real wording and envelope, captured from the free-model limit
        free: { type: "error", error: { type: "FreeUsageLimitError", message: "Free usage limit reached. Free models work in OpenCode (https://opencode.ai); subscribe to OpenCode Go to keep going: https://opencode.ai/go" } },
      };
      // A throttle is retried by opencode (it waits retry-after): a short wait lets the retries run out inside the test.
      res.writeHead(429, { "content-type": "application/json", "retry-after": state.cap === "plain" ? "1" : "3600" });
      res.end(JSON.stringify(errors[state.cap]));
      return;
    }
    const stream = body.stream !== false;
    if (isChat) {
      const chunk = (delta, finish = null, extra = {}) => ({ id: "chatcmpl-mock", object: "chat.completion.chunk", created: 1, model: body.model, choices: [{ index: 0, delta, finish_reason: finish }], ...extra });
      if (!stream) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: "chatcmpl-mock", object: "chat.completion", created: 1, model: body.model, choices: [{ index: 0, message: { role: "assistant", content: "one" }, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 } }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.write(sse("", chunk({ role: "assistant", content: "" })));
      res.write(sse("", chunk({ content: "one" })));
      res.write(sse("", chunk({}, "stop", { usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 } })));
      res.end(sse("", "[DONE]"));
      return;
    }
    // Anthropic Messages
    if (!stream) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "msg_mock", type: "message", role: "assistant", model: body.model, content: [{ type: "text", text: "one" }], stop_reason: "end_turn", usage: { input_tokens: 5, output_tokens: 1 } }));
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    res.write(sse("message_start", { type: "message_start", message: { id: "msg_mock", type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 5, output_tokens: 1 } } }));
    res.write(sse("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }));
    res.write(sse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "one" } }));
    res.write(sse("content_block_stop", { type: "content_block_stop", index: 0 }));
    res.write(sse("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } }));
    res.end(sse("message_stop", { type: "message_stop" }));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    state,
    requests,
    usageRequests,
    setUsage: (status, body) => (state.usage = { status, body }),
    close: () => server.close(),
  };
})();

// Manta's usage call goes to https://opencode.ai/inference/go/v1/usage; in the sandbox it goes to the mock.
const toMock = (url, init) => fetch(String(url).replace("https://opencode.ai", mock.url), init);
const usageBody = (over = {}) => ({
  usage: {
    rolling: { status: "ok", percent: 30, resetsAt: "2026-12-17T06:27:59.656Z" },
    weekly: { status: "ok", percent: 55, resetsAt: "2026-12-21T00:00:00.000Z" },
    monthly: { status: "ok", percent: 12, resetsAt: "2027-01-10T22:34:18.000Z" },
    ...over,
  },
});
const readKey = () => oc.readProviderApiKey("opencode-go");

const binary = await ensureBinary({ log: (m) => console.log(`[binary] ${m}`) });
console.log(`pinned opencode ${OPENCODE_V2_VERSION}`);
const sb = await startSandbox({
  binary,
  plugins: [{ src: join(HERE, "harness-go-redirect-plugin.ts"), name: "zzz-harness-go-redirect.ts" }],
  env: {
    MANTA_GO_REDIRECT: mock.url,
    // Nothing may leave the machine even if a transport ignores the redirect: every outbound connection but loopback goes to a dead proxy.
    HTTPS_PROXY: "http://127.0.0.1:9",
    HTTP_PROXY: "http://127.0.0.1:9",
    NO_PROXY: "127.0.0.1,localhost",
    no_proxy: "127.0.0.1,localhost",
  },
});
const prevPassword = process.env.MANTA_OPENCODE_PASSWORD;
process.env.MANTA_OPENCODE_PASSWORD = sb.password;
oc._setApiBase(sb.url);
const api = sandboxApi(sb);

// The production event path: raw V2 events -> lifecycle adapter -> the usage stop / resume engines.
const adapter = createLifecycleAdapter();
const stopRecords = [];
const stopEngine = createUsageStopEngine({
  upsert: async (rec) => void stopRecords.push(rec),
  recheckAtLimit: (id) => recheckAdapterAtLimit(id, { fetchImpl: toMock }),
  resolveWorkspace: async () => "sandbox",
});
const delivered = [];
const resumeRecords = [];
const resumeEngine = createUsageResumeEngine({
  load: async () => ({ records: resumeRecords, lastLooked: null }),
  markRan: async ({ conversation }) => void resumeRecords.splice(resumeRecords.findIndex((r) => r.conversation === conversation), 1),
  bumpAttempts: async () => {},
  deliver: async (args) => (delivered.push(args), { delivered: true, queued: false }),
  providerIDForAdapter: (a) => (a === "opencode-go" ? "opencode-go" : null),
  forceRecheck: async () => {},
  publish: () => {},
  staggerMs: 0,
});
const rawEvents = [];
const stopEvents = oc.subscribeEvents((evt) => {
  rawEvents.push(evt);
  for (const e of adapter.adapt(evt)) {
    stopEngine.observeEvent(e);
    resumeEngine.observeEvent(e);
  }
});

const cleanup = async () => {
  stopEvents();
  oc._setApiBase(null);
  if (prevPassword === undefined) delete process.env.MANTA_OPENCODE_PASSWORD;
  else process.env.MANTA_OPENCODE_PASSWORD = prevPassword;
  await sb.stop();
  mock.close();
};

// A turn: a session on `model`, one prompt, wait until the assistant message settles (text or error).
async function turn(model, text = "Reply with exactly: one", existingSid = null, timeoutMs = 60_000) {
  const sid = existingSid ?? (await api("POST", "/api/session", { location: { directory: sb.projectDir }, model: { providerID: "opencode-go", id: model } })).data.id;
  const known = new Set(((await api("GET", `/api/session/${sid}/message?order=asc&limit=200`)).data ?? []).map((m) => m.id));
  await api("POST", `/api/session/${sid}/prompt`, { text });
  const settled = await until(
    `a settled turn on ${model}`,
    async () => {
      const msgs = (await api("GET", `/api/session/${sid}/message?order=asc&limit=200`)).data ?? [];
      const asst = msgs.filter((m) => m.type === "assistant" && !known.has(m.id));
      const withError = asst.find((m) => m.error);
      if (withError) return { sid, error: withError.error, msgs };
      const done = asst.find((m) => (m.content ?? []).some((c) => c.type === "text" && c.text?.trim()) && m.time?.completed);
      if (done) return { sid, text: done.content.filter((c) => c.type === "text").map((c) => c.text).join(""), msgs };
      return null;
    },
    timeoutMs,
    500,
  );
  return settled;
}

let exitCode = 1;
try {
  // ---- catalogue / connect shape ----
  const methods = await until("opencode-go integration", async () => (await api("GET", "/api/integration/opencode-go").catch(() => null))?.data?.methods);
  check("pinned opencode offers opencode-go only key / env methods (no OAuth)", methods.every((m) => m.type === "key" || m.type === "env") && methods.some((m) => m.type === "key"), JSON.stringify(methods));

  const handlers = buildHandlers(
    stubRpcDeps({
      oc,
      restartOpencode: async () => ({ ok: true }),
      local: { configGet: async () => ({ projects: [] }) },
    }),
  );
  const auth = (req) => handlers["opencode:provider-auth"](req);

  const startOut = await quiet(async () => {
    const r = await providerAuthStart(oc, "opencode-go");
    check("AC2: Connect resolves to the API-key form", r.shape === "api-key", JSON.stringify(r));
  });
  check("AC2: resolving the key form logs no warning", !/provider-auth|falling back/.test(startOut), startOut);

  // ---- status / connect ----
  const status0 = (await auth({ action: "status" })).providers;
  const row0 = status0.find((p) => p.id === "opencode-go");
  check("AC1: the registry row is last, after both Kimi regions, with the Go plan and console link", status0.map((p) => p.id).join() === "anthropic,openai,kimi-code-plan-cn,kimi-code-plan-global,opencode-go" && row0?.label === "OpenCode Go" && row0.plan === "Go / Go Plus / Go Teams" && row0.console === "https://opencode.ai/console", JSON.stringify(status0.map((p) => p.id)));
  check("not connected before a key is stored", row0?.connected === false);

  const keyResult = await auth({ action: "key", id: "opencode-go", key: FAKE_KEY });
  check("the key is accepted ({ok} only, the key never echoed)", keyResult.ok === true && !JSON.stringify(keyResult).includes(FAKE_KEY), JSON.stringify(keyResult));
  const connected = await until("connected within 30 s", async () => (await auth({ action: "status" })).providers.find((p) => p.id === "opencode-go")?.connected);
  check("AC3: the row turns connected within 30 s", connected === true);
  check("the key is readable back from opencode's credential store (for the usage call)", (await readKey()) === FAKE_KEY);

  // ---- models ----
  const raw = (await api("GET", "/api/model")).data ?? [];
  const goRaw = raw.filter((m) => (m.providerID ?? m.provider) === "opencode-go");
  console.log(`[e2e] opencode-go models in the sandbox: ${goRaw.map((m) => `${m.modelID ?? m.id}(${m.package ?? "?"})`).join(", ") || "(none)"}`);
  check("AC3: opencode-go/* models are listed", goRaw.length > 0);
  const listed = (await oc.listModels()).filter((m) => m.providerID === "opencode-go");
  check("AC3: the picker list (listModels) carries them", listed.length > 0 && listed.length === goRaw.length, `${listed.length} vs ${goRaw.length}`);
  const main = (await oc.listRoutableModels("main", {})).filter((m) => m.providerID === "opencode-go");
  const sub = (await oc.listRoutableModels("sub", {})).filter((m) => m.providerID === "opencode-go");
  const nonDeprecated = listed.filter((m) => m.status === undefined || m.status === "active");
  check("AC3: every non-deprecated Go model is ticked for the main picker and the subagent list", main.length === nonDeprecated.length && sub.length === nonDeprecated.length && main.length > 0, `main ${main.length} sub ${sub.length} active ${nonDeprecated.length}`);

  // ---- turns on both wire formats (AC4) ----
  const idOf = (m) => m.modelID ?? m.id;
  const paid = goRaw.filter((m) => !/free|contributor/i.test(m.modelID ?? m.id ?? ""));
  const pick = (pkg, prefer) => {
    const ofPkg = paid.filter((m) => pkg.test(m.package ?? ""));
    return prefer.map((id) => ofPkg.find((m) => idOf(m) === id)).find(Boolean) ?? ofPkg[0];
  };
  const openaiModel = pick(/openai-compatible/, ["glm-5.3", "kimi-k3", "deepseek-v4.1-flash"]);
  const anthropicModel = pick(/anthropic/, ["claude-haiku-5-5", "qwen3.8-max"]);
  check("a paid OpenAI-format and a paid Anthropic-format Go model exist in this opencode", openaiModel && anthropicModel, `${openaiModel?.modelID ?? "-"} / ${anthropicModel?.modelID ?? "-"}`);
  for (const [label, m, pathPart] of [
    ["OpenAI-format", openaiModel, "/v1/chat/completions"],
    ["Anthropic-format", anthropicModel, "/v1/messages"],
  ]) {
    if (!m) continue;
    const from = mock.requests.length;
    const r = await turn(idOf(m));
    const seen = mock.requests.slice(from).filter((x) => x.path.endsWith(pathPart) && !x.cap);
    const scheme = label === "OpenAI-format" ? "Bearer" : "x-api-key";
    check(`AC4: a turn on the ${label} Go model (${idOf(m)}) streams a reply`, r.text?.trim() === "one", JSON.stringify(r.error ?? r.text));
    check(`AC4: the mock saw ${pathPart} with x-opencode-session and the stored key (${scheme})`, seen.length > 0 && seen.every((x) => x.opencodeSession && x.authScheme === scheme && x.authOk), JSON.stringify(seen.slice(0, 2)));
  }

  // ---- usage meters (AC5, AC6) ----
  mock.setUsage(200, usageBody());
  const snap = await opencodeGoAdapter.fetch({ readKey, fetchImpl: toMock });
  check("AC5: three meters, shortest first, with percent and reset", snap.windows.map((w) => `${w.kind}:${w.pct}`).join() === "session:30,weekly:55,monthly:12" && snap.windows.every((w) => typeof w.resetsAt === "number") && !snap.exhausted, JSON.stringify(snap.windows));
  check("the usage call carried the stored key", mock.usageRequests.length > 0 && mock.usageRequests.every((u) => u.authOk));

  const e401 = await opencodeGoAdapter.fetch({ readKey: async () => "oc_sk_WRONG_KEY", fetchImpl: toMock }).catch((e) => e);
  check("AC6: a rejected key is a 401 error carrying the provider's message", e401?.status === 401 && /Unauthorized/.test(e401.message), String(e401?.message));
  mock.setUsage(403, { type: "error", error: { type: "EntitlementError", message: "OpenCode Go subscription required." } });
  const e403 = await opencodeGoAdapter.fetch({ readKey, fetchImpl: toMock }).catch((e) => e);
  check("AC6: a key without Go is a 403 error carrying \"OpenCode Go subscription required.\"", e403?.status === 403 && /OpenCode Go subscription required\./.test(e403.message), String(e403?.message));
  mock.setUsage(503, { error: "down" });
  const e503 = await opencodeGoAdapter.fetch({ readKey, fetchImpl: toMock }).catch((e) => e);
  check("AC5: a failed read throws (the poller then keeps the last reading, never 0%)", e503?.status === 503);

  // ---- a key the usage read refuses reaches the row and Auto (AC6) ----
  const healthDir = await mkdtemp(join(tmpdir(), "go-health-"));
  const healthClock = () => Date.now();
  const attempts = createEndpointAttemptRecorder({
    store: createEndpointAttemptsStore({ path: join(healthDir, "attempts.json"), now: healthClock }),
    now: healthClock,
    onAttempt: () => {},
  });
  const engine = createEndpointHealth({ now: healthClock, store: createEndpointHealthStore({ path: join(healthDir, "health.json"), now: healthClock }), attempts });
  const facade = createProviderHealth({ engine });
  const healthPoller = createUsagePoller({
    adapters: [opencodeGoAdapter],
    fetchImpl: toMock,
    onReading: ({ adapterId, ...reading }) => facade.noteUsageRead({ providerID: adapterId, ...reading }),
  });
  const healthHandlers = buildHandlers(stubRpcDeps({ oc, providerHealth: facade, getProviderEndpoints: async () => [] }));
  const goRow = async () => {
    const statuses = (await auth({ action: "status" })).providers;
    return buildAccountRowStates({ statuses, providers: [], snapshots: healthPoller.snapshots, health: await healthHandlers["accounts:health"](), nowMs: Date.now() }).rows["opencode-go"];
  };
  const goUsable = () => oc.listModels().then((ms) => ms.filter((m) => m.providerID === "opencode-go").every((m) => modelUsability(m, { health: { "opencode-go": facade.state("opencode-go") } }, Date.now()).usable));
  const noWarn = console.warn;
  console.warn = () => {}; // the poller warns once per failing adapter
  try {
    mock.setUsage(200, usageBody());
    await healthPoller.tick();
    // The poller reports a reading's health without holding the tick, so wait for the row / Auto to follow.
    const settles = (what, ok) => until(what, async () => ok(await goRow(), await goUsable()), 10_000, 200).then(() => true, () => false);
    check("AC6: a good usage read leaves the row on its reading and Auto free to use Go", await settles("the reading", (r, usable) => r.text === "5h 30%" && usable), JSON.stringify(await goRow()));
    mock.setUsage(401, UNAUTHORIZED_FIXTURE);
    await healthPoller.tick();
    check("AC6: a usage 401 shows the reconnect state on the row (Disconnect, with the key hint) and Auto skips every Go model", await settles("the 401 state", (r, usable) => r.text === "Sign-in expired" && r.control === "disconnect" && !usable), JSON.stringify(await goRow()));
    mock.setUsage(403, { type: "error", error: { type: "EntitlementError", message: "OpenCode Go subscription required." } });
    await healthPoller.tick();
    check("AC6: a usage 403 shows the provider's message on the row and Auto skips every Go model", await settles("the 403 state", (r, usable) => r.text === "OpenCode Go subscription required." && !usable), JSON.stringify(await goRow()));
    mock.setUsage(503, { error: "down" });
    await healthPoller.tick();
    await sleep(1000);
    check("AC6: a failed read that is neither 401 nor 403 changes nothing", (await goRow()).text === "OpenCode Go subscription required.");
    mock.setUsage(200, usageBody());
    await healthPoller.tick();
    check("AC6: the next good read clears it: the row reads the meters again and Auto may use Go", await settles("the recovery", (r, usable) => r.text === "5h 30%" && usable), JSON.stringify(await goRow()));
  } finally {
    console.warn = noWarn;
    await rm(healthDir, { recursive: true, force: true });
  }

  // ---- exhaustion excludes Go from Auto (AC8) ----
  const goModel = listed.find((m) => idOf(m) === idOf(openaiModel));
  const accountFor = (s) => accountsFromSnapshots([{ ...s, providerIDs: ["opencode-go"] }])["opencode-go"];
  mock.setUsage(200, usageBody({ weekly: { status: "rate-limited", percent: 62, resetsAt: "2026-12-21T00:00:00.000Z" } }));
  const blocked = await opencodeGoAdapter.fetch({ readKey, fetchImpl: toMock });
  check("AC8: a rate-limited Go window reads exhausted", blocked.exhausted === true);
  check("AC8: the routing rule excludes a real Go model while a window is exhausted", marginalCost({ model: goModel, account: accountFor(blocked), nowMs: Date.now() }).exhausted === true);
  mock.setUsage(200, usageBody());
  const roomy = await opencodeGoAdapter.fetch({ readKey, fetchImpl: toMock });
  check("AC8: with room in every window the same model is not excluded", marginalCost({ model: goModel, account: accountFor(roomy), nowMs: Date.now() }).exhausted === false);

  // ---- the cap: enrol, then resume (AC7) ----
  // A conversation that has already run on the Go model (the engine learns a conversation's provider from its steps), then hits the cap.
  const warm = await turn(idOf(openaiModel));
  mock.state.cap = "go";
  const capTurn = await turn(idOf(openaiModel), "Reply with exactly: two", warm.sid);
  mock.state.cap = false;
  check("AC7: the Go cap turn ended in an error (the 429)", !!capTurn.error, JSON.stringify(capTurn.text));
  console.log(`[e2e] the cap error as V2 reports it: ${JSON.stringify(capTurn.error)}`);
  await until("the stop engine's decision", async () => stopRecords.length > 0, 20_000).catch(() => {});
  const rec = stopRecords.find((r) => r.conversation === capTurn.sid);
  check("AC7: the conversation is enrolled as stopped by a Go plan limit, on the same model (wording alone: the meter had room)", rec?.provider === "opencode-go" && rec.model === idOf(openaiModel), JSON.stringify(stopRecords));
  console.log(`[e2e] enrolled window: ${rec?.window ?? "(none)"}`);
  if (rec) {
    resumeRecords.push({ ...rec, armed: true, attempts: 1 });
    mock.setUsage(200, usageBody({ weekly: { status: "rate-limited", percent: 62, resetsAt: "2026-12-21T00:00:00.000Z" } }));
    const stillBlocked = { provider: "opencode-go", providerIDs: ["opencode-go"], ...(await opencodeGoAdapter.fetch({ readKey, fetchImpl: toMock })) };
    await resumeEngine.deliverSnapshots([stillBlocked]);
    await sleep(500);
    check("AC7: nothing is sent while a Go window still blocks", delivered.length === 0);
    mock.setUsage(200, usageBody());
    const recovered = { provider: "opencode-go", providerIDs: ["opencode-go"], ...(await opencodeGoAdapter.fetch({ readKey, fetchImpl: toMock })) };
    await resumeEngine.deliverSnapshots([recovered]);
    await until("the resume send", async () => delivered.length > 0, 10_000).catch(() => {});
    check("AC7: once the meters recover, ONE \"Keep going\" goes out on the same Go model", delivered.length === 1 && delivered[0].text === KEEP_GOING_PROMPT && delivered[0].model?.providerID === "opencode-go" && delivered[0].model?.modelID === idOf(openaiModel), JSON.stringify(delivered));
  }

  // A plain 429 and a FreeUsageLimitError 429 through the real stream must never enrol (usage reads fine, so only the wording could).
  for (const [kind, label] of [["plain", "a plain 429 (no Go cap type)"], ["free", "a FreeUsageLimitError 429"]]) {
    const before = stopRecords.length;
    const w = await turn(idOf(openaiModel));
    mock.state.cap = kind;
    const t = await turn(idOf(openaiModel), "Reply with exactly: three", w.sid, kind === "plain" ? 240_000 : 60_000);
    mock.state.cap = false;
    check(`AC7: ${label} fails the turn`, !!t.error, JSON.stringify(t.text));
    console.log(`[e2e] ${kind} 429 as V2 reports it: ${JSON.stringify(t.error)}`);
    await sleep(1500); // the stop engine decides after a meter re-check
    check(`AC7: ${label} is not recorded as stopped by the plan limit`, stopRecords.length === before, JSON.stringify(stopRecords.slice(before)));
  }

  // ---- disconnect keeps the ticks, removes credential, models, meters (AC9) ----
  const cfg = { deactivatedMainModels: [`opencode-go/${idOf(openaiModel)}`] };
  const tickedBefore = (await oc.listRoutableModels("main", cfg)).filter((m) => m.providerID === "opencode-go").map((m) => m.id);
  const cfgWrites = [];
  const handlers2 = buildHandlers(
    stubRpcDeps({
      oc,
      restartOpencode: async () => ({ ok: true }),
      local: { configGet: async () => cfg, configUpdate: async (p) => void cfgWrites.push(p) },
    }),
  );
  const off = await handlers2["opencode:provider-auth"]({ action: "disconnect", id: "opencode-go" });
  check("AC9: Disconnect answers ok", off.ok === true, JSON.stringify(off));
  const creds = (await api("GET", "/api/credential")).data ?? [];
  check("AC9: the credential is gone from opencode's store", !creds.some((c) => c.integrationID === "opencode-go"));
  check("AC9: the key can no longer be read, so the usage adapter goes inactive and its meters disappear", (await readKey()) === "" && (await opencodeGoAdapter.detect({ readKey })) === false);
  oc.invalidateProvidersCache({ removed: true });
  const after = await oc.listModels();
  check("AC9: opencode-go/* models leave the picker", !after.some((m) => m.providerID === "opencode-go"), `${after.filter((m) => m.providerID === "opencode-go").length} still listed`);
  check("AC9: Disconnect wrote no Manta config (the tick choices are untouched)", cfgWrites.length === 0);

  await auth({ action: "key", id: "opencode-go", key: FAKE_KEY });
  await until("reconnected", async () => (await auth({ action: "status" })).providers.find((p) => p.id === "opencode-go")?.connected);
  oc.invalidateProvidersCache();
  const tickedAfter = (await oc.listRoutableModels("main", cfg)).filter((m) => m.providerID === "opencode-go").map((m) => m.id);
  check("AC9: after a reconnect the same tick choices apply (the unticked model stays out, the rest are back)", tickedAfter.join() === tickedBefore.join() && !tickedAfter.includes(idOf(openaiModel)) && tickedAfter.length > 0, `${tickedBefore.length} vs ${tickedAfter.length}`);

  // ---- the key is nowhere it must not be (AC10) ----
  const leaks = [];
  const scan = (where, text) => {
    if (text.includes(FAKE_KEY)) leaks.push(where);
  };
  scan("serve.log", await readFile(sb.logPath, "utf8").catch(() => ""));
  scan("this process's console output", printed.join("\n"));
  scan("the mock's request records", JSON.stringify([mock.requests, mock.usageRequests]));
  scan("the raw event stream", JSON.stringify(rawEvents));
  const walk = async (dir) => {
    for (const name of await readdir(dir).catch(() => [])) {
      const p = join(dir, name);
      const st = await stat(p).catch(() => null);
      if (!st) continue;
      if (st.isDirectory()) await walk(p);
      else if (st.size < 5_000_000) scan(`config file ${p.slice(sb.root.length)}`, await readFile(p, "utf8").catch(() => ""));
    }
  };
  await walk(join(sb.root, "xdg", "config"));
  check("AC10: the fake key appears in no log, config file, event or printed line", leaks.length === 0, leaks.join(", "));
  const jsonc = await readFile(join(sb.root, "xdg", "config", "opencode", "opencode.jsonc"), "utf8").catch(() => "");
  check("AC10: opencode.jsonc has no opencode-go block", !/opencode-go/.test(jsonc));

  const failed = results.filter((r) => !r.ok);
  console.log(failed.length ? `\n${failed.length} of ${results.length} checks FAILED` : `\nall ${results.length} checks passed`);
  exitCode = failed.length ? 1 : 0;
} catch (e) {
  console.log(`FAIL e2e aborted: ${e?.stack ?? e}`);
} finally {
  await cleanup();
}
process.exit(exitCode);

// Isolated HTTPS host of the production artifact/auth/RPC registration.
// Only OpenCode's timeline/model and registered project identity are synthetic.
import assert from "node:assert/strict";
import { createServer, request as httpsRequest } from "node:https";
import { Readable } from "node:stream";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { resolve, join, extname } from "node:path";
import { createRequestsEngine } from "../../src/server/requests/engine.mjs";
import { createRequestStore } from "../../src/server/requests/store.mjs";
import { createDeliverables } from "../../src/server/requests/deliverables.mjs";
import { registerRequestArtifacts } from "../../src/server/requests/artifactsIntegration.mjs";
import { registerRequestDelivery } from "../../src/server/requests/registration.mjs";
import { createRequestsRoute } from "../../src/server/requests/routes.mjs";
import { finishEarlyRequest } from "../../src/server/fixtures/requestHttpFixture.mjs";
import { buildHandlers, handleRpcRequest } from "../../src/server/rpc.mjs";
import { stubRpcDeps } from "../../src/server/fixtures/rpcStubDeps.mjs";
import { createAuthEngine } from "../../src/server/auth.mjs";
import { createDeviceRegistry } from "../../src/server/devices.mjs";
import { createUpgradeRoutes } from "../../src/server/upgradeV2.mjs";
import { pushArtifact } from "../../src/server/outbox.mjs";

export const PROJECT = "fixture-0123456789";
export const TOKEN = "ab".repeat(16);
export const CSV_BYTES = "category,total\nAlpha,10\nBeta,30\nAlpha,5\n";
export const FINDING = "Alpha has the most rows: two; Beta has one.";
export const ASK = "Make the private mockup";
export const EXPORT = "Separately give me a CSV and the category finding";
export const REVISE = "Revise only the mockup: put totals first and confirm inline; leave the CSV unchanged";
const HTML = (version) => `<!doctype html><html lang="en"><meta charset="utf-8"><title>Private revision ${version}</title><p>Private revision ${version}</p>${version === 2 ? '<p id="total">Total: 45</p>' : ''}<table><tbody><tr><td>Alpha</td><td>10</td></tr><tr><td>Beta</td><td>30</td></tr><tr><td>Alpha</td><td>5</td></tr></tbody></table><button id="confirm">Confirm selection</button><p id="status" role="status"></p><script>document.getElementById('confirm').onclick=()=>document.getElementById('status').textContent='Selection confirmed in revision ${version}'</script></html>`;

export async function realServer(root, { generate: generateOverride } = {}) {
  await mkdir(root, { recursive: true });
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(root, "key.pem"), "-out", join(root, "cert.pem"), "-days", "1", "-subj", "/CN=localhost", "-addext", "subjectAltName=IP:127.0.0.1"], { stdio: "ignore" });
  const cert = await readFile(join(root, "cert.pem"));
  const messages = [], origins = new Map(), pending = new Map(), receiptForSource = new Map();
  const errors = [], calls = [], tickets = [];
  let time = Date.now(), service, store, artifacts, delivery, base, modelCalls = 0, upgrade = false;
  const now = () => time;
  const getProject = async (slug) => slug === PROJECT ? { slug } : null;
  const respondJson = (res, status, value) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
  async function readJsonBody(req) { let text = ""; for await (const chunk of req) text += chunk; return JSON.parse(text); }
  const authEngine = createAuthEngine({ auth: { box_id: "cd".repeat(16), box_token: TOKEN }, now, saveAuth: async () => {}, devices: createDeviceRegistry({ load: () => null, save: async () => {}, now }) });
  const oc = {
    listMessages: async () => messages,
    listMessagesSince: async (_sid, { after, max }) => {
      const selected = messages.filter((m) => !after || m.info.time.created > after.at || m.info.time.created === after.at && m.info.id > after.id).slice(0, max);
      return { messages: selected, records: selected.map((m) => ({ id: m.info.id, type: m.info.role, createdAt: m.info.time.created, toolCallIds: m.parts.filter((p) => p.type === "tool").map((p) => p.callID) })), hasMore: false, olderNotRead: false };
    },
    getMessage: async (_sid, id) => messages.find((m) => m.info.id === id) ?? null,
    sendPrompt: async (input) => {
      await service.beforePrompt({ sessionId: input.sessionId, messageId: input.messageID, text: input.text, origin: input.origin, mayRecord: true });
      origins.set(input.messageID, { sessionID: input.sessionId, origin: input.origin }); pending.set(input.messageID, input);
      await service.afterPrompt({ sessionId: input.sessionId, messageId: input.messageID, origin: input.origin, outcome: "accepted", mayRecord: true });
    },
  };
  // The model boundary is scripted, NOT HTTP read/answer payloads. The actual
  // engine validates these packets and writes the actual durable projection.
  const generate = async ({ instruction }) => {
    modelCalls++;
    const packet = JSON.parse(instruction.split("PACKET=")[1]);
    const overridden = await generateOverride?.(packet);
    if (overridden !== undefined) return overridden;
    if (packet.source.userMessageId) {
      const text = packet.source.text, revise = text === REVISE;
      return JSON.stringify({ v: 1, intents: [{ kind: revise ? "revise" : "new", span: { start: 0, end: text.length, quote: text }, requestId: revise ? packet.candidates.find((r) => r.sourceSpans[0].userMessageId === "msg_ask").request.requestId : null, title: text === EXPORT ? "Table export" : "Table mockup", reason: "Isolated acceptance attribution", resolvesIntakeId: null }] });
    }
    const source = packet.source.messageId, text = packet.source.parts[0].text;
    const human = source === "answer_csv" ? "msg_csv" : source === "answer_v2" ? "msg_revised" : "msg_ask";
    const request = packet.requests.find((r) => r.userSources[0].userMessageId === human);
    const receipt = receiptForSource.get(source);
    return JSON.stringify({ v: 1, answers: request ? [{ request: request.request, requestRevision: request.requestRevision, findings: [{ partId: packet.source.parts[0].partId, start: 0, end: text.length, quote: text }], receiptIds: [receipt.id], coverage: "answer" }] : [], unassignedReceiptIds: packet.receipts.filter((r) => r.id !== receipt?.id).map((r) => r.id) });
  };
  function openCore() {
    store = createRequestStore({ path: join(root, "core.sqlite"), now });
    service = createRequestsEngine({ store, oc, origins: { getRecord: (id) => origins.get(id) }, resolveScope: async () => ({ tracked: true, projectSlug: PROJECT }), classifySession: async () => "led", resolveWriter: async () => ({ providerID: "acceptance-only", modelID: "scripted" }), generate, now, warn: (...args) => errors.push(args) });
  }
  function attachArtifacts() {
    delivery = registerRequestDelivery({ core: service, path: join(root, "core.sqlite"), oc,
      delegate: { loadRecordsStrict: async () => [] }, snapshotRoot: join(root, "snapshots"), now });
    artifacts = registerRequestArtifacts({ service, oc, authEngine, now, getBaseUrl: () => base, getProject,
      store: createDeliverables({ root: join(root, "deliveries"), now }), readJsonBody, respondJson,
      pushFile: (path, sid, opts) => pushArtifact(path, sid, { ...opts, root: join(root, "outbox") }) });
  }
  openCore();
  attachArtifacts();
  const upgradeRoutes = createUpgradeRoutes({ isUpgradeMode: () => upgrade });
  const rootPath = resolve("out/request-client");
  const server = createServer({ key: await readFile(join(root, "key.pem")), cert }, async (req, res) => {
    try {
      const url = new URL(req.url, base ?? "https://127.0.0.1");
      if (url.pathname.startsWith("/api/requests/view/") && req.method === "GET") tickets.push(url.pathname);
      const protectedRoute = url.pathname.startsWith("/rpc/") || url.pathname.startsWith("/api/") || url.pathname.startsWith("/auth/");
      if (await finishEarlyRequest({ req, res, url, artifacts, authEngine, upgradeRoutes, respondJson, protectedRoute })) return;
      if (protectedRoute) {
        if (url.pathname.startsWith("/rpc/")) {
          const channel = decodeURIComponent(url.pathname.slice(5)); calls.push(channel);
          const handlers = buildHandlers(stubRpcDeps({ oc, requests: service }));
          if (await artifacts.proxyRpc(req, res, channel, handlers)) return;
          return handleRpcRequest(handlers, channel, req, res);
        }
        if (await createRequestsRoute({ service, readJsonBody, respondJson })(req, res, url)) return;
        if (await artifacts.tools(req, res, url)) return;
        respondJson(res, 404, { error: "not found" }); return;
      }
      const file = resolve(rootPath, "." + url.pathname);
      if (!file.startsWith(rootPath + "/")) throw new Error("Invalid asset path");
      const body = await readFile(file);
      res.writeHead(200, { "Content-Type": ({ ".js": "application/javascript", ".css": "text/css", ".html": "text/html" })[extname(file)] ?? "application/octet-stream" }); res.end(body);
    } catch (e) { errors.push(["acceptance server error", e.message]); if (!res.headersSent) res.writeHead(500); res.end(); }
  });
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  base = `https://127.0.0.1:${server.address().port}`;

  const owner = (path, { method = "GET", body, token = TOKEN } = {}) => new Promise((ok, reject) => {
    const req = httpsRequest(base + path, { method, ca: cert, headers: token ? { authorization: `Bearer ${token}` } : {} }, (res) => ok(new Response(Readable.toWeb(res), { status: res.statusCode, headers: res.headers })));
    req.on("error", reject); req.end(body === undefined ? undefined : JSON.stringify(body));
  });
  async function rpc(channel, input) {
    const response = await owner(`/rpc/${encodeURIComponent(channel)}`, { method: "POST", body: { args: [input] } });
    assert.equal(response.status, 200); return (await response.json()).result;
  }

  async function human(id, text) {
    time += 100;
    await rpc("opencode:prompt", { sessionId: "ses_chat", messageID: id, text });
    await service.idle();
    assert(!service.conversation({ sessionId: "ses_chat" }).requests.some((r) => r.source.span.userMessageId === id), "Accepted-only input is not delivered");
    messages.push({ info: { id, role: "user", time: { created: time } }, parts: [{ type: "text", id: `${id}_text`, text }] }); pending.delete(id);
    await service.observeRaw({ type: "session.inbox.delivered", data: { sessionID: "ses_chat", inboxID: id } }); await service.idle();
  }
  async function answer(sourceId, humanId, text, filename, bytes) {
    time += 100;
    assert(service.conversation({ sessionId: "ses_chat" }).requests.some((r) => r.source.span.userMessageId === humanId));
    const path = join(root, filename); await writeFile(path, bytes);
    const message = { info: { id: sourceId, sessionID: "ses_chat", role: "assistant", time: { created: time } }, parts: [{ type: "tool", tool: "send_file", callID: `call_${sourceId}`, state: { status: "running", input: { path, ttlHours: 24, notify: false } } }] };
    messages.push(message);
    const sent = await owner("/api/outbox/push", { method: "POST", body: { filePath: path, sessionID: "ses_chat", messageID: sourceId, callID: `call_${sourceId}`, ttlHours: 24, notify: false } });
    assert.equal(sent.status, 200, await sent.text());
    const receipt = artifacts.store.forProducer({ sessionId: "ses_chat", messageId: sourceId, callId: `call_${sourceId}` });
    assert.equal(receipt.state, "ready"); receiptForSource.set(sourceId, receipt);
    time += 100; message.info.time.completed = time; message.parts[0].state.status = "completed";
    message.parts.push({ type: "text", id: `${sourceId}_text`, text });
    await service.observeRaw({ type: "session.execution.succeeded", data: { sessionID: "ses_chat" } }); await service.idle();
    return receipt;
  }
  // A conversation left off by the removed control (store level), and the ask that turns it back on.
  const legacyOff = async () => { store.enroll({ sessionId: "ses_chat", projectSlug: PROJECT, enabled: false }); await service.adapter("artifacts").onEnrollment(store.enrollment("ses_chat")); };
  return { base, cert, calls, errors, owner, rpc, human, tickets, authEngine, legacyOff, service: () => service, delivery: () => delivery, setUpgrade: (value) => { upgrade = value; },
    async seed() {
      // Nothing enrolls this conversation: its first human ask does, on the box.
      assert.equal(store.enrollment("ses_chat"), null);
      await human("msg_ask", ASK);
      assert(store.enrollment("ses_chat")?.enabled);
      await human("msg_csv", EXPORT);
      // A milestone report is filed BEFORE the answers, so it is older than both: Fleet's one sentence for the project is always an answer's.
      const asked = service.conversation({ sessionId: "ses_chat" }).requests.find((r) => r.source.span.userMessageId === "msg_ask");
      time += 100;
      store.recordEvidence({ request: asked.request, requestRevision: 1, sourceKey: "fixture-capture-milestone", kind: "report", summary: "Captured private mockup snapshot", payload: { text: "Captured private mockup snapshot", label: null, agent: null, codeVersionId: null, refersTo: [], sha256: createHash("sha256").update(HTML(1)).digest("hex") }, observedAt: time });
      // The CSV answer is reported first, so the mockup's answer is the newest: Fleet's one sentence for the project is the mockup's.
      await answer("answer_csv", "msg_csv", FINDING, "rows.csv", CSV_BYTES);
      await answer("answer_v1", "msg_ask", "Open the private interactive table.", "table.html", HTML(1));
      const rows = service.conversation({ sessionId: "ses_chat" }).requests;
      assert.equal(rows.length, 2); assert(rows.every((r) => r.currentAnswer));
      const mockup = rows.find((r) => r.source.span.userMessageId === "msg_ask");
      return rows;
    },
    async revise() { await human("msg_revised", REVISE); },
    async completeRevision() { await answer("answer_v2", "msg_revised", "Revised: totals first and inline confirmation.", "table.html", HTML(2)); },
    async restart() { const n = modelCalls; await service.idle(); service.stop(); artifacts.dispose(); delivery.close(); store.close(); openCore(); attachArtifacts(); await service.reconnect(); assert.equal(modelCalls, n, "Core restart reuses accepted extraction outputs"); },
    async close() { await service.idle(); service.stop(); artifacts.dispose(); delivery.close(); store.close(); server.closeAllConnections(); await new Promise((ok) => server.close(ok)); },
  };
}

// ACCEPTANCE-ONLY composition of the committed modules, not production
// registration. No import from the app entry, real provider, or user's state.
import assert from "node:assert/strict";
import { createServer } from "node:https";
import { execFileSync } from "node:child_process";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { resolve, join, extname } from "node:path";
import { createRequestsEngine } from "../../src/server/requests/engine.mjs";
import { createRequestStore } from "../../src/server/requests/store.mjs";
import { createDeliverables } from "../../src/server/requests/deliverables.mjs";
import { createDeliverableRoutes, isPrivateDeliveryView } from "../../src/server/requests/deliverableRoutes.mjs";
import { buildRequestHandlers } from "../../src/server/requests/routes.mjs";
import { handleRpcRequest } from "../../src/server/rpc.mjs";

export const PROJECT = "fixture-0123456789";
export const CSV_BYTES = "category,total\nAlpha,10\nBeta,30\nAlpha,5\n";
export const FINDING = "Alpha has the most rows: two; Beta has one.";
export const ASK = "Make the private mockup";
export const EXPORT = "Separately give me a CSV and the category finding";
export const REVISE = "Revise only the mockup: put totals first and confirm inline; leave the CSV unchanged";
const HTML = (version) => `<!doctype html><html lang="en"><meta charset="utf-8"><title>Private revision ${version}</title><p>Private revision ${version}</p>${version === 2 ? '<p id="total">Total: 45</p>' : ''}<table><tbody><tr><td>Alpha</td><td>10</td></tr><tr><td>Beta</td><td>30</td></tr><tr><td>Alpha</td><td>5</td></tr></tbody></table><button id="confirm">Confirm selection</button><p id="status" role="status"></p><script>document.getElementById('confirm').onclick=()=>document.getElementById('status').textContent='Selection confirmed in revision ${version}'</script></html>`;

export async function realServer(root) {
  await mkdir(root, { recursive: true });
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(root, "key.pem"), "-out", join(root, "cert.pem"), "-days", "1", "-subj", "/CN=localhost", "-addext", "subjectAltName=IP:127.0.0.1"], { stdio: "ignore" });
  const cert = await readFile(join(root, "cert.pem"));
  const principal = { epoch: "isolated-auth-epoch", principalId: "isolated-desktop" };
  const messages = [], origins = new Map(), pending = new Map(), receiptForSource = new Map();
  const errors = [], calls = [];
  let time = Date.now(), service, store, delivery, routes, base, epoch = 0, modelCalls = 0;
  const now = () => time;
  const oc = {
    listMessagesSince: async (_sid, { after, max }) => {
      const selected = messages.filter((m) => !after || m.info.time.created > after.at || m.info.time.created === after.at && m.info.id > after.id).slice(0, max);
      return { messages: selected, records: selected.map((m) => ({ id: m.info.id, type: m.info.role, createdAt: m.info.time.created, toolCallIds: m.parts.filter((p) => p.type === "tool").map((p) => p.callID) })), hasMore: false, olderNotRead: false };
    },
    getMessage: async (_sid, id) => messages.find((m) => m.info.id === id) ?? null,
  };
  // The model boundary is scripted, NOT HTTP read/answer payloads. The actual
  // engine validates these packets and writes the actual durable projection.
  const generate = async ({ instruction }) => {
    modelCalls++;
    const packet = JSON.parse(instruction.split("PACKET=")[1]);
    if (packet.source.userMessageId) {
      const text = packet.source.text, revise = text === REVISE;
      return JSON.stringify({ v: 1, intents: [{ kind: revise ? "revise" : "new", span: { start: 0, end: text.length, quote: text }, requestId: revise ? packet.candidates.find((r) => r.sourceSpans[0].userMessageId === "msg_ask").request.requestId : null, title: text === EXPORT ? "Table export" : "Table mockup", reason: "Isolated acceptance attribution", resolvesIntakeId: null, notify: null }] });
    }
    const source = packet.source.messageId, text = packet.source.parts[0].text;
    const human = source === "answer_csv" ? "msg_csv" : source === "answer_v2" ? "msg_revised" : "msg_ask";
    const request = packet.requests.find((r) => r.userSources[0].userMessageId === human);
    const receipt = receiptForSource.get(source);
    return JSON.stringify({ v: 1, answers: request ? [{ request: request.request, requestRevision: request.requestRevision, findings: [{ partId: packet.source.parts[0].partId, start: 0, end: text.length, quote: text }], receiptIds: [receipt.id], coverage: "answer" }] : [], unassignedReceiptIds: packet.receipts.filter((r) => r.id !== receipt?.id).map((r) => r.id) });
  };
  function openCore() {
    store = createRequestStore({ path: join(root, "core.sqlite"), now });
    service = createRequestsEngine({ store, oc, origins: { getRecord: (id) => origins.get(id) }, registry: { get: async (slug) => slug === PROJECT ? { slug } : null }, classifySession: async () => "led", resolveWriter: async () => ({ providerID: "acceptance-only", modelID: "scripted" }), generate, now, warn: (...args) => errors.push(args) });
  }
  function attachArtifacts() {
    service.registerAdapters({ artifacts: { viewerCapabilities: () => ({ supported: true, reason: null }), viewerStatus: (input) => routes.viewerStatus(input, principal) } });
  }
  openCore();
  delivery = createDeliverables({ root: join(root, "deliveries"), now });
  routes = createDeliverableRoutes({ store: delivery, authenticate: (req) => req.headers.authorization === "Bearer isolated-fixture-token" ? principal : null, getAuthEpoch: () => principal.epoch, getBaseUrl: () => base, now,
    authorizeReceipt: ({ request, receiptId, requestRevision, historical }) => {
      // The remaining production registration must perform this membership /
      // epoch binding and capture provenance. Test-only adapter, no route writer.
      const receipt = service.receiptForRequest({ request, receiptId, requestRevision, historical });
      const detail = service.detail({ request }).request;
      assert.equal(receipt.id, receiptId);
      return { allowed: true, enabled: detail.enrollment.enabled, currentRevision: detail.requestRevision, selected: detail.currentAnswer?.artifacts.some((a) => a.id === receiptId) ?? false, scopeEpoch: `${detail.enrollment.id}:${epoch}` };
    } });
  attachArtifacts();
  const rootPath = resolve("out/request-client");
  const server = createServer({ key: await readFile(join(root, "key.pem")), cert }, async (req, res) => {
    try {
      const url = new URL(req.url, base ?? "https://127.0.0.1");
      if (isPrivateDeliveryView(req)) { await routes.handle(req, res); return; }
      if (url.pathname.startsWith("/rpc/") || url.pathname.startsWith("/api/requests/")) {
        if (req.headers.authorization !== "Bearer isolated-fixture-token") { res.writeHead(401); res.end(); return; }
        if (url.pathname.startsWith("/rpc/")) {
          const channel = decodeURIComponent(url.pathname.slice(5)); calls.push(channel);
          return handleRpcRequest(buildRequestHandlers(service), channel, req, res);
        }
        if (await routes.handle(req, res)) return;
      }
      const file = resolve(rootPath, "." + url.pathname);
      if (!file.startsWith(rootPath + "/")) throw new Error("Invalid asset path");
      const body = await readFile(file);
      res.writeHead(200, { "Content-Type": ({ ".js": "application/javascript", ".css": "text/css", ".html": "text/html" })[extname(file)] ?? "application/octet-stream" }); res.end(body);
    } catch (e) { errors.push(["acceptance server error", e.message]); if (!res.headersSent) res.writeHead(500); res.end(); }
  });
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  base = `https://127.0.0.1:${server.address().port}`;

  async function human(id, text) {
    time += 100;
    const input = service.reserveSend({ sessionId: "ses_chat", messageID: id, text, origin: "user" });
    await service.beforePrompt({ sessionId: "ses_chat", messageId: input.messageID, text, origin: "user", mayRecord: true });
    origins.set(id, { sessionID: "ses_chat", origin: "user" }); pending.set(id, input);
    await service.afterPrompt({ sessionId: "ses_chat", messageId: id, origin: "user", outcome: "accepted", mayRecord: true });
    await service.idle();
    assert(!service.conversation({ sessionId: "ses_chat" }).requests.some((r) => r.source.span.userMessageId === id), "Accepted-only input is not delivered");
    messages.push({ info: { id, role: "user", time: { created: time } }, parts: [{ type: "text", id: `${id}_text`, text }] }); pending.delete(id);
    await service.observeRaw({ type: "session.inbox.delivered", data: { sessionID: "ses_chat", inboxID: id } }); await service.idle();
  }
  async function answer(sourceId, humanId, text, filename, bytes) {
    time += 100;
    const row = service.conversation({ sessionId: "ses_chat" }).requests.find((r) => r.source.span.userMessageId === humanId);
    const path = join(root, filename); await writeFile(path, bytes);
    // Authoritative fixture call record supplies producer+binding. This does
    // not claim that production send_file invocation verification is registered.
    const receipt = await delivery.capture({ tool: "send_file", input: { path, ttlHours: 24, notify: false }, filePath: path, producer: { sessionId: "ses_chat", messageId: sourceId, callId: `call_${sourceId}`, attemptId: null, executionId: null }, request: row.request, requestRevision: row.requestRevision });
    const ready = await delivery.complete(receipt.id, {}); receiptForSource.set(sourceId, ready);
    await service.registerReceipt({ ...ready, availability: "available", checkedAt: null });
    messages.push({ info: { id: sourceId, role: "assistant", time: { created: time, completed: time + 1 } }, parts: [{ type: "text", id: `${sourceId}_text`, text }, { type: "tool", tool: "send_file", callID: `call_${sourceId}`, state: { status: "completed", input: { path, ttlHours: 24, notify: false } } }] });
    await service.observeRaw({ type: "session.execution.succeeded", data: { sessionID: "ses_chat" } }); await service.idle();
    return ready;
  }
  return { base, cert, calls, errors, service: () => service,
    async seed() {
      // Enrollment is exercised by the renderer before any ask is delivered.
      assert(store.enrollment("ses_chat")?.enabled);
      await human("msg_ask", ASK); await human("msg_csv", EXPORT);
      await answer("answer_v1", "msg_ask", "Open the private interactive table.", "table.html", HTML(1));
      await answer("answer_csv", "msg_csv", FINDING, "rows.csv", CSV_BYTES);
      const rows = service.conversation({ sessionId: "ses_chat" }).requests;
      assert.equal(rows.length, 2); assert(rows.every((r) => r.currentAnswer));
      const mockup = rows.find((r) => r.source.span.userMessageId === "msg_ask");
      store.recordEvidence({ request: mockup.request, requestRevision: 1, sourceKey: "fixture-capture-milestone", kind: "milestone", summary: "Captured private mockup snapshot", payload: { sha256: mockup.currentAnswer.artifacts[0].sha256 }, observedAt: time });
      return rows;
    },
    async revise() { await human("msg_revised", REVISE); },
    async completeRevision() { await answer("answer_v2", "msg_revised", "Revised: totals first and inline confirmation.", "table-v2.html", HTML(2)); },
    async restart() { const n = modelCalls; await service.idle(); service.stop(); store.close(); routes.dispose(); delivery.close(); openCore(); attachArtifacts(); await service.reconnect(); assert.equal(modelCalls, n, "Core restart reuses accepted extraction outputs"); },
    async close() { await service.idle(); service.stop(); routes.dispose(); delivery.close(); store.close(); server.closeAllConnections(); await new Promise((ok) => server.close(ok)); },
  };
}

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequestStore } from "./store.mjs";
import { createRequestsEngine } from "./engine.mjs";
import { createRequestsRoute } from "./routes.mjs";
import { finishEarlyRequest } from "../fixtures/requestHttpFixture.mjs";
import { buildHandlers, handleRpcRequest } from "../rpc.mjs";
import { stubRpcDeps } from "../fixtures/rpcStubDeps.mjs";
import { createAuthEngine } from "../auth.mjs";
import { createDeviceRegistry } from "../devices.mjs";
import { createUpgradeRoutes } from "../upgradeV2.mjs";
import { pushArtifact } from "../outbox.mjs";
import { registerRequestArtifacts } from "./artifactsIntegration.mjs";
import { createDeliverables } from "./deliverables.mjs";
import { normalizeToolInput } from "../../shared/opencodeV2.mjs";

const PROJECT = "pilot-0123456789";
const TOKEN = "ab".repeat(16);
const HTML1 = "<!doctype html><button>First</button>";
const HTML2 = "<!doctype html><button>Second</button>";
// Worked independently with printf | sha256sum, not read from the receipt.
const HASH1 = "1dac4d8e52f8436b46b37cccdeb7dbfaa108ab033b0468cb0abc518128b7e29b";
const respondJson = (res, status, value) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
async function readJsonBody(req) { let text = ""; for await (const chunk of req) text += chunk; return JSON.parse(text); }
async function world(t, { pageOwners } = {}) {
  const root = await mkdtemp(join(tmpdir(), "request-http-"));
  let time = Date.now(), upgrade = false;
  const rows = [], origins = new Map(), pending = new Map(), answerSources = new Map();
  let service;
  const oc = {
    getMessage: async (_sid, id) => rows.find((m) => m.info.id === id) ?? null,
    listMessagesSince: async (_sid, { after, max }) => {
      const messages = rows.filter((m) => !after || m.info.time.created > after.at || m.info.time.created === after.at && m.info.id > after.id).slice(0, max);
      return { messages, records: messages.map((m) => ({ id: m.info.id, type: m.info.role, createdAt: m.info.time.created, toolCallIds: m.parts.filter((p) => p.type === "tool").map((p) => p.callID) })), hasMore: false, olderNotRead: false };
    },
    sendPrompt: async (p) => {
      await service.beforePrompt({ sessionId: p.sessionId, messageId: p.messageID, text: p.text, origin: p.origin, mayRecord: true });
      origins.set(p.messageID, { origin: "user", sessionID: p.sessionId }); pending.set(p.messageID, p);
      await service.afterPrompt({ sessionId: p.sessionId, messageId: p.messageID, origin: p.origin, outcome: "accepted", mayRecord: true });
    },
  };
  const store = createRequestStore({ path: join(root, "requests.sqlite"), now: () => time });
  service = createRequestsEngine({ store, oc, origins: { getRecord: (id) => origins.get(id) }, resolveScope: async () => ({ tracked: true, projectSlug: PROJECT }), classifySession: async () => "led", now: () => time,
    resolveWriter: async () => ({ providerID: "fixture", modelID: "scripted" }),
    generate: async ({ instruction }) => {
      const p = JSON.parse(instruction.split("PACKET=")[1]);
      if (p.source.userMessageId) {
        const revise = p.source.text === "Revise only the mockup";
        return JSON.stringify({ v: 1, intents: [{ kind: revise ? "revise" : "new", span: { start: 0, end: p.source.text.length, quote: p.source.text }, requestId: revise ? p.candidates.find((r) => r.sourceSpans[0].userMessageId === "h1").request.requestId : null, title: p.source.text, reason: "Synthetic expected attribution", resolvesIntakeId: null }] });
      }
      const source = answerSources.get(p.source.messageId) ?? "h1";
      const selected = p.requests.find((r) => r.userSources[0].userMessageId === source);
      const quote = p.source.parts[0].text;
      return JSON.stringify({ v: 1, answers: selected ? [{ request: selected.request, requestRevision: selected.requestRevision, findings: [{ partId: p.source.parts[0].partId, start: 0, end: quote.length, quote }], receiptIds: p.receipts.filter((r) => r.producer.messageId === p.source.messageId).map((r) => r.id), coverage: "answer" }] : [], unassignedReceiptIds: [] });
    },
  });
  const authEngine = createAuthEngine({ auth: { box_id: "cd".repeat(16), box_token: TOKEN }, now: () => time, saveAuth: async () => {}, devices: createDeviceRegistry({ load: () => null, save: async () => {}, now: () => time }) });
  const handlers = buildHandlers(stubRpcDeps({ oc, requests: service }));
  const requestRoute = createRequestsRoute({ service, readJsonBody, respondJson });
  const artifacts = registerRequestArtifacts({ service, oc, authEngine, now: () => time, getBaseUrl: () => "https://box.example",
    getProject: async (slug) => slug === PROJECT ? { slug } : null, pageOwners,
    store: createDeliverables({ root: join(root, "deliveries"), now: () => time }), readJsonBody, respondJson,
    pushFile: (path, sid, opts) => pushArtifact(path, sid, { ...opts, root: join(root, "outbox") }) });
  const upgradeRoutes = createUpgradeRoutes({ isUpgradeMode: () => upgrade });
  const handling = new Map();
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://isolated.invalid");
    res.setHeader("Access-Control-Allow-Origin", "*");
    const early = finishEarlyRequest({ req, res, url, artifacts, authEngine, upgradeRoutes, respondJson });
    handling.set(req.url, early);
    if (await early) return;
    if (url.pathname.startsWith("/rpc/")) {
      const channel = decodeURIComponent(url.pathname.slice(5));
      if (await artifacts.proxyRpc(req, res, channel, handlers)) return;
      return handleRpcRequest(handlers, channel, req, res);
    }
    if (await requestRoute(req, res, url)) return;
    if (await artifacts.tools(req, res, url)) return;
    respondJson(res, 404, { error: "not found" });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const owner = (path, opts = {}) => fetch(base + path, { ...opts, headers: { authorization: `Bearer ${TOKEN}`, ...opts.headers } });
  const rpc = async (channel, input) => { const res = await owner(`/rpc/${channel}`, { method: "POST", body: JSON.stringify({ args: [input] }) }); assert.equal(res.status, 200); return (await res.json()).result; };
  const deliver = async (id, text) => {
    await rpc("opencode:prompt", { sessionId: "lead", text, messageID: id });
    time += 100;
    rows.push({ info: { id, role: "user", time: { created: time } }, parts: [{ type: "text", id: `${id}:text`, text }] }); pending.delete(id);
    await service.observeRaw({ type: "session.inbox.delivered", data: { sessionID: "lead", inboxID: id } });
  };
  const start = (id, tool, input) => {
    time += 100;
    rows.push({ info: { id, sessionID: "lead", role: "assistant", time: { created: time } }, parts: [{ id: `${id}:tool`, type: "tool", tool, callID: `call-${id}`, state: { status: "running", input } }] });
    return { sessionID: "lead", messageID: id, callID: `call-${id}` };
  };
  const finish = async (id, text, source = "h1") => {
    answerSources.set(id, source);
    const m = rows.find((row) => row.info.id === id); time += 100; m.info.time.completed = time; m.parts[0].state.status = "completed";
    m.parts.push({ type: "text", id: `${id}:text`, text });
    await service.observeRaw({ type: "session.execution.succeeded", data: { sessionID: "lead" } });
  };
  t.after(async () => { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); await service.idle(); service.stop(); artifacts.dispose(); store.close(); await rm(root, { recursive: true, force: true }); });
  await service.track("lead");
  // The client can finish reading a response before the server has finished handling it.
  const settled = (path) => handling.get(path);
  return { settled, root, service, store, artifacts, rows, oc, authEngine, base, owner, rpc, deliver, start, finish, advance: (ms) => { time += ms; }, setUpgrade: (v) => { upgrade = v; } };
}

test("registered HTTP file tool capture reaches core answer association and exact authenticated content", async (t) => {
  const w = await world(t);
  const path = join(w.root, "table.html"); await writeFile(path, HTML1);
  await w.deliver("h1", "Make the private mockup");
  const context = w.start("a1", "send_file", { path, ttlHours: 24 });
  const sent = await w.owner("/api/outbox/push", { method: "POST", body: JSON.stringify({ filePath: path, ttlHours: 24, notify: false, ...context }) });
  assert.equal(sent.status, 200);
  await w.finish("a1", "The private mockup is ready");
  const row = (await w.rpc("requests:conversation", { sessionId: "lead" })).requests[0];
  assert.equal(row.currentAnswer.artifacts.length, 1);
  const receipt = row.currentAnswer.artifacts[0];
  assert.equal(receipt.sha256, HASH1);
  const resolved = await w.owner(`/api/requests/${row.request.requestId}/artifacts/${receipt.id}/resolve`, { method: "POST", body: JSON.stringify({ projectSlug: PROJECT, requestRevision: 1 }) });
  assert.equal(resolved.status, 200);
  const result = await resolved.json();
  const bytes = await w.owner(result.contentPath + "&download=1");
  assert.equal(bytes.status, 200); assert.equal(await bytes.text(), HTML1);
});

// The box's own getMessage maps tool input through normalizeToolInput, which adds the V1 `filePath` alias next to `path`.
// The delivery check must accept that alias (and only when it equals `path`).
test("send_file is verified against the tool part as getMessage really returns it (with the filePath alias)", async (t) => {
  const w = await world(t);
  const path = join(w.root, "table.html"); await writeFile(path, HTML1);
  await w.deliver("h1", "Make the private mockup");
  const context = w.start("a1", "send_file", normalizeToolInput("send_file", { path, ttlHours: 24, notify: false }));
  const sent = await w.owner("/api/outbox/push", { method: "POST", body: JSON.stringify({ filePath: path, ttlHours: 24, notify: false, ...context }) });
  assert.equal(sent.status, 200, await sent.text());
  await w.finish("a1", "The private mockup is ready");
  const row = (await w.rpc("requests:conversation", { sessionId: "lead" })).requests[0];
  assert.equal(row.currentAnswer.artifacts.length, 1);
  assert.equal(row.currentAnswer.artifacts[0].sha256, HASH1);
});

test("send_file is still refused when the filePath next to path names a different file", async (t) => {
  const w = await world(t);
  const path = join(w.root, "table.html"); await writeFile(path, HTML1);
  await w.deliver("h1", "Make the private mockup");
  const context = w.start("a1", "send_file", { path, filePath: join(w.root, "other.html"), ttlHours: 24, notify: false });
  const sent = await w.owner("/api/outbox/push", { method: "POST", body: JSON.stringify({ filePath: path, ttlHours: 24, notify: false, ...context }) });
  assert.equal(sent.status, 403);
});

for (const [kind, status, message] of [
  ["missing", 404, "File not found: "],
  ["folder", 400, "Use a regular file, not a folder or special file"],
  ["relative", 400, "Use an absolute path"],
]) {
  test(`delivery explains a ${kind} source path`, async (t) => {
    const w = await world(t);
    await w.deliver("h1", "Share the preview");
    const filePath = kind === "relative" ? "preview.html" : kind === "folder" ? w.root : join(w.root, "gone.html");
    const page = kind === "missing";
    const input = page ? { filePath, subdomain: "preview" } : { path: filePath };
    const context = w.start("a1", page ? "serve_page" : "send_file", input);
    const body = JSON.stringify({ ...(page ? input : { filePath, notify: false }), ...context });
    const response = await w.owner(page ? "/api/serve-page" : "/api/outbox/push", { method: "POST", body });
    assert.equal((await response.json()).error, kind === "missing" ? message + filePath : message);
    assert.equal(response.status, status);
  });
}

async function captured(w, { id = "a1", source = "h1", page = false, ttlHours = 24, text = HTML1 } = {}) {
  const path = join(w.root, "table.html"); await writeFile(path, text);
  const input = page ? { subdomain: "http-receipt", filePath: path, ttlHours } : { path, ttlHours };
  const context = w.start(id, page ? "serve_page" : "send_file", input);
  const endpoint = page ? "/api/serve-page" : "/api/outbox/push";
  const body = page ? { ...input, ...context } : { filePath: path, ttlHours, notify: false, ...context };
  const response = await w.owner(endpoint, { method: "POST", body: JSON.stringify(body) });
  assert.equal(response.status, 200, await response.text());
  await w.finish(id, "The private output is ready", source);
  const row = (await w.rpc("requests:conversation", { sessionId: "lead" })).requests.find((r) => r.source.span.userMessageId === source);
  assert.equal(row.currentAnswer.artifacts.length, 1);
  return { row, receipt: row.currentAnswer.artifacts[0], context, endpoint, body, path };
}
async function resolve(w, output, extra = {}) {
  return w.owner(`/api/requests/${output.row.request.requestId}/artifacts/${output.receipt.id}/resolve`, { method: "POST",
    body: JSON.stringify({ projectSlug: PROJECT, requestRevision: output.row.requestRevision, ...extra }) });
}
const ticketPath = (result) => new URL(result.viewer.url).pathname;

test("the registered page routes hold a machine's call to its own sessions' pages and leave the server's calls alone", async (t) => {
  // as `workers.pageOwners` answers: a set for a machine's call, undefined for the box's own
  const w = await world(t, { pageOwners: (req) => (req.headers["x-test-machine"] ? new Set([req.headers["x-test-machine"]]) : undefined) });
  const file = join(w.root, "page.html");
  await writeFile(file, HTML1);
  const call = async (method, { sessions, body, query = "" } = {}) => {
    const res = await w.owner(`/api/serve-page${query}`, { method, headers: sessions ? { "x-test-machine": sessions } : {}, body: body && JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  const page = { subdomain: "theirs", filePath: file, sessionID: "ses_other" };
  assert.equal((await call("POST", { body: page })).status, 200);

  assert.deepEqual((await call("GET", { sessions: "ses_j1" })).body.pages, []);
  const replaced = await call("POST", { sessions: "ses_j1", body: { ...page, sessionID: "ses_j1" } });
  assert.equal(replaced.status, 400);
  assert.match(replaced.body.error, /belongs to another conversation/);
  assert.equal((await call("DELETE", { sessions: "ses_j1", query: "?subdomain=theirs" })).status, 403);

  assert.deepEqual((await call("GET")).body.pages.map((p) => p.subdomain), ["theirs"]);
  assert.equal((await call("POST", { body: page })).status, 200);
  assert.deepEqual((await call("DELETE", { query: "?subdomain=theirs" })).body, { deleted: true });
});

test("server entry registers the tested composition before CORS/auth gates and forwards authenticated RPC context", async () => {
  const entry = await readFile(new URL("../index.mjs", import.meta.url), "utf8");
  const http = entry.slice(entry.indexOf("const handleRequest = async"), entry.indexOf("const server = createServer(handleRequest)"));
  assert.match(entry, /const requestArtifacts = registerRequestArtifacts\(/);
  assert.match(entry, /requestArtifacts\.sweep\(\).*intervalMs: 5 \* 60_000/);
  assert.match(entry, /process\.once\("exit", \(\) => requestArtifacts\.dispose\(\)\)/);
  assert.match(http, /if \(await requestArtifacts\.beforeAuth\(req, res, url\)\) return;/);
  assert.ok(http.indexOf("requestArtifacts.beforeAuth(req, res, url)") < http.indexOf('if (req.method === "OPTIONS")'));
  assert.ok(http.indexOf("requestArtifacts.beforeAuth(req, res, url)") < http.indexOf("const gate = authEngine.authorize"));
  assert.ok(http.indexOf("upgradeRoutes.handle(req, res, path)") < http.indexOf("requestArtifacts.proxyRpc(req, res, channel, rpcHandlers)"));
  assert.match(http, /if \(await requestsRoute\(req, res, url\)\) return;/);
  assert.match(http, /if \(await requestArtifacts\.tools\(req, res, url\)\) return;/);
  assert.doesNotMatch(http, /await (?:pushArtifact|registerPage|unregisterPage)\(/);
});

test("registered same-name file revisions keep exact bytes and require explicit historical scope", async (t) => {
  const w = await world(t); await w.deliver("h1", "Make the private mockup");
  const first = await captured(w);
  const old = await (await resolve(w, first)).json();
  await w.deliver("h2", "Give the unrelated estimate");
  const sibling = await captured(w, { id: "a2", source: "h2", text: "Unrelated estimate" });
  const foreign = { ...first, row: sibling.row };
  assert.equal((await resolve(w, foreign)).status, 404);
  await w.deliver("h3", "Revise only the mockup");
  const second = await captured(w, { id: "a3", source: "h3", text: HTML2 });
  assert.equal(second.row.request.requestId, first.row.request.requestId);
  assert.equal(second.row.requestRevision, 2);
  assert.notEqual(first.receipt.id, second.receipt.id);
  assert.equal(first.receipt.label, second.receipt.label);
  assert.notEqual(first.receipt.sha256, second.receipt.sha256);
  assert.equal((await resolve(w, first)).status, 409);
  assert.equal((await fetch(w.base + ticketPath(old))).status, 404);
  const history = await (await resolve(w, first, { historical: true })).json();
  const current = await (await resolve(w, second)).json();
  assert.equal(await (await w.owner(history.contentPath)).text(), HTML1);
  assert.equal(await (await w.owner(current.contentPath)).text(), HTML2);
  const list = await w.rpc("requests:history", { request: first.row.request });
  assert.equal(list.items.length, 2);
  assert.deepEqual(list.items.map((a) => a.artifacts[0].producer.messageId), ["a1", "a3"]);
});

test("registered real page publishes immutable versions and stop invalidates every version of its publication", async (t) => {
  const w = await world(t); await w.deliver("h1", "Make the private mockup");
  const first = await captured(w, { page: true });
  const old = await (await resolve(w, first)).json();
  const second = await captured(w, { id: "a3", page: true, text: HTML2 });
  const latest = await (await resolve(w, second)).json();
  assert.equal((await w.owner(old.contentPath)).status, 409);
  const history = await (await resolve(w, first, { historical: true })).json();
  assert.equal(await (await w.owner(history.contentPath)).text(), HTML1);
  assert.equal(await (await w.owner(latest.contentPath)).text(), HTML2);
  const stopped = await w.owner("/api/serve-page?subdomain=http-receipt", { method: "DELETE" });
  assert.deepEqual(await stopped.json(), { deleted: true });
  assert.equal((await w.owner(latest.contentPath)).status, 410);
  assert.equal((await fetch(w.base + ticketPath(latest))).status, 404);
  assert.equal((await w.owner(history.contentPath)).status, 410);
  const detail = await w.rpc("requests:detail", { request: first.row.request });
  assert.equal(detail.request.currentAnswer.artifacts[0].availability, "missing");
  assert.equal(detail.request.currentAnswer.finding, "The private output is ready");
  const republished = await captured(w, { id: "a4", page: true });
  const fresh = await (await resolve(w, republished)).json();
  assert.equal(await (await w.owner(fresh.contentPath)).text(), HTML1);
  assert.equal((await w.owner(history.contentPath)).status, 410);
});

test("registered private tickets bypass only exact GET auth and upgrade gates with device-scoped status", async (t) => {
  const w = await world(t); await w.deliver("h1", "Make the private mockup");
  const output = await captured(w); const result = await (await resolve(w, output)).json();
  const path = ticketPath(result);
  assert.equal((await fetch(w.base + result.contentPath)).status, 401);
  assert.equal((await fetch(w.base + path + "?extra=1")).status, 401);
  assert.equal((await fetch(w.base + path, { method: "POST" })).status, 401);
  const preflight = await fetch(w.base + path, { method: "OPTIONS" });
  assert.equal(preflight.status, 404); assert.equal(preflight.headers.get("access-control-allow-origin"), null);
  const frame = await fetch(w.base + path);
  assert.equal(frame.status, 200); assert.equal(await frame.text(), HTML1);
  await w.settled(path);
  assert.equal(frame.headers.get("access-control-allow-origin"), null);
  assert.equal(frame.headers.get("set-cookie"), null);
  assert.match(frame.headers.get("content-security-policy"), /sandbox allow-scripts/);
  assert.equal((await w.rpc("requests:viewer-status", { request: output.row.request, viewId: result.viewer.viewId })).state, "served");
  const pair = w.authEngine.pair(); const phone = w.authEngine.claim({ pairing_code: pair.pairing_code, name: "phone" });
  const foreignStatus = await w.owner("/rpc/requests:viewer-status", { method: "POST", headers: { authorization: `Bearer ${phone.box_token}` }, body: JSON.stringify({ args: [{ request: output.row.request, viewId: result.viewer.viewId }] }) });
  assert.equal(foreignStatus.status, 404);
  w.setUpgrade(true);
  assert.equal((await fetch(w.base + path)).status, 200);
  assert.equal((await w.owner(result.contentPath)).status, 503);
  assert.equal((await resolve(w, output)).status, 503);
  assert.equal((await w.owner("/rpc/requests:viewer-status", { method: "POST", body: JSON.stringify({ args: [{ request: output.row.request, viewId: result.viewer.viewId }] }) })).status, 503);
  w.setUpgrade(false);
  await w.authEngine.revoke({ token: phone.box_token, device_id: phone.device_id });
  assert.equal((await fetch(w.base + path)).status, 200);
  await w.authEngine.revoke({ token: TOKEN });
  assert.equal((await fetch(w.base + path)).status, 404);
});

// Nothing in the product turns a conversation off any more; a conversation left off by the removed control is
// reproduced at the store, as the old route did, and turned back on by its next ask (service.track).
const legacyOff = (w) => { w.store.enroll({ sessionId: "lead", projectSlug: PROJECT, enabled: false }); return w.artifacts.adapter.onEnrollment(w.store.enrollment("lead")); };

test("registered enrollment disable and same-millisecond re-enable permanently revoke existing tickets", async (t) => {
  const w = await world(t); await w.deliver("h1", "Make the private mockup");
  const output = await captured(w); const result = await (await resolve(w, output)).json();
  await legacyOff(w);
  assert.equal(await (await w.owner(result.contentPath)).text(), HTML1);
  const off = await (await resolve(w, output)).json(); assert.equal(off.viewer, null);
  await w.service.track("lead");
  assert.equal((await fetch(w.base + ticketPath(result))).status, 404);
  assert.equal((await w.rpc("requests:viewer-status", { request: output.row.request, viewId: result.viewer.viewId })).state, "revoked");
  const fresh = await (await resolve(w, output)).json();
  assert.equal((await fetch(w.base + ticketPath(fresh))).status, 200);
  // No delivery resolve/status/read between these transitions; polling the
  // final boolean or wall clock cannot notice this disable.
  await legacyOff(w);
  await w.service.track("lead");
  assert.equal((await fetch(w.base + ticketPath(fresh))).status, 404);
});

test("registered provenance refuses changed or absent calls and completed retries retain the original producer and bytes", async (t) => {
  const w = await world(t); await w.deliver("h1", "Make the private mockup");
  const output = await captured(w);
  const post = (body) => w.owner(output.endpoint, { method: "POST", body: JSON.stringify(body) });
  await writeFile(output.path, HTML2);
  assert.equal((await post(output.body)).status, 200);
  const result = await (await resolve(w, output)).json();
  assert.equal(await (await w.owner(result.contentPath)).text(), HTML1);
  assert.equal((await post({ ...output.body, callID: "forged-call" })).status, 403);
  assert.equal((await post({ ...output.body, ttlHours: 0 })).status, 403);
  const absent = { ...output.body }; delete absent.callID;
  assert.equal((await post(absent)).status, 400);
  const done = w.start("a3", "send_file", { path: output.path, ttlHours: 24 });
  w.rows.at(-1).parts[0].state.status = "completed";
  assert.equal((await post({ ...output.body, ...done })).status, 403);
  const detail = await w.rpc("requests:detail", { request: output.row.request });
  assert.deepEqual(detail.request.currentAnswer.artifacts.map((r) => r.id), [output.receipt.id]);
  assert.deepEqual(detail.request.currentAnswer.artifacts[0].producer, { sessionId: "lead", messageId: "a1", callId: "call-a1", attemptId: null, executionId: null });
});

test("registered snapshot hash, missing and expiry failures retain findings and update core availability", async (t) => {
  const w = await world(t); await w.deliver("h1", "Make the private mockup");
  const output = await captured(w); const result = await (await resolve(w, output)).json();
  const before = await w.rpc("requests:detail", { request: output.row.request });
  const snapshot = w.artifacts.store.snapshotPath(output.receipt.id);
  await writeFile(snapshot, HTML2);
  assert.equal((await w.owner(result.contentPath)).status, 409);
  let detail = await w.rpc("requests:detail", { request: output.row.request });
  assert.equal(detail.request.currentAnswer.artifacts[0].availability, "unreadable");
  assert.equal(detail.request.currentAnswer.finding, before.request.currentAnswer.finding);
  assert.ok(detail.projectionRevision > before.projectionRevision);
  await rm(snapshot);
  assert.equal((await resolve(w, output)).status, 404);
  detail = await w.rpc("requests:detail", { request: output.row.request });
  assert.equal(detail.request.currentAnswer.artifacts[0].availability, "missing");
  const expiring = await captured(w, { id: "a3", ttlHours: 0.01 });
  const expiry = await (await resolve(w, expiring)).json();
  w.advance(40_000);
  assert.equal((await w.owner(expiry.contentPath)).status, 410);
  assert.equal((await fetch(w.base + ticketPath(expiry))).status, 404);
  detail = await w.rpc("requests:detail", { request: output.row.request });
  assert.equal(detail.request.currentAnswer.artifacts[0].availability, "expired");
  assert.equal(detail.request.currentAnswer.finding, "The private output is ready");
});

test("registered split central-edge failure is reported and the real tool retry repairs the same snapshot", async (t) => {
  const w = await world(t); await w.deliver("h1", "Make the private mockup");
  const path = join(w.root, "table.html"); await writeFile(path, HTML1);
  const context = w.start("a1", "send_file", { path, ttlHours: 24 });
  const body = JSON.stringify({ filePath: path, ttlHours: 24, ...context });
  const register = w.service.registerReceipt;
  w.service.registerReceipt = async () => { throw new Error("Synthetic receipt edge is unavailable"); };
  const failure = await w.owner("/api/outbox/push", { method: "POST", body });
  assert.equal(failure.status, 500); assert.match((await failure.json()).error, /receipt edge is unavailable/);
  await writeFile(path, HTML2); w.service.registerReceipt = register;
  const retry = await w.owner("/api/outbox/push", { method: "POST", body }); assert.equal(retry.status, 200);
  await w.finish("a1", "The private output is ready");
  const row = (await w.rpc("requests:conversation", { sessionId: "lead" })).requests[0];
  assert.equal(row.currentAnswer.artifacts.length, 1);
  const result = await (await resolve(w, { row, receipt: row.currentAnswer.artifacts[0] })).json();
  assert.equal(await (await w.owner(result.contentPath)).text(), HTML1);
});

test("registered file tool retains malformed-JSON refusal rather than turning a client error into success", async (t) => {
  const w = await world(t);
  const response = await w.owner("/api/outbox/push", { method: "POST", body: "{" });
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "invalid JSON body" });
});

test("registered bound-child journal receipts retain their own source and cannot resolve through a sibling", async (t) => {
  const w = await world(t); await w.deliver("h1", "Make the private mockup"); await w.deliver("h2", "Give the unrelated estimate");
  const requests = (await w.rpc("requests:conversation", { sessionId: "lead" })).requests;
  const row = requests.find((r) => r.source.span.userMessageId === "h1");
  const sibling = requests.find((r) => r.source.span.userMessageId === "h2");
  const operation = w.store.reserveOperation({ sessionId: "lead", messageId: "dispatch", callId: "dispatch-call", agent: "dev", source: row.source.span, inputEvidenceIds: [] });
  const path = join(w.root, "child.html"); await writeFile(path, HTML1);
  const context = { sessionID: operation.childSessionId, messageID: "child-output", callID: "child-call" };
  w.rows.push({ info: { id: context.messageID, sessionID: context.sessionID, role: "assistant", time: { created: Date.now() } },
    parts: [{ type: "tool", tool: "send_file", callID: context.callID, state: { status: "running", input: { path } } }] });
  const response = await w.owner("/api/outbox/push", { method: "POST", body: JSON.stringify({ filePath: path, ...context }) });
  assert.equal(response.status, 200, await response.text());
  // The trusted collector stores the edge under the attempt before any answer
  // extraction. This is journal-only, so current selection is intentionally off.
  const receipt = w.artifacts.store.forProducer({ sessionId: context.sessionID, messageId: context.messageID, callId: context.callID });
  const selected = { row, receipt };
  assert.equal((await resolve(w, selected)).status, 409);
  const result = await (await resolve(w, selected, { historical: true })).json();
  assert.equal(await (await w.owner(result.contentPath)).text(), HTML1);
  assert.deepEqual(receipt.producer, { sessionId: operation.childSessionId, messageId: context.messageID, callId: context.callID, attemptId: operation.attemptId, executionId: null });
  assert.equal((await resolve(w, { row: sibling, receipt }, { historical: true })).status, 404);
});

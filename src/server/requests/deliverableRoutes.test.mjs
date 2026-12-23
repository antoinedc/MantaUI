import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDeliverables } from "./deliverables.mjs";
import { createDeliverableRoutes, isPrivateDeliveryView, redactDeliveryUrl, PRIVATE_DELIVERY_CSP } from "./deliverableRoutes.mjs";

const request = { projectSlug: "sample", requestId: "req_one" };
const principal = { epoch: "auth-one", principalId: "desktop-one" };
const producer = { sessionId: "ses_one", messageId: "msg_one", callId: "call_one", attemptId: null, executionId: null };
// Worked fixture hash, independently calculated with Python hashlib, not the
// implementation's digest helper.
const HTML_SHA256 = "31fc03cb6cc5cdbb1c94254df5ed8cfcf4f7989c9bd18fbb4126e7219b077635";
async function world(t) {
  const root = await mkdtemp(join(tmpdir(), "delivery-routes-"));
  let time = 1000;
  const facts = { allowed: true, selected: true, currentRevision: 1, enabled: true, scopeEpoch: "enrollment-one" };
  let authEpoch = principal.epoch;
  let base = "https://box.example";
  const store = createDeliverables({ root: join(root, "store"), now: () => time });
  const path = join(root, "table.html");
  const html = "<!doctype html><button id=sort>Sort</button><script>document.getElementById('sort').addEventListener('click',e=>e.target.textContent='Sorted')</script>";
  await writeFile(path, html);
  const r = await store.capture({ tool: "send_file", input: { path, ttlHours: 24 }, filePath: path, producer, request, requestRevision: 1 });
  await store.complete(r.id, {});
  const routes = createDeliverableRoutes({ store, now: () => time, getBaseUrl: () => base,
    authenticate: (req) => req.headers.authorization === "Bearer test-only" ? principal : null,
    getAuthEpoch: () => authEpoch, authorizeReceipt: async () => ({ ...facts }) });
  const handling = new Map();
  const server = createServer(async (req, res) => {
    // The real server sets wildcard CORS before dispatch. Ticket responses
    // must remove inherited grants, not merely omit a new grant of their own.
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Set-Cookie", "synthetic=1");
    const handled = routes.handle(req, res);
    handling.set(req.url, handled);
    if (!await handled) { res.writeHead(404); res.end(); }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { routes.dispose(); server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); store.close(); await rm(root, { recursive: true, force: true }); });
  const url = `http://127.0.0.1:${server.address().port}`;
  const query = { request, receiptId: r.id, requestRevision: 1, historical: false };
  const resolvePath = `/api/requests/req_one/artifacts/${r.id}/resolve`;
  const fetchOwner = (path, opts = {}) => fetch(`${url}${path}`, { ...opts, headers: { authorization: "Bearer test-only", ...opts.headers } });
  // The client can finish reading a response before the server has finished handling it.
  const settled = (path) => handling.get(path);
  return { root, store, r, html, routes, settled, facts, query, resolvePath, url, fetchOwner, advance: (ms) => { time += ms; }, setEpoch: (e) => { authEpoch = e; }, setBase: (v) => { base = v; } };
}
test("authenticated resolve and direct download serve only the exact receipt; a ticket grants only sandboxed HTML", async (t) => {
  const w = await world(t);
  assert.equal((await fetch(w.url + w.resolvePath, { method: "POST", body: "{}" })).status, 401);
  const resolved = await w.fetchOwner(w.resolvePath, { method: "POST", body: JSON.stringify({ projectSlug: "sample", requestRevision: 1 }) });
  assert.equal(resolved.status, 200);
  const result = await resolved.json();
  assert.equal(result.artifact.sha256, HTML_SHA256);
  assert.equal(JSON.stringify(result).includes(w.root), false);
  const content = await w.fetchOwner(result.contentPath + "&download=1");
  assert.equal(content.status, 200);
  assert.equal(content.headers.get("content-disposition"), "attachment; filename=\"table.html\"; filename*=UTF-8''table.html");
  assert.equal(content.headers.get("etag"), `"${HTML_SHA256}"`);
  assert.equal(await content.text(), w.html);
  assert.equal((await fetch(w.url + result.contentPath)).status, 401);
  const ticketPath = new URL(result.viewer.url).pathname;
  assert.match(ticketPath, /\/[A-Za-z0-9_-]{43}$/);
  assert.equal(isPrivateDeliveryView({ method: "GET", url: ticketPath }), true);
  const page = await fetch(w.url + ticketPath);
  assert.equal(page.status, 200);
  assert.equal(page.headers.get("content-security-policy"), PRIVATE_DELIVERY_CSP);
  assert.equal(page.headers.get("access-control-allow-origin"), null);
  assert.equal(page.headers.get("set-cookie"), null);
  assert.equal(page.headers.get("referrer-policy"), "no-referrer");
  assert.equal(page.headers.get("cache-control"), "no-store");
  assert.equal(await page.text(), w.html);
  await w.settled(ticketPath);
  assert.equal((await w.routes.viewerStatus({ request, viewId: result.viewer.viewId }, principal)).state, "served");
  assert.equal(redactDeliveryUrl(result.viewer.url), "https://box.example/api/requests/view/[redacted]");
  for (const suffix of ["?download=1", "/content", "?projectSlug=foreign"]) {
    assert.equal((await fetch(w.url + ticketPath + suffix)).status, 404);
  }
  const invalid = await fetch(w.url + "/api/requests/view/" + "x".repeat(43));
  assert.equal(invalid.status, 404);
  assert.equal((await invalid.text()).includes("req_one"), false);
});
test("wrong request, project, revision, receipt membership and status owner are refused; history is explicit", async (t) => {
  const w = await world(t);
  for (const query of [ { ...w.query, request: { ...request, requestId: "req_other" } }, { ...w.query, request: { ...request, projectSlug: "other" } }, { ...w.query, requestRevision: 2 } ]) {
    await assert.rejects(w.routes.resolve(query, principal), { code: "not_found" });
  }
  w.facts.allowed = false;
  await assert.rejects(w.routes.resolve(w.query, principal), { code: "not_found" });
  w.facts.allowed = true;
  const view = (await w.routes.resolve(w.query, principal)).viewer;
  await assert.rejects(w.routes.viewerStatus({ request: { ...request, requestId: "req_other" }, viewId: view.viewId }, principal), { code: "not_found" });
  await assert.rejects(w.routes.viewerStatus({ request, viewId: view.viewId }, { ...principal, principalId: "other" }), { code: "not_found" });
  w.facts.currentRevision = 2;
  await assert.rejects(w.routes.resolve(w.query, principal), { code: "revision_conflict" });
  assert.equal((await w.routes.resolve({ ...w.query, historical: true }, principal)).artifact.id, w.r.id);
  assert.equal((await fetch(w.url + new URL(view.url).pathname)).status, 404);
});
test("tickets expire, revoke with enrollment/auth/source, disappear on restart; HTTP keeps download only", async (t) => {
  const w = await world(t);
  let view = (await w.routes.resolve(w.query, principal)).viewer;
  w.advance(60_000);
  assert.equal((await fetch(w.url + new URL(view.url).pathname)).status, 404);
  assert.equal((await w.routes.viewerStatus({ request, viewId: view.viewId }, principal)).state, "expired");
  view = (await w.routes.resolve(w.query, principal)).viewer;
  w.facts.enabled = false;
  assert.equal((await fetch(w.url + new URL(view.url).pathname)).status, 404);
  assert.equal((await w.routes.viewerStatus({ request, viewId: view.viewId }, principal)).state, "revoked");
  assert.equal((await w.routes.resolve(w.query, principal)).viewer, null);
  w.facts.enabled = true; w.facts.scopeEpoch = "enrollment-two";
  assert.equal((await fetch(w.url + new URL(view.url).pathname)).status, 404);
  view = (await w.routes.resolve(w.query, principal)).viewer;
  w.setEpoch("auth-two");
  assert.equal((await fetch(w.url + new URL(view.url).pathname)).status, 404);
  w.setEpoch("auth-one");
  w.routes.dispose();
  assert.equal((await fetch(w.url + new URL(view.url).pathname)).status, 404);
  w.setBase("http://box.example");
  const resolved = await w.routes.resolve(w.query, principal);
  assert.equal(resolved.viewer, null);
  assert.equal((await w.fetchOwner(resolved.contentPath)).status, 200);
  w.setBase("");
  assert.equal((await w.routes.resolve(w.query, principal)).viewer, null);
});
test("revision changes during byte validation refuse the download rather than returning stale bytes", async (t) => {
  const w = await world(t);
  const resolved = await w.routes.resolve(w.query, principal);
  const open = w.store.openReceipt;
  w.store.openReceipt = async (...args) => {
    const opened = await open(...args);
    w.facts.currentRevision = 2;
    return opened;
  };
  const response = await w.fetchOwner(resolved.contentPath);
  assert.equal(response.status, 409);
  assert.equal((await response.json()).code, "REVISION_CONFLICT");
});
test("malformed scope input is refused, not coerced into historical access or an internal error", async (t) => {
  const w = await world(t);
  const malformedHistory = await w.fetchOwner(w.resolvePath, { method: "POST", body: JSON.stringify({ projectSlug: "sample", requestRevision: 1, historical: "1" }) });
  assert.equal(malformedHistory.status, 400);
  assert.equal((await malformedHistory.json()).code, "invalid_input");
  const resolved = await w.routes.resolve(w.query, principal);
  const malformedDownload = await w.fetchOwner(resolved.contentPath + "&download=anything");
  assert.equal(malformedDownload.status, 400);
  const malformedId = await w.fetchOwner(resolved.contentPath.replace("req_one", "req_%ZZ"));
  assert.equal(malformedId.status, 400);
  assert.equal((await malformedId.json()).code, "invalid_input");
});

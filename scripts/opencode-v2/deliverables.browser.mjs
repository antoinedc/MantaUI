// Isolated HTTPS/browser gate for the delivery server (not the desktop host).
// Run on a test VM: node --import ./scripts/testSandbox.mjs scripts/opencode-v2/deliverables.browser.mjs
import assert from "node:assert/strict";
import { createServer } from "node:https";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { chromium } from "playwright";
import { createDeliverables } from "../../src/server/requests/deliverables.mjs";
import { createDeliverableRoutes } from "../../src/server/requests/deliverableRoutes.mjs";

const root = await mkdtemp(join(tmpdir(), "delivery-browser-"));
const store = createDeliverables({ root: join(root, "store") });
let server, browser, routes;
try {
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(root, "key.pem"), "-out", join(root, "cert.pem"), "-days", "1", "-subj", "/CN=localhost"], { stdio: "ignore" });
  const request = { projectSlug: "fixture", requestId: "req_fixture" };
  const principal = { epoch: "test-epoch" };
  const path = join(root, "table.html");
  const html = `<!doctype html><html lang="en"><meta charset="utf-8"><title>Table</title>
    <button id="sort" type="button">Sort ascending</button><button id="confirm" type="button">Confirm</button>
    <p id="status" role="status">Not confirmed</p><ol id="rows"><li>9</li><li>2</li><li>5</li></ol>
    <script>
      document.getElementById('sort').addEventListener('click', () => {
        const rows = document.getElementById('rows');
        [...rows.children].sort((a,b) => Number(a.textContent)-Number(b.textContent)).forEach(row => rows.append(row));
      });
      document.getElementById('confirm').addEventListener('click', () => document.getElementById('status').textContent='Confirmed');
      try { parent.localStorage.setItem('leak', 'yes'); } catch { document.body.dataset.parentBlocked='yes'; }
      try { localStorage.setItem('leak', 'yes'); } catch { document.body.dataset.storageBlocked='yes'; }
      fetch('/network-probe').catch(() => document.body.dataset.fetchBlocked='yes');
      const image = new Image(); image.src='/image-probe'; document.body.append(image);
      if (!window.open('/popup-probe')) document.body.dataset.popupBlocked='yes';
    </script></html>`;
  await writeFile(path, html);
  const receipt = await store.capture({ tool: "send_file", input: { path, ttlHours: 24 }, filePath: path, request, requestRevision: 1,
    producer: { sessionId: "ses_fixture", messageId: "msg_fixture", callId: "call_fixture", attemptId: null, executionId: null } });
  await store.complete(receipt.id, {});
  let base;
  routes = createDeliverableRoutes({ store, authenticate: (req) => req.headers.authorization === "Bearer browser-test" ? principal : null,
    getAuthEpoch: () => principal.epoch, getBaseUrl: () => base,
    authorizeReceipt: () => ({ allowed: true, selected: true, currentRevision: 1, enabled: true, scopeEpoch: "enrolled" }) });
  let host = "";
  const forbiddenRequests = [];
  server = createServer({ key: await readFile(join(root, "key.pem")), cert: await readFile(join(root, "cert.pem")) }, async (req, res) => {
    if (req.url === "/host") { res.writeHead(200, { "Content-Type": "text/html" }); res.end(host); return; }
    if (await routes.handle(req, res)) return;
    if (!req.url.startsWith("/favicon")) forbiddenRequests.push(req.url);
    res.writeHead(404); res.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `https://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ args: ["--no-sandbox"] });
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  const resolvedResponse = await context.request.post(`${base}/api/requests/req_fixture/artifacts/${receipt.id}/resolve`, {
    headers: { authorization: "Bearer browser-test" }, data: { projectSlug: "fixture", requestRevision: 1 },
  });
  assert.equal(resolvedResponse.status(), 200);
  const resolved = await resolvedResponse.json();
  const renderer = await readFile("src/renderer/index.html", "utf8");
  const csp = renderer.match(/http-equiv="Content-Security-Policy"\s+content="([^"]+)"/s)?.[1];
  assert.ok(csp, "use the actual renderer policy, not a widened test policy");
  host = `<!doctype html><html lang=en><head><meta http-equiv="Content-Security-Policy" content="${csp}"><title>Isolated preview test</title></head><body><iframe title="Private table preview" sandbox="allow-scripts" src="${resolved.viewer.url}"></iframe></body></html>`;
  const page = await context.newPage();
  await page.goto(`${base}/host`);
  const frame = page.frameLocator("iframe");
  await frame.getByRole("button", { name: "Sort ascending" }).click();
  assert.deepEqual(await frame.locator("li").allTextContents(), ["2", "5", "9"]);
  await frame.getByRole("button", { name: "Confirm", exact: true }).click();
  assert.equal(await frame.getByRole("status").textContent(), "Confirmed");
  for (const attr of ["data-parent-blocked", "data-storage-blocked", "data-fetch-blocked", "data-popup-blocked"]) assert.equal(await frame.locator("body").getAttribute(attr), "yes", attr);
  assert.equal(await page.evaluate(() => localStorage.getItem("leak")), null);
  assert.deepEqual(forbiddenRequests, []);
  assert.equal(context.pages().length, 1);
  const download = await context.request.get(base + resolved.contentPath + "&download=1", { headers: { authorization: "Bearer browser-test" } });
  assert.equal(download.status(), 200);
  assert.deepEqual(await download.body(), Buffer.from(html));
  assert.match(download.headers()["content-disposition"], /^attachment;/);
  const status = await routes.viewerStatus({ request, viewId: resolved.viewer.viewId }, principal);
  assert.equal(status.state, "served");
  console.log("PASS: HTTPS ticket + production frame-src, direct sorting/confirmation, exact byte download, opaque origin, blocked fetch/image/popup");
  console.log("Not covered here: desktop navigation interception, destination/Reveal, real auth/upgrade/log wiring or installed-candidate G7.");
} finally {
  await browser?.close();
  if (server) { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); }
  routes?.dispose(); store.close();
  await rm(root, { recursive: true, force: true });
}

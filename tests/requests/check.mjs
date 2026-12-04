// Real React client, production-style CSP and authenticated recorded wire reads.
// Test data and byte transports exist only here, never in the app/demo bootstrap.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile, mkdir } from "node:fs/promises";
import { resolve, extname } from "node:path";
import { createHash } from "node:crypto";
import { _electron } from "playwright";
import { expect } from "@playwright/test";
import { cap, report, mockup, csv } from "../../out/request-fixtures.mjs";
import { downloadRequestFile } from "../../out/request-download.mjs";
await mkdir("out/request-shots", { recursive: true });
const policyOf = text => text.match(/http-equiv="Content-Security-Policy" content="([^"]+)"/)[1];
assert.equal(policyOf(await readFile("tests/requests/index.html", "utf8")), policyOf(await readFile("src/renderer/index.html", "utf8")));
const root = resolve("out/request-client");
const server = createServer(async (req, res) => {
  try {
    const path = resolve(root, "." + new URL(req.url, "http://test").pathname);
    assert(path.startsWith(root + "/"));
    const body = await readFile(path); res.setHeader("content-type", ({ ".js": "application/javascript", ".css": "text/css", ".html": "text/html" })[extname(path)] ?? "application/octet-stream"); res.end(body);
  } catch { res.statusCode = 404; res.end("not found"); }
});
await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
let application = null;
async function desktopEscape() {
  // CDP Page.keyboard bypasses Electron's before-input-event for an opaque
  // child frame. Send through the desktop input path this bridge handles.
  await application.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0];
    win.focus(); win.webContents.focus();
    win.webContents.sendInputEvent({ type: "keyDown", keyCode: "Escape" });
    win.webContents.sendInputEvent({ type: "keyUp", keyCode: "Escape" });
  });
}
const csvBytes = "category,total\nAlpha,10\nBeta,30\nAlpha,5\n";
const sha = createHash("sha256").update(csvBytes).digest("hex");
const html = `<!doctype html><html lang="en"><title>Private fixture</title><body><p>Total: 45</p><table><tbody><tr><td>Alpha</td><td>10</td></tr><tr><td>Beta</td><td>30</td></tr><tr><td>Alpha</td><td>5</td></tr></tbody></table><button id="asc">Ascending</button><button id="desc">Descending</button><button id="confirm">Confirm selection</button><p id="status"></p><script>const rows=[['Alpha',10],['Beta',30],['Alpha',5]]; const draw=(s)=>document.querySelector('tbody').innerHTML=[...rows].sort((a,b)=>s*(a[1]-b[1])).map(r=>'<tr><td>'+r[0]+'</td><td>'+r[1]+'</td></tr>').join('');document.querySelector('#asc').onclick=()=>draw(1);document.querySelector('#desc').onclick=()=>draw(-1);document.querySelector('#confirm').onclick=()=>document.querySelector('#status').textContent='Selection confirmed';</script></body></html>`;
const csp = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; media-src data:; font-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none'";
try {
  for (const width of [390, 1280]) {
    application = await _electron.launch({ args: ["--no-sandbox", "tests/requests/electron-host.cjs"], env: { ...process.env, REQUEST_TEST_URL: `http://127.0.0.1:${server.address().port}/tests/requests/index.html` } });
    const p = await application.firstWindow();
    await application.evaluate(({ BrowserWindow }, width) => BrowserWindow.getAllWindows()[0].setSize(width, 900), width);
    const errors = []; p.on("pageerror", (e) => errors.push(e.message));
    let rows = [structuredClone(mockup), structuredClone(csv)], revision = 1, off = false, fail = false;
    rows[1].currentAnswer.artifacts[0].sha256 = sha; rows[1].currentAnswer.artifacts[0].size = Buffer.byteLength(csvBytes);
    let revealed = null, saved = null;
    await p.exposeFunction("testDownload", async (input) => {
      saved = await downloadRequestFile({ serverUrl: "https://box.example", boxToken: "isolated-fixture-token", defaultDir: resolve("out/downloads") }, input, async () => new Response(csvBytes)); return saved;
    });
    await p.exposeFunction("testReveal", (path) => { revealed = path; });
    await p.route("https://box.example/**", async (route) => {
      const req = route.request(), u = new URL(req.url());
      if (u.pathname.startsWith("/api/requests/view/")) {
        assert(!u.search); assert(!req.headers().authorization);
        return route.fulfill({ contentType: "text/html", headers: { "content-security-policy": csp, "referrer-policy": "no-referrer", "cache-control": "no-store" }, body: html });
      }
      assert.equal(req.headers().authorization, "Bearer isolated-fixture-token");
      const body = req.postDataJSON(); let value;
      if (u.pathname.includes("/resolve")) {
        const artifact = rows.flatMap(r => r.currentAnswer?.artifacts ?? []).find(a => u.pathname.includes(a.id)) ?? mockup.currentAnswer.artifacts[0];
        const requestId = u.pathname.split("/")[3];
        value = { v: 1, ok: true, artifact, contentPath: `/api/requests/${requestId}/artifacts/${artifact.id}/content?projectSlug=fixture&requestRevision=${body.requestRevision}${body.historical ? "&historical=1" : ""}`, checkedAt: 123, viewer: artifact.kind === "page" ? { viewId: "view_fixture", url: "https://box.example/api/requests/view/" + "a".repeat(43), expiresAt: Date.now() + 60000 } : null };
        return route.fulfill({ json: value });
      }
      const channel = decodeURIComponent(u.pathname.slice(5)), input = body.args[0];
      if (channel === "requests:capabilities") value = cap;
      else if (channel === "requests:enroll") { off = !input.enabled; revision++; value = { v: 1, ok: true, enrollment: { id: "enr1", sessionIds: ["ses_chat"], projectSlug: "fixture", enabled: !off, sinceMessageId: null, sinceAt: 1 } }; }
      else if (channel === "requests:viewer-status") value = { v: 1, state: off ? "revoked" : "served", error: null };
      else if (channel === "requests:detail") value = { v: 1, projectionRevision: revision, asOf: 10, tracking: { state: off ? "off" : "current", message: null }, request: { ...rows.find(r => r.request.requestId === input.request.requestId), objective: "Make a self-contained table", enrollment: { id: "enr1", enabled: !off, projectSlug: "fixture" } } };
      else if (channel === "requests:history") value = { v: 1, projectionRevision: revision, asOf: 10, items: [mockup.currentAnswer], nextCursor: null };
      else if (channel === "requests:evidence") value = { v: 1, projectionRevision: revision, asOf: 10, items: [{ type: "evidence", sequence: 1, item: { id: "ev1", requestRevision: 1, kind: "review", summary: "C1 needs changes", availability: "available", payload: { verdict: "changes-required", reviewedTreeShaBefore: "tree-C1", reviewedTreeShaAfter: "tree-C1" } } }], nextCursor: null };
      else { if (fail) return route.fulfill({ status: 503, json: { v: 1, ok: false, code: "unavailable", error: "Unavailable" } }); value = { ...report(rows, revision), tracking: { state: off ? "off" : "current", message: null } }; }
      return route.fulfill({ json: { result: value } });
    });
    await p.goto(`http://127.0.0.1:${server.address().port}/tests/requests/index.html`);
    await p.getByText("Alpha has the most rows. Alpha appears twice; Beta appears once.", { exact: true }).waitFor();
    await p.getByRole("button", { name: "Download rows.csv", exact: true }).click();
    await p.getByRole("button", { name: "Reveal", exact: true }).waitFor();
    assert.equal(await readFile(saved, "utf8"), csvBytes);
    await p.getByRole("button", { name: "Reveal", exact: true }).click(); assert.equal(revealed, saved);
    const opener = p.getByRole("button", { name: "Open mockup", exact: true }); await opener.focus(); await p.keyboard.press("Enter");
    await p.frameLocator("iframe").getByRole("button", { name: "Confirm selection" }).click();
    await p.frameLocator("iframe").getByText("Selection confirmed", { exact: true }).waitFor();
    assert.equal(await p.locator("iframe").getAttribute("sandbox"), "allow-scripts");
    assert.equal(await p.locator("iframe").getAttribute("referrerpolicy"), "no-referrer");
    const frame = p.frames().find(f => f.url().startsWith("https://box.example/api/requests/view/"));
    const isolation = await frame.evaluate(async () => {
      let parentBlocked = false, fetchBlocked = false;
      try { void parent.localStorage.length; } catch { parentBlocked = true; }
      try { await fetch("https://remote.example/private"); } catch { fetchBlocked = true; }
      const imageBlocked = await new Promise(resolve => { const i = new Image(); i.onload = () => resolve(false); i.onerror = () => resolve(true); i.src = "https://remote.example/image"; });
      return { parentBlocked, fetchBlocked, imageBlocked, preload: typeof window.__mantaPreload, popup: window.open("https://remote.example") === null };
    });
    assert.deepEqual(isolation, { parentBlocked: true, fetchBlocked: true, imageBlocked: true, preload: "undefined", popup: true });
    const deniedBefore = await application.evaluate(() => global.requestDeniedNavigations);
    await frame.evaluate(() => { location.href = "https://remote.example/navigation?private=1"; });
    await expect.poll(() => application.evaluate(() => global.requestDeniedNavigations)).toBeGreaterThan(deniedBefore);
    assert(frame.url().startsWith("https://box.example/api/requests/view/"));
    await desktopEscape();
    await p.getByRole("dialog").waitFor({ state: "detached" });
    assert.equal(await application.evaluate(() => global.requestEscapeKeys), 1);
    assert(await opener.evaluate(el => el === document.activeElement));
    await p.screenshot({ path: `out/request-shots/${width}-fleet.png`, fullPage: true });
    rows[0] = { ...rows[0], recordRevision: 2, requestRevision: 2 }; revision++;
    await p.evaluate(() => window.requestTest.reconnect());
    await p.getByText("Your revised answer is pending", { exact: true }).waitFor(); assert.equal(await p.getByRole("button", { name: "Open mockup", exact: true }).count(), 0);
    await p.getByRole("button", { name: "Details", exact: true }).first().click();
    await p.getByText("Answer history", { exact: true }).press("Enter");
    await p.getByRole("button", { name: /Open mockup · revision 1/ }).click();
    await p.getByRole("dialog").getByText(/Outdated/).waitFor(); await p.getByRole("dialog").getByRole("button", { name: "Close", exact: true }).click();
    await p.getByText("Work and evidence", { exact: true }).press("Enter"); await p.getByText("C1 needs changes", { exact: true }).waitFor();
    await p.getByRole("button", { name: "Close Details" }).click();
    // A matching revised answer restores the default action; the export/finding
    // are independent and unchanged. Exercise that actual private frame too.
    rows[0] = { ...rows[0], recordRevision: 3, currentAnswer: { ...rows[0].currentAnswer, id: "ans_mockup_v2", requestRevision: 2, finding: "Totals first; confirm inline", artifacts: [{ ...rows[0].currentAnswer.artifacts[0], id: "rcp_html_v2" }] } }; revision++;
    await p.evaluate(() => window.requestTest.reconnect());
    await p.getByText("Totals first; confirm inline", { exact: true }).waitFor();
    await p.getByRole("button", { name: "Open mockup", exact: true }).click();
    await p.getByRole("dialog").getByRole("heading", { name: /Revision 2/ }).waitFor();
    await p.frameLocator("iframe").getByText("Total: 45", { exact: true }).waitFor();
    await p.frameLocator("iframe").getByRole("button", { name: "Confirm selection", exact: true }).click();
    await p.frameLocator("iframe").getByText("Selection confirmed", { exact: true }).waitFor();
    await desktopEscape(); await p.getByRole("dialog").waitFor({ state: "detached" });
    await p.getByText("Alpha has the most rows. Alpha appears twice; Beta appears once.", { exact: true }).waitFor();
    await p.getByRole("button", { name: "Chat surface" }).click();
    await p.getByText("Original unrelated conversation stays visible", { exact: true }).waitFor();
    assert.equal(await p.locator("article").count(), 2);
    await p.getByRole("button", { name: "Track requests", exact: true }).click(); await p.getByRole("button", { name: "Stop tracking", exact: true }).click();
    await p.getByRole("dialog").getByText("Tracking off. Retained answers and evidence are still available.", { exact: true }).waitFor(); await p.getByRole("dialog").getByRole("button", { name: "Close", exact: true }).click();
    assert.equal(await p.locator("article").count(), 2);
    fail = true; await p.evaluate(() => window.requestTest.reconnect());
    await p.getByText("Couldn't refresh — showing the last report", { exact: true }).waitFor(); assert.equal(await p.locator("article").count(), 2);
    fail = false;
    if (width === 390) await p.getByRole("button", { name: "Theme", exact: true }).click();
    assert(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await p.screenshot({ path: `out/request-shots/${width}-chat.png`, fullPage: true });
    assert.deepEqual(errors, []); await application.close(); application = null;
    console.log(`PASS ${width}: real React Fleet/chat, private iframe controls, keyboard close/focus, exact CSV save/Reveal, revision history/evidence, reconnect, off retention, no overflow`);
  }
} finally { await application?.close(); await new Promise(ok => server.close(ok)); }

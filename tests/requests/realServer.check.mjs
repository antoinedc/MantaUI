// No page.route, canned request reads or synthetic artifact responses. The
// real committed core, RPC error wrapper, SQLite and artifact routes serve HTTPS.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron, expect } from "@playwright/test";
import { realServer, CSV_BYTES, FINDING, PROJECT, TOKEN } from "./realServer.mjs";

const root = await mkdtemp(join(tmpdir(), "request-combined-"));
let application, fixture, page;
await mkdir("out/real-server", { recursive: true });
async function escape() {
  await application.evaluate(({ BrowserWindow }) => { const w = BrowserWindow.getAllWindows()[0]; w.focus(); w.webContents.focus(); w.webContents.sendInputEvent({ type: "keyDown", keyCode: "Escape" }); w.webContents.sendInputEvent({ type: "keyUp", keyCode: "Escape" }); });
}
try {
  fixture = await realServer(root);
  await writeFile(join(root, "trusted-ca.pem"), fixture.cert);
  application = await _electron.launch({ args: ["--no-sandbox", "--ignore-certificate-errors", "tests/requests/electron-host.cjs"], env: { ...process.env, REQUEST_TEST_BOX: fixture.base, REQUEST_NATIVE_PRELOAD: "1", REQUEST_TEST_TOKEN: TOKEN, REQUEST_TEST_DOWNLOADS: join(root, "Downloads"), NODE_EXTRA_CA_CERTS: join(root, "trusted-ca.pem") } });
  const p = await application.firstWindow();
  const errors = []; p.on("pageerror", (e) => errors.push(e.message));
  page = p;
  await p.goto(fixture.base + "/tests/requests/index.html?real=1");
  const initial = await fixture.seed();
  const mockup = initial.find((r) => r.source.span.userMessageId === "msg_ask"), csv = initial.find((r) => r.source.span.userMessageId === "msg_csv");
  const resolveArtifact = async (row, historical = false) => {
    const receipt = row.currentAnswer.artifacts[0];
    return fixture.owner(`/api/requests/${row.request.requestId}/artifacts/${receipt.id}/resolve`, { method: "POST", body: { projectSlug: PROJECT, requestRevision: row.requestRevision, ...(historical ? { historical: true } : {}) } });
  };
  const outcome = p.locator('[data-testid="fleet-outcome"]');
  const decisions = p.locator('[data-testid="fleet-decisions"]');
  const reconnect = () => p.evaluate(() => window.requestTest.reconnect());
  const firstResolve = await resolveArtifact(mockup); assert.equal(firstResolve.status, 200);
  const first = await firstResolve.json();
  assert.equal((await fixture.owner(first.contentPath, { token: null })).status, 401);
  const wrongRequest = await fixture.owner(`/api/requests/${csv.request.requestId}/artifacts/${mockup.currentAnswer.artifacts[0].id}/resolve`, { method: "POST", body: { projectSlug: PROJECT, requestRevision: 1 } });
  assert.equal(wrongRequest.status, 404);
  await reconnect();
  // Fleet: the decision first, the project once, ONE sentence for it (the newest answer: the mockup's) with its private page.
  await decisions.getByText("1 decision is waiting for you").waitFor();
  await outcome.filter({ hasText: "Open the private interactive table." }).waitFor();
  assert.equal(await outcome.count(), 1);
  assert.equal(await p.locator('[data-testid="fleet-project"]').count(), 1);
  assert.equal(await p.locator("article, blockquote, .request-card").count(), 0);
  assert.equal(await p.getByRole("button", { name: /^Download/ }).count(), 0, "the second request is not drawn");
  await p.getByRole("button", { name: "Open mockup", exact: true }).click();
  await p.frameLocator("iframe").getByRole("button", { name: "Confirm selection" }).click();
  await p.frameLocator("iframe").getByText("Selection confirmed in revision 1", { exact: true }).waitFor();
  const privateFrame = p.frames().find((frame) => frame.url().startsWith(fixture.base + "/api/requests/view/"));
  assert.equal(await privateFrame.evaluate(() => typeof window.__mantaPreload), "undefined");
  const deniedBefore = await application.evaluate(() => global.requestDeniedNavigations);
  await privateFrame.evaluate(() => { location.href = "https://untrusted.invalid/private-data"; });
  await expect.poll(() => application.evaluate(() => global.requestDeniedNavigations)).toBeGreaterThan(deniedBefore);
  assert(privateFrame.url().startsWith(fixture.base + "/api/requests/view/"));
  await escape(); await p.getByRole("dialog").waitFor({ state: "detached" });
  // The mockup's ask is revised: its old answer is not drawn for the new revision, the sentence becomes the CSV's, and the old private page is gone.
  await fixture.revise(); await reconnect();
  await outcome.filter({ hasText: FINDING }).waitFor();
  assert.equal(await p.getByRole("button", { name: "Open mockup", exact: true }).count(), 0);
  assert.equal((await resolveArtifact(mockup)).status, 409);
  assert.equal((await fixture.owner(new URL(first.viewer.url).pathname, { token: null })).status, 404);
  await p.getByRole("button", { name: "Download rows.csv", exact: true }).click();
  await p.getByRole("button", { name: "Reveal", exact: true }).waitFor();
  let saved = await application.evaluate(() => global.requestSavedPath);
  assert.equal(await readFile(saved, "utf8"), CSV_BYTES);
  assert.equal(csv.currentAnswer.artifacts[0].size, Buffer.byteLength(CSV_BYTES));
  await p.getByRole("button", { name: "Reveal", exact: true }).click(); assert.equal(await application.evaluate(() => global.requestRevealedPath), saved);
  const firstSaved = saved;
  await p.getByRole("button", { name: "Download rows.csv", exact: true }).click();
  await expect.poll(() => application.evaluate(() => global.requestSavedPath)).not.toBe(firstSaved);
  saved = await application.evaluate(() => global.requestSavedPath);
  assert.equal(saved, join(root, "Downloads", "rows (1).csv"));
  assert.equal(await readFile(saved, "utf8"), CSV_BYTES);
  // The revised answer arrives and is the newest again.
  await fixture.completeRevision(); await reconnect();
  await outcome.filter({ hasText: "Revised: totals first and inline confirmation." }).waitFor();
  await p.getByRole("button", { name: "Open mockup", exact: true }).click();
  await p.frameLocator("iframe").getByText("Total: 45", { exact: true }).waitFor();
  await p.frameLocator("iframe").getByRole("button", { name: "Confirm selection" }).click();
  await p.frameLocator("iframe").getByText("Selection confirmed in revision 2", { exact: true }).waitFor();
  await escape(); await p.getByRole("dialog").waitFor({ state: "detached" });
  const before = fixture.service().conversation({ sessionId: "ses_chat" });
  assert.equal(before.tracking.state, "current");
  await fixture.restart(); await reconnect();
  await outcome.filter({ hasText: "Revised: totals first and inline confirmation." }).waitFor();
  assert.deepEqual(fixture.service().conversation({ sessionId: "ses_chat" }).requests, before.requests);
  assert.equal(fixture.service().detail({ request: csv.request }).request.currentAnswer.artifacts[0].sha256, csv.currentAnswer.artifacts[0].sha256);
  for (const width of [390, 1280]) {
    await application.evaluate(({ BrowserWindow }, width) => BrowserWindow.getAllWindows()[0].setSize(width, 900), width);
    assert(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await p.screenshot({ path: `out/real-server/${width}-fleet.png`, animations: "disabled" });
  }
  // Chat: the box tracks this conversation (two requests above) but chat draws nothing for them; the linked job's cards and the reply stay.
  await p.getByRole("button", { name: "Chat surface" }).click();
  await p.getByText("Original unrelated conversation stays visible", { exact: true }).waitFor();
  await p.locator('[data-testid="background-card"] [data-testid="background-open-session"]').waitFor();
  await p.locator('[data-testid="background-result-card"]').getByText("BACKGROUND_RESULT_MARK").waitFor();
  assert.equal(await p.locator("article, blockquote, .request-card, .request-chat-status").count(), 0);
  assert.equal(await p.getByRole("button", { name: "Track requests", exact: true }).count(), 0);
  assert.doesNotMatch(await p.locator("body").innerText(), /Revision \d|Retained requests|Tracking is partial|Retry tracking|Waiting for an answer/);
  assert(!fixture.calls.includes("requests:conversation"), "chat reads no request");
  await p.screenshot({ path: "out/real-server/chat.png", animations: "disabled" });
  await p.getByRole("button", { name: "Fleet surface" }).click();
  await outcome.filter({ hasText: "Revised: totals first and inline confirmation." }).waitFor();
  const current = fixture.service().detail({ request: mockup.request }).request;
  const currentResolve = await resolveArtifact(current); assert.equal(currentResolve.status, 200);
  const currentView = await currentResolve.json();
  assert.equal(currentView.artifact.label, first.artifact.label, "same filename is not revision identity");
  assert.notEqual(currentView.artifact.sha256, first.artifact.sha256);
  // A conversation left off by the removed control keeps its retained answers readable; its viewer tickets are revoked.
  await fixture.legacyOff();
  await reconnect();
  await outcome.filter({ hasText: "Revised: totals first and inline confirmation." }).waitFor();
  assert.equal(await p.getByText("Tracking off", { exact: false }).count(), 0, "no tracking banner on the page");
  assert.equal((await fixture.owner(new URL(currentView.viewer.url).pathname, { token: null })).status, 404);
  assert.equal((await fixture.owner(currentView.contentPath)).status, 200, "off retains exact byte reads");
  await fixture.service().track("ses_chat");
  assert.equal((await fixture.owner(new URL(currentView.viewer.url).pathname, { token: null })).status, 404, "off/on cannot revive a ticket");
  const fresh = await (await resolveArtifact(current)).json();
  fixture.setUpgrade(true);
  assert.equal((await fixture.owner(new URL(fresh.viewer.url).pathname, { token: null })).status, 200, "only private ticket GET bypasses upgrade");
  fixture.setUpgrade(false);
  assert.equal((await fixture.authEngine.revoke({ token: TOKEN })).ok, true);
  assert.equal((await fixture.owner(new URL(fresh.viewer.url).pathname, { token: null })).status, 404);
  assert.equal((await fixture.owner(fresh.contentPath)).status, 401);
  // With the token revoked the request read fails after earlier good ones: the earlier sentence is not shown (and no banner), the decision stays.
  await reconnect();
  await outcome.waitFor({ state: "detached" });
  await decisions.getByText("1 decision is waiting for you").waitFor();
  assert.equal(await p.getByRole("button", { name: "Open mockup", exact: true }).count(), 0, "revoked auth cannot open a viewer");
  assert.equal(await p.locator("iframe").count(), 0);
  assert(!fixture.calls.includes("requests:enroll") && fixture.calls.includes("requests:list") && fixture.calls.includes("requests:viewer-status") && !fixture.calls.includes("requests:conversation") && !fixture.calls.includes("requests:evidence"));
  assert.deepEqual(errors, []); assert.deepEqual(fixture.errors, []);
  console.log("PASS registered HTTPS UAT A + production preload/IPC: tool capture, one Fleet sentence per project with auth-scoped viewer/download, exact CSV, same-name revision isolation, native keyboard, durable restart/reconnect, enrollment/auth revocation (no outcome after a failed read), upgrade ticket boundary, chat without request UI, narrow/wide");
  console.log("Boundary: synthetic OpenCode timeline/model and project identity; no live provider, signed installation, external proxy or native Finder/Explorer presentation.");
} catch (e) {
  if (page) console.error("PAGE TEXT AT FAILURE:\n" + await page.locator("body").innerText().catch(() => "(unreadable)"));
  throw e;
} finally {
  await application?.close(); await fixture?.close(); await rm(root, { recursive: true, force: true });
}

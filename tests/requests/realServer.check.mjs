// No page.route, canned request reads or synthetic artifact responses. The
// real committed core, RPC error wrapper, SQLite and artifact routes serve HTTPS.
import assert from "node:assert/strict";
import { get } from "node:https";
import { Readable } from "node:stream";
import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron, expect } from "@playwright/test";
import { realServer, CSV_BYTES, FINDING, PROJECT } from "./realServer.mjs";
import { downloadRequestFile } from "../../out/request-download.mjs";

const root = await mkdtemp(join(tmpdir(), "request-combined-"));
let application, fixture;
await mkdir("out/real-server", { recursive: true });
async function escape() {
  await application.evaluate(({ BrowserWindow }) => { const w = BrowserWindow.getAllWindows()[0]; w.focus(); w.webContents.focus(); w.webContents.sendInputEvent({ type: "keyDown", keyCode: "Escape" }); w.webContents.sendInputEvent({ type: "keyUp", keyCode: "Escape" }); });
}
try {
  fixture = await realServer(root);
  const fetchBytes = (url, opts = {}) => new Promise((ok, reject) => {
    const req = get(url, { ca: fixture.cert, headers: opts.headers, signal: opts.signal }, (res) => ok(new Response(Readable.toWeb(res), { status: res.statusCode, headers: res.headers })));
    req.on("error", reject);
  });
  application = await _electron.launch({ args: ["--no-sandbox", "--ignore-certificate-errors", "tests/requests/electron-host.cjs"], env: { ...process.env, REQUEST_TEST_BOX: fixture.base } });
  const p = await application.firstWindow();
  const errors = []; p.on("pageerror", (e) => errors.push(e.message));
  let saved = null, revealed = null;
  await p.exposeFunction("testDownload", async (input) => saved = await downloadRequestFile({ serverUrl: fixture.base, boxToken: "isolated-fixture-token", defaultDir: join(root, "Downloads") }, input, fetchBytes));
  await p.exposeFunction("testReveal", (path) => { revealed = path; });
  await p.goto(fixture.base + "/tests/requests/index.html?real=1");
  await p.getByRole("button", { name: "Chat surface" }).click();
  await p.getByRole("button", { name: "Track requests", exact: true }).click();
  await p.getByRole("combobox", { name: "Registered project" }).selectOption(PROJECT);
  await p.getByRole("button", { name: "Start tracking", exact: true }).click();
  await p.getByText("Tracking started. Earlier messages won't be included.", { exact: true }).waitFor();
  await p.getByRole("dialog").getByRole("button", { name: "Close", exact: true }).click();
  const initial = await fixture.seed();
  const mockup = initial.find((r) => r.source.span.userMessageId === "msg_ask"), csv = initial.find((r) => r.source.span.userMessageId === "msg_csv");
  await p.evaluate(() => window.requestTest.reconnect());
  await p.getByText(FINDING, { exact: true }).waitFor();
  await p.getByRole("button", { name: "Fleet surface" }).click();
  await p.getByText(FINDING, { exact: true }).waitFor();
  assert.equal(await p.locator("article").count(), 2);
  await p.getByRole("button", { name: "Open mockup", exact: true }).click();
  await p.frameLocator("iframe").getByRole("button", { name: "Confirm selection" }).click();
  await p.frameLocator("iframe").getByText("Selection confirmed in revision 1", { exact: true }).waitFor();
  await escape(); await p.getByRole("dialog").waitFor({ state: "detached" });
  await p.getByRole("button", { name: "Download rows.csv", exact: true }).click();
  await p.getByRole("button", { name: "Reveal", exact: true }).waitFor();
  assert.equal(await readFile(saved, "utf8"), CSV_BYTES);
  assert.equal(csv.currentAnswer.artifacts[0].size, Buffer.byteLength(CSV_BYTES));
  await p.getByRole("button", { name: "Reveal", exact: true }).click(); assert.equal(revealed, saved);
  await fixture.revise(); await p.evaluate(() => window.requestTest.reconnect());
  await p.getByText("Your revised answer is pending", { exact: true }).waitFor();
  assert.equal(await p.getByRole("button", { name: "Open mockup", exact: true }).count(), 0);
  await fixture.completeRevision(); await p.evaluate(() => window.requestTest.reconnect());
  await p.getByText("Revised: totals first and inline confirmation.", { exact: true }).waitFor();
  await p.getByRole("button", { name: "Open mockup", exact: true }).click();
  await p.frameLocator("iframe").getByText("Total: 45", { exact: true }).waitFor();
  await p.frameLocator("iframe").getByRole("button", { name: "Confirm selection" }).click();
  await p.frameLocator("iframe").getByText("Selection confirmed in revision 2", { exact: true }).waitFor();
  await escape(); await p.getByRole("dialog").waitFor({ state: "detached" });
  await p.getByText(FINDING, { exact: true }).waitFor();
  const before = fixture.service().conversation({ sessionId: "ses_chat" });
  assert.equal(before.tracking.state, "current");
  await fixture.restart(); await p.evaluate(() => window.requestTest.reconnect());
  await p.getByText("Revised: totals first and inline confirmation.", { exact: true }).waitFor();
  assert.deepEqual(fixture.service().conversation({ sessionId: "ses_chat" }).requests, before.requests);
  assert.equal(fixture.service().detail({ request: csv.request }).request.currentAnswer.artifacts[0].sha256, csv.currentAnswer.artifacts[0].sha256);
  const article = p.locator(`[data-request-id="${mockup.request.requestId}"]`);
  await article.getByRole("button", { name: "Details", exact: true }).click();
  await p.getByText("Answer history", { exact: true }).press("Enter");
  await p.getByRole("button", { name: /Open mockup · revision 1/ }).click();
  await p.frameLocator("iframe").getByText("Private revision 1", { exact: true }).waitFor();
  await escape(); await p.getByRole("dialog").waitFor({ state: "detached" });
  await p.getByText("Work and evidence", { exact: true }).press("Enter");
  // Real core journal is {type,sequence,item}, not the old flat mock shape.
  await p.getByText("Captured private mockup snapshot", { exact: true }).waitFor();
  await p.getByText("Immutable evidence and check outputs", { exact: true }).press("Enter");
  await expect(p.getByLabel("Evidence values")).toContainText(mockup.currentAnswer.artifacts[0].sha256);
  await p.getByRole("button", { name: "Close Details" }).click();
  for (const width of [390, 1280]) {
    await application.evaluate(({ BrowserWindow }, width) => BrowserWindow.getAllWindows()[0].setSize(width, 900), width);
    assert(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await p.screenshot({ path: `out/real-server/${width}-fleet.png`, animations: "disabled" });
  }
  await p.getByRole("button", { name: "Chat surface" }).click();
  await p.getByText(FINDING, { exact: true }).waitFor();
  await p.locator("summary").filter({ hasText: "Retained requests" }).press("Enter");
  await p.getByText("Revised: totals first and inline confirmation.", { exact: true }).waitFor();
  assert.equal(await p.locator(`[data-request-id="${mockup.request.requestId}"]`).count(), 1);
  assert(fixture.calls.includes("requests:enroll") && fixture.calls.includes("requests:evidence") && fixture.calls.includes("requests:viewer-status"));
  assert.deepEqual(errors, []); assert.deepEqual(fixture.errors, []);
  console.log("PASS real HTTPS core/RPC/artifacts + Electron: enrolled, two overlapping asks, exact CSV/finding, revision 2 private controls, historical v1, durable restart/reconnect IDs/times, nested evidence, narrow/wide");
  console.log("Boundary: test-only model/registry/intake/capture/auth adapters; production registration and provider runtime were not exercised.");
} finally {
  await application?.close(); await fixture?.close(); await rm(root, { recursive: true, force: true });
}

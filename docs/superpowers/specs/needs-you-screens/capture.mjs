#!/usr/bin/env node
/**
 * Captures the Needs-you answer-inline screens from the built demo renderer, and the same four from the approved mockup, for a side-by-side look
 * (docs/superpowers/specs/2026-12-14-needs-you-answer-inline-mockup.html). The demo box has no tracker questions, so the page's four tracker
 * calls are answered here with the mockup's own four questions (shaped like the box's wire contract, spec §5); nothing else is invented.
 *
 *   npm run build && node docs/superpowers/specs/needs-you-screens/capture.mjs <out-dir>
 */
import { chromium } from "playwright";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { LAUNCH_OPTIONS, RENDERER_DIR, ROOT, startStaticServer } from "../../../../scripts/visual/harness.mjs";

const OUT = resolve(process.argv[2] ?? join(ROOT, "out-screens"));
mkdirSync(OUT, { recursive: true });
const VIEWPORT = { width: 1440, height: 1500 };
const NO_MOTION = "*, *::before, *::after { animation: none !important; transition: none !important; caret-color: transparent !important; }";

const { server, baseURL } = await startStaticServer({ "/app": RENDERER_DIR, "/": ROOT });
const browser = await chromium.launch(LAUNCH_OPTIONS);
const fail = [];
try {
  // ---------------------------------------------------------------- the app, in demo mode
  const ctx = await browser.newContext({ viewport: VIEWPORT, colorScheme: "dark", reducedMotion: "reduce" });
  const page = await ctx.newPage();
  await page.goto(`${baseURL}/app/index.html?demo&state=agents&desktop`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-screen="session"]', { state: "visible", timeout: 30_000 });
  await page.evaluate(() => {
    const T0 = 1_700_000_000_000, H = 3_600_000, D = 24 * H;
    const ronda = "ronda-1b2c3d4e5f";
    const wait = (o) => ({ itemId: o.id, waitId: o.id, project: ronda, holdSeq: 5, text: o.question ?? "", refreshes: 0, ...o });
    const waits = [
      wait({ id: "itm_12", number: 12, title: "Export reports as CSV", reason: "scope", since: T0 - 2 * D, surfacedAt: T0 - 2 * D, question: "Should the export cover only the reports page, or every table in the app?", options: ["Only the reports page", "Every table in the app"], recommended: "Only the reports page", next: { kind: "resume", agentName: "Dev" } }),
      wait({ id: "itm_18", number: 18, title: "Dark mode for the invoice PDF", reason: "priority", since: T0 - D, surfacedAt: T0 - 2 * H, refreshes: 1, question: "Does this need to ship before the 1 January release?", options: ["Before 1 January", "After the release"], next: { kind: "manta-step", step: "Release plan" } }),
      wait({ id: "itm_31", number: 31, title: "Fix the login redirect loop on Safari", reason: "stuck", since: T0 - 5 * H, surfacedAt: T0 - 5 * H, progressAt: T0 - 4 * D, question: "", next: { kind: "sorter" } }),
      wait({ id: "itm_7", number: 7, title: "Write the January changelog", reason: "no-project", project: null, since: T0 - 3 * D, surfacedAt: T0 - 36 * H, refreshes: 2, question: "", options: ["Website", "Box server", "iOS app"], optionValues: ["web", "box", "ios"], choiceOnly: true, next: { kind: "apply" } }),
    ];
    const ITEMS = {
      itm_12: { project: "Ronda", state: "active", why: "Two customers asked to download their monthly report as a spreadsheet.", steps: [{ name: "Build", round: 1, note: "Waiting for the scope answer before touching the export code." }], question: waits[0].question,
        events: [[11, 14, 5, "label-added", "manta", { step: "Build", agentName: "Dev" }], [12, 9, 40, "work-started", "agent", { step: "Build", agentName: "Dev" }], [12, 10, 15, "work-ended", "agent", { step: "Build", agentName: "Dev", note: "Needs a scope decision before I touch the export code." }], [12, 10, 16, "held", "manta", { note: waits[0].question }], [13, 16, 2, "commented", "you", { note: "Customers mostly mean the reports page." }]] },
    };
    const settled = new Set();
    const api = window.api;
    const orig = api.agentsNeedsYou.bind(api);
    api.agentsNeedsYou = async () => {
      const base = await orig();
      const itemWaits = waits.filter((w) => !settled.has(w.id));
      return { ...base, questions: [], changes: [], changeProjects: {}, reviews: [], chatQuestions: [], itemWaits, count: itemWaits.length };
    };
    api.agentsItemWaitAnswer = async (i) => { settled.add(i.waitId); return { ok: true, route: waits.find((w) => w.id === i.waitId).next.kind === "apply" ? "apply" : "resume" }; };
    api.agentsItemWaitDismiss = async (i) => { settled.add(i.waitId); return { ok: true, route: "sorter" }; };
    api.agentsTrackerItem = async ({ itemId }) => {
      const it = ITEMS[itemId];
      if (!it) return { ok: false, code: "NOT_FOUND", error: "This item no longer exists" };
      const at = (d, h, m) => new Date(2023, 10, d, h, m).getTime();
      return { ok: true, item: { id: itemId, number: 12, project: "ronda-1b2c3d4e5f", projectName: it.project, title: "Export reports as CSV", why: it.why, state: it.state, steps: it.steps, question: it.question,
        events: it.events.map(([d, h, m, kind, who, extra], seq) => ({ seq: seq + 1, at: at(d, h, m), kind, who, ...extra })) } };
    };
    window.dispatchEvent(new CustomEvent("manta-api-installed")); // the app re-reads what it guards on the transport: Needs you now asks the patched call
  });
  await page.locator('[data-testid="agents-nav-needs"]').click();
  await page.waitForSelector('[data-testid="needs-you-project"]', { state: "visible", timeout: 30_000 });
  await page.addStyleTag({ content: NO_MOTION });
  await page.evaluate(() => document.fonts?.ready);
  await page.mouse.move(0, 0);
  const cardOf = (text) => page.locator("li", { has: page.locator("h3", { hasText: text }) });
  const shotApp = async (name, loc) => { await loc.screenshot({ path: join(OUT, `app-${name}.png`) }); };
  await page.screenshot({ path: join(OUT, "app-list.png") });
  await shotApp("card-options", cardOf("Export reports as CSV"));
  await shotApp("card-refreshed", cardOf("Dark mode for the invoice PDF"));
  await shotApp("card-freetext", cardOf("Fix the login redirect loop"));
  await shotApp("card-choice-only", cardOf("Write the January changelog"));
  await cardOf("Export reports as CSV").getByRole("button", { name: /^View item/ }).click();
  await page.waitForSelector('[data-testid="view-item-body"]:not([aria-busy])', { timeout: 10_000 });
  await page.waitForSelector('[data-testid="view-item-events"] li');
  await page.screenshot({ path: join(OUT, "app-view-item.png") });
  await page.locator('[data-testid="view-item-dialog"]').screenshot({ path: join(OUT, "app-view-item-dialog.png") });
  await page.keyboard.press("Escape");
  await cardOf("Export reports as CSV").getByRole("button", { name: /^Go with/ }).click();
  await page.waitForSelector('[data-testid="needs-you-done"]', { timeout: 10_000 });
  await page.locator('[data-testid="needs-you-done"]').first().screenshot({ path: join(OUT, "app-done-row.png") });
  await cardOf("Fix the login redirect loop").getByRole("button", { name: "Dismiss" }).click();
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="needs-you-done"]').length >= 2);
  await page.screenshot({ path: join(OUT, "app-list-after.png") });

  // ---------------------------------------------------------------- the mockup, as approved
  const m = await browser.newContext({ viewport: VIEWPORT, colorScheme: "dark", reducedMotion: "reduce" });
  const mp = await m.newPage();
  await mp.goto(`${baseURL}/docs/superpowers/specs/2026-12-14-needs-you-answer-inline-mockup.html`, { waitUntil: "load" });
  await mp.click("#t-notes"); // the design annotations are not product UI
  await mp.addStyleTag({ content: NO_MOTION });
  const shotMock = async (name, loc) => { await loc.screenshot({ path: join(OUT, `mockup-${name}.png`) }); };
  await mp.screenshot({ path: join(OUT, "mockup-list.png") });
  await shotMock("card-options", mp.locator('#list-web li[data-wait="w12"]'));
  await shotMock("card-refreshed", mp.locator('#list-web li[data-wait="w18"]'));
  await shotMock("card-freetext", mp.locator('#list-web li[data-wait="w31"]'));
  await shotMock("card-choice-only", mp.locator('#list-none li[data-wait="w7"]'));
  await mp.locator('#list-web li[data-wait="w12"] [data-act=view]').click();
  await mp.waitForSelector("#dlg-body:not([aria-busy])");
  await mp.screenshot({ path: join(OUT, "mockup-view-item.png") });
  await mp.locator("#item-dlg").screenshot({ path: join(OUT, "mockup-view-item-dialog.png") });
  await mp.keyboard.press("Escape");
  await mp.locator('#list-web li[data-wait="w12"] [data-act=submit]').click();
  await mp.waitForSelector("#list-web li.done");
  await shotMock("done-row", mp.locator("#list-web li.done").first());
} catch (e) {
  fail.push(e);
  console.error(e);
} finally {
  await browser.close();
  server.close();
}
process.exit(fail.length ? 1 : 0);

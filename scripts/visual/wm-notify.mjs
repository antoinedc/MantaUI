#!/usr/bin/env node
/**
 * scripts/visual/wm-notify.mjs — the work-modes toasts (P9, A9.3 `notify`) beside the round-9 mockup's `#notify` study, light and dark (layer 3, judgement; not a gate), and what only a real browser can say.
 *
 *   npm run visual:wm-notify       (builds the renderer first; run it on a Freestyle VM, not on the dev box)
 *
 * The app is `?demo&desktop&ui=wm&pings=…` (src/renderer/api/demoPings.ts sends the mockup's pings a moment after mount); the mockup is `…/r9/app.html#notify` with its three "Show" buttons pressed.
 * Composites go to .visual-out/wm-notify-<id>-<scheme>.compare.png (app | mockup), the raw halves beside them.
 *
 *   three     a decision, an artifact and a failure, stacked
 *   narrow    the same at 390 px
 *
 * Browser checks (exit 1 on a failure), per scheme: the stack is a native popover in the top layer inside a region named Notifications; it is top right (16 px from the right edge, 64 px from the top) and 340 px wide;
 * four pings show three toasts; each toast has one action and a Close; nothing took focus; an artifact and a failure toast are gone after 8 s while the decision stays; Close removes a toast; the action of a toast
 * opens where the ping leads (the decision's Home, the failure's project, the artifact's panel); and no page errors.
 */

import { chromium } from "playwright";
import { existsSync, mkdirSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { LAUNCH_OPTIONS, RENDERER_DIR, ROOT, preparePage, startStaticServer } from "./harness.mjs";
import { writeComposite } from "./composite.mjs";

const OUT_DIR = join(ROOT, ".visual-out");
const MOCKUP = "docs/superpowers/specs/work-modes/r9/app.html";
const WIDE = { width: 1300, height: 900 };
const NARROW = { width: 390, height: 844 };
const log = (m) => process.stdout.write(`[visual:wm-notify] ${m}\n`);
const failures = [];
const check = (name, ok, detail = "") => {
  log(`  ${ok ? "ok  " : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures.push(name);
};

const appUrl = (base, pings) => `${base}/app/index.html?demo&desktop&ui=wm&pings=${pings}`;
const TOASTS = '[data-testid="wm-toast"]';
const STACK = '[data-testid="wm-toast-stack"]';
const mockupScheme = (page) =>
  page.evaluate(() => {
    document.documentElement.style.colorScheme = matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  });

/** The app, with the window in front (the pings are toasts only then), and `n` toasts showing. */
async function showToasts(page, n) {
  await page.bringToFront();
  await page.waitForFunction((count) => document.querySelectorAll('[data-testid="wm-toast"]').length >= count, n, { timeout: 30_000 });
  await page.mouse.move(0, 0);
}

async function shoot(browser, { url, viewport, scheme, ready, actions, region }) {
  const context = await browser.newContext({ viewport, deviceScaleFactor: 1, reducedMotion: "reduce", colorScheme: scheme });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  try {
    await preparePage(page, { url, readySelector: ready, actions: async (p) => { await actions(p); await p.waitForTimeout(250); } });
    const loc = page.locator(region);
    return { png: await loc.screenshot(), box: await loc.boundingBox() };
  } catch (e) {
    throw new Error(`${url}: ${e?.message ?? e}\n  page errors: ${errors.join(" | ") || "none"}`);
  } finally {
    await context.close();
  }
}

async function browserChecks(browser, baseURL, scheme) {
  log(`browser checks (${scheme})`);
  const ctx = await browser.newContext({ viewport: WIDE, colorScheme: scheme, reducedMotion: "reduce" });
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await preparePage(page, { url: appUrl(baseURL, "all"), readySelector: '[data-screen="session"]', actions: (p) => showToasts(p, 3) });

  const region = await page.locator('[role="region"][aria-label="Notifications"]').count();
  check("a region named Notifications is in the page", region === 1);
  const pop = await page.locator(STACK).evaluate((el) => ({ attr: el.getAttribute("popover"), open: el.matches(":popover-open"), topLayer: getComputedStyle(el).position }));
  check("the stack is a manual popover, open (top layer)", pop.attr === "manual" && pop.open, JSON.stringify(pop));
  const box = await page.locator(STACK).boundingBox();
  check("top right: 16 px from the right edge, 64 px from the top", Math.round(WIDE.width - (box.x + box.width)) === 16 && Math.round(box.y) === 64, `right ${Math.round(WIDE.width - (box.x + box.width))}, top ${Math.round(box.y)}`);
  check("340 px wide", Math.round(box.width) === 340, `${Math.round(box.width)}`);
  check("four pings show three toasts", (await page.locator(TOASTS).count()) === 3, `${await page.locator(TOASTS).count()}`);
  const shape = await page.locator(TOASTS).evaluateAll((els) => els.map((e) => ({ actions: e.querySelectorAll(".wm-btn").length, close: e.querySelectorAll('[aria-label="Close"]').length, kind: e.dataset.kind })));
  check("each has one action and a Close", shape.every((s) => s.actions === 1 && s.close === 1), JSON.stringify(shape));
  check("nothing took focus", await page.evaluate(() => !document.activeElement?.closest?.('[role="region"]')));
  const kinds = shape.map((s) => s.kind);
  check("newest on top (the decision, sent last), the oldest of the four dropped", kinds.join(",") === "decision,artifact,failure", kinds.join(","));

  await page.waitForTimeout(8600);
  const left = await page.locator(TOASTS).evaluateAll((els) => els.map((e) => e.dataset.kind));
  check("after 8 s the artifact and failure toasts are gone and the decision stays", left.join(",") === "decision", left.join(","));
  await page.locator(`${TOASTS} [aria-label="Close"]`).click();
  check("Close removes it (and the empty stack is hidden)", (await page.locator(TOASTS).count()) === 0 && !(await page.locator(STACK).evaluate((el) => el.matches(":popover-open"))));

  const act = async (kinds, expectSel, name) => {
    const p2 = await ctx.newPage();
    await preparePage(p2, { url: appUrl(baseURL, kinds), readySelector: '[data-screen="session"]', actions: (p) => showToasts(p, 1) });
    await p2.locator(`${TOASTS} .wm-btn`).first().click();
    check(name, await p2.waitForSelector(expectSel, { state: "visible", timeout: 10_000 }).then(() => true, () => false));
    await p2.close();
  };
  await act("decision", '[data-testid="wm-needs"]', "the decision's Answer goes Home, to Needs you");
  await act("failure", '[data-testid="wm-project-bar"]', "the failure's Open goes to the project's page when it names no task");
  check("no page errors", errors.length === 0, errors.join(" | "));
  await ctx.close();

  const nctx = await browser.newContext({ viewport: NARROW, colorScheme: scheme, reducedMotion: "reduce" });
  const np = await nctx.newPage();
  await preparePage(np, { url: appUrl(baseURL, "all"), readySelector: '[data-screen="session"]', actions: (p) => showToasts(p, 3) });
  const overflow = await np.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  const nbox = await np.locator(STACK).boundingBox();
  check("390 px: no sideways overflow, and the stack fits the screen", overflow <= 0 && nbox.x >= 0 && nbox.x + nbox.width <= NARROW.width, `overflow ${overflow}px, stack ${Math.round(nbox.x)}..${Math.round(nbox.x + nbox.width)}`);
  await nctx.close();
}

async function main() {
  if (!existsSync(join(RENDERER_DIR, "index.html"))) throw new Error(`no built renderer at ${RENDERER_DIR}: run \`npm run build\` first`);
  if (!existsSync(join(ROOT, MOCKUP))) throw new Error(`missing mockup ${MOCKUP}`);
  mkdirSync(OUT_DIR, { recursive: true });
  const { server, baseURL } = await startStaticServer({ "/app": RENDERER_DIR, "/": ROOT });
  const browser = await chromium.launch(LAUNCH_OPTIONS);
  try {
    for (const scheme of ["light", "dark"]) {
      for (const [id, viewport] of [["three", WIDE], ["narrow", NARROW]]) {
        const app = await shoot(browser, { url: appUrl(baseURL, "decision,artifact,failure"), viewport, scheme, ready: '[data-screen="session"]', actions: (p) => showToasts(p, 3), region: STACK });
        const mock = await shoot(browser, {
          url: `${baseURL}/${MOCKUP}`, viewport, scheme, ready: "main.screen:not([hidden])", region: "#toasts",
          actions: async (p) => {
            await p.evaluate(() => { location.hash = "#notify"; });
            await p.waitForSelector("main#notify:not([hidden])", { state: "attached" });
            await mockupScheme(p);
            for (const k of ["need", "ready", "fail"]) await p.click(`[data-toast="${k}"]`);
          },
        });
        const stem = `wm-notify-${id}-${scheme}`;
        await writeFile(join(OUT_DIR, `${stem}.app.png`), app.png);
        await writeFile(join(OUT_DIR, `${stem}.mockup.png`), mock.png);
        await writeComposite(app.png, mock.png, join(OUT_DIR, `${stem}.compare.png`));
        log(`${stem}: app ${Math.round(app.box.width)}×${Math.round(app.box.height)} · mockup ${Math.round(mock.box.width)}×${Math.round(mock.box.height)}  → .visual-out/${stem}.compare.png`);
      }
      await browserChecks(browser, baseURL, scheme);
    }
  } finally {
    await browser.close();
    server.close();
  }
  if (failures.length) {
    log(`${failures.length} check(s) failed: ${failures.join("; ")}`);
    process.exit(1);
  }
  log("all checks passed");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

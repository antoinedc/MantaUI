/**
 * scripts/visual/wmPairs.mjs — what the work-modes visual scripts (wm-*.mjs) share: a reporter, the app and mockup URLs, one screenshot of a region (a selector, or the union
 * of several), the shot of a page, the app-beside-mockup pair and its composite, a page for the browser checks, and the browser and static server around a run.
 * A script supplies its specs and checks; nothing here knows a screen.
 */

import { chromium } from "playwright";
import { existsSync, mkdirSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { LAUNCH_OPTIONS, RENDERER_DIR, ROOT, preparePage, startStaticServer } from "./harness.mjs";
import { writeComposite } from "./composite.mjs";

export { preparePage };
export const OUT_DIR = join(ROOT, ".visual-out");
/** The round-9 mockup: one file with hash routes. */
export const MOCKUP_R9 = "docs/superpowers/specs/work-modes/r9/app.html";
export const NARROW = { width: 390, height: 844 };
/** The app has booted (any screen); the mockup shows one screen at a time. */
export const APP_READY = '[data-screen="session"]';
export const MOCKUP_READY = "main.screen:not([hidden])";

/** `[visual:<prefix>]` lines, and `check`, which logs ok / FAIL and collects the failures. */
export function reporter(prefix) {
  const failures = [];
  const log = (m) => process.stdout.write(`[visual:${prefix}] ${m}\n`);
  const check = (name, ok, detail = "") => {
    log(`  ${ok ? "ok  " : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
    if (!ok) failures.push(name);
  };
  return { log, check, failures };
}

/** PASS / FAIL results of a script that counts them (`finish` reports and sets the exit code). */
export function resultReporter(prefix) {
  const results = [];
  const log = (m) => process.stdout.write(`[visual:${prefix}] ${m}\n`);
  const check = (name, ok, detail = "") => {
    results.push({ name, ok });
    log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
  };
  const finish = () => {
    const failed = results.filter((r) => !r.ok);
    log(`${results.length - failed.length}/${results.length} checks passed`);
    if (failed.length) {
      for (const f of failed) log(`FAILED: ${f.name}`);
      process.exit(1);
    }
  };
  return { log, check, finish };
}

export const appUrl = (base, extra = "") => `${base}/app/index.html?demo&desktop${extra}`;

/** The mockup is drawn light-dark() under a fixed `color-scheme: light`; follow the capture's scheme like its own toggle does. */
export const mockupScheme = (page) =>
  page.evaluate(() => {
    document.documentElement.style.colorScheme = matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  });

/** A screenshot of `region` (a selector, or `{ union: [selectors] }` for the box around several) with its box. */
export async function regionShot(page, region) {
  if (typeof region === "string") {
    const loc = page.locator(region);
    return { png: await loc.screenshot(), box: await loc.boundingBox() };
  }
  const boxes = await Promise.all(region.union.map((s) => page.locator(s).first().boundingBox()));
  const x = Math.min(...boxes.map((b) => b.x));
  const y = Math.min(...boxes.map((b) => b.y));
  const clip = { x, y, width: Math.max(...boxes.map((b) => b.x + b.width)) - x, height: Math.max(...boxes.map((b) => b.y + b.height)) - y };
  return { png: await page.screenshot({ clip }), box: clip };
}

/** One page in its own context: `before` and `actions` run once it is ready (then a beat for motion), then the region is shot. A failure names the page errors seen. */
export async function shootPage(browser, { url, viewport, scheme, ready, finalSelector, before, actions, region, label = url }) {
  const context = await browser.newContext({ viewport, deviceScaleFactor: 1, reducedMotion: "reduce", colorScheme: scheme });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => m.type() === "error" && errors.push(`console: ${m.text()}`));
  try {
    await preparePage(page, {
      url,
      readySelector: ready,
      finalSelector,
      actions: async (p) => {
        if (before) await before(p);
        if (actions) await actions(p);
        await p.waitForTimeout(250);
      },
    });
    return await regionShot(page, region);
  } catch (e) {
    throw new Error(`${label}: ${e?.message ?? e}\n  page errors: ${errors.join(" | ") || "none"}`);
  } finally {
    await context.close();
  }
}

/** Write the two halves and their composite (app | mockup) as `<stem>.app.png`, `.mockup.png` and `.compare.png`. */
export async function writeHalves(stem, appPng, mockPng) {
  await writeFile(join(OUT_DIR, `${stem}.app.png`), appPng);
  await writeFile(join(OUT_DIR, `${stem}.mockup.png`), mockPng);
  await writeComposite(appPng, mockPng, join(OUT_DIR, `${stem}.compare.png`));
}

/** The halves of one pair, and a line saying how big each was and where the composite is. */
export async function writePair(log, stem, app, mock) {
  await writeHalves(stem, app.png, mock.png);
  log(`${stem}: app ${Math.round(app.box.width)}×${Math.round(app.box.height)} · mockup ${Math.round(mock.box.width)}×${Math.round(mock.box.height)}  → .visual-out/${stem}.compare.png`);
}

/**
 * A spec is `{ id, viewport, extra?, app: { actions, region }, mock: { hash, ready, region, actions? } }`: the app on the demo box and the mockup driven to the same
 * route, shot in one scheme, and written as `<stem>`.
 */
export async function shootSpecPair(browser, baseURL, spec, scheme, { mockup, stem, log }) {
  const app = await shootPage(browser, { url: appUrl(baseURL, spec.extra ?? ""), viewport: spec.viewport, scheme, ready: APP_READY, actions: spec.app.actions, region: spec.app.region, label: `${spec.id} app` });
  const mock = await shootPage(browser, {
    url: `${baseURL}/${mockup}`,
    viewport: spec.viewport,
    scheme,
    ready: MOCKUP_READY,
    finalSelector: spec.mock.ready,
    before: async (p) => {
      await p.evaluate((hash) => { location.hash = hash; }, spec.mock.hash);
      await p.waitForSelector(spec.mock.ready, { state: "attached" });
      await mockupScheme(p);
    },
    actions: spec.mock.actions,
    region: spec.mock.region,
    label: `${spec.id} mockup`,
  });
  await writePair(log, stem, app, mock);
}

/** The static server and the browser around `run(browser, baseURL)`; the mockup must exist and the renderer must be built. */
export async function withBrowser(mockup, run) {
  if (!existsSync(join(RENDERER_DIR, "index.html"))) throw new Error(`no built renderer at ${RENDERER_DIR}: run \`npm run build\` first`);
  if (!existsSync(join(ROOT, mockup))) throw new Error(`missing mockup ${mockup}`);
  mkdirSync(OUT_DIR, { recursive: true });
  const { server, baseURL } = await startStaticServer({ "/app": RENDERER_DIR, "/": ROOT });
  const browser = await chromium.launch(LAUNCH_OPTIONS);
  try {
    await run(browser, baseURL);
  } finally {
    await browser.close();
    server.close();
  }
}

/** For a script of spec pairs: every spec in both schemes, then the script's browser checks, and the failures of those checks end the run. */
export async function runSpecPairs({ prefix, mockup, specs, report, browserChecks, stemPrefix = prefix }) {
  await withBrowser(mockup, async (browser, baseURL) => {
    for (const scheme of ["light", "dark"]) {
      for (const spec of specs) await shootSpecPair(browser, baseURL, spec, scheme, { mockup, stem: `${stemPrefix}-${spec.id}-${scheme}`, log: report.log });
      if (browserChecks) await browserChecks(browser, baseURL, scheme);
    }
  });
  if (report.failures.length) throw new Error(`${report.failures.length} browser check(s) failed: ${report.failures.join("; ")}`);
}

/** The sidebar's Routines row, pressed (behind the ≡ drawer at 390 px): the Routines list is open. */
export async function openRoutinesList(page) {
  const menu = page.locator('.wm-top [aria-label="Menu"]');
  if (await menu.isVisible()) {
    await menu.click();
    await page.locator("dialog.wm-drawer[open] nav.wm-side button", { hasText: /^Routines/ }).click();
  } else {
    await page.locator("nav.wm-side button", { hasText: /^Routines/ }).click();
  }
}

/** The entry point of a script: a failure is printed and exits 1. */
export function main(prefix, fn) {
  fn().catch((e) => {
    process.stderr.write(`[visual:${prefix}] FAILED: ${e?.stack ?? e}\n`);
    process.exit(1);
  });
}

/** A page for the browser checks: the app on the demo box, `open` done, the page errors collected. */
export async function checksPage(browser, baseURL, { viewport, scheme, open, extra = "" }) {
  const ctx = await browser.newContext({ viewport, colorScheme: scheme, reducedMotion: "reduce" });
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await preparePage(page, { url: appUrl(baseURL, extra), readySelector: APP_READY, actions: open });
  return { ctx, page, errors };
}

/** At 390 px nothing overflows sideways: for each `[name, open]`. `after(page, name)` may add checks of its own; `extra` is the demo's query. */
export async function narrowChecks(browser, baseURL, scheme, check, opens, after, extra = "") {
  for (const [name, open] of opens) {
    const { ctx, page } = await checksPage(browser, baseURL, { viewport: NARROW, scheme, open, extra });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    check(`390 px (${name}): no sideways overflow`, overflow <= 0, `${overflow}px`);
    if (after) await after(page, name);
    await ctx.close();
  }
}

/** The project's page, then its Conversation tab, so the conversation knows its project (`#n` links, status lines and the artifact card are live). `ready`: what to wait for in the conversation once it is up. */
export async function openProjectChat(page, slug, ready = ['[data-testid="wm-steps"]']) {
  await page.waitForSelector('[data-testid="wm-rail-project"]', { state: "visible", timeout: 30_000 });
  await page.locator(`[data-testid="wm-rail-project"][data-slug="${slug}"]`).click();
  await page.waitForSelector('[data-screen="wm-project"]', { state: "visible" });
  await page.locator('[data-testid="wm-project-bar"] nav button', { hasText: "Conversation" }).click();
  for (const sel of ready) await page.waitForSelector(sel, { state: "visible", timeout: 30_000 });
  await page.mouse.move(0, 0);
}

#!/usr/bin/env node
/**
 * scripts/visual/wm-project.mjs — the work-modes project page (P2) beside the round-9 mockup, light and dark (layer 3, judgement; not a gate), and what only a real browser can say.
 *
 *   npm run visual:wm-project       (builds the renderer first; run it on a Freestyle VM, not on the dev box)
 *
 * Each pair is the app (`?demo&desktop&ui=wm`, the Envie project card pressed) and `docs/superpowers/specs/work-modes/r9/app.html#project` driven to the same state, at 1300 × 1500 (so nothing scrolls)
 * or 390 × 844. Composites go to .visual-out/wm-project-<id>-<scheme>.compare.png (app | mockup), the raw halves beside them.
 *
 *   overview, overview-earlier   the Overview, Earlier closed and expanded ("Show all")
 *   panel-running, panel-next    the task side panel for a running task (#210) and for one that is next (#53)
 *   rule                         the status pill's rule, open
 *   narrow, narrow-panel         390 px: Activity without its label column, the rail stays; the panel
 *   loading, error, empty        the page's states (`?wmpstate=`; the mockup's State select)
 *
 * It also records, per scheme, what a jsdom test cannot: the native popover opens and closes on the pill (Esc and light dismiss), the panel closes with Esc and with a click outside and puts focus back on
 * the row that opened it, the instruct box stays pinned to the bottom, no rail or row overflows at 390 px, and Earlier's rail is one continuous line.
 */

import { chromium } from "playwright";
import { existsSync, mkdirSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { LAUNCH_OPTIONS, RENDERER_DIR, ROOT, preparePage, startStaticServer } from "./harness.mjs";
import { writeComposite } from "./composite.mjs";

const OUT_DIR = join(ROOT, ".visual-out");
const MOCKUP = "docs/superpowers/specs/work-modes/r9/app.html";
const WIDE = { width: 1300, height: 1500 };
const TALL = { width: 1300, height: 2400 };
const NARROW = { width: 390, height: 844 };
const log = (m) => process.stdout.write(`[visual:wm-project] ${m}\n`);
const failures = [];
const check = (name, ok, detail = "") => {
  log(`  ${ok ? "ok  " : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures.push(name);
};

const appUrl = (base, extra = "") => `${base}/app/index.html?demo&desktop&ui=wm${extra}`;
const mockupScheme = (page) =>
  page.evaluate(() => {
    document.documentElement.style.colorScheme = matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  });

/** Press the Envie card on Home (or its narrow equivalent) and wait for the page. */
const openEnvie = async (page, wait = '[data-testid="wm-activity"]') => {
  await page.waitForSelector('[data-testid="wm-project-card"]', { state: "visible", timeout: 30_000 });
  await page.locator('[data-testid="wm-project-card"][data-slug="envie"]').click();
  await page.waitForSelector('[data-screen="wm-project"]', { state: "visible" });
  await page.waitForSelector(wait, { state: "visible" });
  await page.mouse.move(0, 0);
};
const rowBtn = (page, phase, n = 0) => page.locator(`[data-testid="wm-activity-row"][data-phase="${phase}"] button`).nth(n);

/** The window region of the app's page: the project's top bar and the Overview under it. */
const APP_REGION = { union: ['[data-testid="wm-project-bar"]', '[data-screen="wm-project"]'] };

const SPECS = [
  {
    id: "overview",
    viewport: TALL,
    app: { actions: (p) => openEnvie(p), region: APP_REGION },
    mock: { hash: "#project", ready: "main#project:not([hidden]) #act .row", region: "#project" },
  },
  {
    id: "overview-earlier",
    viewport: TALL,
    app: { actions: async (p) => { await openEnvie(p); await p.locator('[data-testid="wm-earlier"] .wm-btn').click(); await p.waitForSelector('[data-testid="wm-activity-row"][data-phase="earlier"]', { state: "visible" }); }, region: APP_REGION },
    mock: { hash: "#project", ready: "main#project:not([hidden]) #act .row", region: "#project", actions: (p) => p.click("#morebtn") },
  },
  {
    id: "panel-running",
    viewport: WIDE,
    app: { actions: async (p) => { await openEnvie(p); await rowBtn(p, "now").click(); await p.waitForSelector("dialog[data-testid='wm-task-panel'][open] .wm-kv", { state: "visible" }); }, region: "dialog[data-testid='wm-task-panel']" },
    mock: { hash: "#project", ready: "main#project:not([hidden]) #act .row", region: "#sheet", actions: async (p) => { await p.click('#act [data-i="210"]'); await p.waitForSelector("#sheet[open]"); } },
  },
  {
    id: "panel-next",
    viewport: WIDE,
    app: { actions: async (p) => { await openEnvie(p); await rowBtn(p, "next").click(); await p.waitForSelector("dialog[data-testid='wm-task-panel'][open] .wm-kv, dialog[data-testid='wm-task-panel'][open] .wm-sb", { state: "visible" }); }, region: "dialog[data-testid='wm-task-panel']" },
    mock: { hash: "#project", ready: "main#project:not([hidden]) #act .row", region: "#sheet", actions: async (p) => { await p.click('#act [data-i="53"]'); await p.waitForSelector("#sheet[open]"); } },
  },
  {
    id: "rule",
    viewport: WIDE,
    app: { actions: async (p) => { await openEnvie(p); await p.locator(".wm-pillbtn").click(); await p.waitForSelector("[data-testid='wm-rule']:popover-open", { state: "visible" }); }, region: APP_REGION },
    mock: { hash: "#project", ready: "main#project:not([hidden]) #act .row", region: "#project", actions: (p) => p.click('#project [popovertarget="rule"]') },
  },
  {
    id: "narrow",
    viewport: NARROW,
    app: { actions: (p) => openEnvie(p), region: "body" },
    mock: { hash: "#project", ready: "main#project:not([hidden]) #act .row", region: "main#project" },
  },
  {
    id: "narrow-panel",
    viewport: NARROW,
    app: { actions: async (p) => { await openEnvie(p); await rowBtn(p, "now").click(); await p.waitForSelector("dialog[data-testid='wm-task-panel'][open] .wm-kv", { state: "visible" }); }, region: "body" },
    mock: { hash: "#project", ready: "main#project:not([hidden]) #act .row", region: "body", actions: async (p) => { await p.click('#act [data-i="210"]'); await p.waitForSelector("#sheet[open]"); } },
  },
  ...[
    { state: "load", id: "loading", wait: ".wm-loader" },
    { state: "err", id: "error", wait: ".wm-read-error" },
    { state: "empty", id: "empty", wait: ".wm-sentence, [data-testid='wm-sentence']" },
  ].map(({ state, id, wait }) => ({
    id,
    viewport: { width: WIDE.width, height: 900 },
    extra: `&wmpstate=${state}`,
    app: { actions: (p) => openEnvie(p, wait), region: APP_REGION },
    mock: { hash: "#project", ready: "main#project:not([hidden])", region: "#project", actions: (p) => p.selectOption("#mstate", state) },
  })),
];

async function regionShot(page, region) {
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

/** What a jsdom test cannot say: the native popover, Esc, light dismiss, focus return, pinning, overflow. */
async function browserChecks(browser, baseURL, scheme) {
  const ctx = await browser.newContext({ viewport: { width: 1300, height: 900 }, colorScheme: scheme, reducedMotion: "reduce" });
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await preparePage(page, { url: appUrl(baseURL), readySelector: '[data-screen="session"]', actions: (p) => openEnvie(p) });
  log(`browser checks (${scheme})`);

  // the pill's rule is a native popover: opens on the pill, closes with Esc, and with a click outside
  await page.locator(".wm-pillbtn").click();
  check("the pill opens a native popover", await page.locator("[data-testid='wm-rule']").evaluate((e) => e.matches(":popover-open")));
  check("…whose matching rows are marked (the box's own flags: each state whose condition holds)", (await page.locator("[data-testid='wm-rule'] tr[data-matched]").count()) >= 1);
  await page.keyboard.press("Escape");
  check("Esc closes it", !(await page.locator("[data-testid='wm-rule']").evaluate((e) => e.matches(":popover-open"))));
  check("…and focus is back on the pill", await page.locator(".wm-pillbtn").evaluate((e) => e === document.activeElement));
  await page.locator(".wm-pillbtn").click();
  await page.mouse.click(20, 700);
  check("a click outside closes it", !(await page.locator("[data-testid='wm-rule']").evaluate((e) => e.matches(":popover-open"))));

  // the task panel: Esc, a click outside, and focus back on the row that opened it
  for (const how of ["Escape", "outside"]) {
    const row = rowBtn(page, "now");
    await row.focus();
    await row.click();
    await page.waitForSelector("dialog[data-testid='wm-task-panel'][open]");
    const named = await page.locator("dialog[data-testid='wm-task-panel']").evaluate((d) => document.getElementById(d.getAttribute("aria-labelledby")).textContent);
    check(`the panel is named by its heading (${how})`, /^#210 /.test(named), named);
    check("focus is in the panel", await page.locator("dialog[data-testid='wm-task-panel'] h1").evaluate((e) => e === document.activeElement));
    if (how === "Escape") await page.keyboard.press("Escape");
    else await page.mouse.click(100, 400);
    await page.waitForFunction(() => !document.querySelector("dialog[data-testid='wm-task-panel'][open]"));
    check(`${how === "Escape" ? "Esc" : "a click outside"} closes the panel and focus returns to the row`, await row.evaluate((e) => e === document.activeElement));
  }

  // Earlier's rail is one line: the rail segments of consecutive rows touch
  await page.locator('[data-testid="wm-earlier"] .wm-btn').click();
  await page.waitForSelector('[data-testid="wm-activity-row"][data-phase="earlier"]');
  const gaps = await page.evaluate(() => {
    const segs = [...document.querySelectorAll(".wm-act > .wm-row")].map((li) => {
      const r = li.querySelector(".wm-rl").getBoundingClientRect();
      return { top: r.top, bottom: r.bottom };
    });
    return segs.slice(1).map((s, i) => Math.round(s.top - segs[i].bottom));
  });
  check("the rail has no break between rows of the same phase", gaps.filter((g) => g !== 0).length <= 2, `gaps (px): ${gaps.join(",")}`);

  // the instruct box is pinned to the bottom of the page
  const pinned = await page.evaluate(() => {
    const bar = document.querySelector('[data-testid="wm-instruct"]').getBoundingClientRect();
    const screen = document.querySelector('[data-screen="wm-project"]').getBoundingClientRect();
    return Math.abs(bar.bottom - screen.bottom) <= 1;
  });
  check("the instruct box sits at the bottom edge", pinned);
  check("no page errors", errors.length === 0, errors.join(" | "));
  await ctx.close();

  // narrow: nothing overflows sideways, the label column is gone, the rail stays
  const nctx = await browser.newContext({ viewport: NARROW, colorScheme: scheme, reducedMotion: "reduce" });
  const np = await nctx.newPage();
  await preparePage(np, { url: appUrl(baseURL), readySelector: '[data-screen="session"]', actions: (p) => openEnvie(p) });
  const narrow = await np.evaluate(() => ({
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    label: getComputedStyle(document.querySelector(".wm-ph")).visibility,
    labelWidth: document.querySelector(".wm-ph").getBoundingClientRect().width,
    rail: document.querySelector(".wm-rl").getBoundingClientRect().width,
    tabsScroll: (() => { const s = document.querySelector(".wm-seg"); return getComputedStyle(s).overflowX; })(),
    crumb: getComputedStyle(document.querySelector(".wm-crumb")).display,
  }));
  check("390 px: no sideways overflow", narrow.overflow <= 0, `${narrow.overflow}px`);
  check("390 px: Activity has no label column", narrow.label === "hidden" && narrow.labelWidth === 0, `${narrow.label}, ${narrow.labelWidth}px`);
  check("390 px: the rail stays", narrow.rail >= 20, `${narrow.rail}px`);
  check("390 px: the tabs scroll sideways and the breadcrumb collapses to the project", narrow.tabsScroll === "auto" && narrow.crumb === "none");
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
      for (const spec of SPECS) {
        const shoot = async (url, o, isMock, ready) => {
          const context = await browser.newContext({ viewport: spec.viewport, deviceScaleFactor: 1, reducedMotion: "reduce", colorScheme: scheme });
          const page = await context.newPage();
          const errors = [];
          page.on("pageerror", (e) => errors.push(String(e)));
          page.on("console", (m) => m.type() === "error" && errors.push(`console: ${m.text()}`));
          try {
            await preparePage(page, {
              url,
              readySelector: ready,
              actions: async (p) => {
                if (isMock) {
                  await p.evaluate((hash) => { location.hash = hash; }, o.hash);
                  await p.waitForSelector(o.ready, { state: "attached" });
                  await mockupScheme(p);
                }
                if (o.actions) await o.actions(p);
                await p.waitForTimeout(250);
              },
              finalSelector: isMock ? o.ready : undefined,
            });
            return await regionShot(page, o.region);
          } catch (e) {
            throw new Error(`${spec.id} ${isMock ? "mockup" : "app"}: ${e?.message ?? e}\n  page errors: ${errors.join(" | ") || "none"}`);
          } finally {
            await context.close();
          }
        };
        const app = await shoot(appUrl(baseURL, spec.extra ?? ""), spec.app, false, '[data-screen="session"]');
        const mock = await shoot(`${baseURL}/${MOCKUP}`, spec.mock, true, "main.screen:not([hidden])");
        const stem = `wm-project-${spec.id}-${scheme}`;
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
  if (failures.length) throw new Error(`${failures.length} browser check(s) failed: ${failures.join("; ")}`);
}

main().catch((e) => {
  process.stderr.write(`[visual:wm-project] FAILED: ${e?.stack ?? e}\n`);
  process.exit(1);
});

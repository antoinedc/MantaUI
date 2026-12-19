#!/usr/bin/env node
/**
 * scripts/visual/wm-artifacts.mjs — the work-modes Artifacts screens (P3) beside the round-7 mockup, light and dark (layer 3, judgement; not a gate), and what only a real browser can say.
 *
 *   npm run visual:wm-artifacts       (builds the renderer first; run it on a Freestyle VM, not on the dev box)
 *
 * Each pair is the app (`?demo&desktop&ui=wm`: Envie's Artifacts tab pressed, or the Artifacts row of the rail) and `docs/superpowers/specs/work-modes/r7/app.html#artifacts` / `#artifacts-all`
 * driven to the same state, at 1300 × 1500 (so nothing scrolls) or 390 × 844. Composites go to .visual-out/wm-artifacts-<id>-<scheme>.compare.png (app | mockup), the raw halves beside them.
 *
 *   tab, tab-filtered      the project's tab; Files pressed
 *   all, all-filtered      the global screen; Envie + Ronda and Text pressed (Clear filters shows)
 *   context                the artifact Context panel (the TestFlight notes)
 *   tab-narrow, all-narrow 390 px
 *
 * It also records, per scheme: every primary is 116 px wide and they line up on one right edge (A3.5), the title opens the Context panel which Esc and a click outside close with focus back on
 * the title, selected chips are filled with the accent, and nothing overflows sideways at 390 px.
 */

import { chromium } from "playwright";
import { existsSync, mkdirSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { LAUNCH_OPTIONS, RENDERER_DIR, ROOT, preparePage, startStaticServer } from "./harness.mjs";
import { writeComposite } from "./composite.mjs";

const OUT_DIR = join(ROOT, ".visual-out");
const MOCKUP = "docs/superpowers/specs/work-modes/r7/app.html";
const WIDE = { width: 1300, height: 1500 };
const NARROW = { width: 390, height: 844 };
const log = (m) => process.stdout.write(`[visual:wm-artifacts] ${m}\n`);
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

const home = (page) => page.waitForSelector('[data-testid="wm-project-card"]', { state: "visible", timeout: 30_000 });
/** Envie's Artifacts tab. */
const openTab = async (page) => {
  await home(page);
  await page.locator('[data-testid="wm-project-card"][data-slug="envie"]').click();
  await page.waitForSelector('[data-testid="wm-project-bar"]', { state: "visible" });
  await page.locator('[data-testid="wm-project-bar"] nav button', { hasText: /^Artifacts$/ }).click();
  await page.waitForSelector('[data-screen="wm-artifacts-project"] [data-testid="wm-artifact"]', { state: "visible" });
  await page.mouse.move(0, 0);
};
/** The global screen: the rail's Artifacts row (behind the ≡ at 390 px). */
const openAll = async (page, narrow = false) => {
  await home(page);
  if (narrow) {
    await page.locator('.wm-top [aria-label="Menu"]').click();
    await page.locator("dialog.wm-drawer[open] nav.wm-side button", { hasText: /^Artifacts/ }).click();
  } else await page.locator("nav.wm-side button", { hasText: /^Artifacts/ }).click();
  await page.waitForSelector('[data-screen="wm-artifacts-all"] [data-testid="wm-artifact"]', { state: "visible" });
  await page.mouse.move(0, 0);
};
const chip = (page, row, name) => page.locator(".wm-frow", { has: page.locator(".wm-flab", { hasText: new RegExp(`^${row}$`) }) }).locator(".wm-fchips button", { hasText: new RegExp(`^${name}`) });

const TAB_REGION = { union: ['[data-testid="wm-project-bar"]', '[data-screen="wm-artifacts-project"]'] };

const SPECS = [
  { id: "tab", viewport: WIDE, app: { actions: openTab, region: TAB_REGION }, mock: { hash: "#artifacts", ready: "main#artifacts:not([hidden]) .arow", region: "#artifacts" } },
  {
    id: "tab-filtered",
    viewport: WIDE,
    app: { actions: async (p) => { await openTab(p); await chip(p, "Type", "Files").click(); await p.waitForTimeout(200); }, region: TAB_REGION },
    mock: { hash: "#artifacts", ready: "main#artifacts:not([hidden]) .arow", region: "#artifacts", actions: (p) => p.click('#afil [data-k="file"]') },
  },
  { id: "all", viewport: WIDE, app: { actions: (p) => openAll(p), region: '[data-screen="wm-artifacts-all"]' }, mock: { hash: "#artifacts-all", ready: "main#artifacts-all:not([hidden]) .arow", region: "#artifacts-all" } },
  {
    id: "all-filtered",
    viewport: WIDE,
    app: { actions: async (p) => { await openAll(p); await chip(p, "Project", "Envie").click(); await chip(p, "Project", "Ronda").click(); await chip(p, "Type", "Text").click(); await p.waitForTimeout(200); }, region: '[data-screen="wm-artifacts-all"]' },
    mock: { hash: "#artifacts-all", ready: "main#artifacts-all:not([hidden]) .arow", region: "#artifacts-all", actions: async (p) => { await p.click('#gfil [data-p="Envie"]'); await p.click('#gfil [data-p="Ronda"]'); await p.click('#gfil [data-k="text"]'); } },
  },
  {
    id: "context",
    viewport: { width: WIDE.width, height: 900 },
    app: { actions: async (p) => { await openTab(p); await p.locator('[data-testid="wm-artifact"]', { hasText: "TestFlight" }).locator(".wm-atitle").click(); await p.waitForSelector("dialog[data-testid='wm-artifact-context'][open] .wm-cx", { state: "visible" }); }, region: "dialog[data-testid='wm-artifact-context']" },
    mock: { hash: "#artifacts", ready: "main#artifacts:not([hidden]) .arow", region: "#ctx", actions: async (p) => { await p.click('#artifacts [data-actx="a1"]'); await p.waitForSelector("#ctx[open]"); } },
  },
  { id: "tab-narrow", viewport: NARROW, app: { actions: openTab, region: "body" }, mock: { hash: "#artifacts", ready: "main#artifacts:not([hidden]) .arow", region: "body" } },
  { id: "all-narrow", viewport: NARROW, app: { actions: (p) => openAll(p, true), region: "body" }, mock: { hash: "#artifacts-all", ready: "main#artifacts-all:not([hidden]) .arow", region: "body" } },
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

/** What a jsdom test cannot say: widths and alignment, the native dialog's Esc and light dismiss, focus return, overflow. */
async function browserChecks(browser, baseURL, scheme) {
  const ctx = await browser.newContext({ viewport: { width: 1300, height: 900 }, colorScheme: scheme, reducedMotion: "reduce" });
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await preparePage(page, { url: appUrl(baseURL), readySelector: '[data-screen="session"]', actions: (p) => openAll(p) });
  log(`browser checks (${scheme})`);

  const prim = await page.evaluate(() => [...document.querySelectorAll(".wm-abtn")].filter((e) => e.tagName === "BUTTON").map((b) => { const r = b.getBoundingClientRect(); return { w: Math.round(r.width), right: Math.round(r.right) }; }));
  check("every primary is 116 px wide", prim.length > 0 && prim.every((p) => p.w === 116), prim.map((p) => p.w).join(","));
  check("the primaries line up on one right edge", new Set(prim.map((p) => p.right)).size === 1, [...new Set(prim.map((p) => p.right))].join(","));
  const weights = await page.evaluate(() => ({ unread: [...document.querySelectorAll(".wm-atitle.unread")].map((e) => +getComputedStyle(e).fontWeight), opened: [...document.querySelectorAll(".wm-atitle:not(.unread)")].map((e) => +getComputedStyle(e).fontWeight) }));
  check("an unopened title is bolder than an opened one (bold title is the only mark)", weights.unread.length > 0 && weights.opened.length > 0 && Math.min(...weights.unread) > Math.max(...weights.opened), JSON.stringify(weights));
  check("one card per day, each with its heading", (await page.locator('[data-testid="wm-artifact-day"] .wm-dayh').count()) >= 2);
  const filled = await page.locator(".wm-frow").first().locator('.wm-fchips button[aria-pressed="true"]').evaluate((b) => getComputedStyle(b).backgroundColor);
  const accent = await page.evaluate(() => { const s = document.createElement("i"); s.style.color = "var(--accent)"; document.body.append(s); const c = getComputedStyle(s).color; s.remove(); return c; });
  check("the selected chip is filled with the accent (All, at first)", filled === accent, `${filled} vs ${accent}`);
  check("Clear filters is not there with no filter", (await page.getByRole("button", { name: "Clear filters" }).count()) === 0);
  await chip(page, "Type", "Files").click();
  check("…and is there once a chip is pressed", (await page.getByRole("button", { name: "Clear filters" }).count()) === 1);
  await page.getByRole("button", { name: "Clear filters" }).click();

  const title = page.locator('[data-testid="wm-artifact"] .wm-atitle').first();
  for (const how of ["Escape", "outside"]) {
    await title.focus();
    await title.click();
    await page.waitForSelector("dialog[data-testid='wm-artifact-context'][open]");
    const named = await page.locator("dialog[data-testid='wm-artifact-context']").evaluate((d) => document.getElementById(d.getAttribute("aria-labelledby")).textContent);
    check(`the Context panel is named by the artifact's title (${how})`, named.length > 0, named);
    if (how === "Escape") await page.keyboard.press("Escape");
    else await page.mouse.click(100, 400);
    await page.waitForFunction(() => !document.querySelector("dialog[data-testid='wm-artifact-context'][open]"));
    check(`${how === "Escape" ? "Esc" : "a click outside"} closes it and focus returns to the title`, await title.evaluate((e) => e === document.activeElement));
  }
  check("no page errors", errors.length === 0, errors.join(" | "));
  await ctx.close();

  for (const [name, open] of [["tab", openTab], ["all", (p) => openAll(p, true)]]) {
    const nctx = await browser.newContext({ viewport: NARROW, colorScheme: scheme, reducedMotion: "reduce" });
    const np = await nctx.newPage();
    await preparePage(np, { url: appUrl(baseURL), readySelector: '[data-screen="session"]', actions: open });
    const overflow = await np.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    check(`390 px (${name}): no sideways overflow`, overflow <= 0, `${overflow}px`);
    await nctx.close();
  }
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
        const app = await shoot(appUrl(baseURL), spec.app, false, '[data-screen="session"]');
        const mock = await shoot(`${baseURL}/${MOCKUP}`, spec.mock, true, "main.screen:not([hidden])");
        const stem = `wm-artifacts-${spec.id}-${scheme}`;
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
  process.stderr.write(`[visual:wm-artifacts] FAILED: ${e?.stack ?? e}\n`);
  process.exit(1);
});

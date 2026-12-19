#!/usr/bin/env node
/**
 * scripts/visual/wm-artifacts.mjs — the work-modes Artifacts screens (P3) beside the round-7 mockup, light and dark (layer 3, judgement; not a gate), and what only a real browser can say.
 *
 *   npm run visual:wm-artifacts       (builds the renderer first; run it on a Freestyle VM, not on the dev box)
 *
 * Each pair is the app (`?demo&desktop`: Envie's Artifacts tab pressed, or the Artifacts row of the rail) and `docs/superpowers/specs/work-modes/r7/app.html#artifacts` / `#artifacts-all`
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

import { NARROW, checksPage, main, narrowChecks, reporter, runSpecPairs } from "./wmPairs.mjs";

const MOCKUP = "docs/superpowers/specs/work-modes/r7/app.html";
const WIDE = { width: 1300, height: 1500 };
const report = reporter("wm-artifacts");
const { log, check } = report;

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

/** What a jsdom test cannot say: widths and alignment, the native dialog's Esc and light dismiss, focus return, overflow. */
async function browserChecks(browser, baseURL, scheme) {
  const { ctx, page, errors } = await checksPage(browser, baseURL, { viewport: { width: 1300, height: 900 }, scheme, open: (p) => openAll(p) });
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

  await narrowChecks(browser, baseURL, scheme, check, [["tab", openTab], ["all", (p) => openAll(p, true)]]);
}

main("wm-artifacts", () => runSpecPairs({ prefix: "wm-artifacts", mockup: MOCKUP, specs: SPECS, report, browserChecks, stemPrefix: "wm-artifacts" }));

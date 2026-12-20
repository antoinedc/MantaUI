#!/usr/bin/env node
/**
 * scripts/visual/wm-sheet-expand.mjs — the side panel's Expand / Collapse button (Sheet.tsx) in a real browser, light and dark, and what only a browser can say.
 *
 *   npm run visual:wm-sheet-expand      (builds the renderer first; run it on a Freestyle VM, not on the dev box)
 *
 * Opens Read on a report of Envie's Artifacts tab (`?demo&desktop`, its body replaced by a long markdown file) and shoots the whole window collapsed and expanded:
 * .visual-out/wm-sheet-expand-{collapsed,expanded}-{light,dark}.png.
 *
 * Also the artifact preview (`ArtifactPreview`, the overlay a file path opens): the same markdown file, collapsed and expanded, .visual-out/wm-sheet-expand-preview-{collapsed,expanded}-{light,dark}.png,
 * and its geometry, reading column, Esc and focus. (The conversation Artifacts panel needs a live chat session; its width rule is the same hook and is pinned by ArtifactPreview.expand.test.tsx.)
 *
 * Checks, per scheme: expanded, the panel's left edge is the main section's (the sidebar stays uncovered) and its right edge the window's; the text keeps a reading measure (the body is at
 * most 40rem wide, centred); the button toggles and keeps focus; Esc closes it from the expanded state and focus returns to what opened it (the Context panel's title); at 390 px expanded it is the whole window.
 */

import { NARROW, checksPage, main, reporter, shootPage, appUrl, withBrowser, OUT_DIR } from "./wmPairs.mjs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

const report = reporter("wm-sheet-expand");
const { log, check } = report;
const WIDE = { width: 1300, height: 900 };

const MARKDOWN = [
  "# Reader timeouts: round 2 findings",
  "",
  "The Instagram timeouts were **not** caused by the early-exit change. About 1 in 10 profile reads stall in the reader before the page body arrives, and the browser fallback then starts from scratch.",
  "",
  "## What we measured",
  "",
  "- 412 profile reads over three days; 39 stalled (9.5%).",
  "- Every stall had a response header and no body for longer than the 8 s limit.",
  "- The fallback adds a median 11 s, so a stalled read costs about 19 s end to end.",
  "",
  "## What to do",
  "",
  "1. Cancel the old body before the browser fallback starts, so the two never race.",
  "2. Lower the body limit to 5 s for profile pages (their bodies are small).",
  "3. Report a stalled read as “waiting”, not “failed”, until the fallback has also finished.",
  "",
  "A longer paragraph, to show how lines break at a width where a markdown file is readable: the reader keeps one connection per host, so a stalled body on one profile also delays the next read of the same host. That is why the stalls come in groups of two or three in the log, and why the early-exit change looked guilty: it shortened the gap between reads, which made the groups easier to see.",
  "",
  "## Next",
  "",
  "Round 3 is one change, in the reader, with a test that stalls a body on purpose.",
].join("\n");

/** Envie's Artifacts tab, with the report's body replaced by the long markdown, then its Read button. */
const openRead = async (page) => {
  await page.waitForSelector('[data-testid="wm-project-card"]', { state: "visible", timeout: 30_000 });
  await page.evaluate((md) => {
    const get = window.api.artifactsGet.bind(window.api);
    window.api.artifactsGet = async (a) => {
      const r = await get(a);
      return a.id === "art_a4" ? { ...r, body: md } : r;
    };
  }, MARKDOWN);
  await page.locator('[data-testid="wm-project-card"][data-slug="envie"]').click();
  await page.waitForSelector('[data-testid="wm-project-bar"]', { state: "visible" });
  await page.locator('[data-testid="wm-project-bar"] nav button', { hasText: /^Artifacts$/ }).click();
  await page.waitForSelector('[data-screen="wm-artifacts-project"] [data-testid="wm-artifact"]', { state: "visible" });
  const row = page.locator('[data-testid="wm-artifact"]', { hasText: "Reader timeouts: round 2 findings" });
  await row.locator(".wm-abtn", { hasText: "Read" }).click();
  await page.waitForSelector("dialog[data-testid='wm-artifact-read'][open] .wm-sheet-body", { state: "visible" });
  await page.waitForFunction(() => document.querySelector("dialog[data-testid='wm-artifact-read'] .wm-sheet-body")?.textContent?.includes("Round 3 is one change"));
};
const dlg = "dialog[data-testid='wm-artifact-read']";
const expandBtn = (page) => page.locator(`${dlg} .wm-sheet-expand`);

const PREVIEW_PATH = "/home/dev/outbox/reader-timeouts.md";
/** Open the artifact preview on the markdown file: the box's /api/peek is answered by the page itself (HEAD for the size guard, then GET). */
const openPreview = async (page) => {
  await page.waitForSelector('[data-testid="wm-project-card"]', { state: "visible", timeout: 30_000 });
  await page.route("**/api/peek**", (route) => {
    const body = route.request().method() === "HEAD" ? "" : MARKDOWN;
    return route.fulfill({ status: 200, contentType: "text/markdown", headers: { "content-length": String(Buffer.byteLength(MARKDOWN)) }, body });
  });
  await page.evaluate((path) => {
    localStorage.setItem("manta_server", location.origin);
    window.dispatchEvent(new CustomEvent("manta-preview-path", { detail: { path } }));
  }, PREVIEW_PATH);
  await page.waitForSelector('[data-testid="artifact-preview-text"]', { state: "visible", timeout: 15_000 });
};
const pv = "[role='dialog'][aria-label^='Preview']";
const pvExpand = (page) => page.locator(`${pv} button[aria-label='Expand'], ${pv} button[aria-label='Collapse']`);

async function shootPreview(browser, baseURL, scheme, expanded) {
  const { png } = await shootPage(browser, {
    url: appUrl(baseURL),
    viewport: WIDE,
    scheme,
    ready: '[data-screen="session"]',
    actions: async (p) => {
      await openPreview(p);
      if (expanded) await pvExpand(p).click();
      await p.waitForTimeout(300);
      await p.mouse.move(0, 0);
    },
    region: { union: ["body"] },
    label: `preview ${expanded ? "expanded" : "collapsed"} ${scheme}`,
  });
  await writeFile(join(OUT_DIR, `wm-sheet-expand-preview-${expanded ? "expanded" : "collapsed"}-${scheme}.png`), png);
}

async function previewChecks(browser, baseURL, scheme) {
  log(`artifact preview checks (${scheme})`);
  const { ctx, page, errors } = await checksPage(browser, baseURL, { viewport: WIDE, scheme, open: openPreview });
  const geo = () =>
    page.evaluate((sel) => {
      const root = document.querySelector(sel);
      const card = root.querySelector("[data-expanded]") ?? root.querySelector(".max-w-\\[560px\\]");
      const c = card.getBoundingClientRect();
      const m = document.querySelector("main").getBoundingClientRect();
      const s = document.querySelector("aside[data-testid='sidebar'], nav.wm-side")?.getBoundingClientRect();
      const t = root.querySelector("[data-testid='artifact-preview-text']").getBoundingClientRect();
      const pre = root.querySelector("pre");
      return { cl: Math.round(c.left), cr: Math.round(c.right), ct: Math.round(c.top), cb: Math.round(c.bottom), ml: Math.round(m.left), sr: s ? Math.round(s.right) : null, tw: Math.round(t.width), tl: Math.round(t.left), iw: innerWidth, ih: innerHeight, rem: parseFloat(getComputedStyle(document.documentElement).fontSize), wrap: getComputedStyle(pre).whiteSpace, scrolls: pre.scrollWidth > pre.clientWidth + 1, expanded: card.hasAttribute("data-expanded") };
    }, pv);
  const before = await geo();
  check("preview collapsed: the 560 px card, not expanded", !before.expanded && before.cr - before.cl <= 560, `${before.cl}–${before.cr}`);
  await pvExpand(page).focus();
  await page.keyboard.press("Enter");
  await page.waitForTimeout(300);
  const g = await geo();
  check("preview expanded: its left edge is the main section's, its right the window's, full height", Math.abs(g.cl - g.ml) <= 1 && g.cr === g.iw && g.ct === 0 && g.cb === g.ih, `${g.cl}–${g.cr} (main ${g.ml}), ${g.ct}–${g.cb}/${g.ih}`);
  check("preview expanded: the sidebar is not under the card", g.sr == null || g.cl >= g.sr - 1, `sidebar right ${g.sr}, card left ${g.cl}`);
  check("preview expanded: the markdown is one column of at most 40rem, centred, wrapped (no sideways scroll)", g.tw <= 40 * g.rem + 1 && g.wrap === "pre-wrap" && !g.scrolls && Math.abs(g.tl - g.cl - (g.cr - g.cl - g.tw) / 2) <= 2, `${g.tw}px, ${g.wrap}, scrolls=${g.scrolls}`);
  check("preview: the button is named Collapse and kept focus", (await pvExpand(page).getAttribute("aria-label")) === "Collapse" && (await pvExpand(page).evaluate((e) => e === document.activeElement)));
  await page.keyboard.press("Escape");
  await page.waitForFunction((sel) => !document.querySelector(sel), pv);
  check("preview: Esc closes it from the expanded state", true);
  await page.evaluate((path) => window.dispatchEvent(new CustomEvent("manta-preview-path", { detail: { path } })), PREVIEW_PATH);
  await page.waitForSelector('[data-testid="artifact-preview-text"]', { state: "visible" });
  check("preview: reopened, it is still expanded (remembered for the session)", (await pvExpand(page).getAttribute("aria-label")) === "Collapse");
  await pvExpand(page).click();
  const back = await geo();
  check("preview: collapsed again, it is the card", !back.expanded && back.cr - back.cl <= 560, `${back.cl}–${back.cr}`);
  check("preview: no page errors", errors.length === 0, errors.join(" | "));
  await ctx.close();
}

async function shoot(browser, baseURL, scheme, expanded) {
  const { png } = await shootPage(browser, {
    url: appUrl(baseURL),
    viewport: WIDE,
    scheme,
    ready: '[data-screen="session"]',
    actions: async (p) => {
      await openRead(p);
      if (expanded) await expandBtn(p).click();
      await p.waitForTimeout(300);
      await p.mouse.move(0, 0);
    },
    region: { union: ["body"] },
    label: `${expanded ? "expanded" : "collapsed"} ${scheme}`,
  });
  await writeFile(join(OUT_DIR, `wm-sheet-expand-${expanded ? "expanded" : "collapsed"}-${scheme}.png`), png);
}

async function browserChecks(browser, baseURL, scheme) {
  log(`browser checks (${scheme})`);
  const { ctx, page, errors } = await checksPage(browser, baseURL, { viewport: WIDE, scheme, open: openRead });
  const geo = () =>
    page.evaluate((sel) => {
      const d = document.querySelector(sel).getBoundingClientRect();
      const m = document.querySelector("main").getBoundingClientRect();
      const s = document.querySelector("aside[data-testid='sidebar'], nav.wm-side")?.getBoundingClientRect();
      const body = document.querySelector(`${sel} .wm-sheet-body`).getBoundingClientRect();
      const h1 = document.querySelector(`${sel} h1`).getBoundingClientRect();
      return { dl: Math.round(d.left), dr: Math.round(d.right), dt: Math.round(d.top), db: Math.round(d.bottom), ml: Math.round(m.left), sr: s ? Math.round(s.right) : null, bw: Math.round(body.width), bl: Math.round(body.left), tl: Math.round(h1.left), iw: innerWidth, ih: innerHeight, rem: parseFloat(getComputedStyle(document.documentElement).fontSize) };
    }, dlg);
  const before = await geo();
  check("collapsed it is the side column (500 px wide, at the window's right)", before.dr === before.iw && before.dr - before.dl === 500, `${before.dl}–${before.dr}`);
  check("the button is named Expand", (await expandBtn(page).getAttribute("aria-label")) === "Expand");
  await expandBtn(page).focus();
  await page.keyboard.press("Enter");
  await page.waitForTimeout(400);
  const g = await geo();
  check("expanded, its left edge is the main section's", Math.abs(g.dl - g.ml) <= 1, `panel ${g.dl} · main ${g.ml}`);
  check("expanded, it reaches the window's right edge and full height", g.dr === g.iw && g.dt === 0 && g.db === g.ih, `${g.dr}/${g.iw}, ${g.dt}–${g.db}/${g.ih}`);
  check("expanded, it does not cover the sidebar", g.sr == null || g.dl >= g.sr - 1, `sidebar right ${g.sr}, panel left ${g.dl}`);
  check("expanded, the panel is wider than the side column", g.dr - g.dl > 500, `${g.dr - g.dl}px`);
  check("the text keeps a reading measure: at most 40rem, centred in the panel", g.bw <= 40 * g.rem + 1 && Math.abs(g.bl - g.dl - (g.dr - g.dl - g.bw) / 2) <= 2, `${g.bw}px, left gap ${g.bl - g.dl}`);
  check("the title lines up with the body text (the body has 24px of padding of its own)", Math.abs(g.tl - (g.bl + 24)) <= 1, `title ${g.tl}, text ${g.bl + 24}`);
  check("the button is named Collapse and kept focus (Enter on it)", (await expandBtn(page).getAttribute("aria-label")) === "Collapse" && (await expandBtn(page).evaluate((e) => e === document.activeElement)));
  await page.keyboard.press("Escape");
  await page.waitForFunction((sel) => !document.querySelector(`${sel}[open]`), dlg);
  check("Esc closes the Read panel from the expanded state", await page.evaluate((sel) => !document.querySelector(sel).open, dlg));
  // Focus return: the Read button is replaced when the row is marked seen (the collapsed panel loses focus to the page the same way, so that is not this change's), so the check is on the Context panel,
  // whose invoker (the title) stays.
  const title = page.locator('[data-testid="wm-artifact"] .wm-atitle').first();
  await title.focus();
  await title.click();
  await page.waitForSelector("dialog[data-testid='wm-artifact-context'][open]");
  const ctxExpand = page.locator("dialog[data-testid='wm-artifact-context'] .wm-sheet-expand");
  check("another kind of panel (Context) starts as the side column, not expanded", (await ctxExpand.getAttribute("aria-label")) === "Expand");
  await ctxExpand.click();
  const ctxGeo = await page.evaluate(() => { const d = document.querySelector("dialog[data-testid='wm-artifact-context']").getBoundingClientRect(); return { l: Math.round(d.left), main: Math.round(document.querySelector("main").getBoundingClientRect().left) }; });
  check("the Context panel expands over the main area too", Math.abs(ctxGeo.l - ctxGeo.main) <= 1, JSON.stringify(ctxGeo));
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => !document.querySelector("dialog[data-testid='wm-artifact-context'][open]"));
  check("Esc closes it from the expanded state and focus returns to the title that opened it", await title.evaluate((e) => e === document.activeElement));
  await page.locator('[data-testid="wm-artifact"]', { hasText: "Reader timeouts: round 2 findings" }).locator(".wm-abtn").first().focus();
  await page.keyboard.press("Enter");
  await page.waitForSelector(`${dlg}[open]`);
  check("reopened, it is still expanded (remembered for the session)", (await expandBtn(page).getAttribute("aria-label")) === "Collapse");
  await expandBtn(page).click();
  await page.waitForTimeout(400);
  const back = await geo();
  check("collapsed again, it is the side column", back.dr - back.dl === 500, `${back.dl}–${back.dr}`);
  check("no page errors", errors.length === 0, errors.join(" | "));
  await ctx.close();

  const n = await checksPage(browser, baseURL, { viewport: NARROW, scheme, open: openRead });
  await expandBtn(n.page).click();
  await n.page.waitForTimeout(400);
  const ng = await n.page.evaluate((sel) => { const d = document.querySelector(sel).getBoundingClientRect(); return { l: Math.round(d.left), r: Math.round(d.right), iw: innerWidth, over: document.documentElement.scrollWidth - document.documentElement.clientWidth }; }, dlg);
  check("390 px, expanded: the panel is the whole window and nothing overflows sideways", ng.l === 0 && ng.r === ng.iw && ng.over <= 0, JSON.stringify(ng));
  await n.ctx.close();
}

main("wm-sheet-expand", async () => {
  await withBrowser("package.json", async (browser, baseURL) => {
    for (const scheme of ["light", "dark"]) {
      for (const expanded of [false, true]) await shoot(browser, baseURL, scheme, expanded);
      for (const expanded of [false, true]) await shootPreview(browser, baseURL, scheme, expanded);
      await browserChecks(browser, baseURL, scheme);
      await previewChecks(browser, baseURL, scheme);
    }
  });
  if (report.failures.length) throw new Error(`${report.failures.length} browser check(s) failed: ${report.failures.join("; ")}`);
});

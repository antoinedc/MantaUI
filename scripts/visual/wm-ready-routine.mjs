#!/usr/bin/env node
/**
 * scripts/visual/wm-ready-routine.mjs — Ready for you with routine reports (`&wmroutinerows&wmschedules`), light and dark, and what only a real browser can say.
 *
 *   npm run visual:wm-ready-routine       (builds the renderer first; run it on a Freestyle VM, not on the dev box)
 *
 * Shots (.visual-out/wm-ready-routine-<id>-<scheme>.png): `ready` is Home's Ready for you with two routine reports (each leads with its routine's name, the report's title under it),
 * `artifacts` the global Artifacts screen's cards. Checks, per scheme: the title and Read of a routine row each open the run's report page; nothing in the row overflows sideways; no page errors.
 */

import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { OUT_DIR, main, reporter, shootPage, withBrowser, appUrl, APP_READY, checksPage } from "./wmPairs.mjs";

const report = reporter("wm-ready-routine");
const { log, check } = report;
const WIDE = { width: 1300, height: 1100 };
const EXTRA = "&wmroutinerows&wmschedules";
const READY = '[data-testid="wm-ready"]';
const ROW = '[data-testid="wm-artifact"][data-id="art_rt1"]';
const home = (page) => page.waitForSelector(`${READY} ${ROW}`, { state: "visible", timeout: 30_000 });
const openAll = async (page) => {
  await page.waitForSelector('[data-testid="wm-project-card"]', { state: "visible", timeout: 30_000 });
  await page.locator("nav.wm-side button", { hasText: /^Artifacts/ }).click();
  await page.waitForSelector(`[data-screen="wm-artifacts-all"] ${ROW}`, { state: "visible" });
  await page.mouse.move(0, 0);
};

async function shoot(browser, baseURL, id, scheme, open, region) {
  const { png } = await shootPage(browser, { url: appUrl(baseURL, EXTRA), viewport: WIDE, scheme, ready: APP_READY, actions: open, region, label: id });
  await writeFile(join(OUT_DIR, `wm-ready-routine-${id}-${scheme}.png`), png);
  log(`shot ${id} (${scheme})`);
}

async function browserChecks(browser, baseURL, scheme) {
  for (const [name, target] of [["title", `${ROW} .wm-atitle`], ["Read", `${ROW} .wm-abtn`]]) {
    const { ctx, page, errors } = await checksPage(browser, baseURL, { viewport: WIDE, scheme, open: home, extra: EXTRA });
    const lead = await page.locator(`${ROW} .wm-atitle`).textContent();
    check(`${name} (${scheme}): the row leads with the routine's name`, lead === "Daily Ronda pulse", lead);
    await page.locator(target).click();
    const opened = await page.waitForSelector('[data-screen="wm-routine-report"] [data-testid="wm-report"]', { state: "visible", timeout: 10_000 }).then(() => true, () => false);
    check(`${name} (${scheme}): opens the run's report page`, opened);
    check(`${name} (${scheme}): no page errors`, errors.length === 0, errors.join(" | "));
    await ctx.close();
  }
  const { ctx, page } = await checksPage(browser, baseURL, { viewport: WIDE, scheme, open: home, extra: EXTRA });
  const over = await page.evaluate((sel) => [...document.querySelectorAll(sel)].filter((r) => r.scrollWidth > r.clientWidth + 1).length, `${READY} .wm-arow`);
  check(`rows (${scheme}): nothing overflows sideways`, over === 0, `${over} rows`);
  await ctx.close();
}

main("wm-ready-routine", async () => {
  await withBrowser("docs/superpowers/specs/work-modes/r9/app.html", async (browser, baseURL) => {
    for (const scheme of ["light", "dark"]) {
      await shoot(browser, baseURL, "ready", scheme, home, READY);
      await shoot(browser, baseURL, "artifacts", scheme, openAll, '[data-screen="wm-artifacts-all"]');
      await browserChecks(browser, baseURL, scheme);
    }
  });
  if (report.failures.length) throw new Error(`${report.failures.length} browser check(s) failed: ${report.failures.join("; ")}`);
});

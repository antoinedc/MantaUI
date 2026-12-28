#!/usr/bin/env node
/**
 * scripts/visual/wm-routines-page.mjs — the Routines page and the sidebar's Routines row on the demo box, light and dark.
 *
 *   npm run visual:wm-routines       (builds the renderer first; run it on a Freestyle VM, not on the dev box)
 *
 * The demo is `?demo&desktop&wmschedules` (the mockup's thirteen routines, three with an unread report). Screenshots go to .visual-out/wm-routines-<state>-<scheme>.png:
 *
 *   page     the page opened from the rail: the search box, the Unread card first, then one card per project
 *   search   the same with "ronda" typed in the search box
 *   sidebar  the sidebar, "Routines" with its unread count
 *   routine, routine-narrow   the first routine's own page, at 1300 and at 390 px
 *
 * Checks (per scheme): the rail row is called Routines and carries the unread count (3); the page's title is Routines; the Unread card comes first and holds the three unread routines;
 * the search box is a named search field and typing narrows the list; on a routine's page each row's text has the row's width and each logo a gap after it; no page errors.
 */

import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { MOCKUP_R9, NARROW, OUT_DIR, main, openRoutinesList, resultReporter, shootPage, withBrowser, appUrl, APP_READY, checksPage } from "./wmPairs.mjs";

const report = resultReporter("wm-routines");
const { log, check } = report;
const WIDE = { width: 1300, height: 1000 };
const DEMO = "&wmschedules";
const SCREEN = '[data-screen="wm-schedules"]';

const openRoutines = async (page) => {
  await page.waitForSelector('[data-testid="wm-project-card"]', { state: "visible", timeout: 30_000 });
  await openRoutinesList(page);
  await page.waitForSelector(`${SCREEN} [data-testid="wm-schedule-row"]`, { state: "visible" });
  await page.mouse.move(0, 0);
};
const typeQuery = (text) => async (page) => {
  await openRoutines(page);
  await page.locator(`${SCREEN} input[type="search"]`).fill(text);
  await page.mouse.move(0, 0);
};
const openRoutine = async (page) => {
  await openRoutines(page);
  await page.locator(`${SCREEN} [data-testid="wm-schedule-row"]`).first().click();
  await page.waitForSelector('.wm-schedule [data-testid="wm-schedule-next"]', { state: "visible" });
  await page.mouse.move(0, 0);
};

const SHOTS = [
  { id: "page", open: openRoutines, region: "body" },
  { id: "search", open: typeQuery("ronda"), region: "body" },
  { id: "sidebar", open: openRoutines, region: '[data-testid="sidebar"]' },
  { id: "routine", open: openRoutine, region: "body" },
  { id: "routine-narrow", open: openRoutine, region: "body", viewport: NARROW },
];

/** A routine's page: no row is squeezed into a narrow column (its text is on normal lines), and every logo has 8px before the words. */
async function routineRows(browser, baseURL, scheme) {
  for (const viewport of [WIDE, NARROW]) {
    const { ctx, page, errors } = await checksPage(browser, baseURL, { viewport, scheme, extra: DEMO, open: openRoutine });
    const at = `${viewport.width} px (routine)`;
    const r = await page.evaluate(() => {
      const width = (e) => e.getBoundingClientRect().width;
      const rows = [...document.querySelectorAll(".wm-schedule .wm-card > .wm-srow")];
      const lines = (e) => { const g = document.createRange(); g.selectNodeContents(e); return new Set([...g.getClientRects()].map((b) => Math.round(b.bottom))).size; };
      return {
        rows: rows.length,
        nextLines: lines(document.querySelector('[data-testid="wm-schedule-next"] .wm-run-when')),
        squeezed: rows.filter((e) => { const small = e.querySelector("small"); return small && lines(small) > 1 && width(small) < width(e) / 2; }).length,
        gaps: [...document.querySelectorAll(".wm-schedule .wm-card .wm-logo")].map((l) => Math.round(l.parentElement.querySelector(".wm-run-when").getClientRects()[0].left - l.getBoundingClientRect().right)),
      };
    });
    check(`${at}: the rows' text is on normal lines`, r.rows > 1 && r.nextLines === 1 && r.squeezed === 0, JSON.stringify(r));
    check(`${at}: every logo has a gap before the date`, r.gaps.length > 1 && r.gaps.every((g) => g >= 8), JSON.stringify(r.gaps));
    check(`${at}: no page errors`, errors.length === 0, errors.join(" | "));
    await ctx.close();
  }
}

async function browserChecks(browser, baseURL, scheme) {
  log(`browser checks (${scheme})`);
  const { ctx, page, errors } = await checksPage(browser, baseURL, { viewport: WIDE, scheme, extra: DEMO, open: openRoutines });
  const rail = await page.locator("nav.wm-side button", { hasText: /^Routines/ }).first().evaluate((b) => ({ text: b.textContent, count: b.querySelector(".wm-cnt")?.textContent ?? null }));
  check("the rail row is Routines with the unread count", /^Routines/.test(rail.text) && rail.count === "3", JSON.stringify(rail));
  check("no Schedules left on the page or in the rail", !(await page.evaluate(() => /Schedules/.test(document.body.innerText))));
  const title = await page.locator(`${SCREEN} h1`).textContent();
  check("the page's title is Routines", title === "Routines", title);
  const unread = await page.locator(`${SCREEN} section`).first().evaluate((s) => ({ label: s.getAttribute("aria-label"), rows: s.querySelectorAll('[data-testid="wm-schedule-row"]').length }));
  check("the Unread card is first and holds the three unread routines", unread.label === "Unread" && unread.rows === 3, JSON.stringify(unread));
  const search = page.locator(`${SCREEN} input[type="search"]`);
  check("the search box is a search field with a visible label", (await search.getAttribute("id")) != null && (await page.locator(`${SCREEN} label.wm-flab`, { hasText: "Search" }).count()) === 1);
  await search.fill("disk");
  const rows = await page.locator(`${SCREEN} [data-testid="wm-schedule-row"]`).count();
  check("typing narrows the list", rows === 1, `${rows} rows`);
  await search.focus();
  const outline = await search.evaluate((e) => getComputedStyle(e).outlineStyle);
  check("the focused search box shows a focus ring", outline !== "none", outline);
  check("no page errors", errors.length === 0, errors.join(" | "));
  await ctx.close();
}

main("wm-routines", async () => {
  await withBrowser(MOCKUP_R9, async (browser, baseURL) => {
    for (const scheme of ["light", "dark"]) {
      for (const s of SHOTS) {
        const shot = await shootPage(browser, { url: appUrl(baseURL, DEMO), viewport: s.viewport ?? WIDE, scheme, ready: APP_READY, actions: s.open, region: s.region, label: `${s.id} ${scheme}` });
        await writeFile(join(OUT_DIR, `wm-routines-${s.id}-${scheme}.png`), shot.png);
        log(`wm-routines-${s.id}-${scheme}.png  ${Math.round(shot.box.width)}×${Math.round(shot.box.height)}`);
      }
      await browserChecks(browser, baseURL, scheme);
      await routineRows(browser, baseURL, scheme);
    }
  });
  report.finish();
});

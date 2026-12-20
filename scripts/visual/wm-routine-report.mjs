#!/usr/bin/env node
/**
 * scripts/visual/wm-routine-report.mjs — the routine report page (a run of a schedule, read as a page) on the demo box, light and dark, and what only a real browser can say.
 *
 *   npm run visual:wm-routine-report       (builds the renderer first; run it on a Freestyle VM, not on the dev box)
 *
 * The page is the Schedules page with a run selected, opened the way a person does: the rail's Schedules, "Daily ronda pulse", a run row. The demo is `?demo&desktop&wmschedules` (the Ronda pulse's six
 * runs; the newest is a real-shaped report: `work/routineReportFixtures.ts`); `&wmrun=long|running|needs` makes the newest run a longer report, a run that is running, or one that needs you.
 * Screenshots go to .visual-out/wm-routine-report-<state>-<scheme>.png:
 *
 *   report    run #53, findings: title, run line, summary, the markdown with its tables, problems, the sent line, memory; the composer docked under it
 *   long      the same with a longer report, scrolled to the end (the composer stays at the bottom)
 *   nothing   run #48, nothing to report
 *   failed    run #49, failed and folded into #51
 *   replaces  run #51, "Replaces #50, #49 you hadn't read" and its chat line
 *   running   the newest run, running
 *   needs     the newest run, waiting for the person
 *   narrow    run #53 at 390 px
 *
 * Checks (per scheme): the composer is docked at the bottom of the window whatever the report's length; a table wider than its column scrolls inside its own named, keyboard-focusable region and the
 * page does not scroll sideways; nothing overflows at 390 px; the heading takes focus when a run opens; no page errors.
 */

import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { MOCKUP_R9, NARROW, OUT_DIR, main, reporter, shootPage, withBrowser, appUrl, APP_READY, checksPage } from "./wmPairs.mjs";

const report = reporter("wm-routine-report");
const { log, check } = report;
const WIDE = { width: 1300, height: 1000 };
const DEMO = "&wmschedules";
const SCREEN = '[data-screen="wm-routine-report"]';

/** Schedules → Daily ronda pulse → the n-th run row (0 = the newest). */
const openRun = (n) => async (page) => {
  await page.waitForSelector('[data-testid="wm-project-card"]', { state: "visible", timeout: 30_000 });
  const menu = page.locator('.wm-top [aria-label="Menu"]');
  if (await menu.isVisible()) {
    await menu.click();
    await page.locator("dialog.wm-drawer[open] nav.wm-side button", { hasText: /^Schedules/ }).click();
  } else {
    await page.locator("nav.wm-side button", { hasText: /^Schedules/ }).click();
  }
  await page.locator('[data-testid="wm-schedule-row"]', { hasText: "Daily Ronda pulse" }).click();
  await page.locator('[data-testid="wm-schedule-run"]').nth(n).click();
  await page.waitForSelector(`${SCREEN} h1`, { state: "visible" });
  await page.waitForSelector(`${SCREEN} [data-testid="wm-report"]`, { state: "visible" });
  await page.mouse.move(0, 0);
};

const toEnd = async (page) => {
  await page.evaluate(() => {
    const s = document.querySelector('[data-screen="wm-routine-report"]');
    s.scrollTop = s.scrollHeight;
  });
  await page.waitForTimeout(200);
};

const SHOTS = [
  { id: "report", extra: DEMO, open: openRun(0), viewport: { width: 1300, height: 1500 } },
  { id: "long", extra: `${DEMO}&wmrun=long`, open: async (p) => { await openRun(0)(p); await toEnd(p); }, viewport: WIDE },
  { id: "nothing", extra: DEMO, open: openRun(5), viewport: WIDE },
  { id: "failed", extra: DEMO, open: openRun(4), viewport: WIDE },
  { id: "replaces", extra: DEMO, open: openRun(2), viewport: WIDE },
  { id: "running", extra: `${DEMO}&wmrun=running`, open: openRun(0), viewport: WIDE },
  { id: "needs", extra: `${DEMO}&wmrun=needs`, open: openRun(0), viewport: WIDE },
  { id: "narrow", extra: DEMO, open: openRun(0), viewport: NARROW },
];

async function browserChecks(browser, baseURL, scheme) {
  log(`browser checks (${scheme})`);
  // a long report: the composer is docked at the bottom of the window, at the top of the page too
  const { ctx, page, errors } = await checksPage(browser, baseURL, { viewport: WIDE, scheme, extra: `${DEMO}&wmrun=long`, open: openRun(0) });
  const dockGap = () => page.evaluate(() => Math.round(innerHeight - document.querySelector(".wm-rr-dock").getBoundingClientRect().bottom));
  const gapTop = await dockGap();
  check("the composer is docked at the bottom of the window with the report unscrolled", Math.abs(gapTop) <= 2, `${gapTop}px`);
  await toEnd(page);
  const gapEnd = await dockGap();
  check("…and still there at the end of a long report", Math.abs(gapEnd) <= 2, `${gapEnd}px`);
  const scrolls = await page.evaluate(() => document.querySelector('[data-screen="wm-routine-report"]').scrollHeight > innerHeight + 50);
  check("a long report scrolls the page, not the composer", scrolls);

  // the table is its own scroller, focusable and named; the page does not scroll sideways
  const tables = await page.evaluate(() => [...document.querySelectorAll('.wm-rmd [role="region"]')].map((r) => ({ label: r.getAttribute("aria-label"), tab: r.tabIndex, overflowX: getComputedStyle(r).overflowX })));
  check("every table is a named, focusable scroller", tables.length >= 2 && tables.every((t) => t.label === "Table" && t.tab === 0 && t.overflowX === "auto"), JSON.stringify(tables));
  await page.evaluate(() => {
    const t = document.querySelector(".wm-rmd table");
    for (const th of t.querySelectorAll("th")) th.style.minWidth = "420px"; // wider than the column
  });
  const sideways = await page.evaluate(() => {
    const r = document.querySelector('.wm-rmd [role="region"]');
    return { scrolls: r.scrollWidth > r.clientWidth, page: document.documentElement.scrollWidth - document.documentElement.clientWidth, screen: document.querySelector('[data-screen="wm-routine-report"]').scrollWidth - document.querySelector('[data-screen="wm-routine-report"]').clientWidth };
  });
  check("a table wider than the column scrolls inside its own box", sideways.scrolls, JSON.stringify(sideways));
  check("…and the page itself does not scroll sideways", sideways.page <= 0 && sideways.screen <= 0, JSON.stringify(sideways));
  await page.locator('.wm-rmd [role="region"]').first().focus();
  check("…and a keyboard can reach it", await page.evaluate(() => document.activeElement?.getAttribute("role") === "region"));
  check("no page errors", errors.length === 0, errors.join(" | "));
  await ctx.close();

  // a run that didn't finish says why in red: the reason's colour is the danger token, not the page's grey
  const failed = await checksPage(browser, baseURL, { viewport: WIDE, scheme, extra: DEMO, open: openRun(4) });
  const colours = await failed.page.evaluate(() => {
    const probe = document.createElement("i");
    probe.style.color = "var(--danger)";
    document.body.append(probe);
    const danger = getComputedStyle(probe).color;
    probe.remove();
    return { reason: getComputedStyle(document.querySelector(".wm-rsum")).color, danger };
  });
  check("a failed run's reason is drawn in the danger colour", colours.reason === colours.danger, JSON.stringify(colours));
  await failed.ctx.close();

  // the heading takes focus when a run opens (Previous moves to another run: the same)
  const c2 = await checksPage(browser, baseURL, { viewport: WIDE, scheme, extra: DEMO, open: openRun(0) });
  check("the heading has focus when the page opens", await c2.page.evaluate(() => document.activeElement?.tagName === "H1"));
  await c2.page.getByRole("button", { name: /Previous/ }).click();
  await c2.page.waitForFunction(() => document.querySelector(".wm-rwhen")?.textContent?.startsWith("Run #52"));
  check("Previous moves to run #52 and the heading has focus again", await c2.page.evaluate(() => document.activeElement?.tagName === "H1"));
  await c2.ctx.close();

  const c3 = await checksPage(browser, baseURL, { viewport: NARROW, scheme, extra: DEMO, open: openRun(0) });
  const overflow = await c3.page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  check("390 px: no sideways overflow", overflow <= 0, `${overflow}px`);
  const inside = await c3.page.evaluate(() => [...document.querySelectorAll('.wm-top-rr button, .wm-rr-btns *')].every((e) => e.getBoundingClientRect().right <= innerWidth + 1));
  check("390 px: the top bar's buttons and the schedule's controls are inside the window", inside);
  await c3.ctx.close();
}

main("wm-routine-report", async () => {
  await withBrowser(MOCKUP_R9, async (browser, baseURL) => {
    for (const scheme of ["light", "dark"]) {
      for (const s of SHOTS) {
        const shot = await shootPage(browser, { url: appUrl(baseURL, s.extra), viewport: s.viewport, scheme, ready: APP_READY, actions: s.open, region: "body", label: `${s.id} ${scheme}` });
        await writeFile(join(OUT_DIR, `wm-routine-report-${s.id}-${scheme}.png`), shot.png);
        log(`wm-routine-report-${s.id}-${scheme}.png  ${Math.round(shot.box.width)}×${Math.round(shot.box.height)}`);
      }
      await browserChecks(browser, baseURL, scheme);
    }
  });
  if (report.failures.length) throw new Error(`${report.failures.length} browser check(s) failed: ${report.failures.join("; ")}`);
});


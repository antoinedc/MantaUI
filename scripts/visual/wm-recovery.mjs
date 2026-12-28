#!/usr/bin/env node
/**
 * scripts/visual/wm-recovery.mjs — the failed-tasks mockup's four cases on the demo box's Envie page (`?demo&desktop&wmrecovery=<case>`; `api/demoRecovery.ts`), light and dark, wide and phone width:
 * the Recovering row, the one question, and the line left after an answer. It asserts that the words are never cut and nothing overflows sideways.
 *
 *   npm run build && node scripts/visual/wm-recovery.mjs      Images go to .visual-out/wm-recovery-*.png.
 */

import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { OUT_DIR, checksPage, main, openRoutinesList, reporter, withBrowser, MOCKUP_R9 } from "./wmPairs.mjs";

const report = reporter("wm-recovery");
const { log, check } = report;
const CASES = ["folder", "refused", "restart", "sent"];
const VIEWS = { wide: { width: 1200, height: 1400 }, phone: { width: 390, height: 1400 } };

const open = async (page) => {
  await page.locator('[data-testid="wm-project-card"][data-slug="envie"]').click();
  await page.waitForSelector('[data-testid="wm-activity"] .wm-rec-line', { state: "visible" });
  await page.mouse.move(0, 0);
};

main("wm-recovery", async () => {
  await withBrowser(MOCKUP_R9, async (browser, baseURL) => {
    for (const scheme of ["light", "dark"]) {
      for (const [width, viewport] of Object.entries(VIEWS)) {
        for (const name of CASES) {
          const { ctx, page, errors } = await checksPage(browser, baseURL, { viewport, scheme, open, extra: `&wmrecovery=${name}` });
          const id = `${name}-${width}-${scheme}`;
          await writeFile(join(OUT_DIR, `wm-recovery-${id}.png`), await page.screenshot());
          const cut = await page.evaluate(() => [...document.querySelectorAll(".wm-rec-line, .wm-ask-q, .wm-ask-about, .wm-opt small")].filter((e) => e.scrollWidth > e.clientWidth + 1).length);
          const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
          check(`${id}: nothing is cut or overflows`, cut === 0 && overflow <= 0, `${cut} cut, ${overflow}px`);
          check(`${id}: no Failed anywhere`, (await page.locator('.wm-logo[aria-label="Failed"]').count()) === 0);
          if (name !== "restart") {
            await page.locator('[data-testid="wm-decision"] .wm-ask-f button').first().click();
            await page.waitForSelector(".wm-done-row", { state: "visible", timeout: 5000 });
            const said = await page.locator(".wm-done-row").textContent();
            check(`${id}: the answer leaves its line`, said.startsWith("Answer sent"), said);
          }
          check(`${id}: no page errors`, errors.length === 0, errors.join("; "));
          log(`${id} shot`);
          await ctx.close();
        }
        // Routines: a recovering and an asked-about schedule, no Failed filter, nothing red
        const routines = async (page) => {
          await openRoutinesList(page);
          await page.waitForSelector('[data-testid="wm-schedule-list"]', { state: "visible" });
        };
        const { ctx, page } = await checksPage(browser, baseURL, { viewport, scheme, open: routines, extra: "&wmschedules&wmrecovery=folder" });
        await writeFile(join(OUT_DIR, `wm-recovery-routines-${width}-${scheme}.png`), await page.screenshot());
        const list = await page.locator(".wm-schedules").textContent();
        check(`routines-${width}-${scheme}: Recovering and Waiting for your answer, no Failed`, list.includes("Recovering") && list.includes("Waiting for your answer") && !/Failed|didn’t finish/.test(list));
        await ctx.close();
      }
    }
  });
  if (report.failures.length) throw new Error(`${report.failures.length} browser check(s) failed: ${report.failures.join("; ")}`);
});

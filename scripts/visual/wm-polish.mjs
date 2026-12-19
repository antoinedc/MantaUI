#!/usr/bin/env node
/**
 * scripts/visual/wm-polish.mjs — Home, the Envie Overview, the task panel and its history, light and dark, on a box shaped like the live one (`?demo&desktop&wmstate=live`: many projects,
 * long titles, a full box with waiting tasks and failures; `api/demoWork.ts`). Screenshots for the polish round's review; it asserts a few things only a browser can say (no sideways overflow,
 * a clamped title really is one line with an ellipsis, the strip's bars have a height and the axis keeps its two ends apart).
 *
 *   npm run visual:wm-polish       (builds the renderer first; run it on a Freestyle VM, not on the dev box)
 *
 * Images go to .visual-out/wm-polish-<id>-<scheme>.png.
 */

import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { APP_READY, OUT_DIR, appUrl, main, regionShot, reporter, shootPage, withBrowser, MOCKUP_R9 } from "./wmPairs.mjs";

const report = reporter("wm-polish");
const { log, check } = report;
const EXTRA = "&wmstate=live";
const WIDE = { width: 1300, height: 1800 };

const openEnvie = async (page) => {
  await page.waitForSelector('[data-testid="wm-project-card"][data-slug="envie"]', { state: "visible", timeout: 30_000 });
  await page.locator('[data-testid="wm-project-card"][data-slug="envie"]').click();
  await page.waitForSelector('[data-testid="wm-activity"]', { state: "visible" });
  await page.mouse.move(0, 0);
};
const openPanel = async (page, n) => {
  await openEnvie(page);
  await page.locator(`[data-testid="wm-activity-row"][data-phase="now"] button:has(.wm-id:text-is("#${n}"))`).click();
  await page.waitForSelector("dialog[data-testid='wm-task-panel'][open] .wm-sb", { state: "visible" });
  await page.waitForTimeout(400);
};

const SPECS = [
  { id: "home", actions: async (p) => { await p.waitForSelector('[data-testid="wm-project-card"]', { state: "visible", timeout: 30_000 }); }, region: '[data-screen="wm-home"]' },
  { id: "envie", actions: openEnvie, region: '[data-screen="wm-project"]' },
  { id: "panel-236", actions: (p) => openPanel(p, 236), region: "dialog[data-testid='wm-task-panel']" },
  { id: "panel-235", actions: (p) => openPanel(p, 235), region: "dialog[data-testid='wm-task-panel']" },
];

main("wm-polish", async () => {
  await withBrowser(MOCKUP_R9, async (browser, baseURL) => {
    for (const scheme of ["light", "dark"]) {
      for (const spec of SPECS) {
        const shot = await shootPage(browser, { url: appUrl(baseURL, EXTRA), viewport: WIDE, scheme, ready: APP_READY, actions: spec.actions, region: spec.region, label: `${spec.id} ${scheme}` });
        await writeFile(join(OUT_DIR, `wm-polish-${spec.id}-${scheme}.png`), shot.png);
        log(`${spec.id} ${scheme}: ${Math.round(shot.box.width)}×${Math.round(shot.box.height)}`);
      }

      // what only a browser can say
      const ctx = await browser.newContext({ viewport: WIDE, colorScheme: scheme, reducedMotion: "reduce" });
      const page = await ctx.newPage();
      await page.goto(appUrl(baseURL, EXTRA));
      await page.waitForSelector('[data-testid="wm-project-card"]', { state: "visible", timeout: 30_000 });
      const strip = await page.evaluate(() => {
        const cards = [...document.querySelectorAll('[data-testid="wm-project-card"]')];
        const busy = cards.find((c) => c.querySelector(".wm-strip i:not(.zero)"));
        const bars = [...busy.querySelectorAll(".wm-strip i:not(.zero)")].map((i) => i.getBoundingClientRect().height);
        const axis = [...busy.querySelector(".wm-axis").children].map((c) => c.getBoundingClientRect());
        const sent = busy.querySelector(".wm-sent");
        return { bars, minBar: Math.min(...bars), axisGap: axis.length > 1 ? axis[1].left - axis[0].right : null, sentOneLine: sent.getBoundingClientRect().height < 24, overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth };
      });
      check(`${scheme}: a busy card's bars have a height`, strip.bars.length > 0 && strip.minBar >= 4, `${strip.bars.length} bars, shortest ${strip.minBar.toFixed(1)}px`);
      check(`${scheme}: the axis keeps "24 h" and the running count apart`, strip.axisGap == null || strip.axisGap > 40, `${strip.axisGap}px`);
      check(`${scheme}: a card's line is one line`, strip.sentOneLine);
      check(`${scheme}: Home has no sideways overflow`, strip.overflow <= 0, `${strip.overflow}px`);
      await ctx.close();

      const ctx2 = await browser.newContext({ viewport: WIDE, colorScheme: scheme, reducedMotion: "reduce" });
      const page2 = await ctx2.newPage();
      await page2.goto(appUrl(baseURL, EXTRA));
      await openEnvie(page2);
      const clamp = await page2.evaluate(() => {
        const t = document.querySelector('[data-phase="now"] .wm-t');
        const s = document.querySelector('[data-phase="now"] .wm-s');
        const one = (el) => ({ oneLine: el.getBoundingClientRect().height < 26, truncated: el.scrollWidth > el.clientWidth, ellipsis: getComputedStyle(el).textOverflow === "ellipsis" });
        return { t: one(t), s: one(s) };
      });
      check(`${scheme}: a long Now title is one line with an ellipsis`, clamp.t.oneLine && clamp.t.truncated && clamp.t.ellipsis, JSON.stringify(clamp.t));
      check(`${scheme}: a long activity line is one line with an ellipsis`, clamp.s.oneLine && clamp.s.truncated && clamp.s.ellipsis, JSON.stringify(clamp.s));
      await ctx2.close();
    }
  });
  if (report.failures.length) throw new Error(`${report.failures.length} browser check(s) failed: ${report.failures.join("; ")}`);
});

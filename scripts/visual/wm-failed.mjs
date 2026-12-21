#!/usr/bin/env node
/**
 * scripts/visual/wm-failed.mjs — what the person can do about a failed task, light and dark, on the demo box's Envie page with three failed tasks that still stand
 * (`?demo&desktop&wmfailed`; `api/demoWork.ts`): the failed rows of Earlier with their reason and Run again / Reconnect / Drop, the task panel of a time-limit failure
 * and of a lost login, and Drop's confirmation. It asserts what only a browser can say: the buttons sit under the reason and do not overlap it, nothing overflows sideways, the
 * confirmation is a modal <dialog> with Cancel focused, Esc closes it without dropping, and confirming Drop clears the failure from the page.
 *
 *   npm run visual:wm-failed       (builds the renderer first; run it on a Freestyle VM, not on the dev box)
 *
 * Images go to .visual-out/wm-failed-<id>-<scheme>.png.
 */

import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { APP_READY, OUT_DIR, appUrl, main, reporter, shootPage, withBrowser, MOCKUP_R9 } from "./wmPairs.mjs";

const report = reporter("wm-failed");
const { log, check } = report;
const EXTRA = "&wmfailed";
const VIEW = { width: 1200, height: 1500 };
const ROW = (n) => `[data-testid="wm-activity-row"][data-phase="earlier"]:has(.wm-id:text-is("#${n}"))`;

const openEnvie = async (page) => {
  await page.waitForSelector('[data-testid="wm-project-card"][data-slug="envie"]', { state: "visible", timeout: 30_000 });
  await page.locator('[data-testid="wm-project-card"][data-slug="envie"]').click();
  await page.waitForSelector('[data-testid="wm-activity"]', { state: "visible" });
  await page.locator('[data-testid="wm-earlier"] button.wm-btn').click();
  await page.waitForSelector(ROW(214), { state: "visible" });
  await page.mouse.move(0, 0);
};
const openPanel = async (page, n) => {
  await openEnvie(page);
  await page.locator(`${ROW(n)} button.wm-b`).click();
  await page.waitForSelector("dialog[data-testid='wm-task-panel'][open] [data-testid='wm-panel-failure']", { state: "visible" });
  await page.waitForTimeout(400);
};
const openConfirm = async (page) => {
  await openPanel(page, 214);
  await page.locator("dialog[data-testid='wm-task-panel'] .wm-fail-btns button", { hasText: "Drop" }).click();
  await page.waitForSelector("dialog.wm-confirm[open]", { state: "visible" });
  await page.waitForTimeout(200);
};

const SPECS = [
  { id: "rows", actions: openEnvie, region: '[data-testid="wm-activity"]' },
  { id: "panel-time-limit", actions: (p) => openPanel(p, 214), region: "dialog[data-testid='wm-task-panel']" },
  { id: "panel-lost-login", actions: (p) => openPanel(p, 215), region: "dialog[data-testid='wm-task-panel']" },
  { id: "panel-handed", actions: (p) => openPanel(p, 216), region: "dialog[data-testid='wm-task-panel']" },
  { id: "confirm", actions: openConfirm, region: "dialog.wm-confirm[open]" },
];

main("wm-failed", async () => {
  await withBrowser(MOCKUP_R9, async (browser, baseURL) => {
    for (const scheme of ["light", "dark"]) {
      for (const spec of SPECS) {
        const shot = await shootPage(browser, { url: appUrl(baseURL, EXTRA), viewport: VIEW, scheme, ready: APP_READY, actions: spec.actions, region: spec.region, label: `${spec.id} ${scheme}` });
        await writeFile(join(OUT_DIR, `wm-failed-${spec.id}-${scheme}.png`), shot.png);
        log(`${spec.id} ${scheme}: ${Math.round(shot.box.width)}×${Math.round(shot.box.height)}  → .visual-out/wm-failed-${spec.id}-${scheme}.png`);
      }

      // what only a browser can say
      const ctx = await browser.newContext({ viewport: VIEW, colorScheme: scheme, reducedMotion: "reduce" });
      const page = await ctx.newPage();
      await page.goto(appUrl(baseURL, EXTRA));
      await openEnvie(page);
      const geo = await page.evaluate((n) => {
        const row = [...document.querySelectorAll('[data-testid="wm-activity-row"][data-phase="earlier"]')].find((r) => r.querySelector(".wm-id")?.textContent === `#${n}`);
        const sub = row.querySelector(".wm-s").getBoundingClientRect();
        const btns = [...row.querySelectorAll(".wm-fail-btns button")].map((b) => b.getBoundingClientRect());
        return { reason: row.querySelector(".wm-s").textContent, labels: [...row.querySelectorAll(".wm-fail-btns button")].map((b) => b.textContent), below: btns.every((b) => b.top >= sub.bottom - 1), sideBySide: btns.every((b, i) => i === 0 || b.left >= btns[i - 1].right), overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth, minH: Math.min(...btns.map((b) => b.height)) };
      }, 215);
      check(`${scheme}: a lost-login row says why, in plain words`, geo.reason === "Lost its login to the model provider", geo.reason);
      check(`${scheme}: a lost-login row offers Reconnect, Run again, Drop`, geo.labels.join(",") === "Reconnect,Run again,Drop", geo.labels.join(","));
      check(`${scheme}: the actions sit under the reason, side by side`, geo.below && geo.sideBySide);
      check(`${scheme}: no sideways overflow`, geo.overflow <= 0, `${geo.overflow}px`);
      check(`${scheme}: the buttons are at least 24px tall`, geo.minH >= 24, `${geo.minH}px`);
      const time = await page.locator(`${ROW(214)} .wm-s`).textContent();
      check(`${scheme}: a time-limit row says how long it ran`, time === "Ran out of time after 4 h", time);
      check(`${scheme}: a time-limit row has no Reconnect`, (await page.locator(`${ROW(214)} .wm-fail-btns button`).allTextContents()).join(",") === "Run again,Drop");

      // a handed-over task a restart cut off: Resume comes first, on the row and in the panel
      const handed = await page.locator(`${ROW(216)} .wm-fail-btns button`).allTextContents();
      check(`${scheme}: a handed-over task's row offers Resume first`, handed.join(",") === "Resume,Run again,Drop", handed.join(","));
      check(`${scheme}: its reason is plain words`, (await page.locator(`${ROW(216)} .wm-s`).textContent()) === "Cut off by a restart");
      const handedGeo = await page.evaluate((n) => {
        const row = [...document.querySelectorAll('[data-testid="wm-activity-row"][data-phase="earlier"]')].find((r) => r.querySelector(".wm-id")?.textContent === `#${n}`);
        const btns = [...row.querySelectorAll(".wm-fail-btns button")].map((b) => b.getBoundingClientRect());
        return { sideBySide: btns.every((b, i) => i === 0 || b.left >= btns[i - 1].right), overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth };
      }, 216);
      check(`${scheme}: Resume, Run again and Drop sit side by side without overflow`, handedGeo.sideBySide && handedGeo.overflow <= 0, JSON.stringify(handedGeo));

      // Drop asks first: a modal dialog, Cancel focused; Esc closes it and drops nothing
      await page.locator(`${ROW(214)} .wm-fail-btns button`, { hasText: "Drop" }).click();
      await page.waitForSelector("dialog.wm-confirm[open]", { state: "visible" });
      const dlg = await page.evaluate(() => {
        const d = document.querySelector("dialog.wm-confirm");
        return { modal: d.matches(":modal"), focus: document.activeElement?.textContent, name: d.querySelector("h1")?.textContent };
      });
      check(`${scheme}: Drop opens a modal dialog`, dlg.modal && dlg.name === "Drop #214?", dlg.name);
      check(`${scheme}: Cancel is focused`, dlg.focus === "Cancel", dlg.focus);
      await page.keyboard.press("Escape");
      await page.waitForSelector("dialog.wm-confirm[open]", { state: "detached", timeout: 2000 }).catch(() => {});
      check(`${scheme}: Esc closes it and the task is still there`, (await page.locator("dialog.wm-confirm[open]").count()) === 0 && (await page.locator(ROW(214)).count()) === 1);

      // confirming Drop clears the failure from the page
      await page.locator(`${ROW(214)} .wm-fail-btns button`, { hasText: "Drop" }).click();
      await page.waitForSelector("dialog.wm-confirm[open]", { state: "visible" });
      await page.locator("dialog.wm-confirm[open] button", { hasText: "Drop task" }).click();
      await page.waitForSelector(`${ROW(214)} .wm-fail`, { state: "detached", timeout: 5000 }).catch(() => {}); // the check below says what it found
      check(`${scheme}: after Drop the failed row has no actions`, (await page.locator(`${ROW(214)} .wm-fail`).count()) === 0);

      // Resume works without asking, says so, and the failure leaves the page
      await page.locator(`${ROW(216)} .wm-fail-btns button`, { hasText: "Resume" }).click();
      await page.waitForSelector(`${ROW(216)} .wm-fail`, { state: "detached", timeout: 5000 }).catch(() => {});
      check(`${scheme}: after Resume the handed-over task's row has no actions`, (await page.locator(`${ROW(216)} .wm-fail`).count()) === 0);
      await ctx.close();
    }
  });
  if (report.failures.length) throw new Error(`${report.failures.length} browser check(s) failed: ${report.failures.join("; ")}`);
});

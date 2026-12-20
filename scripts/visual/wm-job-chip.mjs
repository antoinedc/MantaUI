#!/usr/bin/env node
/**
 * scripts/visual/wm-job-chip.mjs — the conversation's background-job chips and the side panels they open, light and dark, and what only a real browser can say.
 *
 *   npm run visual:wm-job-chip      (builds the renderer first; run it on a Freestyle VM, not on the dev box)
 *
 * The app is `?demo&desktop&state=work-chat` (Envie's conversation, opened through its project page). No mockup: the panels are the task panel's own design. Shots go to
 * .visual-out/wm-job-chip-<id>-<scheme>.png:
 *
 *   chips       the conversation with its chips (the air above and below each, and between two)
 *   task-panel  a chip whose run the box lists under a task (#202): the task's panel, focused on this run
 *   job-panel   a chip whose run is no task's: the job's panel (state, facts, steps, Open session)
 *
 * Checks: the chip's spacing, nothing expands inline, the panel is modal and takes focus, Esc and a click outside close it and focus returns to the chip.
 */

import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { MOCKUP_R9, OUT_DIR, appUrl, main, reporter, shootPage, withBrowser, checksPage } from "./wmPairs.mjs";

const { log, check, failures } = reporter("wm-job-chip");
const VIEWPORT = { width: 1300, height: 1100 };
const URL_EXTRA = "&state=work-chat";
const READY = '[data-testid="wm-rail-project"]';
const CHAT = { union: ['[data-testid="wm-project-bar"]', ".manta-chat-panel"] };

/** The project's page, then its Conversation tab, so the conversation knows its project (and the chips know their tasks). */
const openChat = async (page) => {
  await page.waitForSelector(READY, { state: "visible", timeout: 30_000 });
  await page.locator('[data-testid="wm-rail-project"][data-slug="envie"]').click();
  await page.waitForSelector('[data-screen="wm-project"]', { state: "visible" });
  await page.locator('[data-testid="wm-project-bar"] nav button', { hasText: "Conversation" }).click();
  await page.waitForSelector('[data-testid="wm-steps"]', { state: "visible", timeout: 30_000 });
  await page.waitForSelector(".wm-st", { state: "visible", timeout: 30_000 });
  await page.mouse.move(0, 0);
};
const chip = (page, text) => page.locator(".wm-st", { hasText: text });
const PANEL = { task: "dialog[data-testid='wm-task-panel'][open]", job: "dialog[data-testid='wm-job-panel'][open]" };
const pressChip = async (page, text, panel) => {
  await chip(page, text).click();
  await page.waitForSelector(PANEL[panel], { state: "visible" });
  await page.mouse.move(0, 0);
  await page.waitForTimeout(350); // the panel's slide
};

async function shots(browser, baseURL, scheme) {
  const write = async (id, png) => {
    await writeFile(join(OUT_DIR, `wm-job-chip-${id}-${scheme}.png`), png);
    log(`wm-job-chip-${id}-${scheme}.png`);
  };
  const base = { url: appUrl(baseURL, URL_EXTRA), viewport: VIEWPORT, scheme, ready: READY };
  await write("chips", (await shootPage(browser, { ...base, actions: openChat, region: CHAT })).png);
  await write("task-panel", (await shootPage(browser, { ...base, actions: async (p) => { await openChat(p); await pressChip(p, "Merge with main", "task"); }, region: PANEL.task })).png);
  await write("job-panel", (await shootPage(browser, { ...base, actions: async (p) => { await openChat(p); await pressChip(p, "Reindex the search", "job"); }, region: PANEL.job })).png);
}

async function browserChecks(browser, baseURL, scheme) {
  const { ctx, page, errors } = await checksPage(browser, baseURL, { viewport: VIEWPORT, scheme, open: openChat, extra: URL_EXTRA });
  log(`browser checks (${scheme})`);

  const air = await page.evaluate(() => {
    const chips = [...document.querySelectorAll(".wm-st")];
    const css = (e) => getComputedStyle(e);
    return { margins: chips.map((c) => [css(c).marginTop, css(c).marginBottom]), gap: css(document.querySelector(".wm-stlines")).rowGap, count: chips.length };
  });
  check("the chips have 8px above and below (14px before)", air.count >= 4 && air.margins.every(([t, b]) => t === "8px" && b === "8px"), JSON.stringify(air.margins));
  check("two chips in a row are 1px apart (2px before)", air.gap === "1px", air.gap);
  check("a chip is not a fold: no aria-expanded, no body under it", await page.evaluate(() => [...document.querySelectorAll(".wm-st")].every((c) => !c.hasAttribute("aria-expanded")) && !document.querySelector(".wm-st-body")));

  for (const [name, text, panel] of [["task panel", "Merge with main", "task"], ["job panel", "Reindex the search", "job"]]) {
    for (const how of ["Escape", "outside"]) {
      const c = chip(page, text);
      await c.focus();
      await c.click();
      await page.waitForSelector(PANEL[panel], { state: "visible" });
      check(`${name}: opens as a modal dialog (${how})`, await page.locator(PANEL[panel]).evaluate((d) => d.matches(":modal")));
      check(`${name}: focus is in the panel`, await page.locator(`${PANEL[panel]} h1`).evaluate((e) => e === document.activeElement));
      if (how === "Escape") await page.keyboard.press("Escape");
      else await page.mouse.click(100, 400);
      await page.waitForFunction((sel) => !document.querySelector(sel), PANEL[panel]);
      check(`${name}: ${how === "Escape" ? "Esc" : "a click outside"} closes it and focus returns to the chip`, await c.evaluate((e) => e === document.activeElement));
    }
  }
  check("no page errors", errors.length === 0, errors.join(" | "));
  await ctx.close();
}

main("wm-job-chip", () =>
  withBrowser(MOCKUP_R9, async (browser, baseURL) => {
    for (const scheme of ["light", "dark"]) {
      await shots(browser, baseURL, scheme);
      await browserChecks(browser, baseURL, scheme);
    }
    if (failures.length) throw new Error(`${failures.length} browser check(s) failed: ${failures.join("; ")}`);
  }),
);

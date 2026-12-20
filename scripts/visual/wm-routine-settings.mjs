#!/usr/bin/env node
/**
 * scripts/visual/wm-routine-settings.mjs — a routine's settings page ("Change it…") on the demo box, light and dark, beside the approved mockup, and what only a real browser can say.
 *
 *   npm run visual:wm-routine-settings       (builds the renderer first; run it on a Freestyle VM, not on the dev box)
 *
 * The page is opened the way a person does: the rail's Schedules, "Daily Ronda pulse", Change it…. The demo is `?demo&desktop&wmschedules`; `&wmsettings=<state>` seeds it (paused, watch, custom, inchat,
 * loading, loaderr, savefail, slow: `api/demoSchedules.ts`) and `&wmrun=running` gives the pulse a run that is going. The mockup (`routines/settings.html`, branch `wm-routine-mockups`) is read from
 * $SETTINGS_MOCKUP, else `docs/superpowers/specs/work-modes/routines/settings.html`; without it only the app's screenshots are written.
 * Screenshots go to .visual-out/wm-routine-settings-<state>-<scheme>.png (and `.mockup.png` / `.compare.png` beside the mockup when there is one):
 *
 *   ideal     every section, nothing changed: no Save bar
 *   dirty     instructions and Ping me changed: the bar says "Unsaved: Instructions and Ping me"
 *   saving    Save pressed on a box that doesn't answer yet
 *   savefail  Save pressed on a box that refuses: the edits stay and the reason is said
 *   invalid   empty instructions and a four-part cron, Save pressed: both marked
 *   paused, running, watch, custom, inchat   the states of the page
 *   loading, loaderr   before the box answered / when it didn't
 *   delete    "Delete Daily ronda pulse?" with Keep it focused
 *   leave     "Leave without saving?" (the Schedules crumb pressed with an edit)
 *   model     the model menu open: Auto and the approved models
 *   narrow    ideal at 390 px
 *
 * Checks (per scheme): no Save bar until an edit, and then it is at the bottom of the window whatever the scroll; both dialogs focus their safe answer and Esc takes it; the instructions field grows with
 * what is typed up to its limit; the Active switch saves at once (no bar); nothing overflows at 390 px; no page errors.
 */

import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ROOT } from "./harness.mjs";
import { APP_READY, MOCKUP_R9, NARROW, OUT_DIR, appUrl, checksPage, main, preparePage, regionShot, reporter, withBrowser, writeHalves } from "./wmPairs.mjs";

const report = reporter("wm-routine-settings");
const { log, check } = report;
const TALL = { width: 1300, height: 1900 };
const WIDE = { width: 1300, height: 1000 };
const DEMO = "&wmschedules";
const SCREEN = '[data-screen="wm-routine-settings"]';
const MOCKUP = process.env.SETTINGS_MOCKUP ?? "docs/superpowers/specs/work-modes/routines/settings.html";
const HAS_MOCKUP = existsSync(join(ROOT, MOCKUP));

/** Rail → Schedules → Daily Ronda pulse → Change it…: the settings page is open. */
const openSettings = async (page) => {
  await page.waitForSelector('[data-testid="wm-project-card"]', { state: "visible", timeout: 30_000 });
  const menu = page.locator('.wm-top [aria-label="Menu"]');
  if (await menu.isVisible()) {
    await menu.click();
    await page.locator("dialog.wm-drawer[open] nav.wm-side button", { hasText: /^Schedules/ }).click();
  } else {
    await page.locator("nav.wm-side button", { hasText: /^Schedules/ }).click();
  }
  await page.locator('[data-testid="wm-schedule-row"]', { hasText: "Daily Ronda pulse" }).click();
  await page.locator(".wm-sched-btns button", { hasText: "Change it…" }).click();
  await page.waitForSelector(`${SCREEN} h1`, { state: "visible" });
  await page.mouse.move(0, 0);
};
const ready = async (page) => {
  await openSettings(page);
  await page.waitForSelector(`${SCREEN} form`, { state: "visible" });
};

const setText = async (page, selector, text) => {
  await page.locator(selector).fill(text);
};
/** What the mockup's "dirty" state has: a line more in the instructions, Ping me on every run. */
const makeDirty = async (page) => {
  const area = page.locator('textarea[name="prompt"]');
  await area.fill(`${await area.inputValue()}\n\nAlso flag any signup that hit the 3-project cap.`);
  await page.locator('input[name="notify"][value="always"]').check();
  await page.mouse.move(0, 0);
};
const save = (page) => page.getByRole("button", { name: /Save changes|Try again/ }).click();

const SHOTS = [
  { id: "ideal", extra: DEMO, open: ready, mock: "ideal", viewport: TALL },
  { id: "dirty", extra: DEMO, open: async (p) => { await ready(p); await makeDirty(p); }, mock: "dirty", viewport: TALL },
  { id: "saving", extra: `${DEMO}&wmsettings=slow`, open: async (p) => { await ready(p); await makeDirty(p); await save(p); }, mock: "saving", viewport: TALL },
  { id: "savefail", extra: `${DEMO}&wmsettings=savefail`, open: async (p) => { await ready(p); await makeDirty(p); await save(p); await p.getByText("Couldn’t save").waitFor(); }, mock: "savefail", viewport: TALL },
  {
    id: "invalid",
    extra: DEMO,
    open: async (p) => {
      await ready(p);
      await setText(p, 'textarea[name="prompt"]', "");
      await p.locator('input[name="repeat"][value="custom"]').check({ force: true });
      await setText(p, 'input[name="cron"]', "0 9 * *");
      await save(p);
      await p.waitForSelector('[aria-invalid="true"]');
    },
    mock: "invalid",
    viewport: TALL,
  },
  { id: "paused", extra: `${DEMO}&wmsettings=paused`, open: ready, mock: "paused", viewport: TALL },
  { id: "running", extra: `${DEMO}&wmrun=running`, open: ready, mock: "running", viewport: TALL },
  { id: "watch", extra: `${DEMO}&wmsettings=watch`, open: ready, mock: "watch", viewport: TALL },
  { id: "custom", extra: `${DEMO}&wmsettings=custom`, open: ready, mock: "custom", viewport: TALL },
  { id: "inchat", extra: `${DEMO}&wmsettings=inchat`, open: ready, mock: "inchat", viewport: TALL },
  { id: "loading", extra: `${DEMO}&wmsettings=loading`, open: openSettings, mock: "loading", viewport: WIDE },
  { id: "loaderr", extra: `${DEMO}&wmsettings=loaderr`, open: async (p) => { await openSettings(p); await p.waitForSelector(`${SCREEN} [role="alert"]`); }, mock: "loaderr", viewport: WIDE },
  { id: "delete", extra: DEMO, open: async (p) => { await ready(p); await p.getByRole("button", { name: "Delete…" }).click(); await p.waitForSelector("dialog[open]"); }, mock: "delete", viewport: WIDE },
  {
    id: "leave",
    extra: DEMO,
    open: async (p) => {
      await ready(p);
      await makeDirty(p);
      await p.locator('[data-testid="wm-settings-crumbs"] button', { hasText: "Schedules" }).click();
      await p.waitForSelector("dialog[open]");
    },
    mock: "leave",
    viewport: WIDE,
  },
  { id: "model", extra: DEMO, open: async (p) => { await ready(p); await p.locator('button[aria-haspopup="listbox"]').click(); await p.waitForSelector('[role="option"]'); }, mock: null, viewport: WIDE },
  { id: "narrow", extra: DEMO, open: ready, mock: "ideal", viewport: NARROW },
];

async function shootMockup(browser, baseURL, spec, scheme) {
  const context = await browser.newContext({ viewport: spec.viewport, deviceScaleFactor: 1, reducedMotion: "reduce", colorScheme: scheme });
  const page = await context.newPage();
  try {
    await preparePage(page, {
      url: `${baseURL}/${MOCKUP}?state=${spec.mock}&theme=${scheme}`,
      readySelector: "#bg .top",
      actions: async (p) => {
        // the design notes and the state panel are the mockup's own tools, not the page
        await p.addStyleTag({ content: ".mock,.dnote,.new,.ann{display:none!important}" });
        await p.waitForTimeout(250);
      },
    });
    return await regionShot(page, "body");
  } finally {
    await context.close();
  }
}

async function shootApp(browser, baseURL, spec, scheme) {
  const context = await browser.newContext({ viewport: spec.viewport, deviceScaleFactor: 1, reducedMotion: "reduce", colorScheme: scheme });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  try {
    await preparePage(page, { url: appUrl(baseURL, spec.extra), readySelector: APP_READY, finalSelector: spec.id === "loading" ? `${SCREEN} [aria-busy="true"]` : SCREEN, actions: async (p) => { await spec.open(p); await p.waitForTimeout(250); } });
    return await regionShot(page, "body");
  } catch (e) {
    throw new Error(`${spec.id} ${scheme}: ${e?.message ?? e}\n  page errors: ${errors.join(" | ") || "none"}`);
  } finally {
    await context.close();
  }
}

async function browserChecks(browser, baseURL, scheme) {
  log(`browser checks (${scheme})`);
  const { ctx, page, errors } = await checksPage(browser, baseURL, { viewport: WIDE, scheme, extra: DEMO, open: ready });
  const sectionNames = await page.locator(`${SCREEN} h2`).allTextContents();
  check("the sections are in the user's order", sectionNames.join("|") === "Status|What it does|When it runs|What it tells you|Who runs it|What it remembers|Delete", sectionNames.join("|"));
  check("the heading has focus when the page opens", await page.evaluate(() => document.activeElement?.tagName === "H1"));
  check("no Save bar until something is changed", (await page.locator('[aria-label="Unsaved changes"]').count()) === 0);

  // the instructions field grows with what is typed, up to its limit
  const area = page.locator('textarea[name="prompt"]');
  const h0 = (await area.boundingBox()).height;
  await area.fill(Array.from({ length: 12 }, (_, i) => `Line ${i + 1} of the instructions`).join("\n"));
  const h1 = (await area.boundingBox()).height;
  await area.fill(Array.from({ length: 80 }, (_, i) => `Line ${i + 1} of the instructions`).join("\n"));
  const h2 = (await area.boundingBox()).height;
  const lh = await page.evaluate(() => parseFloat(getComputedStyle(document.querySelector('textarea[name="prompt"]')).lineHeight));
  check("the instructions field grows with what is typed…", h1 > h0, `${Math.round(h0)} → ${Math.round(h1)} px`);
  check("…and stops at its limit (26 lines)", h2 <= lh * 26 + 30 && h2 > h1, `${Math.round(h2)} px, line ${lh}`);

  // the Save bar: there once something is edited, at the bottom of the window whatever the scroll
  const barBottom = () => page.evaluate(() => Math.round(innerHeight - document.querySelector('[aria-label="Unsaved changes"]').getBoundingClientRect().bottom));
  await page.locator(SCREEN).evaluate((s) => (s.scrollTop = 0));
  const top = await barBottom();
  check("the Save bar is at the bottom of the window with the page unscrolled", top >= 0 && top <= 24, `${top}px above the edge`);
  await page.locator(SCREEN).evaluate((s) => (s.scrollTop = s.scrollHeight));
  const end = await barBottom();
  check("…and still there at the end of the page", end >= 0 && end <= 24, `${end}px`);

  // the Active switch saves at once: nothing else is asked
  await page.getByRole("button", { name: "Discard" }).click();
  check("Discard removes the bar", (await page.locator('[aria-label="Unsaved changes"]').count()) === 0);
  await page.locator('input[role="switch"]').click({ force: true });
  await page.getByText("Paused", { exact: true }).waitFor();
  check("the Active switch saves at once, with no Save bar", (await page.locator('[aria-label="Unsaved changes"]').count()) === 0);
  await page.locator('input[role="switch"]').click({ force: true });

  // Delete asks, with Keep it focused; Esc keeps it
  await page.getByRole("button", { name: "Delete…" }).click();
  check("Delete asks first, and Keep it has focus", await page.evaluate(() => document.activeElement?.textContent === "Keep it"));
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => !document.querySelector("dialog[open]"));
  check("Esc is Keep it: the routine is still there", (await page.locator(`${SCREEN} form`).count()) === 1);

  // leaving with an edit asks, with Keep editing focused; Esc stays
  await page.locator('textarea[name="memory"]').fill("changed");
  await page.locator('[data-testid="wm-settings-crumbs"] button', { hasText: "Schedules" }).click();
  check("leaving with an unsaved edit asks first, and Keep editing has focus", await page.evaluate(() => document.activeElement?.textContent === "Keep editing"));
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => !document.querySelector("dialog[open]"));
  check("Esc stays on the page with the edit kept", (await page.locator('textarea[name="memory"]').inputValue()) === "changed");
  check("no page errors", errors.length === 0, errors.join(" | "));
  await ctx.close();

  const n = await checksPage(browser, baseURL, { viewport: NARROW, scheme, extra: DEMO, open: ready });
  const overflow = await n.page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  check("390 px: no sideways overflow", overflow <= 0, `${overflow}px`);
  await n.page.locator('textarea[name="prompt"]').fill("changed");
  const inside = await n.page.evaluate(() => [...document.querySelectorAll('[aria-label="Unsaved changes"] *, .wm-top-rr button')].every((e) => e.getBoundingClientRect().right <= innerWidth + 1));
  check("390 px: the Save bar and the top bar are inside the window", inside);
  await n.ctx.close();
}

main("wm-routine-settings", async () => {
  await withBrowser(MOCKUP_R9, async (browser, baseURL) => {
    for (const scheme of ["light", "dark"]) {
      for (const s of SHOTS) {
        const app = await shootApp(browser, baseURL, s, scheme);
        const stem = `wm-routine-settings-${s.id}-${scheme}`;
        if (HAS_MOCKUP && s.mock) {
          const mock = await shootMockup(browser, baseURL, s, scheme);
          await writeHalves(stem, app.png, mock.png);
          log(`${stem}: app ${Math.round(app.box.width)}×${Math.round(app.box.height)} · mockup ${Math.round(mock.box.width)}×${Math.round(mock.box.height)}  → .visual-out/${stem}.compare.png`);
        } else {
          await writeFile(join(OUT_DIR, `${stem}.png`), app.png);
          log(`${stem}.png  ${Math.round(app.box.width)}×${Math.round(app.box.height)}`);
        }
      }
      await browserChecks(browser, baseURL, scheme);
    }
  });
  if (report.failures.length) throw new Error(`${report.failures.length} browser check(s) failed: ${report.failures.join("; ")}`);
});

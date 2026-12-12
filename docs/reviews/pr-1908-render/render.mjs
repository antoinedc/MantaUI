// Owner review of PR #1908: render the topic status bar in a real browser (desktop widths, light + dark, native anchor positioning and the
// Chromium-126 fallback). Runs on a Freestyle VM against `npm run build` output; writes PNGs to $OUT. Not part of the product.
import { chromium } from "@playwright/test";
import { startStaticServer, RENDERER_DIR, ROOT, LAUNCH_OPTIONS, NO_ANIMATION_CSS } from "../../../scripts/visual/harness.mjs";

const OUT = process.env.OUT ?? "out/shots";
const { default: fs } = await import("node:fs");
fs.mkdirSync(OUT, { recursive: true });
const { server, baseURL } = await startStaticServer({ "/app": RENDERER_DIR, "/": ROOT });
const browser = await chromium.launch(LAUNCH_OPTIONS);
console.log("chromium", browser.version());
const log = [];
const note = (s) => { log.push(s); console.log(s); };

async function open(width, height, theme, fallback) {
  const ctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 });
  const page = await ctx.newPage();
  if (fallback) await page.addInitScript(() => { const o = CSS.supports.bind(CSS); CSS.supports = (...a) => (String(a[0]).includes("position-area") ? false : o(...a)); });
  if (fallback) await page.route("**/*.css", async (route) => {
    const r = await route.fetch(); const body = (await r.text()).replace(/@supports\s*\(\s*position-area\s*:\s*block-start\s*\)/g, "@supports (not-a-property:x)");
    await route.fulfill({ response: r, body });
  });
  await page.goto(`${baseURL}/app/index.html?demo&desktop&state=topics&variant=back`);
  await page.locator('[data-screen="session"]').waitFor();
  await page.locator('[data-testid="topic-status-bar"]').waitFor();
  await page.addStyleTag({ content: NO_ANIMATION_CSS });
  await page.evaluate((t) => { document.documentElement.dataset.theme = t; }, theme);
  await page.waitForTimeout(300);
  return { ctx, page };
}

for (const fallback of [false, true]) {
  for (const [w, h] of [[1280, 800], [1600, 900], [1000, 760]]) {
    for (const theme of ["light", "dark"]) {
      const tag = `${fallback ? "fallback" : "native"}-${w}-${theme}`;
      const { ctx, page } = await open(w, h, theme, fallback);
      const shot = (n) => page.screenshot({ path: `${OUT}/${tag}-${n}.png` });
      await shot("1-rest");
      for (const g of ["waiting", "inProgress", "open"]) {
        const btn = page.locator(`[data-testid="topic-status-button"][data-group="${g}"]`);
        if (!(await btn.count())) { note(`${tag}: no ${g} button`); continue; }
        await btn.click();
        await page.locator('[data-testid="topic-status-popover"]').waitFor();
        await page.waitForTimeout(150);
        const box = await page.locator('[data-testid="topic-status-popover"]').boundingBox();
        const bb = await btn.boundingBox();
        note(`${tag}: ${g} list x=${Math.round(box.x)} y=${Math.round(box.y)} w=${Math.round(box.width)} h=${Math.round(box.height)} | button x=${Math.round(bb.x)} y=${Math.round(bb.y)} bottom-gap=${Math.round(bb.y - (box.y + box.height))}; in viewport=${box.x >= 0 && box.y >= 0 && box.x + box.width <= w && box.y + box.height <= h}`);
        const focused = await page.evaluate(() => document.activeElement?.getAttribute("data-testid"));
        note(`${tag}: ${g} focus after open = ${focused}`);
        await shot(`2-${g}`);
      }
      // switching groups while one is open (click the next button)
      await page.locator('[data-testid="topic-status-button"][data-group="waiting"]').click();
      await page.waitForTimeout(100);
      const popCount = await page.locator('[data-testid="topic-status-popover"]:popover-open').count();
      note(`${tag}: after clicking 'waiting' while 'open' list was open -> open popovers=${popCount}, heading=${await page.locator('[data-testid="topic-status-popover"]').getAttribute("aria-label")}`);
      // Esc closes and returns focus to the button
      await page.keyboard.press("Escape");
      await page.waitForTimeout(100);
      note(`${tag}: Esc -> popovers=${await page.locator('[data-testid="topic-status-popover"]').count()}, focus=${await page.evaluate(() => document.activeElement?.dataset?.group)}`);
      // choose a topic from the In progress list
      await page.locator('[data-testid="topic-status-button"][data-group="inProgress"]').click();
      await page.locator('[data-testid="topic-status-row"]').first().click();
      await page.locator('[data-testid="topic-focus-line"]').waitFor({ timeout: 3000 }).catch(() => note(`${tag}: no focus line after choosing a row`));
      await page.waitForTimeout(200);
      await shot("3-selected");
      // Esc inside an open list closes the list only: the selected topic stays
      await page.locator('[data-testid="topic-status-button"][data-group="open"]').click();
      await page.locator('[data-testid="topic-status-popover"]').waitFor();
      await page.keyboard.press("Escape");
      await page.waitForTimeout(150);
      note(`${tag}: Esc in list with a topic selected -> chip still there=${(await page.locator('[data-testid="topic-chip"]').count()) === 1}`);
      // pressing the current topic's own row does not toggle it off (the chip's x does)
      await page.locator('[data-testid="topic-status-button"][data-group="inProgress"]').click();
      await page.locator('[data-testid="topic-status-row"][aria-current="true"]').click();
      await page.waitForTimeout(150);
      note(`${tag}: press current row -> still selected=${(await page.locator('[data-testid="topic-chip"]').count()) === 1}`);
      // keyboard: current-row press does not toggle off
      await page.locator('[data-testid="topic-status-button"][data-group="waiting"]').click();
      await page.locator('[data-testid="topic-status-answer"]').first().click();
      await page.waitForTimeout(250);
      note(`${tag}: Answer -> chip=${await page.locator('[data-testid="topic-chip"]').getAttribute("data-topic-id")}, activeElement=${await page.evaluate(() => (document.activeElement?.className || document.activeElement?.tagName) + "|" + (document.activeElement?.id ?? ""))}`);
      await shot("4-answered");
      await ctx.close();
    }
  }
}
fs.writeFileSync(`${OUT}/render-log.txt`, log.join("\n") + "\n");
await browser.close(); server.close();

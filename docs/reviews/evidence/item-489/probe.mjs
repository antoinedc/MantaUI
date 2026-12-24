// Item #489 probe: which element scrolls on the two docked pages, and which faults today's checks miss. Run from the repo root after `npm run build`.
import { APP_READY, MOCKUP_R9, NARROW, checksPage, main, openRoutinesList, withBrowser } from "../../../../scripts/visual/wmPairs.mjs";
const WIDE = { width: 1300, height: 1000 };
const pulse = async (p) => {
  await p.waitForSelector('[data-testid="wm-project-card"]', { state: "visible", timeout: 30_000 });
  await openRoutinesList(p);
  await p.locator('[data-testid="wm-schedule-row"]', { hasText: "Daily Ronda pulse" }).click();
};
const PAGES = {
  report: { screen: '[data-screen="wm-routine-report"]', dock: ".wm-rr-dock", last: '[data-testid="wm-report"]', extra: "&wmschedules&wmrun=long",
    open: async (p) => { await pulse(p); await p.locator('[data-testid="wm-schedule-run"]').first().click(); await p.waitForSelector('[data-screen="wm-routine-report"] [data-testid="wm-report"]'); } },
  settings: { screen: '[data-screen="wm-routine-settings"]', dock: '[aria-label="Unsaved changes"]', last: '[data-screen="wm-routine-settings"] section:last-of-type', extra: "&wmschedules",
    open: async (p) => { await pulse(p); await p.locator(".wm-sched-btns button", { hasText: "Change it…" }).click(); await p.waitForSelector('[data-screen="wm-routine-settings"] form');
      await p.locator('textarea[name="prompt"]').fill(Array.from({ length: 80 }, (_, i) => `Line ${i}`).join("\n")); } },
};
const FAULTS = {
  "as is": "",
  "dock not sticky": ".wm-rr-dock, .wm-savebar { position: static !important; }",
  "page can't scroll": ":root .wm-screen > .wm-scroll { overflow: clip !important; }",
  "content wider than page": '.wm-rr-card, [data-screen="wm-routine-settings"] form { min-width: 1600px !important; }',
};
await main("item-489-probe", () => withBrowser(MOCKUP_R9, async (browser, baseURL) => {
  for (const [name, d] of Object.entries(PAGES)) for (const [vn, viewport] of [["1300", WIDE], ["390", NARROW]]) for (const scheme of ["light", "dark"]) for (const [fault, css] of Object.entries(FAULTS)) {
    if (fault !== "as is" && (scheme === "dark" || (vn === "390" && fault !== "content wider than page"))) continue;
    const { ctx, page, errors } = await checksPage(browser, baseURL, { viewport, scheme, extra: d.extra, open: d.open });
    if (css) await page.addStyleTag({ content: css });
    const m = () => page.evaluate(({ screen, dock, last }) => {
      const o = document.querySelector(screen), s = o.querySelector(":scope > .wm-scroll"), k = document.querySelector(dock).getBoundingClientRect(), l = document.querySelector(last).getBoundingClientRect();
      return { outer: `${o.scrollTop}/${o.scrollHeight - o.clientHeight}`, inner: `${Math.round(s.scrollTop)}/${s.scrollHeight - s.clientHeight}`, dockGap: Math.round(innerHeight - k.bottom), contentToDock: Math.round(k.top - l.bottom), sidewaysDocument: document.documentElement.scrollWidth - document.documentElement.clientWidth, sidewaysOuter: o.scrollWidth - o.clientWidth, sidewaysInner: s.scrollWidth - s.clientWidth };
    }, { screen: d.screen, dock: d.dock, last: d.last });
    await page.evaluate((s) => { document.activeElement?.blur(); document.querySelector(s + " > .wm-scroll").scrollTop = 0; }, d.screen);
    const top = await m();
    await page.evaluate((s) => { const e = document.querySelector(s); e.scrollTop = e.scrollHeight; }, d.screen);
    const old = await m();
    // a person's scroll: the wheel over the page's left margin (away from any inner scroller)
    const b = await page.locator(`${d.screen} > .wm-scroll`).boundingBox();
    await page.mouse.move(b.x + 6, b.y + b.height / 2);
    for (let i = 0; i < 12; i++) await page.mouse.wheel(0, 800);
    await page.waitForTimeout(400);
    const wheel = await m();
    console.log(`${name} ${vn} ${scheme} [${fault}] errors=${errors.length}\n  top          ${JSON.stringify(top)}\n  today's end  ${JSON.stringify(old)}\n  wheel to end ${JSON.stringify(wheel)}`);
    if (fault === "as is") await page.screenshot({ path: `/tmp/opencode/489-${name}-${vn}-${scheme}.png` });
    await ctx.close();
  }
}));

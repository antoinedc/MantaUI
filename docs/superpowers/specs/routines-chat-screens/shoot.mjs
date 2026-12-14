// Takes the screenshots in this folder: a routine's report with the pinned composer, unscrolled and scrolled, in demo mode.
// Needs `npm run build` first (it serves out/renderer). Run from the repo root:  node docs/superpowers/specs/routines-chat-screens/shoot.mjs
// It also checks the pinning with numbers: the composer's box does not move when the report scrolls.

import { chromium } from "@playwright/test";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { LAUNCH_OPTIONS, RENDERER_DIR, ROOT, preparePage, startStaticServer } from "../../../../scripts/visual/harness.mjs";

const OUT = dirname(fileURLToPath(import.meta.url));
// short enough that the report and the transcript overflow, so there is something to scroll
const VIEWPORT = { width: 1280, height: 640 };
const URL_PATH = "/app/index.html?demo&state=routines&desktop";

const { server, baseURL } = await startStaticServer({ "/app": RENDERER_DIR, "/": ROOT });
const browser = await chromium.launch(LAUNCH_OPTIONS);
let failed = false;

async function boxOf(page, selector) {
  const b = await page.locator(selector).first().boundingBox();
  if (!b) throw new Error(`no box for ${selector}`);
  return { y: Math.round(b.y), h: Math.round(b.height) };
}
async function scrollTo(page, selector, where) {
  await page.evaluate(
    ([sel, to]) => {
      const el = document.querySelector(sel);
      if (!el) throw new Error(`no scroller ${sel}`);
      el.scrollTop = to === "top" ? 0 : el.scrollHeight;
    },
    [selector, where],
  );
  await page.waitForTimeout(250);
}
async function shot(page, name) {
  await page.screenshot({ path: join(OUT, name) });
  console.log("wrote", name);
}

async function run(label, { open, scroller, scrolledTo, unscrolledTo }) {
  const page = await browser.newPage({ viewport: VIEWPORT });
  await preparePage(page, {
    url: `${baseURL}${URL_PATH}`,
    readySelector: '[data-screen="session"]',
    finalSelector: '[data-testid="routine-composer"]',
    actions: async (p) => {
      await p.getByRole("button", { name: "Open Routines" }).click();
      await p.locator(".manta-routines-table").getByText("Daily analytics digest").click();
      await p.waitForSelector(".manta-routines-reading .manta-routines-report", { state: "visible" });
      if (open) await open(p);
    },
  });
  await page.mouse.move(0, 0);
  await scrollTo(page, scroller, unscrolledTo);
  const before = await boxOf(page, '[data-testid="routine-composer"]');
  await shot(page, `${label}-unscrolled.png`);
  await scrollTo(page, scroller, scrolledTo);
  const after = await boxOf(page, '[data-testid="routine-composer"]');
  await shot(page, `${label}-scrolled.png`);
  const scrollTop = await page.evaluate((sel) => document.querySelector(sel).scrollTop, scroller);
  const scrollable = await page.evaluate((sel) => { const e = document.querySelector(sel); return e.scrollHeight > e.clientHeight; }, scroller);
  const same = before.y === after.y && before.h === after.h;
  console.log(`${label}: scroller scrollable=${scrollable} scrollTop=${scrollTop}; composer before ${JSON.stringify(before)} after ${JSON.stringify(after)} -> ${same ? "PINNED" : "MOVED"}`);
  if (!same || !scrollable) failed = true;
  await page.close();
}

// 1. the routine's page: the report scrolls in its own region (unscrolled = top, scrolled = bottom)
await run("report-page", { scroller: ".manta-routines-reading-scroll", unscrolledTo: "top", scrolledTo: "bottom" });
// 2. the run's transcript: the transcript scrolls (unscrolled = at the latest, scrolled = up at the start)
await run("run-transcript", {
  open: async (p) => {
    await p.getByRole("button", { name: "See transcript" }).click();
    await p.waitForSelector(".manta-routines-run", { state: "visible" });
    await p.waitForSelector(".manta-routines-report", { state: "visible" });
  },
  scroller: "[data-virtuoso-scroller]",
  unscrolledTo: "bottom",
  scrolledTo: "top",
});

await browser.close();
server.close();
process.exit(failed ? 1 : 0);

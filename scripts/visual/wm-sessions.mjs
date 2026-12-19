#!/usr/bin/env node
/**
 * scripts/visual/wm-sessions.mjs — the work-modes decision Context panel (P4) and the Sessions tab, an agent's session view and the terminal's bar (P5) beside the round-9 mockup, light and dark
 * (layer 3, judgement; not a gate), and what only a real browser can say.
 *
 *   npm run visual:wm-sessions       (builds the renderer first; run it on a Freestyle VM, not on the dev box)
 *
 * Each pair is the app (`?demo&desktop&ui=wm&wmsessions`, reached the way a person does) and `docs/superpowers/specs/work-modes/r9/app.html` driven to the same state, at 1300 × 1500 (so nothing
 * scrolls) or 390 × 844. Composites go to .visual-out/wm-sessions-<id>-<scheme>.compare.png (app | mockup), the raw halves beside them.
 *
 *   context          the decision's Context panel (the question of Home's first decision pressed)
 *   sessions         Envie's Sessions tab
 *   sessions-open    the same with the finished sessions' fold open
 *   session          the agent session view of #210
 *   term             the terminal view (the demo has no terminal output: the bar, the full-height pane)
 *   sessions-narrow, session-narrow   390 px
 *
 * It also records, per scheme: Esc and a click outside close the Context panel and focus returns to the question; the fold opens with the keyboard; Stop opens the native dialog and Esc leaves the
 * task alone; the instruct box stays pinned to the bottom of the session view; the terminal fills the page under its bar; nothing overflows sideways at 390 px, and there the way back in the session
 * and terminal bars still reads "Envie · Sessions" in full.
 */

import { chromium } from "playwright";
import { existsSync, mkdirSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { LAUNCH_OPTIONS, RENDERER_DIR, ROOT, preparePage, startStaticServer } from "./harness.mjs";
import { writeComposite } from "./composite.mjs";

const OUT_DIR = join(ROOT, ".visual-out");
const MOCKUP = "docs/superpowers/specs/work-modes/r9/app.html";
const WIDE = { width: 1300, height: 1500 };
const SHORT = { width: 1300, height: 900 };
const NARROW = { width: 390, height: 844 };
const log = (m) => process.stdout.write(`[visual:wm-sessions] ${m}\n`);
const failures = [];
const check = (name, ok, detail = "") => {
  log(`  ${ok ? "ok  " : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures.push(name);
};

const appUrl = (base) => `${base}/app/index.html?demo&desktop&ui=wm&wmsessions`;
const mockupScheme = (page) =>
  page.evaluate(() => {
    document.documentElement.style.colorScheme = matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  });

const home = (page) => page.waitForSelector('[data-testid="wm-project-card"]', { state: "visible", timeout: 30_000 });
/** Envie's Sessions tab. */
const openSessions = async (page) => {
  await home(page);
  await page.locator('[data-testid="wm-project-card"][data-slug="envie"]').click();
  await page.waitForSelector('[data-testid="wm-project-bar"]', { state: "visible" });
  await page.locator('[data-testid="wm-project-bar"] nav button', { hasText: /^Sessions$/ }).click();
  await page.waitForSelector('[data-screen="wm-sessions"] [data-testid="wm-session-row"]', { state: "visible" });
  await page.mouse.move(0, 0);
};
const row = (page, name) => page.locator('[data-testid="wm-session-row"]', { hasText: name }).first();
const openAgent = async (page) => {
  await openSessions(page);
  await row(page, "Send duplicate-merge numbers").click();
  await page.waitForSelector('[data-screen="wm-agent-session"] .wm-bub', { state: "visible" });
  await page.mouse.move(0, 0);
};
const openTerm = async (page) => {
  await openSessions(page);
  await row(page, "zsh").click();
  await page.waitForSelector('[data-testid="wm-session-bar"]', { state: "visible" });
  await page.waitForSelector(".xterm", { state: "attached" });
  await page.mouse.move(0, 0);
};
const openContext = async (page) => {
  await home(page);
  await page.waitForSelector('[data-testid="wm-decision"] .wm-ask-link', { state: "visible" });
  await page.locator('[data-testid="wm-decision"] .wm-ask-link').first().click();
  await page.waitForSelector("dialog[data-testid='wm-decision-context'][open] .wm-cx h2", { state: "visible" });
};
const mockSessions = (extra) => ({ hash: "#sessions", ready: "main#sessions:not([hidden]) .srow2", region: "#sessions", ...extra });

const SPECS = [
  {
    id: "context",
    viewport: SHORT,
    app: { actions: openContext, region: "dialog[data-testid='wm-decision-context']" },
    mock: { hash: "#home", ready: "main#home:not([hidden]) [data-ctx='13']", region: "#ctx", actions: async (p) => { await p.click("#home [data-ctx='13']"); await p.waitForSelector("#ctx[open]"); } },
  },
  { id: "sessions", viewport: WIDE, app: { actions: openSessions, region: { union: ['[data-testid="wm-project-bar"]', '[data-screen="wm-sessions"]'] } }, mock: mockSessions() },
  {
    id: "sessions-open",
    viewport: WIDE,
    app: { actions: async (p) => { await openSessions(p); await p.locator("details.wm-fold > summary").click(); }, region: { union: ['[data-testid="wm-project-bar"]', '[data-screen="wm-sessions"]'] } },
    mock: mockSessions({ actions: (p) => p.click("#sessions details > summary") }),
  },
  { id: "session", viewport: SHORT, app: { actions: openAgent, region: '[data-screen="wm-agent-session"]' }, mock: { hash: "#session", ready: "main#session:not([hidden]) .sesshead", region: "#session" } },
  { id: "term", viewport: SHORT, app: { actions: openTerm, region: { union: ['[data-testid="wm-session-bar"]', ".xterm"] } }, mock: { hash: "#term", ready: "main#term:not([hidden]) .termpane", region: "#term" } },
  { id: "sessions-narrow", viewport: NARROW, app: { actions: openSessions, region: "body" }, mock: mockSessions({ region: "body" }) },
  { id: "session-narrow", viewport: NARROW, app: { actions: openAgent, region: "body" }, mock: { hash: "#session", ready: "main#session:not([hidden]) .sesshead", region: "body" } },
];

async function regionShot(page, region) {
  if (typeof region === "string") {
    const loc = page.locator(region);
    return { png: await loc.screenshot(), box: await loc.boundingBox() };
  }
  const boxes = await Promise.all(region.union.map((s) => page.locator(s).first().boundingBox()));
  const x = Math.min(...boxes.map((b) => b.x));
  const y = Math.min(...boxes.map((b) => b.y));
  const clip = { x, y, width: Math.max(...boxes.map((b) => b.x + b.width)) - x, height: Math.max(...boxes.map((b) => b.y + b.height)) - y };
  return { png: await page.screenshot({ clip }), box: clip };
}

/** What a jsdom test cannot say: the native dialogs' Esc and light dismiss, focus return, the fold with the keyboard, pinned and full-height layout, overflow. */
async function browserChecks(browser, baseURL, scheme) {
  const ctx = await browser.newContext({ viewport: SHORT, colorScheme: scheme, reducedMotion: "reduce" });
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await preparePage(page, { url: appUrl(baseURL), readySelector: '[data-screen="session"]', actions: (p) => openContext(p) });
  log(`browser checks (${scheme})`);

  const question = page.locator('[data-testid="wm-decision"] .wm-ask-link').first();
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => !document.querySelector("dialog[data-testid='wm-decision-context'][open]"));
  for (const how of ["Escape", "outside"]) {
    await question.focus();
    await question.click();
    await page.waitForSelector("dialog[data-testid='wm-decision-context'][open] .wm-cx h2");
    const named = await page.locator("dialog[data-testid='wm-decision-context']").evaluate((d) => document.getElementById(d.getAttribute("aria-labelledby")).textContent);
    check(`the Context panel is named by the question (${how})`, named.length > 10, named.slice(0, 60));
    if (how === "Escape") await page.keyboard.press("Escape");
    else await page.mouse.click(100, 400);
    await page.waitForFunction(() => !document.querySelector("dialog[data-testid='wm-decision-context'][open]"));
    check(`${how === "Escape" ? "Esc" : "a click outside"} closes it and focus returns to the question`, await question.evaluate((e) => e === document.activeElement));
  }
  check("no page errors (Context)", errors.length === 0, errors.join(" | "));
  await ctx.close();

  // the Sessions tab and the session view
  const sctx = await browser.newContext({ viewport: SHORT, colorScheme: scheme, reducedMotion: "reduce" });
  const sp = await sctx.newPage();
  const serrors = [];
  sp.on("pageerror", (e) => serrors.push(String(e)));
  await preparePage(sp, { url: appUrl(baseURL), readySelector: '[data-screen="session"]', actions: openSessions });
  const fold = sp.locator("details.wm-fold");
  check("the finished sessions are folded to begin with", (await fold.evaluate((d) => d.open)) === false);
  await fold.locator("summary").focus();
  await sp.keyboard.press("Enter");
  check("the fold opens with the keyboard", await fold.evaluate((d) => d.open));
  await sp.keyboard.press("Enter");
  check("…and closes again", (await fold.evaluate((d) => d.open)) === false);
  const states = await sp.evaluate(() => [...document.querySelectorAll('[data-testid="wm-session-row"]')].map((r) => [r.closest("details") ? "finished" : "live", r.querySelector(".wm-logo")?.getAttribute("data-state") ?? "term"]));
  check("running sessions come first in the list, before the fold", states.findIndex((s) => s[1] === "run") < states.findIndex((s) => s[0] === "finished" || s[1] === "ok"), JSON.stringify(states.slice(0, 5)));

  await row(sp, "Send duplicate-merge numbers").click();
  await sp.waitForSelector('[data-screen="wm-agent-session"] .wm-bub');
  const pinned = await sp.evaluate(() => {
    const bar = document.querySelector('[data-testid="wm-instruct"]').getBoundingClientRect();
    return Math.abs(bar.bottom - innerHeight);
  });
  check("the 'Tell Manta about #210…' box is pinned to the bottom", pinned <= 1, `${pinned}px`);
  const inputs = await sp.locator('[data-screen="wm-agent-session"] input, [data-screen="wm-agent-session"] textarea').count();
  check("the session view has one input and no composer", inputs === 1, `${inputs}`);
  await sp.getByRole("button", { name: "Stop", exact: true }).click();
  await sp.waitForSelector("dialog[data-testid='stop-dialog'][open]");
  const focused = await sp.evaluate(() => document.activeElement?.textContent);
  check("Stop opens today's dialog with 'Keep running' focused", focused === "Keep running", String(focused));
  await sp.keyboard.press("Escape");
  await sp.waitForFunction(() => !document.querySelector("dialog[data-testid='stop-dialog'][open]"));
  check("Esc leaves the task alone", (await sp.getByRole("button", { name: "Stop", exact: true }).count()) === 1);
  check("no page errors (Sessions)", serrors.length === 0, serrors.join(" | "));
  await sctx.close();

  // the terminal fills the page under its bar
  const tctx = await browser.newContext({ viewport: SHORT, colorScheme: scheme, reducedMotion: "reduce" });
  const tp = await tctx.newPage();
  await preparePage(tp, { url: appUrl(baseURL), readySelector: '[data-screen="session"]', actions: openTerm });
  const fit = await tp.evaluate(() => {
    const bar = document.querySelector('[data-testid="wm-session-bar"]').getBoundingClientRect();
    const term = document.querySelector(".xterm").getBoundingClientRect();
    return { gap: Math.round(term.top - bar.bottom), bottom: Math.round(innerHeight - term.bottom) };
  });
  check("the terminal starts under its bar and runs to the bottom of the window", Math.abs(fit.gap) <= 12 && fit.bottom <= 12, JSON.stringify(fit));
  await tctx.close();

  for (const [name, open] of [["sessions", openSessions], ["session", openAgent], ["term", openTerm]]) {
    const nctx = await browser.newContext({ viewport: NARROW, colorScheme: scheme, reducedMotion: "reduce" });
    const np = await nctx.newPage();
    await preparePage(np, { url: appUrl(baseURL), readySelector: '[data-screen="session"]', actions: open });
    const overflow = await np.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    check(`390 px (${name}): no sideways overflow`, overflow <= 0, `${overflow}px`);
    if (name !== "sessions") {
      // the way back keeps its whole name: not shrunk to a letter, not cut
      const back = await np.locator(".wm-crumb-btn").evaluate((b) => ({ text: b.textContent, w: Math.round(b.getBoundingClientRect().width), cut: b.scrollWidth > b.clientWidth }));
      check(`390 px (${name}): the back link reads in full ("Envie · Sessions")`, back.text === "Envie · Sessions" && back.w >= 90 && !back.cut, JSON.stringify(back));
      const inside = await np.evaluate(() => [...document.querySelectorAll('[data-testid="wm-session-bar"] *')].every((e) => e.getBoundingClientRect().right <= innerWidth + 1));
      check(`390 px (${name}): the whole bar, buttons included, is inside the window`, inside);
    }
    await nctx.close();
  }
}

async function main() {
  if (!existsSync(join(RENDERER_DIR, "index.html"))) throw new Error(`no built renderer at ${RENDERER_DIR}: run \`npm run build\` first`);
  if (!existsSync(join(ROOT, MOCKUP))) throw new Error(`missing mockup ${MOCKUP}`);
  mkdirSync(OUT_DIR, { recursive: true });
  const { server, baseURL } = await startStaticServer({ "/app": RENDERER_DIR, "/": ROOT });
  const browser = await chromium.launch(LAUNCH_OPTIONS);
  try {
    for (const scheme of ["light", "dark"]) {
      for (const spec of SPECS) {
        const shoot = async (url, o, isMock, ready) => {
          const context = await browser.newContext({ viewport: spec.viewport, deviceScaleFactor: 1, reducedMotion: "reduce", colorScheme: scheme });
          const page = await context.newPage();
          const errors = [];
          page.on("pageerror", (e) => errors.push(String(e)));
          page.on("console", (m) => m.type() === "error" && errors.push(`console: ${m.text()}`));
          try {
            await preparePage(page, {
              url,
              readySelector: ready,
              actions: async (p) => {
                if (isMock) {
                  await p.evaluate((hash) => { location.hash = hash; }, o.hash);
                  await p.waitForSelector(o.ready, { state: "attached" });
                  await mockupScheme(p);
                }
                if (o.actions) await o.actions(p);
                await p.waitForTimeout(250);
              },
              finalSelector: isMock ? o.ready : undefined,
            });
            return await regionShot(page, o.region);
          } catch (e) {
            throw new Error(`${spec.id} ${isMock ? "mockup" : "app"}: ${e?.message ?? e}\n  page errors: ${errors.join(" | ") || "none"}`);
          } finally {
            await context.close();
          }
        };
        const app = await shoot(appUrl(baseURL), spec.app, false, '[data-screen="session"]');
        const mock = await shoot(`${baseURL}/${MOCKUP}`, spec.mock, true, "main.screen:not([hidden])");
        const stem = `wm-sessions-${spec.id}-${scheme}`;
        await writeFile(join(OUT_DIR, `${stem}.app.png`), app.png);
        await writeFile(join(OUT_DIR, `${stem}.mockup.png`), mock.png);
        await writeComposite(app.png, mock.png, join(OUT_DIR, `${stem}.compare.png`));
        log(`${stem}: app ${Math.round(app.box.width)}×${Math.round(app.box.height)} · mockup ${Math.round(mock.box.width)}×${Math.round(mock.box.height)}  → .visual-out/${stem}.compare.png`);
      }
      await browserChecks(browser, baseURL, scheme);
    }
  } finally {
    await browser.close();
    server.close();
  }
  if (failures.length) throw new Error(`${failures.length} browser check(s) failed: ${failures.join("; ")}`);
}

main().catch((e) => {
  process.stderr.write(`[visual:wm-sessions] FAILED: ${e?.stack ?? e}\n`);
  process.exit(1);
});

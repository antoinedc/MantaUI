#!/usr/bin/env node
/**
 * scripts/visual/wm-foundations.mjs — the work-modes P0 checks that need a real browser (docs/superpowers/specs/2026-12-19-work-modes-ui-build.md §6, P0).
 *
 *   npm run visual:wm            (builds the renderer first; run it on a Freestyle VM, not on the dev box)
 *
 * Part A, behaviour (exit 1 on any failure). jsdom has no cascade, no animation engine and no top layer, so what only a browser can say is said here:
 *   A0.1  switch off: <html> has no data-ui, and the OLD palette and no `color-scheme` are in force
 *   A0.2  switch on (?ui=wm): data-ui="wm"; the canvas is #F3F6FA / #0D1118; `color-scheme` follows the RESOLVED theme in all three preferences
 *         (system, light, dark), not only the OS
 *   A0.5  StatusLogo `run` has a running animation, and under `prefers-reduced-motion: reduce` none and full opacity
 *   Sheet focus goes to the heading; Esc, ×, and an outside click (native `closedby` AND the fallback, forced by removing the property) close it;
 *         focus returns to what opened it; a click inside does not close it. The "fallback" run makes this Chromium behave like Chromium 126: no
 *         `closedBy` property and the attribute never set, so only the component's own outside-click handler can close it
 *
 * `--only-a` / `--only-b` run one part.
 *
 * Part B, conformance (layer 3, judgement): each primitive, light and dark, from the app (the primitives page, ?demo&gallery=wm-primitives&ui=wm) beside the
 * round-9 mockup (docs/superpowers/specs/work-modes/r9/app.html) driven to the same state. Composites go to .visual-out/wm-<id>-<scheme>.compare.png. The mockup
 * is a different DOM, so the pair is the same specimen drawn by each: the mockup's own classes on its own tokens against the component on the app's.
 */

import { chromium } from "playwright";
import { existsSync, mkdirSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { LAUNCH_OPTIONS, RENDERER_DIR, ROOT, preparePage, startStaticServer } from "./harness.mjs";
import { writeComposite } from "./composite.mjs";

const OUT_DIR = join(ROOT, ".visual-out");
const MOCKUP = "docs/superpowers/specs/work-modes/r9/app.html";
const VIEWPORT = { width: 1300, height: 900 };
/** The mockup hides every screen but the open one. */
const MOCKUP_READY = "main.screen:not([hidden])";

const log = (m) => process.stdout.write(`[visual:wm] ${m}\n`);
const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok });
  log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const galleryUrl = (base, query = "") => `${base}/app/index.html?demo&desktop&gallery=wm-primitives${query}`;
const READY = '[data-testid="wm-gallery"]';

async function open(browser, url, opts = {}) {
  const context = await browser.newContext({ viewport: VIEWPORT, colorScheme: "light", reducedMotion: "no-preference", ...opts.context });
  if (opts.init) await context.addInitScript(opts.init);
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
  await page.waitForSelector(READY, { state: "attached", timeout: 30_000 });
  return { context, page, errors };
}

/** What the page resolves for the root: the attribute, color-scheme, the canvas token and the body's painted background. */
const rootState = (page) =>
  page.evaluate(() => {
    const cs = getComputedStyle(document.documentElement);
    return {
      ui: document.documentElement.getAttribute("data-ui"),
      theme: document.documentElement.getAttribute("data-theme"),
      colorScheme: cs.colorScheme,
      canvas: cs.getPropertyValue("--canvas").trim(),
      body: getComputedStyle(document.body).backgroundColor,
    };
  });

/** The box has answered the capability list (the demo answers at once) and the page has had a frame to react. */
const settled = (page) => page.evaluate(async () => { await window.api.apiVersion(); await new Promise((r) => setTimeout(r, 150)); });

async function partA(browser, baseURL) {
  // ---- A0.1 switch off
  for (const scheme of ["light", "dark"]) {
    const { context, page } = await open(browser, galleryUrl(baseURL), { context: { colorScheme: scheme } });
    await settled(page);
    const s = await rootState(page);
    check(`A0.1 switch off (${scheme}): no data-ui`, s.ui === null, `data-ui=${s.ui}`);
    check(`A0.1 switch off (${scheme}): the old palette and no color-scheme`, s.canvas === (scheme === "dark" ? "#0B1020" : "#FAF9F7") && s.colorScheme === "normal", `${s.canvas} ${s.colorScheme}`);
    await context.close();
  }

  // ---- A0.2 switch on, three preferences
  const on = "&ui=wm";
  const want = { light: { canvas: "#F3F6FA", body: "rgb(243, 246, 250)" }, dark: { canvas: "#0D1118", body: "rgb(13, 17, 24)" } };
  for (const os of ["light", "dark"]) {
    const { context, page } = await open(browser, galleryUrl(baseURL, on), { context: { colorScheme: os } });
    await page.waitForSelector('html[data-ui="wm"]', { state: "attached" });
    const cases = [["system", os], ["light", "light"], ["dark", "dark"]];
    for (const [pref, resolved] of cases) {
      await page.evaluate((p) => window.__wmGallery.applyTheme(p), pref);
      const s = await rootState(page);
      check(`A0.2 switch on, OS ${os}, preference ${pref}: color-scheme is ${resolved}`, s.colorScheme === resolved && s.theme === resolved, `${s.colorScheme} / data-theme ${s.theme}`);
      check(`A0.2 …and --canvas resolves to ${want[resolved].canvas}, the page paints it`, s.canvas === want[resolved].canvas && s.body === want[resolved].body, `${s.canvas} / ${s.body}`);
    }
    await context.close();
  }

  // ---- A0.5 the breathing logo
  for (const motion of ["no-preference", "reduce"]) {
    const { context, page } = await open(browser, galleryUrl(baseURL, on), { context: { reducedMotion: motion } });
    await page.waitForSelector('.wm-logo[data-state="run"]');
    const r = await page.evaluate(() => {
      const run = document.querySelector('.wm-logo[data-state="run"]');
      const others = [...document.querySelectorAll(".wm-logo:not([data-state='run'])")];
      return {
        names: run.getAnimations().map((a) => a.animationName),
        opacity: getComputedStyle(run).opacity,
        othersAnimated: others.filter((o) => o.getAnimations().length > 0).length,
        label: run.getAttribute("aria-label"),
      };
    });
    if (motion === "no-preference") check("A0.5 motion allowed: the running logo breathes (wm-breathe)", r.names.includes("wm-breathe"), r.names.join(","));
    else check("A0.5 reduced motion: no animation and full opacity", r.names.length === 0 && r.opacity === "1", `${r.names.length} animations, opacity ${r.opacity}`);
    check(`A0.5 (${motion}): only the running logo ever animates`, r.othersAnimated === 0);
    check(`A0.5 (${motion}): the running logo is named "Running"`, r.label === "Running");
    await context.close();
  }

  // ---- the loader appears after its delay, and Retry works
  {
    const { context, page } = await open(browser, galleryUrl(baseURL, on));
    await page.waitForSelector('[data-gallery="loader"] .wm-loader', { state: "visible", timeout: 5000 });
    check("loader: the circling loader shows once its 300 ms have passed", true);
    await page.getByRole("button", { name: "Retry" }).click();
    check("ReadState: Retry calls its handler", (await page.textContent('[data-testid="wm-retries"]')).startsWith("1 "));
    await context.close();
  }

  // ---- Sheet, native `closedby` and the fallback
  const native = await (async () => {
    const { context, page } = await open(browser, galleryUrl(baseURL, on));
    const v = await page.evaluate(() => ({ closedBy: "closedBy" in HTMLDialogElement.prototype, chrome: navigator.userAgent.match(/Chrome\/([\d.]+)/)?.[1] }));
    await context.close();
    return v;
  })();
  log(`this Chromium ${native.chrome} ${native.closedBy ? "HAS" : "does NOT have"} dialog closedby`);
  for (const forceFallback of [false, true]) {
    const label = forceFallback ? "fallback (closedby removed)" : "native";
    if (!forceFallback && !native.closedBy) continue;
    const { context, page } = await open(browser, galleryUrl(baseURL, on), {
      context: { reducedMotion: "reduce" },
      // a Chromium that has no `closedby`: no property, and the attribute does nothing (here: it is never set), so only the component's own fallback can close it
      init: forceFallback
        ? () => {
            delete HTMLDialogElement.prototype.closedBy;
            const set = Element.prototype.setAttribute;
            Element.prototype.setAttribute = function (name, value) {
              if (String(name).toLowerCase() === "closedby") return;
              return set.call(this, name, value);
            };
          }
        : undefined,
    });
    await page.waitForSelector('html[data-ui="wm"]', { state: "attached" });
    const invoker = page.getByTestId("wm-open-sheet");
    const dlg = page.locator("dialog.wm-sheet");
    const isOpen = () => dlg.evaluate((d) => d.open);
    const focusIs = (sel) => page.evaluate((s) => document.activeElement?.matches(s) ?? false, sel);

    await invoker.focus();
    await invoker.click();
    await dlg.waitFor({ state: "visible" });
    const geometry = await dlg.evaluate((d) => { const r = d.getBoundingClientRect(); return { right: r.right, top: r.top, w: r.width, h: r.height, modal: d.matches(":modal"), name: document.getElementById(d.getAttribute("aria-labelledby"))?.textContent }; });
    check(`Sheet ${label}: opens as a modal on the right edge, 500 px wide, full height`, geometry.modal && Math.abs(geometry.right - VIEWPORT.width) < 1 && geometry.w === 500 && geometry.h === VIEWPORT.height, JSON.stringify(geometry));
    check(`Sheet ${label}: named by its heading, which has focus`, geometry.name === "#212 Google's earlier closing time wins" && (await focusIs("dialog.wm-sheet h1")));

    await page.keyboard.press("Escape");
    check(`Sheet ${label}: Esc closes it and focus returns to what opened it`, !(await isOpen()) && (await focusIs('[data-testid="wm-open-sheet"]')));

    await invoker.click();
    await dlg.waitFor({ state: "visible" });
    await page.mouse.click(900, 40); // inside the panel's header area (x ≥ 800)
    check(`Sheet ${label}: a click inside does not close it`, await isOpen());
    await page.mouse.click(200, 450); // the backdrop
    check(`Sheet ${label}: a click outside closes it`, !(await isOpen()));

    await invoker.click();
    await dlg.waitFor({ state: "visible" });
    await page.getByRole("button", { name: "Close" }).click();
    check(`Sheet ${label}: × closes it`, !(await isOpen()));
    await context.close();
  }
}

// ---- Part B ---------------------------------------------------------------------------------------------------------------------------------------------

/** The mockup is drawn light-dark() under a fixed `color-scheme: light`; follow the capture's scheme like its own toggle does. */
const mockupScheme = (page) =>
  page.evaluate(() => {
    document.documentElement.style.colorScheme = matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  });

const SPECS = [
  {
    id: "status-logo",
    title: "Status logo: run · ok · you · wait · bad · queued · idle",
    ready: '[data-gallery="logos"]',
    final: '[data-testid="wm-gallery"][data-switch="on"]',
    region: '[data-gallery="logos"]',
    mockupRegion: "#wmspec-logos",
    mockupActions: async (page) => {
      await mockupScheme(page);
      await page.evaluate(() => {
        const d = document.createElement("div");
        d.id = "wmspec-logos";
        d.className = "card";
        d.style.cssText = "display:flex;gap:28px;align-items:center;padding:18px;margin-bottom:36px";
        d.innerHTML = ["run", "ok", "you", "wait", "bad", "q", "idle"].map((c) => `<i class="logo ${c}"></i>`).join("");
        document.querySelector("#home .page").prepend(d);
      });
    },
  },
  {
    id: "loader",
    title: "Circling loader (after 300 ms)",
    ready: '[data-gallery="loader"]',
    final: '[data-gallery="loader"] .wm-loader',
    region: '[data-gallery="loader"]',
    mockupRegion: "#home .stx.load",
    mockupActions: async (page) => {
      await mockupScheme(page);
      await page.evaluate(() => document.body.classList.add("m-load"));
    },
  },
  {
    id: "read-error",
    title: "Error state: Couldn't load …. Retry",
    ready: '[data-gallery="error"]',
    final: '[data-gallery="error"] [role="alert"]',
    region: '[data-gallery="error"] [role="alert"]',
    mockupRegion: "#wmspec-err",
    mockupActions: async (page) => {
      await mockupScheme(page);
      await page.evaluate(() => {
        const d = document.createElement("div");
        d.id = "wmspec-err";
        d.className = "stx err";
        d.style.display = "flex";
        d.setAttribute("role", "alert");
        d.innerHTML = "Couldn’t load this task’s history. <button class=\"btn\">Retry</button>";
        document.querySelector("#home .page").prepend(d);
      });
    },
  },
  {
    id: "sheet",
    title: "Side panel (the frame: close ×, heading, border, shadow)",
    query: "&sheet=open",
    ready: "dialog.wm-sheet[open]",
    final: "dialog.wm-sheet[open]",
    region: "dialog.wm-sheet",
    mockupRegion: "#sheet",
    mockupActions: async (page) => {
      await mockupScheme(page);
      await page.evaluate(() => {
        // openItem(212) is the mockup's own panel; its status pill is the Pill primitive (P1), not the panel's frame
        window.openItem("212");
        document.querySelector("#sheet .pill")?.remove();
      });
    },
  },
];

async function partB(browser, baseURL) {
  mkdirSync(OUT_DIR, { recursive: true });
  if (!existsSync(join(ROOT, MOCKUP))) throw new Error(`missing mockup ${MOCKUP}`);
  for (const scheme of ["light", "dark"]) {
    for (const spec of SPECS) {
      const shoot = async (url, o) => {
        const context = await browser.newContext({ viewport: VIEWPORT, deviceScaleFactor: 2, reducedMotion: "reduce", colorScheme: scheme });
        const page = await context.newPage();
        try {
          await preparePage(page, { url, readySelector: o.ready, finalSelector: o.final, actions: o.actions });
          const loc = page.locator(o.region);
          await loc.waitFor({ state: "visible" });
          return { png: await loc.screenshot(), box: await loc.boundingBox() };
        } finally {
          await context.close();
        }
      };
      const app = await shoot(galleryUrl(baseURL, `&ui=wm${spec.query ?? ""}`), { ready: spec.ready, final: spec.final, region: spec.region });
      const mock = await shoot(`${baseURL}/${MOCKUP}`, { ready: MOCKUP_READY, final: MOCKUP_READY, region: spec.mockupRegion, actions: spec.mockupActions });
      const stem = `wm-${spec.id}-${scheme}`;
      await writeFile(join(OUT_DIR, `${stem}.app.png`), app.png);
      await writeFile(join(OUT_DIR, `${stem}.mockup.png`), mock.png);
      await writeComposite(app.png, mock.png, join(OUT_DIR, `${stem}.compare.png`));
      const d = (a, b) => `${b - a > 0 ? "+" : ""}${Math.round(b - a)}`;
      log(`${stem}: app ${Math.round(app.box.width)}×${Math.round(app.box.height)} · mockup ${Math.round(mock.box.width)}×${Math.round(mock.box.height)} (width ${d(app.box.width, mock.box.width)}, height ${d(app.box.height, mock.box.height)})  → .visual-out/${stem}.compare.png`);
    }
  }
}

async function main() {
  if (!existsSync(join(RENDERER_DIR, "index.html"))) throw new Error(`no built renderer at ${RENDERER_DIR}: run \`npm run build\` first`);
  const { server, baseURL } = await startStaticServer({ "/app": RENDERER_DIR, "/": ROOT });
  const browser = await chromium.launch(LAUNCH_OPTIONS);
  try {
    if (process.argv.includes("--only-b")) await partB(browser, baseURL);
    else if (process.argv.includes("--only-a")) await partA(browser, baseURL);
    else {
      await partA(browser, baseURL);
      await partB(browser, baseURL);
    }
  } finally {
    await browser.close();
    server.close();
  }
  const failed = results.filter((r) => !r.ok);
  log(`${results.length - failed.length}/${results.length} checks passed`);
  if (failed.length) {
    for (const f of failed) log(`FAILED: ${f.name}`);
    process.exit(1);
  }
}

main().catch((e) => {
  process.stderr.write(`[visual:wm] FAILED: ${e?.stack ?? e}\n`);
  process.exit(1);
});

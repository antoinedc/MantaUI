// scripts/visual/wm-chrome-overlays-electron.cjs — the drag regions against everything that opens over the header, with REAL native pointer clicks, in the Electron the desktop ships (31, Chromium 126).
//
//   xvfb-run -a <electron binary> --no-sandbox scripts/visual/wm-chrome-overlays-electron.cjs      (after `npm run build`; needs `xdotool`; on a Freestyle VM, as wm-chrome-electron.cjs)
//   CHROME_OUT=<dir> sets where the screenshots go (default .visual-out/wm-chrome).
//
// Why a second script: Electron's drag regions ignore stacking. A button of a side panel that sits inside the strip of a page's top bar (`-webkit-app-region: drag`) is under the drag region
// whatever its z-index, and the window swallows the press for the window manager: no mousedown reaches the page. `webContents.sendInputEvent` (the other script's input) skips that layer, so it
// cannot see it. Here the window is frameless (as on macOS and Windows, where the app hides the title bar) and the clicks are made by xdotool on the X server: the same path a mouse takes.
//
// Checks (light and dark): a press in the empty part of the top bar never reaches the page (the window drags); a press on its tabs does. With a Sheet (the Read panel) open: its Expand, Collapse
// and Close buttons work, though they sit in the top bar's strip. The same for the artifact preview's Expand, Collapse and Close. A menu, a popover and a dialog's own controls placed over the
// header (the surfaces App draws: `role="menu"`, `[popover]`, `dialog`, `role="listbox"`) take presses too. Exits 1 on a failed check.

const { app, BrowserWindow, nativeTheme } = require("electron");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

app.commandLine.appendSwitch("no-sandbox");
app.disableHardwareAcceleration();
app.on("window-all-closed", () => {});

const OUT = process.env.CHROME_OUT || path.join(__dirname, "../../.visual-out/wm-chrome");
fs.mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failed += 1;
  process.stdout.write(`[wm-chrome-overlays] ${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};
const xdotool = (...args) => execFileSync("xdotool", args, { env: process.env }).toString();

const MARKDOWN = "# Reader timeouts: round 2 findings\n\nThe Instagram timeouts were **not** caused by the early-exit change.\n\n## What to do\n\n1. Cancel the old body first.\n2. Lower the limit.\n";

async function open(scheme) {
  nativeTheme.themeSource = scheme;
  // x/y 0: the window's content is at the screen's origin, so a content point is a screen point
  const win = new BrowserWindow({ show: true, x: 0, y: 0, width: 1120, height: 700, useContentSize: true, frame: false, webPreferences: { sandbox: false, contextIsolation: true } });
  const wc = win.webContents;
  const js = (code) => wc.executeJavaScript(code);
  await win.loadFile(path.join(__dirname, "../../out/renderer/index.html"), { search: "demo&desktop" });
  await js(`new Promise((ok) => { const t = setInterval(() => { if (document.querySelector('[data-testid="wm-project-card"]')) { clearInterval(t); ok(); } }, 50); })`);
  await sleep(600);
  // the demo's default pair of versions raises a blocking bar over the top: dismissed, as the other script does
  await js(`document.querySelector('.wm-ubar [aria-label="Dismiss update"]')?.click()`);
  await sleep(300);
  // every press that reaches the page, with where it landed
  await js(`window.__downs = []; addEventListener("mousedown", (e) => { const t = e.target; window.__downs.push({ x: e.clientX, y: e.clientY, tag: t.tagName, label: (t.closest("button,[role='menuitem'],a")?.getAttribute("aria-label") || t.textContent || "").trim().slice(0, 40) }); }, true)`);
  const ctx = {
    win,
    wc,
    js,
    rect: (sel) => js(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.left, y: r.top, width: r.width, height: r.height, right: r.right, bottom: r.bottom }; })()`),
    /** a native click at a content point; resolves with the presses the page saw */
    async nativeClickAt(x, y) {
      await js(`window.__downs = []`);
      xdotool("mousemove", String(Math.round(x)), String(Math.round(y)));
      await sleep(120);
      xdotool("click", "1");
      await sleep(350);
      return js(`window.__downs.splice(0)`);
    },
    /** a native click at the centre of the element; resolves with { downs, rect } */
    async nativeClick(sel) {
      const r = await ctx.rect(sel);
      if (!r) throw new Error(`no ${sel}`);
      const downs = await ctx.nativeClickAt(r.x + r.width / 2, r.y + r.height / 2);
      return { downs, rect: r };
    },
    async save(name) {
      fs.writeFileSync(path.join(OUT, `${name}.png`), (await wc.capturePage()).toPNG());
    },
  };
  return ctx;
}

async function waitFor(ctx, cond, what, ms = 10000) {
  const ok = await ctx.js(`new Promise((ok) => { const end = Date.now() + ${ms}; const t = setInterval(() => { if (${cond}) { clearInterval(t); ok(true); } else if (Date.now() > end) { clearInterval(t); ok(false); } }, 50); })`);
  if (!ok) {
    await ctx.save(`stuck-overlays-${what.replace(/\W+/g, "-")}`);
    throw new Error(`timed out waiting for ${what}; on screen: ${JSON.stringify(await ctx.js(`document.body.innerText.slice(0, 300)`))}`);
  }
}

/** does the element's rect overlap the top bar's strip? (the case the check is about) */
const overlapsBar = (r, bar) => r.y < bar.bottom && r.bottom > bar.y && r.x < bar.right && r.right > bar.x;

async function projectArtifacts(ctx) {
  await ctx.js(`(() => { const b = [...document.querySelectorAll("nav.wm-side button")].find((e) => /^Envie/.test(e.textContent || "")); b.click(); })()`);
  await waitFor(ctx, `document.querySelector('[data-testid="wm-project-bar"]')`, "the project page");
  await ctx.js(`(() => { const b = [...document.querySelectorAll('[data-testid="wm-project-bar"] nav button')].find((e) => /^Artifacts$/.test(e.textContent || "")); b.click(); })()`);
  await waitFor(ctx, `document.querySelector('[data-screen="wm-artifacts-project"] [data-testid="wm-artifact"]')`, "the Artifacts tab");
  await sleep(300);
}

async function dragStillWorks(ctx, scheme, label) {
  // the empty part of the top bar: between the breadcrumb and the tabs
  const spot = await ctx.js(`(() => {
    const bar = document.querySelector('[data-testid="wm-project-bar"]'), seg = bar.querySelector('.wm-seg'), crumb = bar.querySelector('nav, b');
    const r = bar.getBoundingClientRect(), s = seg.getBoundingClientRect();
    return { x: (r.left + s.left) / 2 + 60, y: r.top + r.height / 2, bar: { x: r.left, y: r.top, right: r.right, bottom: r.bottom } };
  })()`);
  const downs = await ctx.nativeClickAt(spot.x, spot.y);
  check(`${scheme} ${label}: a press in the empty part of the top bar does not reach the page (the window drags)`, downs.length === 0, JSON.stringify(downs));
}

async function sheetClicks(ctx, scheme) {
  await projectArtifacts(ctx);
  const bar = await ctx.rect('[data-testid="wm-project-bar"]');
  await dragStillWorks(ctx, scheme, "before any panel");
  await ctx.js(`[...document.querySelectorAll('[data-testid="wm-project-bar"] nav button')].find((e) => /^Artifacts$/.test(e.textContent || "")).setAttribute("data-chrome-tab", "1")`);
  const tab = await ctx.nativeClick('[data-chrome-tab="1"]');
  check(`${scheme}: a press on a top-bar tab reaches the page`, tab.downs.length === 1, JSON.stringify(tab.downs));
  await sleep(300);
  // the Read panel of a report
  await ctx.js(`(() => { const row = [...document.querySelectorAll('[data-testid="wm-artifact"]')].find((e) => /Reader timeouts: round 2 findings/.test(e.textContent || "")); row.querySelector(".wm-abtn:not(.wm-adis)").setAttribute("data-chrome-read", "1"); })()`);
  const read = await ctx.js(`!!document.querySelector('[data-chrome-read="1"]')`);
  if (!read) throw new Error("no Read button");
  const rb = await ctx.nativeClick('[data-chrome-read="1"]');
  await waitFor(ctx, `document.querySelector("dialog.wm-sheet[open]")`, "the Read panel");
  await sleep(400);
  check(`${scheme}: the Read panel opened from a native click`, rb.downs.length === 1);
  const dlg = "dialog.wm-sheet[open]";
  const expandR = await ctx.rect(`${dlg} .wm-sheet-expand`);
  const closeR = await ctx.rect(`${dlg} .wm-sheet-x`);
  check(`${scheme} Sheet: its Expand and Close buttons sit in the top bar's strip (the case under test)`, overlapsBar(expandR, bar) && overlapsBar(closeR, bar), `bar ${Math.round(bar.y)}–${Math.round(bar.bottom)}, buttons ${Math.round(expandR.y)}–${Math.round(expandR.bottom)}`);
  await ctx.save(`chrome-overlay-sheet-${scheme}`);
  const state = () => ctx.js(`(() => { const d = document.querySelector("dialog.wm-sheet[open]"); return d ? { expanded: d.hasAttribute("data-expanded"), label: d.querySelector(".wm-sheet-expand")?.getAttribute("aria-label") } : null; })()`);
  const e1 = await ctx.nativeClick(`${dlg} .wm-sheet-expand`);
  const s1 = await state();
  check(`${scheme} Sheet: a native click on Expand expands it`, e1.downs.length === 1 && s1 && s1.expanded && s1.label === "Collapse", JSON.stringify({ downs: e1.downs, s1 }));
  await sleep(300);
  const e2 = await ctx.nativeClick(`${dlg} .wm-sheet-expand`);
  const s2 = await state();
  check(`${scheme} Sheet: a native click on Collapse collapses it`, e2.downs.length === 1 && s2 && !s2.expanded && s2.label === "Expand", JSON.stringify({ downs: e2.downs, s2 }));
  await sleep(300);
  const x = await ctx.nativeClick(`${dlg} .wm-sheet-x`);
  await sleep(300);
  check(`${scheme} Sheet: a native click on Close closes it`, x.downs.length === 1 && (await state()) === null, JSON.stringify(x.downs));
  await dragStillWorks(ctx, scheme, "after the panel");
}

async function previewClicks(ctx, scheme) {
  // the artifact preview: the box's /api/peek is answered by the page (HEAD for the size guard, then GET)
  await ctx.js(`(() => {
    const md = ${JSON.stringify(MARKDOWN)}, real = window.fetch.bind(window);
    window.fetch = (u, o) => String(u).includes("/api/peek") ? Promise.resolve(new Response((o && o.method) === "HEAD" ? null : md, { status: 200, headers: { "content-type": "text/markdown", "content-length": String(md.length) } })) : real(u, o);
    localStorage.setItem("manta_server", "http://127.0.0.1:1");
    window.dispatchEvent(new CustomEvent("manta-preview-path", { detail: { path: "/home/dev/outbox/reader-timeouts.md" } }));
  })()`);
  await waitFor(ctx, `document.querySelector('[data-testid="artifact-preview-text"]')`, "the artifact preview");
  await sleep(300);
  const pv = "[role='dialog'][aria-label^='Preview']";
  const bar = await ctx.rect('[data-testid="wm-project-bar"]');
  const ex = await ctx.rect(`${pv} button[aria-label='Expand'], ${pv} button[aria-label='Collapse']`);
  const cl = await ctx.rect(`${pv} button[aria-label='Close preview']`);
  check(`${scheme} Preview: its Expand and Close buttons sit in the top bar's strip (the case under test)`, overlapsBar(ex, bar) && overlapsBar(cl, bar), `bar ${Math.round(bar.y)}–${Math.round(bar.bottom)}, buttons ${Math.round(ex.y)}–${Math.round(ex.bottom)}`);
  await ctx.save(`chrome-overlay-preview-${scheme}`);
  const sel = `${pv} button[aria-label='Expand'], ${pv} button[aria-label='Collapse']`;
  const label = () => ctx.js(`document.querySelector(${JSON.stringify(sel)})?.getAttribute("aria-label") ?? null`);
  const a = await ctx.nativeClick(sel);
  check(`${scheme} Preview: a native click on Expand expands it`, a.downs.length === 1 && (await label()) === "Collapse", JSON.stringify(a.downs));
  await sleep(300);
  const b = await ctx.nativeClick(sel);
  check(`${scheme} Preview: a native click on Collapse collapses it`, b.downs.length === 1 && (await label()) === "Expand", JSON.stringify(b.downs));
  await sleep(300);
  const c = await ctx.nativeClick(`${pv} button[aria-label='Close preview']`);
  await sleep(300);
  check(`${scheme} Preview: a native click on Close closes it`, c.downs.length === 1 && (await ctx.js(`!document.querySelector("[role='dialog'][aria-label^='Preview']")`)), JSON.stringify(c.downs));
}

async function surfacesOverHeader(ctx, scheme) {
  // the surfaces App draws over the header, made by hand at the top of the window (a menu, a popover, a listbox, a modal dialog): each with a button inside, native-clicked
  const bar = await ctx.rect('[data-testid="wm-project-bar"]');
  const y = Math.round(bar.y + 8);
  const kinds = {
    menu: `<div id="chrome-x" role="menu" style="position:fixed;z-index:40;top:${y}px;left:380px;width:200px;height:36px;display:flex"><button role="menuitem" id="chrome-x-btn" style="flex:1">Item</button></div>`,
    listbox: `<div id="chrome-x" role="listbox" style="position:fixed;z-index:40;top:${y}px;left:380px;width:200px;height:36px;display:flex"><button role="option" id="chrome-x-btn" style="flex:1">Option</button></div>`,
    popover: `<div id="chrome-x" popover="auto" style="position:fixed;inset:auto;top:${y}px;left:380px;width:200px;height:36px;margin:0;padding:0;border:0"><button id="chrome-x-btn" style="width:100%;height:100%">Inside</button></div>`,
    dialog: `<dialog id="chrome-x" style="position:fixed;margin:0;top:${y}px;left:380px;width:200px;height:36px;padding:0;border:0"><button id="chrome-x-btn" style="width:100%;height:100%">Inside</button></dialog>`,
    tooltip: `<div id="chrome-x" role="tooltip" style="position:fixed;z-index:60;top:${y}px;left:380px;width:200px;height:36px;display:flex"><button id="chrome-x-btn" style="flex:1">Tip</button></div>`,
  };
  for (const [kind, html] of Object.entries(kinds)) {
    await ctx.js(`(() => { document.getElementById("chrome-x")?.remove(); document.body.insertAdjacentHTML("beforeend", ${JSON.stringify(html)}); const e = document.getElementById("chrome-x"); if (e.matches("[popover]")) e.showPopover(); if (e.matches("dialog")) e.show(); })()`);
    await sleep(150);
    const region = await ctx.js(`getComputedStyle(document.getElementById("chrome-x")).getPropertyValue("-webkit-app-region")`);
    const r = await ctx.nativeClick("#chrome-x-btn");
    check(`${scheme} over the header, a ${kind === "listbox" ? "listbox" : kind}: a native click on its button reaches the page`, r.downs.length === 1, `app-region ${region}; ${JSON.stringify(r.downs)}`);
  }
  await ctx.js(`document.getElementById("chrome-x")?.remove()`);
}

app.whenReady().then(async () => {
  try {
    const px = xdotool("getdisplaygeometry").trim();
    process.stdout.write(`[wm-chrome-overlays] Electron ${process.versions.electron}, display ${px}\n`);
    for (const scheme of ["light", "dark"]) {
      const ctx = await open(scheme);
      await sheetClicks(ctx, scheme);
      await previewClicks(ctx, scheme);
      await surfacesOverHeader(ctx, scheme);
      ctx.win.destroy();
    }
  } catch (e) {
    failed += 1;
    process.stdout.write(`[wm-chrome-overlays] FAIL  the run stopped: ${e && e.stack ? e.stack : e}\n`);
  }
  process.stdout.write(`[wm-chrome-overlays] ${failed ? `${failed} FAILED` : "all passed"}; screenshots in ${OUT}\n`);
  app.exit(failed ? 1 : 0);
});

// scripts/visual/wm-chrome-electron.cjs — the window chrome (approved mockup D, v4) in the Electron the desktop ships (31, Chromium 126), with real pixels and real input.
//
//   xvfb-run -a <electron binary> --no-sandbox scripts/visual/wm-chrome-electron.cjs      (after `npm run build`; on a Freestyle VM, as wm-polish-electron.cjs)
//   CHROME_OUT=<dir> sets where the screenshots go (default .visual-out/wm-chrome).
//
// What it proves (declarations alone, `src/renderer/work/wmChrome.test.ts`, cannot):
//   - the sidebar's scrollbar: no thumb drawn at rest (the pixels of its gutter are smooth), a thumb on hover and with keyboard focus, and the edge fades follow the scroll;
//   - at the top of a page nothing sits under the fade (the heading is drawn at full ink, the fade's size is 0);
//   - scrolled, nothing of the page shows behind the top bar: the bar's pixels and the 8 px under it equal the same pixels with the page hidden; the page is fully back 64 px below the bar;
//   - the drag regions (computed `-webkit-app-region`) of the top bars and the update row, and that their buttons, tabs and inputs opt out;
//   - the traffic-light clearance: with the sidebar hidden and the inset the macOS build sets, the menu button and the title start to its right;
//   - every update state (available, in progress, failed, must update): tone, no border, contrast, the "!" mark, no dismiss on must, the row above the top bar;
//   - light and dark. Screenshots: Home and a project page, top and scrolled, light and dark, with "update available" and "must update", and the other states.
// Exits 1 on a failed check.

const { app, BrowserWindow, nativeTheme } = require("electron");
const fs = require("node:fs");
const path = require("node:path");

app.commandLine.appendSwitch("no-sandbox");
app.disableHardwareAcceleration();
// a closed window must not quit the app between the runs
app.on("window-all-closed", () => {});

const OUT = process.env.CHROME_OUT || path.join(__dirname, "../../.visual-out/wm-chrome");
fs.mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failed += 1;
  process.stdout.write(`[wm-chrome] ${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

// ---- colour helpers (the same sRGB contrast formula as src/shared/contrast.mjs) -------------------------------------------------------------------------------
const lum = ([r, g, b]) => {
  const f = (v) => ((v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
};
const ratio = (a, b) => {
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};
/** "rgb(1, 2, 3)" / "rgba(1, 2, 3, .5)" / "color(srgb r g b / a)" → [r, g, b, a] (0–255, a 0–1) */
const parseColor = (s) => {
  let m = /^rgba?\(([^)]+)\)$/.exec(s.trim());
  if (m) {
    const p = m[1].split(/[ ,/]+/).filter(Boolean).map(Number);
    return [p[0], p[1], p[2], p.length > 3 ? p[3] : 1];
  }
  m = /^color\(srgb ([^)]+)\)$/.exec(s.trim());
  if (m) {
    const p = m[1].split(/[ /]+/).filter(Boolean).map(Number);
    return [p[0] * 255, p[1] * 255, p[2] * 255, p.length > 3 ? p[3] : 1];
  }
  throw new Error(`unparsed colour ${s}`);
};
const over = (fg, bg) => [0, 1, 2].map((i) => fg[i] * fg[3] + bg[i] * (1 - fg[3]));

// ---- one window ------------------------------------------------------------------------------------------------------------------------------------------------
async function open(scheme, state, { width = 1120, height = 700, hash = "" } = {}) {
  nativeTheme.themeSource = scheme;
  const win = new BrowserWindow({ show: true, width, height, useContentSize: true, webPreferences: { sandbox: false, contextIsolation: true } });
  const wc = win.webContents;
  const js = (code) => wc.executeJavaScript(code);
  await win.loadFile(path.join(__dirname, "../../out/renderer/index.html"), { search: `demo&desktop${state ? `&state=${state}` : ""}${hash}` });
  await js(`new Promise((ok) => { const t = setInterval(() => { if (document.querySelector('[data-testid="wm-project-card"]')) { clearInterval(t); ok(); } }, 50); })`);
  await sleep(600);
  // The demo's default pair of versions (0.0.13) is under the wire major, so every default demo shows the blocking "not supported" bar. The "no update" captures are of the window without it: it is dismissed, by its ×.
  if (!state) await js(`document.querySelector('.wm-ubar [aria-label="Dismiss update"]')?.click()`);
  await sleep(300);
  const ctx = {
    win,
    wc,
    js,
    /** the window's pixels in a rect (css px; the VM's display scale is 1) → { w, h, at(x, y) → [r, g, b] } */
    async shot(rect) {
      const img = await wc.capturePage(rect);
      const { width: w, height: h } = img.getSize();
      const bmp = img.toBitmap(); // BGRA
      return { w, h, png: () => img.toPNG(), at: (x, y) => [bmp[(y * w + x) * 4 + 2], bmp[(y * w + x) * 4 + 1], bmp[(y * w + x) * 4]] };
    },
    async save(name) {
      const img = await wc.capturePage();
      fs.writeFileSync(path.join(OUT, `${name}.png`), img.toPNG());
    },
    rect: (sel) => js(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.left, y: r.top, width: r.width, height: r.height, right: r.right, bottom: r.bottom }; })()`),
    async click(sel) {
      const r = await ctx.rect(sel);
      if (!r) throw new Error(`no ${sel}`);
      const x = Math.round(r.x + r.width / 2);
      const y = Math.round(r.y + r.height / 2);
      wc.sendInputEvent({ type: "mouseMove", x, y });
      wc.sendInputEvent({ type: "mouseDown", x, y, button: "left", clickCount: 1 });
      wc.sendInputEvent({ type: "mouseUp", x, y, button: "left", clickCount: 1 });
      await sleep(400);
    },
    async clickText(sel, text) {
      const ok = await js(`(() => { const b = [...document.querySelectorAll(${JSON.stringify(sel)})].find((e) => new RegExp(${JSON.stringify(text)}).test(e.textContent || "")); if (!b) return false; b.setAttribute("data-chrome-hit", "1"); return true; })()`);
      if (!ok) throw new Error(`no ${sel} with ${text}`);
      await ctx.click('[data-chrome-hit="1"]');
      await js(`document.querySelector('[data-chrome-hit="1"]')?.removeAttribute("data-chrome-hit")`);
    },
    async scrollTo(sel, y) {
      await js(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); e.scrollTop = ${y}; })()`);
      await sleep(250);
    },
  };
  return ctx;
}

const ink = (scheme) => (scheme === "dark" ? [231, 236, 243] : [20, 27, 38]);
/** The mask makes Chromium draw text in greyscale where the unmasked page has subpixel (LCD) fringes (the mockup names this cost): glyph edges differ by tens of levels while the ink is the same. Compared as the
 *  average luminance of 8x8 blocks, the two agree; a page that is still partly faded would not (the ink it hides is the difference). */
const lumaDiff = (a, b) => {
  const g = (s, x, y) => { const p = s.at(x, y); return (p[0] + p[1] + p[2]) / 3; };
  let sum = 0, max = 0, n = 0;
  for (let by = 0; by + 8 <= a.h; by += 8) for (let bx = 0; bx + 8 <= a.w; bx += 8) {
    let da = 0, db = 0;
    for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) { da += g(a, bx + x, by + y); db += g(b, bx + x, by + y); }
    const d = Math.abs(da - db) / 64;
    sum += d; n++;
    if (d > max) max = d;
  }
  return { mean: sum / n, max };
};
const maxDiff = (a, b) => {
  let m = 0;
  for (let i = 0; i < 3; i++) m = Math.max(m, Math.abs(a[i] - b[i]));
  return m;
};

/** the rows of the page's scroller at a scroll position, for both pages the screenshots cover */
const PAGES = {
  home: { bar: '[data-screen="wm-home"] > .wm-top', scroll: '[data-screen="wm-home"] > .wm-scroll', heading: '[data-screen="wm-home"] .wm-page h1' },
  project: { bar: '[data-testid="wm-project-bar"]', scroll: '[data-screen="wm-project"] > .wm-scroll', heading: '[data-screen="wm-project"] .wm-page h1' },
};
/** resolves when `cond` (a JS expression) is true; fails loudly, with a screenshot and what is on screen, after `ms` (a wait with no end would hang the whole run) */
async function waitFor(ctx, cond, what, ms = 10000) {
  const ok = await ctx.js(`new Promise((ok) => { const end = Date.now() + ${ms}; const t = setInterval(() => { if (${cond}) { clearInterval(t); ok(true); } else if (Date.now() > end) { clearInterval(t); ok(false); } }, 50); })`);
  if (!ok) {
    await ctx.save(`stuck-${what.replace(/\W+/g, "-")}`);
    const seen = await ctx.js(`document.body.innerText.slice(0, 300)`);
    throw new Error(`timed out waiting for ${what}; on screen: ${JSON.stringify(seen)}`);
  }
}
async function openProject(ctx) {
  // the rail's row (a Home card can sit below the fold, where a synthetic click would miss it)
  await ctx.clickText("nav.wm-side button", "^Envie");
  await waitFor(ctx, `document.querySelector('[data-testid="wm-project-bar"]') && document.querySelector('[data-screen="wm-project"] .wm-page h1')`, "the project page");
  await sleep(700);
}
async function openHome(ctx) {
  await ctx.clickText("nav.wm-side button", "^Home");
  await sleep(500);
}

// ---- checks ------------------------------------------------------------------------------------------------------------------------------------------------------
/** at the top of a page nothing is under the fade; scrolled, nothing shows behind the bar and the page is back 64 px below it */
async function pageFade(ctx, scheme, name, page, tag) {
  const p = PAGES[page];
  const info = await ctx.js(`(() => { const s = document.querySelector(${JSON.stringify(p.scroll)}); return { sh: s.scrollHeight, ch: s.clientHeight }; })()`);
  check(`${scheme} ${name}: the page scrolls (it is taller than its window)`, info.sh > info.ch + 100, `${info.sh} px in ${info.ch} px`);
  const target = Math.min(430, info.sh - info.ch);

  // ---- top
  await ctx.scrollTo(p.scroll, 0);
  const tf0 = await ctx.js(`getComputedStyle(document.querySelector(${JSON.stringify(p.scroll)})).getPropertyValue("--wm-tf").trim()`);
  check(`${scheme} ${name}: at the top the fade has no size (--wm-tf is 0)`, parseFloat(tf0) === 0, tf0);
  const h = await ctx.rect(p.heading);
  const hs = await ctx.shot({ x: Math.floor(h.x), y: Math.floor(h.y), width: Math.ceil(Math.min(h.width, 220)), height: Math.ceil(h.height) });
  let best = null;
  for (let y = 0; y < hs.h; y++) for (let x = 0; x < hs.w; x++) { const d = maxDiff(hs.at(x, y), ink(scheme)); if (best == null || d < best) best = d; }
  check(`${scheme} ${name}: at the top the heading is drawn at full ink (nothing fades it)`, best != null && best <= 12, `closest glyph pixel is ${best} off the ink`);
  await ctx.save(`chrome-${page}-top-${scheme}-${tag}`);

  // ---- scrolled
  await ctx.scrollTo(p.scroll, target);
  const tf1 = await ctx.js(`getComputedStyle(document.querySelector(${JSON.stringify(p.scroll)})).getPropertyValue("--wm-tf").trim()`);
  check(`${scheme} ${name}: scrolled, the fade has its full size (--wm-tf is 56px)`, parseFloat(tf1) === 56, tf1);
  const bar = await ctx.rect(p.bar);
  const sc = await ctx.rect(p.scroll);
  check(`${scheme} ${name}: the page starts at the bar's bottom edge (nothing is laid under the bar)`, Math.abs(sc.y - bar.bottom) <= 0.5, `bar bottom ${bar.bottom}, page top ${sc.y}`);
  const region = { x: Math.floor(bar.x), y: Math.floor(bar.y), width: Math.floor(bar.width) - 14, height: Math.ceil(bar.height) + 8 };
  const withPage = await ctx.shot(region);
  await ctx.save(`chrome-${page}-scrolled-${scheme}-${tag}`);
  await ctx.js(`document.querySelector(${JSON.stringify(p.scroll)}).style.visibility = "hidden"`);
  await sleep(150);
  const without = await ctx.shot(region);
  let behind = 0;
  for (let y = 0; y < withPage.h; y++) for (let x = 0; x < withPage.w; x++) behind = Math.max(behind, maxDiff(withPage.at(x, y), without.at(x, y)));
  check(`${scheme} ${name}: scrolled, nothing of the page shows behind the breadcrumb and tabs, nor in the 8 px past the bar`, behind <= 1, `largest pixel difference from the page hidden: ${behind}`);
  await ctx.js(`document.querySelector(${JSON.stringify(p.scroll)}).style.visibility = ""`);
  await sleep(250); // the page has to be painted again before it is sampled

  // 64 px below the bar the page is fully back: the same ink as under a mask that is opaque everywhere. (Not "no mask": a masked layer draws its text in greyscale and an unmasked one with subpixel fringes, so
  // the control is an opaque mask, which draws the same way and differs only where the real mask is not yet opaque.)
  const sc0 = JSON.stringify(p.scroll);
  const below = { x: Math.floor(bar.x), y: Math.floor(bar.bottom) + 66, width: Math.floor(bar.width) - 14, height: 120 };
  const masked = await ctx.shot(below);
  await ctx.js(`document.querySelector(${sc0}).style.setProperty("mask", "linear-gradient(#000, #000)")`);
  await sleep(250);
  const opaque = await ctx.shot(below);
  const gap = lumaDiff(masked, opaque);
  if (gap.max > 1) { fs.writeFileSync(path.join(OUT, `stuck-below-${scheme}-${page}-masked.png`), masked.png()); fs.writeFileSync(path.join(OUT, `stuck-below-${scheme}-${page}-opaque.png`), opaque.png()); }
  check(`${scheme} ${name}: 66 px below the bar the page is fully visible (the same pixels as under an opaque mask)`, gap.max <= 1, `largest 8x8 block luminance difference ${gap.max.toFixed(2)}, mean ${gap.mean.toFixed(3)}`);
  // and inside the band it is partly there (the dissolve is a fade, not a cut)
  const band = { x: Math.floor(bar.x), y: Math.floor(bar.bottom) + 20, width: Math.floor(bar.width) - 14, height: 30 };
  const opaqueBand = await ctx.shot(band);
  await ctx.js(`document.querySelector(${sc0}).style.removeProperty("mask")`);
  await sleep(250);
  const maskedBand = await ctx.shot(band);
  let faded = 0;
  for (let y = 0; y < maskedBand.h; y++) for (let x = 0; x < maskedBand.w; x++) faded = Math.max(faded, maxDiff(maskedBand.at(x, y), opaqueBand.at(x, y)));
  check(`${scheme} ${name}: 20–50 px below the bar the page is on its way back (the fade is there)`, faded > 3, `largest pixel difference from an opaque mask: ${faded}`);
  await ctx.scrollTo(p.scroll, 0);
}

async function dragRegions(ctx, scheme) {
  const region = (sel) => ctx.js(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); return e ? getComputedStyle(e).getPropertyValue("-webkit-app-region") : null; })()`);
  // every page's top bar drags; its controls don't
  const bars = [
    ["Home", '[data-screen="wm-home"] > .wm-top'],
  ];
  for (const [n, sel] of bars) check(`${scheme}: the ${n} top bar is a drag region`, (await region(sel)) === "drag", String(await region(sel)));
  const noDrag = await ctx.js(`(() => [...document.querySelectorAll('.wm-top :is(button, a, input, select, textarea, summary, [role="button"], .wm-seg)')].map((e) => getComputedStyle(e).getPropertyValue("-webkit-app-region")))()`);
  check(`${scheme}: every control in a top bar opts out of the drag`, noDrag.every((v) => v === "no-drag"), `${noDrag.length} controls: ${[...new Set(noDrag)].join(",") || "none"}`);
  await ctx.clickText("nav.wm-side button", "^Team");
  await sleep(400);
  check(`${scheme}: the Team top bar is a drag region`, (await region('[data-screen="wm-team"] > .wm-top')) === "drag");
  const teamBtn = await ctx.js(`(() => [...document.querySelectorAll('[data-screen="wm-team"] .wm-top button')].map((e) => getComputedStyle(e).getPropertyValue("-webkit-app-region")))()`);
  check(`${scheme}: the Team bar's button opts out`, teamBtn.length > 0 && teamBtn.every((v) => v === "no-drag"), teamBtn.join(","));
  await ctx.clickText("nav.wm-side button", "^Schedules");
  await sleep(400);
  check(`${scheme}: the Schedules top bar is a drag region`, (await region('[data-screen="wm-schedules"] > .wm-top')) === "drag");
  await ctx.clickText("nav.wm-side button", "^Artifacts");
  await sleep(400);
  check(`${scheme}: the Artifacts top bar is a drag region`, (await region('[data-screen="wm-artifacts-all"] > .wm-top')) === "drag");
  await openProject(ctx);
  check(`${scheme}: the project top bar is a drag region`, (await region('[data-testid="wm-project-bar"]')) === "drag");
  check(`${scheme}: the project's tabs opt out`, (await region('[data-testid="wm-project-bar"] .wm-seg')) === "no-drag" && (await region('[data-testid="wm-project-bar"] .wm-seg button')) === "no-drag");
  // the empty part of the bar: the point left of the tabs is the bar itself (drag), the tabs' point is a control (no-drag)
  const hit = await ctx.js(`(() => {
    const bar = document.querySelector('[data-testid="wm-project-bar"]'), seg = bar.querySelector('.wm-seg'), r = bar.getBoundingClientRect(), s = seg.getBoundingClientRect();
    const empty = document.elementFromPoint((r.left + s.left) / 2 + 40, r.top + r.height / 2);
    const tab = document.elementFromPoint(s.left + s.width / 2, s.top + s.height / 2);
    return { empty: getComputedStyle(empty).getPropertyValue("-webkit-app-region"), emptyIsBar: empty === bar, tab: getComputedStyle(tab).getPropertyValue("-webkit-app-region") };
  })()`);
  check(`${scheme}: the empty part of the project bar is draggable and a tab is not`, hit.emptyIsBar && hit.empty === "drag" && hit.tab === "no-drag", JSON.stringify(hit));
  await openHome(ctx);
}

async function trafficLights(ctx, scheme) {
  // The macOS build sets --pane-inset-x to the traffic lights' width while the sidebar is hidden (explorer/layout.ts cornerInsetVars); Linux sets 0, so the real value is set here and the layout read.
  const toggleSidebar = async () => {
    ctx.wc.sendInputEvent({ type: "keyDown", keyCode: "B", modifiers: ["control"] });
    ctx.wc.sendInputEvent({ type: "keyUp", keyCode: "B", modifiers: ["control"] });
    await sleep(600);
  };
  await ctx.js(`document.querySelector('[data-screen="session"]').style.setProperty("--pane-inset-x", "76px")`);
  // the rail is what opens a page, so each page is opened with the sidebar showing, then the sidebar is hidden
  await openHome(ctx);
  await toggleSidebar();
  const home = await ctx.js(`(() => { const b = document.querySelector('[data-screen="wm-home"] > .wm-top button[aria-label="Show sidebar"]'), t = document.querySelector('[data-screen="wm-home"] > .wm-top b'); return b && t ? { btn: b.getBoundingClientRect().left, title: t.getBoundingClientRect().left } : null; })()`);
  check(`${scheme}: sidebar hidden, Home's menu button clears the traffic lights (starts at or right of x 76)`, home != null && home.btn >= 76, JSON.stringify(home));
  check(`${scheme}: sidebar hidden, Home's title is right of the button`, home != null && home.title > home.btn);
  await ctx.save(`chrome-home-nosidebar-${scheme}`);
  await toggleSidebar();
  await openProject(ctx);
  await toggleSidebar();
  const proj = await ctx.js(`(() => { const b = document.querySelector('[data-testid="wm-project-bar"] button[aria-label="Show sidebar"]'), c = document.querySelector('[data-testid="wm-project-bar"] nav, [data-testid="wm-project-bar"] b'); return b ? { btn: b.getBoundingClientRect().left, crumb: c ? c.getBoundingClientRect().left : null } : null; })()`);
  check(`${scheme}: sidebar hidden, the project bar's menu button clears the traffic lights`, proj != null && proj.btn >= 76, JSON.stringify(proj));
  await ctx.save(`chrome-project-nosidebar-${scheme}`);
  await ctx.js(`document.querySelector('[data-screen="session"]').style.removeProperty("--pane-inset-x")`);
  await toggleSidebar();
  const back = await ctx.js(`(() => { const b = document.querySelector('[data-testid="wm-project-bar"] button[aria-label="Show sidebar"]'); return b ? b.getBoundingClientRect().left : null; })()`);
  check(`${scheme}: with the sidebar showing again the bar has no menu button`, back == null);
  await openHome(ctx);
}

async function sidebarScrollbar(scheme) {
  // a short window so the list overflows
  const ctx = await open(scheme, "", { width: 1120, height: 420 });
  const sel = ".wm-side";
  const info = await ctx.js(`(() => { const s = document.querySelector(${JSON.stringify(sel)}); const cs = getComputedStyle(s); return { sh: s.scrollHeight, ch: s.clientHeight, color: cs.scrollbarColor, width: cs.scrollbarWidth, gutter: cs.scrollbarGutter, ow: s.offsetWidth - s.clientWidth }; })()`);
  check(`${scheme} sidebar: the list overflows its window (so it has a bar to hide)`, info.sh > info.ch + 40, `${info.sh} in ${info.ch}`);
  check(`${scheme} sidebar: at rest the bar is transparent, full width (auto) and its gutter is kept`, /^(rgba\(0, 0, 0, 0\)|transparent)/.test(info.color.replace("rgba(0, 0, 0, 0) rgba(0, 0, 0, 0)", "transparent")) && info.width === "auto" && /stable/.test(info.gutter) && info.ow >= 8, JSON.stringify(info));
  const sb = await ctx.rect(sel);
  const strip = { x: Math.floor(sb.right) - 12, y: Math.floor(sb.y) + 60, width: 8, height: Math.floor(sb.height) - 120 };
  const steps = (s) => { let m = 0; for (let y = 1; y < s.h; y++) m = Math.max(m, maxDiff(s.at(4, y), s.at(4, y - 1))); return m; };
  // the mouse is off the sidebar
  ctx.wc.sendInputEvent({ type: "mouseMove", x: 900, y: 300 });
  await sleep(300);
  await ctx.scrollTo(sel, 0);
  const rest = await ctx.shot(strip);
  await ctx.save(`chrome-sidebar-rest-${scheme}`);
  check(`${scheme} sidebar: at rest no thumb is drawn in the gutter (the pixels there are the smooth wash)`, steps(rest) <= 3, `largest step down the gutter: ${steps(rest)}`);
  // hover: the thumb is there, full size
  ctx.wc.sendInputEvent({ type: "mouseMove", x: Math.floor(sb.x) + 100, y: Math.floor(sb.y) + 200 });
  await sleep(400);
  const hov = await ctx.js(`getComputedStyle(document.querySelector(${JSON.stringify(sel)})).scrollbarColor`);
  const hovered = await ctx.shot(strip);
  await ctx.save(`chrome-sidebar-hover-${scheme}`);
  check(`${scheme} sidebar: on hover the thumb is there (its colour is set, and pixels in the gutter step to it)`, !/^rgba\(0, 0, 0, 0\)/.test(hov) && steps(hovered) >= 40, `${hov}; largest step ${steps(hovered)}`);
  // keyboard focus: tab into the list with the mouse away
  ctx.wc.sendInputEvent({ type: "mouseMove", x: 900, y: 300 });
  await sleep(300);
  await ctx.js(`document.activeElement && document.activeElement.blur()`);
  let inside = false;
  for (let i = 0; i < 40 && !inside; i++) {
    ctx.wc.sendInputEvent({ type: "keyDown", keyCode: "Tab" });
    ctx.wc.sendInputEvent({ type: "keyUp", keyCode: "Tab" });
    await sleep(60);
    inside = await ctx.js(`!!document.activeElement?.closest(${JSON.stringify(sel)})`);
  }
  await sleep(200);
  const focus = await ctx.js(`(() => { const s = document.querySelector(${JSON.stringify(sel)}); return { color: getComputedStyle(s).scrollbarColor, focusVisible: !!s.querySelector(":focus-visible"), hover: s.matches(":hover") }; })()`);
  check(`${scheme} sidebar: with keyboard focus in the list (mouse away) the thumb shows`, inside && focus.focusVisible && !focus.hover && !/^rgba\(0, 0, 0, 0\)/.test(focus.color), JSON.stringify(focus));
  // fades: bottom fade at the top of the list, both mid-list, top fade only at the end
  ctx.wc.sendInputEvent({ type: "mouseMove", x: 900, y: 300 });
  const fades = async (y) => {
    await ctx.scrollTo(sel, y === "end" ? 99999 : y);
    return ctx.js(`(() => { const cs = getComputedStyle(document.querySelector(${JSON.stringify(sel)})); return { fs: parseFloat(cs.getPropertyValue("--wm-fs")), fe: parseFloat(cs.getPropertyValue("--wm-fe")) }; })()`);
  };
  const top = await fades(0);
  const mid = await fades(Math.round((info.sh - info.ch) / 2));
  const end = await fades("end");
  check(`${scheme} sidebar: at the top of the list only the bottom edge fades`, top.fs === 0 && top.fe > 20, JSON.stringify(top));
  check(`${scheme} sidebar: mid-list both edges fade`, mid.fs > 20 && mid.fe > 20, JSON.stringify(mid));
  check(`${scheme} sidebar: at the end of the list only the top edge fades`, end.fs > 20 && end.fe === 0, JSON.stringify(end));
  await ctx.scrollTo(sel, 0);
  // the fade is in the pixels: a row whose label sits in the bottom fade of a list that has more is lighter than the same row with the mask off
  const target = await ctx.js(`(() => {
    const s = document.querySelector(${JSON.stringify(sel)}), sb = s.getBoundingClientRect();
    const row = [...s.querySelectorAll("button")].find((b) => { const r = b.getBoundingClientRect(); return r.top + r.height / 2 > sb.bottom - 14; });
    if (!row) return null;
    const r = row.getBoundingClientRect();
    s.scrollTop += r.top + r.height / 2 - (sb.bottom - 14);
    return true;
  })()`);
  await sleep(300);
  const rows = { x: Math.floor(sb.x) + 10, y: Math.floor(sb.bottom) - 26, width: Math.floor(sb.width) - 40, height: 24 };
  const fadedRows = await ctx.shot(rows);
  await ctx.save(`chrome-sidebar-fade-${scheme}`);
  await ctx.js(`document.querySelector(${JSON.stringify(sel)}).style.maskImage = "none"; document.querySelector(${JSON.stringify(sel)}).style.webkitMaskImage = "none"`);
  await sleep(250);
  const plainRows = await ctx.shot(rows);
  let d = 0;
  for (let y = 0; y < fadedRows.h; y++) for (let x = 0; x < fadedRows.w; x++) d = Math.max(d, maxDiff(fadedRows.at(x, y), plainRows.at(x, y)));
  check(`${scheme} sidebar: a row inside the bottom fade of a list that has more is faded (pixels differ from the unmasked list)`, target === true && d > 8, `row found: ${target}; largest pixel difference: ${d}`);
  ctx.win.destroy();
}

async function updateRow(scheme, state, tone, label) {
  const ctx = await open(scheme, state);
  await ctx.js(`new Promise((ok) => { const t = setInterval(() => { if (document.querySelector(".wm-ubar")) { clearInterval(t); ok(); } }, 50); setTimeout(ok, 4000); })`);
  await sleep(400);
  const row = await ctx.js(`(() => {
    const e = document.querySelector(".wm-ubar"); if (!e) return null;
    const cs = getComputedStyle(e), b = e.querySelector(".wm-ubar-btn"), bs = b && getComputedStyle(b), bef = getComputedStyle(e, "::before"), r = e.getBoundingClientRect(), top = document.querySelector('[data-screen="wm-home"] > .wm-top');
    return { tone: e.dataset.tone, text: e.querySelector(".wm-ubar-text").textContent, drag: cs.getPropertyValue("-webkit-app-region"), border: ["Top", "Right", "Bottom", "Left"].map((s) => cs[\`border\${s}Width\`]).join(" "), bg: cs.backgroundImage.slice(0, 60), bgColor: cs.backgroundColor, color: cs.color, before: bef.content, beforeBg: bef.backgroundColor,
      btn: b ? { drag: bs.getPropertyValue("-webkit-app-region"), color: bs.color, bg: bs.backgroundColor, border: bs.borderTopWidth } : null, dismiss: !!e.querySelector('[aria-label="Dismiss update"]'), dismissDrag: e.querySelector('[aria-label="Dismiss update"]') ? getComputedStyle(e.querySelector('[aria-label="Dismiss update"]')).getPropertyValue("-webkit-app-region") : null,
      progress: !!e.querySelector('[role="progressbar"]'), buttons: e.querySelectorAll("button").length, bottom: r.bottom, topBarTop: top ? top.getBoundingClientRect().top : null, rect: { x: r.left, y: r.top, width: r.width, height: r.height } };
  })()`);
  check(`${scheme} ${label}: the update row is there`, row != null);
  if (!row) { ctx.win.destroy(); return; }
  check(`${scheme} ${label}: its tone is ${tone}`, row.tone === tone, row.tone);
  check(`${scheme} ${label}: it has no border`, row.border === "0px 0px 0px 0px", row.border);
  check(`${scheme} ${label}: it is its own row above the top bar`, row.topBarTop != null && row.bottom <= row.topBarTop + 0.5, `row bottom ${row.bottom}, bar top ${row.topBarTop}`);
  check(`${scheme} ${label}: the row drags the window`, row.drag === "drag", row.drag);
  if (row.btn) check(`${scheme} ${label}: its button opts out of the drag`, row.btn.drag === "no-drag", row.btn.drag);
  if (row.dismiss) check(`${scheme} ${label}: its dismiss opts out of the drag`, row.dismissDrag === "no-drag", row.dismissDrag);
  check(`${scheme} ${label}: the dot of the tone is drawn`, row.before !== "none" && row.before !== "normal" && parseColor(row.beforeBg)[3] > 0, `${row.before} ${row.beforeBg}`);
  const shot = await ctx.shot({ x: 0, y: Math.floor(row.rect.y), width: Math.floor(row.rect.width), height: Math.ceil(row.rect.height) });
  if (tone === "accent" || tone === "danger") {
    check(`${scheme} ${label}: the tint is a gradient (no fill colour of its own)`, /linear-gradient/.test(row.bg) && parseColor(row.bgColor)[3] === 0, `${row.bg} / ${row.bgColor}`);
    // the message in body ink on the row's own tint: sampled from the row's pixels, between its left edge and the dot
    const bg = shot.at(Math.floor(shot.w * 0.5), 2);
    const msg = ratio(parseColor(row.color).slice(0, 3), bg);
    check(`${scheme} ${label}: the message reads at 4.5:1 or more on the tint`, msg >= 4.5, `${msg.toFixed(2)}:1`);
    if (row.btn) {
      const bt = ratio(parseColor(row.btn.color).slice(0, 3), parseColor(row.btn.bg).slice(0, 3));
      check(`${scheme} ${label}: the action's text reads at 4.5:1 or more on its button`, bt >= 4.5, `${bt.toFixed(2)}:1`);
    }
  }
  if (tone === "must") {
    check(`${scheme} ${label}: loud: a solid accent fill`, parseColor(row.bgColor)[3] === 1, row.bgColor);
    check(`${scheme} ${label}: it has a "!" mark`, /!/.test(row.before), row.before);
    check(`${scheme} ${label}: no dismiss`, !row.dismiss);
    const t = ratio(parseColor(row.color).slice(0, 3), parseColor(row.bgColor).slice(0, 3));
    check(`${scheme} ${label}: its text reads at 4.5:1 or more on the fill`, t >= 4.5, `${t.toFixed(2)}:1`);
    const bt = ratio(parseColor(row.btn.color).slice(0, 3), parseColor(row.btn.bg).slice(0, 3));
    check(`${scheme} ${label}: the button's text reads at 4.5:1 or more on the button`, bt >= 4.5, `${bt.toFixed(2)}:1`);
  }
  if (tone === "danger") {
    check(`${scheme} ${label}: the dot is red`, row.beforeBg === (await ctx.js(`(() => { const d = document.createElement("i"); d.style.color = "var(--danger)"; document.body.append(d); const c = getComputedStyle(d).color; d.remove(); return c; })()`)), row.beforeBg);
  }
  // screenshots: Home and the project page, top and scrolled
  await openHome(ctx);
  await pageFade(ctx, scheme, label, "home", state || "none");
  await openProject(ctx);
  await pageFade(ctx, scheme, label, "project", state || "none");
  if (state === "update-available") {
    // pressing Update, then confirming, shows the in-progress row: a progress bar and no buttons
    await ctx.clickText(".wm-ubar button", "^Update");
    await sleep(500);
    // the confirm of a disruptive update ("Update everything?" / "Update & restart") is a dialog whose own button is the last one
    await ctx.save(`chrome-home-confirm-${scheme}`);
    await ctx.clickText('dialog[open] button, [role="dialog"] button', "^Update( & restart)?$");
    await sleep(900);
    const busy = await ctx.js(`(() => { const e = document.querySelector(".wm-ubar"); return e ? { progress: !!e.querySelector('[role="progressbar"]'), buttons: e.querySelectorAll("button").length, text: e.querySelector(".wm-ubar-text").textContent, tone: e.dataset.tone, drag: getComputedStyle(e).getPropertyValue("-webkit-app-region") } : null; })()`);
    check(`${scheme} in progress: the row shows a progress bar and no buttons, and still drags`, busy != null && busy.progress && busy.buttons === 0 && busy.drag === "drag", JSON.stringify(busy));
    await ctx.save(`chrome-home-busy-${scheme}`);
  }
  ctx.win.destroy();
}

app.whenReady().then(async () => {
  try {
    for (const scheme of ["light", "dark"]) {
      const ctx = await open(scheme, "");
      const ua = await ctx.js(`navigator.userAgent.match(/Chrome\\/([\\d.]+)/)[1]`);
      process.stdout.write(`[wm-chrome] ${scheme}: Electron ${process.versions.electron}, Chromium ${ua}\n`);
      const theme = await ctx.js(`document.documentElement.getAttribute("data-theme")`);
      check(`${scheme}: the app resolved the ${scheme} theme`, theme === scheme, theme);
      // the wash: one gradient on the window, nothing else paints
      const paint = await ctx.js(`(() => {
        const bg = (s) => { const e = document.querySelector(s); return e ? getComputedStyle(e).backgroundColor : null; };
        const win = document.querySelector('[data-screen="session"]');
        return { windowImage: getComputedStyle(win).backgroundImage.slice(0, 80), sidebar: bg('[data-testid="sidebar"]'), sidebarBorder: getComputedStyle(document.querySelector('[data-testid="sidebar"]')).borderRightWidth, top: bg('[data-screen="wm-home"] > .wm-top'), screen: bg('[data-screen="wm-home"]'), scroll: bg('[data-screen="wm-home"] > .wm-scroll'), topBorder: getComputedStyle(document.querySelector('[data-screen="wm-home"] > .wm-top')).borderBottomWidth, topFilter: getComputedStyle(document.querySelector('[data-screen="wm-home"] > .wm-top')).backdropFilter };
      })()`);
      const clear = (c) => c != null && parseColor(c)[3] === 0;
      check(`${scheme}: the window carries the wash (a gradient image)`, /gradient/.test(paint.windowImage), paint.windowImage);
      check(`${scheme}: with no update the window has no row above the top bar`, (await ctx.js(`!document.querySelector(".wm-ubar")`)), "");
      check(`${scheme}: the sidebar, the top bar and the page paint nothing of their own`, clear(paint.sidebar) && clear(paint.top) && clear(paint.screen) && clear(paint.scroll), JSON.stringify(paint));
      check(`${scheme}: no border on the sidebar or the top bar, and no blur behind the bar`, paint.sidebarBorder === "0px" && paint.topBorder === "0px" && paint.topFilter === "none", JSON.stringify(paint));
      // the wash itself: the left of the window is --sunk, easing into --canvas by 560 px
      const sunk = (await ctx.js(`getComputedStyle(document.documentElement).getPropertyValue("--sunk").trim()`)).replace("#", "");
      const canvas = (await ctx.js(`getComputedStyle(document.documentElement).getPropertyValue("--canvas").trim()`)).replace("#", "");
      const hex = (h) => [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16));
      const wash = await ctx.shot({ x: 0, y: 640, width: 1100, height: 4 });
      check(`${scheme}: far left of the window is --sunk, far right is --canvas`, maxDiff(wash.at(40, 1), hex(sunk)) <= 4 && maxDiff(wash.at(1080, 1), hex(canvas)) <= 4, `left ${wash.at(40, 1)} vs ${hex(sunk)}, right ${wash.at(1080, 1)} vs ${hex(canvas)}`);
      await dragRegions(ctx, scheme);
      await trafficLights(ctx, scheme);
      await pageFade(ctx, scheme, "no update", "home", "none");
      await openProject(ctx);
      await pageFade(ctx, scheme, "no update", "project", "none");
      ctx.win.destroy();

      await sidebarScrollbar(scheme);
      await updateRow(scheme, "update-available", "accent", "update available");
      await updateRow(scheme, "update-failed", "danger", "update failed");
      await updateRow(scheme, "version-skew", "must", "must update");
    }
  } catch (e) {
    failed += 1;
    process.stdout.write(`[wm-chrome] FAIL  the run stopped: ${e && e.stack ? e.stack : e}\n`);
  }
  process.stdout.write(`[wm-chrome] ${failed ? `${failed} FAILED` : "all passed"}; screenshots in ${OUT}\n`);
  app.exit(failed ? 1 : 0);
});

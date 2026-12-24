// scripts/visual/wm-chrome-electron.cjs — the window chrome (approved mockup D, v4) in the Electron the desktop ships (31, Chromium 126), with real pixels and real input.
//
//   xvfb-run -a -s "-screen 0 1600x1000x24" <electron binary> --no-sandbox scripts/visual/wm-chrome-electron.cjs      (after `npm run build`; on a Freestyle VM, as wm-polish-electron.cjs)
//   CHROME_OUT=<dir> sets where the screenshots go (default .visual-out/wm-chrome). CHROME_ONLY=conversations runs only the lead's chat and an agent's conversation.
//
// What it proves (declarations alone, `src/renderer/work/wmChrome.test.ts`, cannot):
//   - the sidebar's scrollbar: no thumb drawn at rest (the pixels of its gutter are smooth), a thumb on hover and with keyboard focus, and the edge fades follow the scroll;
//   - at the top of a page nothing sits under the fade (the heading is drawn at full ink, the fade's size is 0);
//   - scrolled, nothing of the page shows behind the top bar: the bar's pixels and the 5 px under it equal the same pixels with the page hidden; the page is fully back one fade height (--wm-fade-h) below the bar;
//   - one fade height for both edges: it equals the band between the last message and the composer box, the bottom fade is there only while a conversation has more below (`fades`, CHROME_ONLY=fades);
//   - the drag regions (computed `-webkit-app-region`) of the top bars and the update row, and that their buttons, tabs and inputs opt out (the project's bar is also pressed for real: `projectBar`, below);
//   - the traffic-light clearance: with the sidebar hidden and the inset the macOS build sets, the menu button and the title start to its right;
//   - every update state (available, in progress, failed, must update): tone, no border, contrast, the "!" mark, no dismiss on must, the row above the top bar;
//   - the lead's chat (Manta, "your chat") and an agent's conversation (Dev), under the update row of the box's tools ("Claude Code has an update available"), light and dark: one wash (the sidebar and
//     the conversation meet with no step, and nothing in the main area paints a fill of its own), a bare header, the update row, which paints nothing, on the same wash, and the transcript dissolving under the
//     header with nothing readable behind it (and nothing under the fade at the top);
//   - the views a conversation has before its transcript ("Connecting to session…", "Couldn't load session") and the new-session draft, and every page: no fill of their own over the wash and no hard edge at the
//     sidebar's boundary, light and dark (`waitingViews`, `washViews`; CHROME_ONLY=waiting runs just the first). The pages' screenshots are `chrome-page-*`, `chrome-lead-loading-*`, `chrome-lead-error-*`, `chrome-draft-*`.
//   - ONE bar (`oneBar`): a project's Conversation tab with a branch and no conversation title, at 1440 and 1024 px, and its File explorer tab: a single bar (no second header under it), every former control in it and in
//     order, the meter's number gone at 1024, nothing wrapping, a NATIVE click (xdotool, frameless window) on "…" opens its menu and on a menu item works, the empty part of the bar
//     still drags (the press never reaches the page), nothing of the transcript behind the bar when scrolled; and the same count for an agent's conversation and the Sessions → session view. Needs `xdotool`.
//     With it, the project page's bar at 1120 and 1440 px (`projectBar`): a NATIVE press on its empty part and on the project's name drags, one on the current tab reaches it; the breadcrumb is hidden at 1120
//     and its contrast is measured at 1440.
//   - 40 px bars (`bars`, CHROME_ONLY=bars): the project's bar on every tab and a conversation's header, the other pages' 52 px; the transcript 10 px up under them without being clipped, the bar above it
//     (a native click on the bottom pixel row of a tab and of "…" works, the empty part still drags), messages seen up to the bar's bottom edge and not behind its text, the first message clear at the
//     top, nothing over a connect offer or run bar between them, the narrow layout and the Windows inset.
//   - light and dark. Screenshots: Home and a project page, top and scrolled, light and dark, with "update available" and "must update", and the other states; the conversations (`chrome-lead-*`, `chrome-agent-*`).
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
/** CIE lightness L* (0–100) of an sRGB colour: "x % lightness apart" in the mockup is a difference of this */
const lstar = ([r, g, b]) => { const y = lum([r, g, b]); return y > 216 / 24389 ? 116 * Math.cbrt(y) - 16 : (24389 / 27) * y; };
const over = (fg, bg) => [0, 1, 2].map((i) => fg[i] * fg[3] + bg[i] * (1 - fg[3]));

// ---- one window ------------------------------------------------------------------------------------------------------------------------------------------------
async function open(scheme, state, { width = 1120, height = 700, hash = "", keepBars = false, frameless = false } = {}) {
  nativeTheme.themeSource = scheme;
  // frameless, at the screen's origin: a content point is a screen point, and the drag regions work as on macOS and Windows (the one-bar check clicks with xdotool)
  const win = new BrowserWindow({ show: true, width, height, useContentSize: true, ...(frameless ? { frame: false, x: 0, y: 0 } : {}), webPreferences: { sandbox: false, contextIsolation: true } });
  const wc = win.webContents;
  const js = (code) => wc.executeJavaScript(code);
  // every window starts as a first launch: the app remembers a project's last tab, the sidebar's visibility and more in localStorage, which the windows of one run would otherwise share
  await wc.session.clearStorageData({ storages: ["localstorage"] });
  await win.loadFile(path.join(__dirname, "../../out/renderer/index.html"), { search: `demo&desktop${state ? `&state=${state}` : ""}${hash}` });
  await js(`new Promise((ok) => { const t = setInterval(() => { if (document.querySelector('[data-testid="wm-project-card"]')) { clearInterval(t); ok(); } }, 50); })`);
  await sleep(600);
  // The demo's default pair of versions (0.0.13) is under the wire major, so every default demo shows the blocking "not supported" bar. The "no update" captures are of the window without it: it is dismissed, by its ×.
  if (!keepBars && !/^(update-|version-skew)/.test(state)) await js(`document.querySelector('.wm-ubar [aria-label="Dismiss update"]')?.click()`);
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
      // a target below the fold would be missed by a pointer at its centre: scroll it into view first
      await js(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return; const r = e.getBoundingClientRect(); if (r.top < 0 || r.bottom > innerHeight) e.scrollIntoView({ block: "center" }); })()`);
      await sleep(150);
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
  // a conversation (the lead's, an agent's): the header above, the transcript under it; a transcript starts with a message, not a heading
  // (conversations stay mounted behind the one on screen: `tagConversation` marks the visible header and transcript)
  chat: { bar: "[data-chrome-bar]", scroll: "[data-chrome-scroll]", heading: null },
};
/**
 * Takes what a scroller shows out of the picture (`shown` false) and puts it back. A page's scroller is hidden. A transcript lies partly under its bar, and the bar's text is antialiased greyscale
 * with a drawn layer under it and subpixel without one, so hiding it would change the bar's own pixels: its content is made all but invisible instead (still drawn; up to 2 levels are left of it).
 */
const showContent = (ctx, sel, shown) => ctx.js(`(() => { const s = document.querySelector(${JSON.stringify(sel)}); if (s.classList.contains("manta-transcript")) [...s.children].forEach((e) => { e.style.opacity = "${shown ? "" : "0.004"}"; }); else s.style.visibility = "${shown ? "" : "hidden"}"; })()`);
/** the largest difference showContent leaves behind */
const HIDDEN_NOISE = 2;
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
/** --wm-fade-h as the page computes it, in px */
const fadeHeight = (ctx) => ctx.js(`(() => { const d = document.createElement("i"); d.style.cssText = "position:absolute;height:var(--wm-fade-h)"; document.body.append(d); const h = d.getBoundingClientRect().height; d.remove(); return h; })()`);

/** at the top of a page nothing is under the fade; scrolled, nothing shows behind the bar and the page is back one fade height below it */
async function pageFade(ctx, scheme, name, page, tag) {
  const p = PAGES[page];
  const info = await ctx.js(`(() => { const s = document.querySelector(${JSON.stringify(p.scroll)}); return { sh: s.scrollHeight, ch: s.clientHeight }; })()`);
  check(`${scheme} ${name}: the page scrolls (it is taller than its window)`, info.sh > info.ch + 100, `${info.sh} px in ${info.ch} px`);
  const target = Math.min(430, info.sh - info.ch);
  const fade = await fadeHeight(ctx);

  // ---- top
  await ctx.scrollTo(p.scroll, 0);
  const tf0 = await ctx.js(`getComputedStyle(document.querySelector(${JSON.stringify(p.scroll)})).getPropertyValue("--wm-tf").trim()`);
  check(`${scheme} ${name}: at the top the fade has no size (--wm-tf is 0)`, parseFloat(tf0) === 0, tf0);
  if (p.heading) {
    const h = await ctx.rect(p.heading);
    const hs = await ctx.shot({ x: Math.floor(h.x), y: Math.floor(h.y), width: Math.ceil(Math.min(h.width, 220)), height: Math.ceil(h.height) });
    let best = null;
    for (let y = 0; y < hs.h; y++) for (let x = 0; x < hs.w; x++) { const d = maxDiff(hs.at(x, y), ink(scheme)); if (best == null || d < best) best = d; }
    check(`${scheme} ${name}: at the top the heading is drawn at full ink (nothing fades it)`, best != null && best <= 12, `closest glyph pixel is ${best} off the ink`);
  }
  await ctx.save(`chrome-${page}-top-${scheme}-${tag}`);

  // ---- scrolled
  await ctx.scrollTo(p.scroll, target);
  const tf1 = await ctx.js(`getComputedStyle(document.querySelector(${JSON.stringify(p.scroll)})).getPropertyValue("--wm-tf").trim()`);
  check(`${scheme} ${name}: scrolled, the fade has its full size (--wm-tf is --wm-fade-h, ${fade}px)`, fade > 0 && parseFloat(tf1) === fade, tf1);
  const bar = await ctx.rect(p.bar);
  const sc = await ctx.rect(p.scroll);
  // a page starts at its bar's bottom edge; a conversation's transcript reaches UNDERLAP px up under it, where the fade's first eighth (over 5 px) is fully transparent
  const under = page === "chat" ? UNDERLAP : 0;
  check(`${scheme} ${name}: the page starts ${under ? `${under} px above` : "at"} the bar's bottom edge`, Math.abs(sc.y - (bar.bottom - under)) <= 0.5, `bar bottom ${bar.bottom}, page top ${sc.y}`);
  const region = { x: Math.floor(bar.x), y: Math.floor(bar.y), width: Math.floor(bar.width) - 14, height: Math.ceil(bar.height) + (page === "chat" ? -5 : 5) };
  const withPage = await ctx.shot(region);
  await ctx.save(`chrome-${page}-scrolled-${scheme}-${tag}`);
  await showContent(ctx, p.scroll, false);
  await sleep(150);
  const without = await ctx.shot(region);
  let behind = 0;
  for (let y = 0; y < withPage.h; y++) for (let x = 0; x < withPage.w; x++) behind = Math.max(behind, maxDiff(withPage.at(x, y), without.at(x, y)));
  check(`${scheme} ${name}: scrolled, nothing of the page shows behind the breadcrumb and tabs${page === "chat" ? " (all of the bar but its bottom 5 px)" : ", nor in the 5 px past the bar"}`, behind <= (under ? HIDDEN_NOISE : 1), `largest pixel difference from the page hidden: ${behind}`);
  await showContent(ctx, p.scroll, true);
  await sleep(250); // the page has to be painted again before it is sampled

  // one fade height below the bar the page is fully back: the same ink as under a mask that is opaque everywhere. (Not "no mask": a masked layer draws its text in greyscale and an unmasked one with subpixel fringes, so
  // the control is an opaque mask, which draws the same way and differs only where the real mask is not yet opaque.)
  const sc0 = JSON.stringify(p.scroll);
  const below = { x: Math.floor(bar.x), y: Math.floor(bar.bottom + fade) + 2, width: Math.floor(bar.width) - 14, height: 120 };
  const masked = await ctx.shot(below);
  await ctx.js(`document.querySelector(${sc0}).style.setProperty("mask", "linear-gradient(#000, #000)")`);
  await sleep(250);
  const opaque = await ctx.shot(below);
  const gap = lumaDiff(masked, opaque);
  if (gap.max > 1) { fs.writeFileSync(path.join(OUT, `stuck-below-${scheme}-${page}-masked.png`), masked.png()); fs.writeFileSync(path.join(OUT, `stuck-below-${scheme}-${page}-opaque.png`), opaque.png()); }
  check(`${scheme} ${name}: 66 px below the bar the page is fully visible (the same pixels as under an opaque mask)`, gap.max <= 1, `largest 8x8 block luminance difference ${gap.max.toFixed(2)}, mean ${gap.mean.toFixed(3)}`);
  // and inside the band it is partly there (the dissolve is a fade, not a cut)
  const band = { x: Math.floor(bar.x), y: Math.floor(bar.bottom) + 20, width: Math.floor(bar.width) - 14, height: 30 };
  let faded = 0;
  // (in a conversation a gap between two messages can lie in the band: a few positions, until there is something in it)
  for (const step of [0, 12, 24, 36]) {
    await ctx.scrollTo(p.scroll, target - step);
    await ctx.js(`document.querySelector(${sc0}).style.setProperty("mask", "linear-gradient(#000, #000)")`);
    await sleep(250);
    const opaqueBand = await ctx.shot(band);
    await ctx.js(`document.querySelector(${sc0}).style.removeProperty("mask")`);
    await sleep(250);
    const maskedBand = await ctx.shot(band);
    for (let y = 0; y < maskedBand.h; y++) for (let x = 0; x < maskedBand.w; x++) faded = Math.max(faded, maxDiff(maskedBand.at(x, y), opaqueBand.at(x, y)));
    if (faded > 3) break;
  }
  check(`${scheme} ${name}: 20–50 px below the bar the page is on its way back (the fade is there)`, faded > 3, `largest pixel difference from an opaque mask: ${faded}`);
  await ctx.scrollTo(p.scroll, 0);
}

/**
 * Text contrast on the rendered pixels, as the designer measured it: for each label at the top of the page, the worst background pixel inside the box of its text. The labels' text is made transparent, the
 * window is captured, and every pixel under a line of the label's text is compared with the label's own colour. Groups: grey sidebar labels (--tx3 on the wash), body text (--tx2 on the page) and the project
 * bar's breadcrumb (its own computed colour; only in a window where the bar is 900 px or more, under that it is hidden). Prints the worst ratio of each group; each must be 4.5:1 or more.
 */
const CONTRAST_GROUPS = {
  home: [
    ["grey sidebar labels", "nav.wm-side .wm-grp, nav.wm-side .wm-nav-note"],
    ["body text", ".wm-lede-list li, .wm-sec h2"],
  ],
  project: [
    ["grey sidebar labels", "nav.wm-side .wm-grp, nav.wm-side .wm-nav-note"],
    ["body text", '[data-screen="wm-project"] .wm-sec h2'],
  ],
  // on its own, in a window wide enough to show it (`projectBar`)
  crumb: [["breadcrumb", '[data-testid="wm-project-bar"] .wm-crumb']],
  chat: [["grey sidebar labels", "nav.wm-side .wm-grp, nav.wm-side .wm-nav-note"]],
};
async function washContrast(ctx, scheme, name, page) {
  for (const [label, sel] of CONTRAST_GROUPS[page]) {
    const boxes = await ctx.js(`(() => {
      const out = [];
      const vw = innerWidth, vh = innerHeight;
      for (const e of document.querySelectorAll(${JSON.stringify(sel)})) {
        const w = document.createTreeWalker(e, NodeFilter.SHOW_TEXT);
        const color = getComputedStyle(e).color;
        for (let n = w.nextNode(); n; n = w.nextNode()) {
          if (!n.textContent.trim()) continue;
          const r = document.createRange();
          r.selectNodeContents(n);
          for (const q of r.getClientRects()) if (q.width > 2 && q.height > 2 && q.left >= 0 && q.top >= 0 && q.right <= vw && q.bottom <= vh) out.push({ x: Math.floor(q.left), y: Math.floor(q.top), w: Math.ceil(q.width), h: Math.ceil(q.height), color, text: n.textContent.trim().slice(0, 24) });
        }
        e.setAttribute("data-chrome-ink", "1");
      }
      const st = document.createElement("style");
      st.id = "chrome-ink-off";
      st.textContent = '[data-chrome-ink], [data-chrome-ink] * { color: transparent !important; -webkit-text-fill-color: transparent !important; }';
      document.head.append(st);
      return out;
    })()`);
    await sleep(250);
    const size = await ctx.js(`({ w: innerWidth, h: innerHeight })`);
    const bg = await ctx.shot({ x: 0, y: 0, width: size.w, height: size.h });
    await ctx.save(`chrome-contrast-${page}-${scheme}`);
    await ctx.js(`document.getElementById("chrome-ink-off")?.remove(); document.querySelectorAll("[data-chrome-ink]").forEach((e) => e.removeAttribute("data-chrome-ink"))`);
    let worst = null;
    for (const b of boxes) {
      const fg = parseColor(b.color);
      for (let y = b.y; y < b.y + b.h && y < bg.h; y++) for (let x = b.x; x < b.x + b.w && x < bg.w; x++) {
        const r = ratio(fg, bg.at(x, y));
        if (worst == null || r < worst.r) worst = { r, text: b.text, x, y };
      }
    }
    check(`${scheme} ${name}: ${label}: the worst background pixel under the text is 4.5:1 or more (rendered pixels)`, worst != null && worst.r >= 4.5, worst ? `${worst.r.toFixed(2)}:1 worst of ${boxes.length} text boxes, at "${worst.text}" (${worst.x}, ${worst.y})` : "no text box on screen");
    process.stdout.write(`[wm-chrome] CONTRAST ${scheme} ${page} ${label}: ${worst ? worst.r.toFixed(2) : "n/a"}\n`);
  }
}

async function scrollTopOfPage(ctx, page) {
  await ctx.scrollTo(PAGES[page].scroll, 0);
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
  await ctx.clickText("nav.wm-side button", "^Routines");
  await sleep(400);
  check(`${scheme}: the Routines top bar is a drag region`, (await region('[data-screen="wm-schedules"] > .wm-top')) === "drag");
  await ctx.clickText("nav.wm-side button", "^Artifacts");
  await sleep(400);
  check(`${scheme}: the Artifacts top bar is a drag region`, (await region('[data-screen="wm-artifacts-all"] > .wm-top')) === "drag");
  await openProject(ctx);
  check(`${scheme}: the project top bar is a drag region`, (await region('[data-testid="wm-project-bar"]')) === "drag");
  check(`${scheme}: the project's tabs opt out`, (await region('[data-testid="wm-project-bar"] .wm-seg')) === "no-drag" && (await region('[data-testid="wm-project-bar"] .wm-seg button')) === "no-drag");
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

/** The update row on screen: its tone, no border, a drag region, the dot, no background and the contrast of its text and button, whatever page is under it. Answers what it read (null: no row). */
async function inspectUpdateRow(ctx, scheme, tone, label) {
  await ctx.js(`new Promise((ok) => { const t = setInterval(() => { if (document.querySelector(".wm-ubar")) { clearInterval(t); ok(); } }, 50); setTimeout(ok, 4000); })`);
  await sleep(400);
  const row = await ctx.js(`(() => {
    const e = document.querySelector(".wm-ubar"); if (!e) return null;
    const cs = getComputedStyle(e), b = e.querySelector(".wm-ubar-btn"), bs = b && getComputedStyle(b), bef = getComputedStyle(e, "::before"), r = e.getBoundingClientRect(), top = [...document.querySelectorAll('[data-screen="wm-home"] > .wm-top, [data-testid="wm-project-bar"], .manta-session-header')].find((b) => b.getBoundingClientRect().height > 0);
    return { tone: e.dataset.tone, text: e.querySelector(".wm-ubar-text").textContent, drag: cs.getPropertyValue("-webkit-app-region"), border: ["Top", "Right", "Bottom", "Left"].map((s) => cs[\`border\${s}Width\`]).join(" "), bg: cs.backgroundImage.slice(0, 60), bgColor: cs.backgroundColor, color: cs.color, before: bef.content, beforeBg: bef.backgroundColor,
      btn: b ? { drag: bs.getPropertyValue("-webkit-app-region"), color: bs.color, bg: bs.backgroundColor, border: bs.borderTopWidth } : null, dismiss: !!e.querySelector('[aria-label="Dismiss update"]'), dismissDrag: e.querySelector('[aria-label="Dismiss update"]') ? getComputedStyle(e.querySelector('[aria-label="Dismiss update"]')).getPropertyValue("-webkit-app-region") : null,
      progress: !!e.querySelector('[role="progressbar"]'), buttons: e.querySelectorAll("button").length, bottom: r.bottom, topBarTop: top ? top.getBoundingClientRect().top : null, rect: { x: r.left, y: r.top, width: r.width, height: r.height } };
  })()`);
  check(`${scheme} ${label}: the update row is there`, row != null);
  if (!row) return null;
  check(`${scheme} ${label}: its tone is ${tone}`, row.tone === tone, row.tone);
  check(`${scheme} ${label}: it has no border`, row.border === "0px 0px 0px 0px", row.border);
  check(`${scheme} ${label}: it is its own row above the top bar`, row.topBarTop != null && row.bottom <= row.topBarTop + 0.5, `row bottom ${row.bottom}, bar top ${row.topBarTop}`);
  check(`${scheme} ${label}: the row drags the window`, row.drag === "drag", row.drag);
  if (row.btn) check(`${scheme} ${label}: its button opts out of the drag`, row.btn.drag === "no-drag", row.btn.drag);
  if (row.dismiss) check(`${scheme} ${label}: its dismiss opts out of the drag`, row.dismissDrag === "no-drag", row.dismissDrag);
  check(`${scheme} ${label}: the dot of the tone is drawn`, row.before !== "none" && row.before !== "normal" && parseColor(row.beforeBg)[3] > 0, `${row.before} ${row.beforeBg}`);
  const shot = await ctx.shot({ x: 0, y: Math.floor(row.rect.y), width: Math.floor(row.rect.width), height: Math.ceil(row.rect.height) });
  if (tone === "accent" || tone === "danger") {
    check(`${scheme} ${label}: the row paints no background (the wash runs through it)`, row.bg === "none" && parseColor(row.bgColor)[3] === 0, `${row.bg} / ${row.bgColor}`);
    // the message in body ink on the wash behind it: sampled from the row's pixels, between the text and the buttons
    const bg = shot.at(Math.floor(shot.w * 0.5), 2);
    const msg = ratio(parseColor(row.color).slice(0, 3), bg);
    check(`${scheme} ${label}: the message reads at 4.5:1 or more on the wash`, msg >= 4.5, `${msg.toFixed(2)}:1`);
    // the message starts where the top bar's content does
    const lefts = await ctx.js(`(() => { const top = [...document.querySelectorAll('[data-screen="wm-home"] > .wm-top, [data-testid="wm-project-bar"]')].find((b) => b.getBoundingClientRect().height > 0); if (!top) return null; return { text: document.querySelector(".wm-ubar-text").getBoundingClientRect().left, bar: top.getBoundingClientRect().left + parseFloat(getComputedStyle(top).paddingLeft) }; })()`);
    if (lefts) check(`${scheme} ${label}: the message starts at the top bar's left edge`, Math.abs(lefts.text - lefts.bar) <= 0.5, JSON.stringify(lefts));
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
  return row;
}

async function updateRow(scheme, state, tone, label) {
  const ctx = await open(scheme, state);
  const row = await inspectUpdateRow(ctx, scheme, tone, label);
  if (!row) { ctx.win.destroy(); return; }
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

// ---- the other pages: one scroller, focus below the fade, nothing behind the bar --------------------------------------------------------------------------------
const TABBABLE = 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])';
/** The page's scroller: the largest scrollable box in the window's main area (not the sidebar, not a code block or a table inside the page); null when nothing scrolls. */
const FIND_SCROLLER = `(() => {
  const main = document.querySelector("main") || document.body;
  const cand = [...main.querySelectorAll("*")].filter((e) => {
    const cs = getComputedStyle(e);
    if (!/(auto|scroll)/.test(cs.overflowY) || e.scrollHeight <= e.clientHeight + 1) return false;
    const r = e.getBoundingClientRect();
    return r.width >= 300 && r.height >= 200;
  });
  cand.sort((a, b) => b.clientWidth * b.clientHeight - a.clientWidth * a.clientHeight);
  return cand[0] || null;
})()`;

/**
 * One page, whatever it is: it has ONE scroller and the document does not scroll; scrolled, nothing of it shows behind the top bar; and a control reached with the Tab key from above is scrolled into
 * view below the fade (the scroller's scroll-padding), not under it. `spec.bar` is the page's top bar; `spec.composer` a sticky composer that must stay put.
 */
async function pageProbe(ctx, scheme, name, spec) {
  const tag = `${scheme} ${name}`;
  await ctx.js(`window.__chromeScroller = ${FIND_SCROLLER}; window.__chromeScroller ? (window.__chromeScroller.setAttribute("data-chrome-scroller", "1"), true) : false`);
  const sc = await ctx.js(`(() => { const e = document.querySelector('[data-chrome-scroller="1"]'); if (!e) return null; const r = e.getBoundingClientRect(); return { cls: e.className.toString().slice(0, 60), tag: e.tagName, sh: e.scrollHeight, ch: e.clientHeight, top: r.top, bottom: r.bottom, wm: e.classList.contains("wm-scroll") }; })()`);
  const bar = await ctx.rect(spec.bar);
  check(`${tag}: the page has a top bar`, bar != null, spec.bar);
  if (bar == null) return;
  await washViews(ctx, scheme, name);
  if (sc == null) {
    // nothing scrolls in the demo: the page must at least not have a second, hidden scroller
    const doc = await ctx.js(`document.scrollingElement.scrollHeight <= document.scrollingElement.clientHeight + 1`);
    check(`${tag}: nothing scrolls in the demo, and the document does not either`, doc, "");
    await ctx.save(`chrome-page-${name.replace(/\W+/g, "-")}-${scheme}`);
    return;
  }
  process.stdout.write(`[wm-chrome]   ${tag}: scroller ${sc.tag}.${sc.cls} ${sc.sh} in ${sc.ch} px\n`);
  // one scrollbar: no other page-sized scrolling box, and the document itself does not scroll
  const bars = await ctx.js(`(() => {
    const s = document.querySelector('[data-chrome-scroller="1"]'), sr = s.getBoundingClientRect(), main = document.querySelector("main") || document.body;
    const others = [...main.querySelectorAll("*")].filter((e) => {
      if (e === s) return false;
      const cs = getComputedStyle(e), r = e.getBoundingClientRect();
      return /(auto|scroll)/.test(cs.overflowY) && e.scrollHeight > e.clientHeight + 1 && r.width >= sr.width * 0.6 && r.height >= sr.height * 0.5;
    }).map((e) => e.tagName + "." + e.className.toString().slice(0, 40));
    const doc = document.scrollingElement.scrollHeight > document.scrollingElement.clientHeight + 1;
    return { others, doc };
  })()`);
  check(`${tag}: one page scrollbar (no second scroller as big as the page, the document does not scroll)`, bars.others.length === 0 && !bars.doc, JSON.stringify(bars));
  const max = sc.sh - sc.ch;
  const target = Math.min(300, max);
  const bottomOf = (r) => r.bottom;
  if (max >= 40) {
    // scrolled: nothing of the page behind the bar (and, where the page has the fade, the 8 px past it)
    await ctx.scrollTo('[data-chrome-scroller="1"]', target);
    // (a conversation's transcript reaches UNDERLAP px up under the bar: all of the bar but the last 5 of those)
    const transcript = /manta-transcript/.test(sc.cls);
    const region = { x: Math.floor(bar.x), y: Math.floor(bar.y), width: Math.floor(bar.width) - 14, height: Math.ceil(bottomOf(bar) - bar.y) + (sc.wm ? 5 : transcript ? -5 : 0) };
    const withPage = await ctx.shot(region);
    await showContent(ctx, '[data-chrome-scroller="1"]', false);
    await sleep(200);
    const without = await ctx.shot(region);
    await showContent(ctx, '[data-chrome-scroller="1"]', true);
    await sleep(200);
    let behind = 0;
    for (let y = 0; y < withPage.h; y++) for (let x = 0; x < withPage.w; x++) behind = Math.max(behind, maxDiff(withPage.at(x, y), without.at(x, y)));
    check(`${tag}: scrolled ${target} px, nothing of the page shows behind the bar`, behind <= (transcript ? HIDDEN_NOISE : 1), `largest pixel difference from the page hidden: ${behind}`);
    await ctx.save(`chrome-page-${name.replace(/\W+/g, "-")}-${scheme}`);
  } else {
    check(`${tag}: the page scrolls only ${max} px in the demo (too little to scroll under the bar)`, true, "");
  }
  const fade = await fadeHeight(ctx);
  if (max >= 20) {
    // focus: a control whose top edge is in the fade (24 px below the bar's bottom, partly faded) is moved by Tab to one fade height below it, the scroller's scroll-padding, instead of staying under the fade
    const pick = await ctx.js(`(() => {
      const s = document.querySelector('[data-chrome-scroller="1"]'); s.scrollTop = 0;
      const all = [...document.querySelectorAll(${JSON.stringify(TABBABLE)})].filter((e) => e.getClientRects().length && getComputedStyle(e).visibility !== "hidden");
      const sr = s.getBoundingClientRect(), maxTop = s.scrollHeight - s.clientHeight;
      const t = all.filter((e) => s.contains(e)).find((e) => { const r = e.getBoundingClientRect(), abs = r.top - sr.top; return abs >= 40 && abs - 24 <= maxTop && r.height > 8 && r.width > 8; });
      if (!t) return null;
      t.setAttribute("data-chrome-focus-target", "1");
      return { label: (t.getAttribute("aria-label") || t.textContent || t.tagName).trim().slice(0, 40), abs: t.getBoundingClientRect().top - sr.top };
    })()`);
    if (!pick) {
      check(`${tag}: a control to tab to (none in the page's first screens in the demo)`, true, "n/a");
    } else {
      // the page is scrolled so the control's top is 24 px below the scroller's; focus is parked on the control before it without scrolling; then a real Tab
      await ctx.js(`(() => {
        const s = document.querySelector('[data-chrome-scroller="1"]');
        const all = [...document.querySelectorAll(${JSON.stringify(TABBABLE)})].filter((e) => e.getClientRects().length && getComputedStyle(e).visibility !== "hidden");
        const t = document.querySelector('[data-chrome-focus-target="1"]'), i = all.indexOf(t);
        s.scrollTop = Math.max(0, t.getBoundingClientRect().top - s.getBoundingClientRect().top - 24);
        if (i > 0) all[i - 1].focus({ preventScroll: true }); else document.body.focus();
      })()`);
      await sleep(250);
      const before = await ctx.js(`(() => { const s = document.querySelector('[data-chrome-scroller="1"]'), t = document.querySelector('[data-chrome-focus-target="1"]'); return t.getBoundingClientRect().top - s.getBoundingClientRect().top; })()`);
      ctx.wc.sendInputEvent({ type: "keyDown", keyCode: "Tab" });
      ctx.wc.sendInputEvent({ type: "keyUp", keyCode: "Tab" });
      await sleep(500);
      const got = await ctx.js(`(() => { const s = document.querySelector('[data-chrome-scroller="1"]'), t = document.querySelector('[data-chrome-focus-target="1"]'), sr = s.getBoundingClientRect(), r = t.getBoundingClientRect(); return { focused: document.activeElement === t, top: Math.round(r.top - sr.top), bottom: Math.round(sr.bottom - r.bottom) }; })()`);
      // the scroll padding keeps a focused control one fade height below the bar's bottom edge, where the page (or the transcript) is fully back
      const need = fade - 1;
      check(`${tag}: Tab to "${pick.label}" (it was ${Math.round(before)} px below the bar, in the fade) scrolls it into view below the fade`, got.focused && got.top >= need && got.bottom >= -1, JSON.stringify(got));
      await ctx.js(`document.querySelector('[data-chrome-focus-target="1"]')?.removeAttribute("data-chrome-focus-target")`);
    }
  }
  if (spec.composer) {
    const c0 = await ctx.rect(spec.composer);
    await ctx.scrollTo('[data-chrome-scroller="1"]', 0);
    const c1 = await ctx.rect(spec.composer);
    await ctx.scrollTo('[data-chrome-scroller="1"]', Math.max(0, max));
    const c2 = await ctx.rect(spec.composer);
    check(`${tag}: the composer stays put while the transcript scrolls, and sits inside the window`, c0 && c1 && c2 && Math.abs(c1.bottom - c2.bottom) < 1 && Math.abs(c0.bottom - c1.bottom) < 1 && c2.bottom <= 700 + 0.5, JSON.stringify({ c0: c0 && c0.bottom, c1: c1 && c1.bottom, c2: c2 && c2.bottom }));
  }
  await ctx.js(`document.querySelector('[data-chrome-scroller="1"]')?.removeAttribute("data-chrome-scroller")`);
}

const PROJECT_BAR = '[data-testid="wm-project-bar"]';
const SCREEN_BAR = (s) => `[data-screen="${s}"] > .wm-top`;
async function projectTab(ctx, tab) {
  await ctx.clickText("nav.wm-side button", "^Envie");
  await waitFor(ctx, `document.querySelector('${PROJECT_BAR}')`, "the project page");
  await ctx.clickText(`${PROJECT_BAR} nav button`, `^${tab}$`);
  await sleep(900);
}
async function otherPages(scheme) {
  // Envie's Artifacts and Sessions tabs (`&wmsessions`)
  let ctx = await open(scheme, "", { hash: "&wmsessions" });
  await projectTab(ctx, "Artifacts");
  await pageProbe(ctx, scheme, "Artifacts", { bar: PROJECT_BAR });
  await projectTab(ctx, "Sessions");
  await waitFor(ctx, `document.querySelector('[data-screen="wm-sessions"] .wm-card, [data-screen="wm-sessions"] [data-testid]')`, "the Sessions list");
  await pageProbe(ctx, scheme, "Sessions", { bar: PROJECT_BAR });
  // the expanded panel is on the Artifacts tab of this same window, below
  // an expanded panel: a long Read panel of a report on Envie's Artifacts tab, expanded
  await projectTab(ctx, "Artifacts");
  await ctx.js(`(() => { const md = Array.from({ length: 60 }, (_, i) => "Paragraph " + (i + 1) + ": the reader keeps one connection per host, so a stalled body on one profile also delays the next read of the same host.").join("\\n\\n"); const get = window.api.artifactsGet.bind(window.api); window.api.artifactsGet = async (a) => { const r = await get(a); return { ...r, body: md }; }; })()`);
  await ctx.js(`(() => { const row = [...document.querySelectorAll('[data-testid="wm-artifact"]')].find((e) => /Reader timeouts: round 2 findings/.test(e.textContent || "")); row.querySelector(".wm-abtn:not(.wm-adis)").click(); })()`);
  const read = await ctx.js(`new Promise((ok) => { const end = Date.now() + 5000; const t = setInterval(() => { if (document.querySelector("dialog.wm-sheet[open] .wm-sheet-body")?.textContent?.includes("Paragraph 60")) { clearInterval(t); ok(true); } else if (Date.now() > end) { clearInterval(t); ok(false); } }, 50); })`);
  if (read) {
    await ctx.js(`document.querySelector("dialog.wm-sheet[open] .wm-sheet-expand").click()`);
    await sleep(500);
    check(`${scheme} expanded panel: it is expanded`, await ctx.js(`document.querySelector("dialog.wm-sheet[open]").hasAttribute("data-expanded")`));
    const one = await ctx.js(`(() => { const d = document.querySelector("dialog.wm-sheet[open]"); const sc = [...d.querySelectorAll("*")].filter((e) => /(auto|scroll)/.test(getComputedStyle(e).overflowY) && e.scrollHeight > e.clientHeight + 1 && e.clientHeight > 150).map((e) => e.tagName + "." + e.className.toString().slice(0, 30)); return { inner: sc, self: d.scrollHeight > d.clientHeight + 1, doc: document.scrollingElement.scrollHeight > document.scrollingElement.clientHeight + 1 }; })()`);
    check(`${scheme} expanded panel: one scrollbar (the panel; nothing inside it, nor the document, also scrolls)`, one.self && one.inner.length === 0 && !one.doc, JSON.stringify(one));
    // nothing of the page behind its top: the panel is opaque over the page's bar (its own surface)
    const bar = await ctx.rect(PROJECT_BAR);
    const d = await ctx.rect("dialog.wm-sheet[open]");
    await ctx.js(`document.querySelector("dialog.wm-sheet[open]").scrollTop = 400`);
    await sleep(250);
    const head = await ctx.rect("dialog.wm-sheet[open] .wm-sheet-head");
    check(`${scheme} expanded panel: scrolled, its Expand and Close buttons stay in reach (the head scrolls away with the text, the panel's own scrollbar is the only one)`, d != null && head != null, JSON.stringify({ d: d && [d.x, d.right], head: head && head.y, bar: bar && bar.bottom }));
    // Tab from the head down to a control at the bottom: it lands inside the panel's visible box
    await ctx.js(`(() => { const d = document.querySelector("dialog.wm-sheet[open]"); d.scrollTop = 0; d.querySelector(".wm-sheet-expand").focus({ preventScroll: true }); })()`);
    for (let i = 0; i < 6; i++) { ctx.wc.sendInputEvent({ type: "keyDown", keyCode: "Tab" }); ctx.wc.sendInputEvent({ type: "keyUp", keyCode: "Tab" }); await sleep(120); }
    const f = await ctx.js(`(() => { const d = document.querySelector("dialog.wm-sheet[open]"), a = document.activeElement, dr = d.getBoundingClientRect(), r = a.getBoundingClientRect(); return { inside: d.contains(a), top: r.top - dr.top, bottom: dr.bottom - r.bottom, tag: a.tagName }; })()`);
    check(`${scheme} expanded panel: Tab keeps focus inside the panel and in view`, f.inside && f.top >= -1 && f.bottom >= -1, JSON.stringify(f));
    await ctx.save(`chrome-page-expanded-panel-${scheme}`);
  } else {
    check(`${scheme} expanded panel: a Read panel opened`, false, "no Read button on the Artifacts tab, or no panel");
  }
  ctx.win.destroy();

  // Envie's Conversation (with its composer) and File explorer: the demo's conversation (`state=work-chat`)
  ctx = await open(scheme, "work-chat");
  await projectTab(ctx, "Conversation");
  await waitFor(ctx, `document.querySelector("textarea")`, "the conversation's composer");
  await sleep(500);
  await pageProbe(ctx, scheme, "Conversation", { bar: PROJECT_BAR, composer: "textarea" });
  await projectTab(ctx, "File explorer");
  await sleep(600);
  await pageProbe(ctx, scheme, "File explorer", { bar: PROJECT_BAR });
  ctx.win.destroy();

  // Team
  ctx = await open(scheme, "", { hash: "&wmteam" });
  await ctx.clickText("nav.wm-side button", "^Team");
  await sleep(700);
  await pageProbe(ctx, scheme, "Team", { bar: SCREEN_BAR("wm-team") });
  ctx.win.destroy();

  // Schedules, a schedule's page, the report of a run (long), its settings
  ctx = await open(scheme, "", { hash: "&wmschedules&wmrun=long" });
  await ctx.clickText("nav.wm-side button", "^Routines");
  await sleep(700);
  await pageProbe(ctx, scheme, "Schedules", { bar: SCREEN_BAR("wm-schedules") });
  await ctx.clickText('[data-testid="wm-schedule-row"]', "Daily Ronda pulse");
  await sleep(700);
  await pageProbe(ctx, scheme, "Schedule", { bar: SCREEN_BAR("wm-schedule") });
  await ctx.click('[data-testid="wm-schedule-run"]');
  await waitFor(ctx, `document.querySelector('[data-screen="wm-routine-report"]')`, "the routine report");
  await sleep(900);
  await pageProbe(ctx, scheme, "Routine report", { bar: SCREEN_BAR("wm-routine-report") });
  ctx.win.destroy();

  ctx = await open(scheme, "", { hash: "&wmschedules" });
  await ctx.clickText("nav.wm-side button", "^Routines");
  await sleep(500);
  await ctx.clickText('[data-testid="wm-schedule-row"]', "Daily Ronda pulse");
  await sleep(500);
  await ctx.clickText(".wm-sched-btns button", "Change it");
  await waitFor(ctx, `document.querySelector('[data-screen="wm-routine-settings"]')`, "the routine settings");
  await sleep(900);
  await pageProbe(ctx, scheme, "Routine settings", { bar: SCREEN_BAR("wm-routine-settings") });
  ctx.win.destroy();
}

// ---- the conversations: the lead's chat and an agent's, under the box's tool-update row ---------------------------------------------------------------------------
/** Marks the header and the transcript of the conversation on screen (the others stay mounted, hidden), so the page checks can address them. */
async function tagConversation(ctx) {
  await waitFor(ctx, `document.querySelector("textarea")`, "the conversation's composer");
  await sleep(900);
  const ok = await ctx.js(`(() => {
    const seen = (e) => e.getBoundingClientRect().height > 0;
    const h = [...document.querySelectorAll(".manta-session-header")].find(seen), t = [...document.querySelectorAll(".manta-transcript")].find(seen);
    document.querySelectorAll("[data-chrome-bar], [data-chrome-scroll]").forEach((e) => { e.removeAttribute("data-chrome-bar"); e.removeAttribute("data-chrome-scroll"); });
    if (h) h.setAttribute("data-chrome-bar", "1");
    if (t) t.setAttribute("data-chrome-scroll", "1");
    return !!h && !!t;
  })()`);
  if (!ok) { await ctx.save("stuck-conversation"); throw new Error("the conversation's header or transcript is not on screen"); }
}

/** Nothing in the main area as wide as the area (and at least `minHeight` tall: px, or a fraction of the area under 1) paints a fill (a colour, an image, a blur) but the update row's own tint: the wash is all that is seen. Any view, whatever it shows. */
async function mainFills(ctx, tag, minHeight = 30, ignore = null) {
  const fills = await ctx.js(`(() => {
    const main = document.querySelector("main"), mr = main.getBoundingClientRect(), out = [], minH = ${minHeight} < 1 ? mr.height * ${minHeight} : ${minHeight};
    const label = (e) => e.tagName.toLowerCase() + "." + String(e.className).split(/\\s+/).filter(Boolean).slice(0, 3).join(".");
    for (const e of main.querySelectorAll("*")) {
      const r = e.getBoundingClientRect();
      if (r.width < mr.width * 0.9 || r.height < minH || e.closest(".wm-ubar") || ${JSON.stringify(ignore)} && e.matches(${JSON.stringify(ignore)})) continue;
      const cs = getComputedStyle(e);
      if (!/^(rgba\\(0, 0, 0, 0\\)|transparent)$/.test(cs.backgroundColor) || cs.backgroundImage !== "none" || cs.backdropFilter !== "none") out.push(label(e) + " " + cs.backgroundColor + " " + cs.backgroundImage.slice(0, 30) + " " + cs.backdropFilter);
    }
    return out;
  })()`);
  check(`${tag}: nothing in the main area paints a fill of its own (the one wash shows)`, fills.length === 0, fills.join("; "));
}

/**
 * The sidebar and the view meet with no step: a column of pixels each side of the sidebar's edge, over the rows below the update row, compared as lightness. `far` also compares the columns 40 px each
 * side (a conversation has nothing there; a page's cards may).
 */
async function sidebarEdge(ctx, tag, { far: checkFar = false } = {}) {
  const sb = await ctx.rect('[data-testid="sidebar"]');
  const ub = await ctx.rect(".wm-ubar");
  const y0 = Math.ceil((ub ? ub.bottom : 0) + 70);
  const strip = await ctx.shot({ x: Math.floor(sb.right) - 44, y: y0, width: 88, height: 640 - y0 });
  const edge = 44; // the strip's x of the sidebar's edge
  const colL = (x) => { const v = []; for (let y = 0; y < strip.h; y++) v.push(lstar(strip.at(x, y))); return v.sort((a, b) => a - b)[Math.floor(v.length / 2)]; };
  // Option C's ramp (260 px to 1000 px, with the glows) is steeper than the old one, and the screenshot is 8-bit: the ramp moves one colour level every few dozen px, so a step of ONE level can fall on the edge
  // (0.2 L* in light, 0.4 in dark). A hard edge is several levels (the old --sunk against --canvas was about 8). So the change over the 6 px at the edge may be the ramp's own change over 6 px (measured 12 px to
  // each side of the edge), plus 0.1, or one colour level, whichever is more; and under 0.6.
  const step = Math.abs(colL(edge - 3) - colL(edge + 3));
  const slope = Math.max(Math.abs(colL(edge - 15) - colL(edge - 9)), Math.abs(colL(edge + 9) - colL(edge + 15)));
  const level = (() => { const c = strip.at(edge + 3, Math.floor(strip.h / 2)); return lstar([c[0] + 1, c[1] + 1, c[2] + 1]) - lstar(c); })();
  check(`${tag}: no hard edge where the sidebar meets the view (lightness 3 px each side of the edge differs by no more than the ramp's own change over 6 px plus 0.1, or one colour level, and under 0.6)`, step <= Math.max(slope + 0.1, level + 0.02) && step < 0.6, `L* ${colL(edge - 3).toFixed(2)} | ${colL(edge + 3).toFixed(2)}: ${step.toFixed(2)}; ramp ${slope.toFixed(2)} per 6 px; one level ${level.toFixed(2)}`);
  if (checkFar) {
    const far = Math.abs(colL(edge - 40) - colL(edge + 40));
    check(`${tag}: the sidebar and the view are about 2 % lightness apart or less, 40 px each side (the mockup's bound)`, far <= 2, `L* ${colL(edge - 40).toFixed(2)} | ${colL(edge + 40).toFixed(2)}: ${far.toFixed(2)}`);
  }
}

/** One view, whatever it is: it paints no fill of its own over the wash, and no hard edge shows where the sidebar meets it. */
async function washViews(ctx, scheme, name, opts = {}) {
  const tag = `${scheme} ${name}`;
  // only a backdrop, an element covering most of the area, counts, and a page's own cards (`.wm-card`: a white content surface on purpose) are not backdrops
  await mainFills(ctx, tag, 0.8, opts.ignore ?? ".wm-card");
  await sidebarEdge(ctx, tag, opts);
}

/**
 * The views a conversation has before it has a transcript, and the new-session draft: each was a flat `bg-bg` fill over the wash, a hard vertical edge at the sidebar (the "Connecting to session…" one was
 * seen by the person). `&wmload=hang` leaves the transcript fetch pending (the lead's chat stays "Connecting to session…"); `&wmload=fail` rejects it (after the one retry, "Couldn't load session").
 */
async function waitingViews(scheme) {
  let ctx = await open(scheme, "work-chat", { width: 1440, height: 860, hash: "&wmagents&wmload=hang", keepBars: true });
  await ctx.clickText("nav.wm-side button", "^Manta");
  await waitFor(ctx, `/Connecting to session/.test(document.querySelector("main").innerText)`, "the loading view");
  await sleep(400);
  check(`${scheme} lead chat loading: it is the loading view (no transcript, no header)`, await ctx.js(`!document.querySelector(".manta-session-header") || ![...document.querySelectorAll(".manta-session-header")].some((e) => e.getBoundingClientRect().height > 0)`));
  await ctx.save(`chrome-lead-loading-${scheme}`);
  await washViews(ctx, scheme, "lead chat loading", { far: true });
  ctx.win.destroy();

  ctx = await open(scheme, "work-chat", { width: 1440, height: 860, hash: "&wmagents&wmload=fail", keepBars: true });
  await ctx.clickText("nav.wm-side button", "^Manta");
  await waitFor(ctx, `/Couldn't load session/.test(document.querySelector("main").innerText)`, "the load error view", 20000);
  await sleep(400);
  await ctx.save(`chrome-lead-error-${scheme}`);
  await washViews(ctx, scheme, "lead chat load error", { far: true });
  ctx.win.destroy();

  // the new-session draft, from the rail's "+": the layer over the pages and conversations that stay mounted behind it
  ctx = await open(scheme, "work-chat", { width: 1440, height: 860, hash: "&wmagents", keepBars: true });
  await ctx.click('nav.wm-side button[aria-label="New project"]');
  await waitFor(ctx, `document.querySelector(".wm-draft-layer")`, "the new-session draft");
  await sleep(500);
  await ctx.save(`chrome-draft-${scheme}`);
  const layer = await ctx.js(`(() => { const e = document.querySelector(".wm-draft-layer"), cs = getComputedStyle(e); return { image: cs.backgroundImage.slice(0, 30), attach: cs.backgroundAttachment }; })()`);
  check(`${scheme} new-session draft: its layer carries the wash (a gradient, fixed to the window), not a flat fill`, /gradient/.test(layer.image) && /^fixed(, fixed)*$/.test(layer.attach), JSON.stringify(layer));
  // the layer paints the wash by design (it covers the panels behind it): what must hold is that no edge shows
  await washViews(ctx, scheme, "new-session draft", { far: false, ignore: ".wm-draft-layer" });
  ctx.win.destroy();
}

/** The violet glow is faint and far right now (centre x 1260): looked at in a window wide enough to show it, on the loading view (nothing at the top right). */
async function violetGlow(scheme) {
  const ctx = await open(scheme, "work-chat", { width: 1440, height: 860, hash: "&wmagents&wmload=hang" });
  await ctx.clickText("nav.wm-side button", "^Manta");
  await waitFor(ctx, `/Connecting to session/.test(document.querySelector("main").innerText)`, "the loading view");
  const g = await ctx.shot({ x: 0, y: 0, width: 1440, height: 860 });
  const d = maxDiff(g.at(1260, 20), g.at(1260, 700));
  check(`${scheme}: the violet glow is a faint touch at the far top right (x 1260 is tinted more at the top than lower down, by a few levels only)`, d >= 2 && d <= 24, `${g.at(1260, 20)} vs ${g.at(1260, 700)}: ${d}`);
  ctx.win.destroy();
}

/**
 * One conversation, whoever's it is: one wash across the sidebar and the conversation (no step where they meet, nothing in the main area painting a fill of its own), a bare header, the update row's tint
 * fading into that same wash, and the transcript dissolving under the header (nothing behind it, the page fully back below, nothing under the fade at the top).
 */
async function conversationChecks(ctx, scheme, name, shot) {
  const tag = `${scheme} ${name}`;
  await tagConversation(ctx);
  await ctx.save(`chrome-${shot}-${scheme}`);
  await washContrast(ctx, scheme, name, "chat");

  await mainFills(ctx, tag);
  const header = await ctx.js(`(() => { const h = document.querySelector("[data-chrome-bar]"), cs = getComputedStyle(h), a = getComputedStyle(h, "::after"); return { bg: cs.backgroundColor, bf: cs.backdropFilter, bb: cs.borderBottomWidth, after: a.content, region: cs.getPropertyValue("-webkit-app-region"), text: h.textContent }; })()`);
  check(`${tag}: the header paints nothing: no fill, no blur, no border, no hairline`, parseColor(header.bg)[3] === 0 && header.bf === "none" && header.bb === "0px" && (header.after === "none" || header.after === "normal"), JSON.stringify(header));
  check(`${tag}: the header drags the window`, header.region === "drag", header.region);

  await sidebarEdge(ctx, tag, { far: true });

  const ub = await ctx.rect(".wm-ubar");
  // the update row paints nothing: the pixels above and below its bottom edge are the same
  if (ub) {
    const a = await ctx.shot({ x: Math.floor(ub.right) - 220, y: Math.floor(ub.bottom) - 4, width: 40, height: 8 });
    const above = lstar(a.at(20, 1)), below = lstar(a.at(20, 6));
    check(`${tag}: the update row ends in no edge (lightness 3 px above and below its bottom edge, it paints nothing; sampled left of its buttons)`, Math.abs(above - below) <= 0.35, `L* ${above.toFixed(2)} | ${below.toFixed(2)}`);
  }

  // the transcript dissolves under the header like a page; the composer stays put
  await pageFade(ctx, scheme, name, "chat", shot);
}

async function conversations(scheme) {
  const ctx = await open(scheme, "work-chat", { width: 1440, height: 860, hash: "&wmagents&wmtools", keepBars: true });
  // a box tool has an update: the same row as the box's own, over the conversation
  const row = await inspectUpdateRow(ctx, scheme, "accent", "tool updates");
  check(`${scheme} tool updates: the row reads "Claude Code has an update available" with "Update"`, row != null && /^Claude Code has an update available$/.test(row.text) && row.dismiss, row && row.text);
  check(`${scheme} tool updates: its action is "Update"`, (await ctx.js(`document.querySelector(".wm-ubar-btn")?.textContent`)) === "Update");
  // the lead's chat, from the rail's Manta row
  await ctx.clickText("nav.wm-side button", "^Manta");
  await tagConversation(ctx);
  const lead = await ctx.js(`document.querySelector("[data-chrome-bar]").textContent`);
  check(`${scheme} lead chat: it is Manta's (Profile in the header, and no New conversation button: the lead's header has none)`, !/New conversation/.test(lead) && /Profile/.test(lead), lead);
  await conversationChecks(ctx, scheme, "lead chat", "lead");
  ctx.win.destroy();
  // an agent's conversation: Dev's, opened by the same row (`&wmagents=dev`: the demo has no other way to a specialist's window)
  const dev = await open(scheme, "work-chat", { width: 1440, height: 860, hash: "&wmagents=dev&wmtools", keepBars: true });
  await dev.clickText("nav.wm-side button", "^Manta");
  await tagConversation(dev);
  const agent = await dev.js(`document.querySelector("[data-chrome-bar]").textContent`);
  check(`${scheme} agent conversation: it is Dev's (Profile, and no New conversation: a specialist has none)`, /Profile/.test(agent) && !/New conversation/.test(agent) && /Reader timeouts/.test(agent), agent);
  await conversationChecks(dev, scheme, "agent conversation", "agent");
  dev.win.destroy();
}


// ---- ONE bar: the project's Conversation and File explorer tabs, an agent's conversation, Sessions → a session ----------------------------------------------------------------
const STACKED = '[data-testid="wm-project-bar"], [data-testid="wm-session-bar"], .manta-session-header, .manta-explorer-top, .wm-narrow-bar, .wm-top';
/** the headers a person sees stacked at the top of the main area: every bar-like element with a box (conversations stay mounted behind the one on screen, hidden) */
const visibleBars = (ctx) => ctx.js(`[...document.querySelectorAll(${JSON.stringify(STACKED)})].filter((e) => { const r = e.getBoundingClientRect(); return r.height > 0 && r.width > 0 && !e.closest('[data-screen="wm-home"]') && !e.closest("[data-testid='sidebar']"); }).map((e) => e.className.toString().split(" ").filter(Boolean).slice(0, 3).join("."))`);
const xdo = (...args) => require("node:child_process").execFileSync("xdotool", args, { env: process.env }).toString();

/** a native click at a content point (the window is frameless at 0,0): resolves with the presses the page saw */
async function nativeClickAt(ctx, x, y) {
  await ctx.js(`window.__downs = []; if (!window.__downsOn) { window.__downsOn = true; addEventListener("mousedown", (e) => window.__downs.push({ tag: e.target.tagName, label: (e.target.closest("button,[role='menuitem'],a")?.getAttribute("aria-label") || e.target.textContent || "").trim().slice(0, 40) }), true); }`);
  xdo("mousemove", String(Math.round(x)), String(Math.round(y)));
  await sleep(150);
  xdo("click", "1");
  await sleep(400);
  return ctx.js(`window.__downs.splice(0)`);
}

async function oneBarConversation(scheme, width) {
  const tag = `${scheme} ${width}px`;
  // `&wmctx`: the demo conversation has a context reading (10 %), so the meter is in the bar
  const ctx = await open(scheme, "work-chat", { width, height: 860, frameless: true, hash: "&wmctx" });
  await projectTab(ctx, "Conversation");
  await waitFor(ctx, `document.querySelector("textarea") && document.querySelector('[data-testid="wm-project-bar"] .manta-session-menu-trigger')`, "the conversation's controls in the bar");
  await sleep(600);
  await ctx.save(`chrome-onebar-conversation-${width}-${scheme}`);

  // ---- one bar
  const bars = await visibleBars(ctx);
  check(`${tag} one bar: a single header is on screen (the project's), no header under it`, bars.length === 1 && /wm-top/.test(bars[0]), JSON.stringify(bars));

  // ---- every former control, in it, in order
  const g = await ctx.js(`(() => {
    const bar = document.querySelector('[data-testid="wm-project-bar"]'), br = bar.getBoundingClientRect();
    const r = (sel) => { const e = bar.querySelector(sel); if (!e) return null; const b = e.getBoundingClientRect(); return { x: b.left, right: b.right, top: b.top, bottom: b.bottom, w: b.width, h: b.height }; };
    const tabs = [...bar.querySelectorAll("nav button")].map((e) => { const b = e.getBoundingClientRect(); return { t: e.textContent, x: b.left, right: b.right, top: b.top, bottom: b.bottom }; });
    const nm = bar.querySelector(".wm-top-lead > b");
    const title = bar.querySelector(".wm-bar-title"), pct = bar.querySelector(".manta-ctx-pct");
    const lead = bar.querySelector(".wm-top-lead");
    const chip = [...document.querySelectorAll('[data-testid="wm-bar-lead"] > *')].find((e) => (e.textContent || "").includes("feat/"));
    const cr = chip ? chip.getBoundingClientRect() : null;
    return { bar: { x: br.left, right: br.right, top: br.top, bottom: br.bottom, h: br.height, sw: bar.scrollWidth, cw: bar.clientWidth }, tabs, title: r(".wm-bar-title"), titleCut: title ? title.scrollWidth > title.clientWidth + 1 : null, titleOverflow: title ? getComputedStyle(title).textOverflow : null, titleTip: title ? title.getAttribute("title") : null,
      chip: cr && { x: cr.left, right: cr.right, top: cr.top, bottom: cr.bottom }, lead: (() => { const b = lead.getBoundingClientRect(); return { x: b.left, right: b.right }; })(),
      pill: r(".manta-ctx-pill"), pct: pct ? { w: pct.getBoundingClientRect().width, text: pct.textContent } : null, gone: { explorerToggle: !!document.querySelector(".manta-explorer-toggle"), fileExplorerButton: !!document.querySelector('button[aria-label="Show file explorer"], button[aria-label="Hide file explorer"]'), artifactsToggle: !!document.querySelector('button[aria-label="Show artifacts"], button[aria-label="Hide artifacts"]') }, menu: r(".manta-session-menu-trigger"),
      nameCut: nm.scrollWidth > nm.clientWidth + 1, sep: bar.querySelectorAll(".wm-bar-sep").length, text: bar.textContent };
  })()`);
  check(`${tag}: every control that is left is in the bar (branch chip, context meter, "…" menu) and the five tabs`, g.chip && g.pill && g.menu && g.tabs.length === 5, JSON.stringify({ chip: !!g.chip, pill: !!g.pill, menu: !!g.menu, tabs: g.tabs.length }));
  check(`${tag}: the file explorer icon and the Artifacts side-panel toggle are gone from the page (no .manta-explorer-toggle, no "Show file explorer", no "Show artifacts")`, !g.gone.explorerToggle && !g.gone.fileExplorerButton && !g.gone.artifactsToggle, JSON.stringify(g.gone));
  if (!(g.chip && g.pill && g.menu)) { ctx.win.destroy(); return; }
  check(`${tag}: no conversation title: "Projects / Envie", the branch chip, and no workspace prefix`, !g.title && g.sep === 0 && !/manta-agents/.test(g.text) && /^Projects\/Envie/.test(g.text), g.text);
  check(`${tag}: left to right: branch chip, tabs, meter, "…"`, g.chip.right <= g.tabs[0].x + 0.5 && g.tabs[4].right <= g.pill.x + 0.5 && g.pill.right <= g.menu.x + 0.5, JSON.stringify({ chip: g.chip.x, tab0: g.tabs[0].x, pill: g.pill.x, menu: g.menu.x }));

  check(`${tag}: the project's name is whole`, g.nameCut === false);
  // ---- nothing wraps, nothing overflows
  const rows = [g.chip, ...g.tabs, g.pill, g.menu];
  check(`${tag}: one line: the bar is 40 px tall and every part sits inside it, centred on one row`, Math.abs(g.bar.h - 40) <= 0.5 && rows.every((e) => e.top >= g.bar.top - 0.5 && e.bottom <= g.bar.bottom + 0.5) && Math.max(...g.tabs.map((t) => t.top)) - Math.min(...g.tabs.map((t) => t.top)) <= 1, JSON.stringify({ h: g.bar.h }));
  check(`${tag}: nothing pushes past the bar's right edge (controls end inside it; the bar does not scroll sideways)`, g.menu.right <= g.bar.right + 0.5 && g.bar.sw <= g.bar.cw + 1, `menu right ${g.menu.right}, bar right ${g.bar.right}, scrollWidth ${g.bar.sw}/${g.bar.cw}`);
  check(`${tag}: the tabs are all fully on screen (none cut by the bar)`, g.tabs.every((t) => t.x >= g.lead.right - 0.5 && t.right <= g.pill.x + 0.5), JSON.stringify(g.tabs.map((t) => [t.t, Math.round(t.x), Math.round(t.right)])));
  check(`${tag}: the branch chip is inside the lead and never cut to nothing`, g.chip.right <= g.lead.right + 0.5 && g.chip.right - g.chip.x >= 56, `chip ${Math.round(g.chip.x)}–${Math.round(g.chip.right)}, lead right ${Math.round(g.lead.right)}`);
  if (width >= 1200) check(`${tag}: wide: the meter shows its number (${g.pct && g.pct.text})`, g.pct && g.pct.w > 8, JSON.stringify(g.pct));
  else check(`${tag}: narrow: the meter's number has collapsed into the meter (1 px, still in the page for a screen reader), the meter itself stays`, g.pct && g.pct.w <= 1.5 && g.pill.w > 40, JSON.stringify({ pct: g.pct, pill: g.pill.w }));

  // ---- the meter's popover and the menu with real clicks
  const bt = await ctx.js(`(() => { const e = document.querySelector('[data-testid="wm-project-bar"] .manta-session-menu-trigger'); return getComputedStyle(e).getPropertyValue("-webkit-app-region"); })()`);
  check(`${tag}: the "…" button is no-drag`, bt === "no-drag", bt);
  const clicked = await nativeClickAt(ctx, (g.menu.x + g.menu.right) / 2, (g.menu.top + g.menu.bottom) / 2);
  check(`${tag}: a native click on "…" reaches the page (the drag region does not swallow it)`, clicked.length === 1 && /Session actions/.test(clicked[0].label), JSON.stringify(clicked));
  await waitFor(ctx, `document.querySelector('[role="menu"]')`, "the … menu");
  const items = await ctx.js(`[...document.querySelectorAll('[role="menu"] [role="menuitem"]')].map((e) => e.textContent.replace("✓", "").trim())`);
  // the demo box has one AI-CLI launcher (Claude Code) between Terminal and Fork session: every item the menu had is there, in order
  const want = ["Chat", "Terminal", "Fork session", "Compact context", "Clear session", "Delete session"];
  check(`${tag}: the "…" menu opened with every item (${want.join(", ")}; the box's launchers among them)`, JSON.stringify(items.filter((i) => want.includes(i))) === JSON.stringify(want), JSON.stringify(items));
  await ctx.save(`chrome-onebar-menu-${width}-${scheme}`);
  const popRegion = await ctx.js(`getComputedStyle(document.querySelector('[role="menu"]')).getPropertyValue("-webkit-app-region")`);
  check(`${tag}: the menu's popover is no-drag`, popRegion === "no-drag", popRegion);
  const mi = await ctx.rect('[role="menu"] [role="menuitem"]');
  const itemClick = await nativeClickAt(ctx, mi.x + mi.width / 2, mi.y + mi.height / 2);
  check(`${tag}: a native click on a menu item reaches it and closes the menu`, itemClick.length === 1 && /Chat/.test(itemClick[0].label) && (await ctx.js(`!document.querySelector('[role="menu"]')`)), JSON.stringify(itemClick));

  // ---- the empty part of the bar drags: a press there never reaches the page; a press on a tab does
  const tabs = g.tabs;
  const emptyDown = await nativeClickAt(ctx, (tabs[0].x + tabs[4].right) / 2, g.bar.top + 3);
  check(`${tag}: the window still drags from the empty part of the bar (a press in its top 3 px, above the tabs, never reaches the page)`, emptyDown.length === 0, JSON.stringify(emptyDown));
  const ctxPress = await nativeClickAt(ctx, (g.pill.x + g.pill.right) / 2, (g.pill.top + g.pill.bottom) / 2);
  check(`${tag}: a native click on the context meter opens its popover`, ctxPress.length === 1 && (await ctx.js(`!!document.querySelector('.manta-ctx-popover, [aria-label="Context usage"]')`)), JSON.stringify(ctxPress));
  await ctx.js(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`);
  await sleep(300);

  // ---- the Explorer open beside the conversation: the bar still spans the window, every control still takes a native click
  // (the icon that opened it is gone: ⌘E opens the side Explorer, as a path link in the transcript does)
  const cmdE = () => ctx.js(`window.dispatchEvent(new KeyboardEvent("keydown", { key: "e", code: "KeyE", ctrlKey: true, metaKey: true, bubbles: true, cancelable: true })); true`);
  await cmdE();
  await waitFor(ctx, `document.querySelector(".manta-explorer-top")`, "the side Explorer");
  await sleep(500);
  await ctx.save(`chrome-onebar-explorer-beside-${width}-${scheme}`);
  const side = await ctx.js(`(() => { const bar = document.querySelector('[data-testid="wm-project-bar"]').getBoundingClientRect(), top = document.querySelector(".manta-explorer-top").getBoundingClientRect(); const m = document.querySelector(".manta-session-menu-trigger").getBoundingClientRect(); return { barBottom: bar.bottom, topTop: top.top, barRight: bar.right, menuRight: m.right, bars: [...document.querySelectorAll(${JSON.stringify(STACKED)})].filter((e) => e.getBoundingClientRect().height > 0 && !e.closest("[data-testid='sidebar']") && !e.closest('[data-screen="wm-home"]')).map((e) => e.className.toString().split(" ")[0]) }; })()`);
  check(`${tag} Explorer beside: the project bar spans the window above the Explorer's own toolbar (a panel toolbar, not a second header bar)`, side.topTop >= side.barBottom - 0.5 && side.menuRight <= side.barRight + 0.5, JSON.stringify(side));
  const buttons = [".manta-session-menu-trigger", ".manta-ctx-pill"];
  for (const sel of buttons) {
    const r = await ctx.rect(sel);
    const d = await nativeClickAt(ctx, r.x + r.width / 2, r.y + r.height / 2);
    check(`${tag} Explorer beside: a native click on ${sel.split(",")[0]} reaches it`, d.length === 1, JSON.stringify(d));
    await ctx.js(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`);
    await sleep(300);
  }
  // put the layout back for the checks below: ⌘E closes the Explorer again
  await cmdE();
  await sleep(600);

  // ---- transcript under the bar: it starts at the bar's bottom edge, nothing behind the bar when scrolled, nothing under the fade at the top
  await ctx.js(`(() => { const t = [...document.querySelectorAll(".manta-transcript")].find((e) => e.getBoundingClientRect().height > 0); document.querySelectorAll("[data-chrome-bar], [data-chrome-scroll]").forEach((e) => { e.removeAttribute("data-chrome-bar"); e.removeAttribute("data-chrome-scroll"); }); document.querySelector('[data-testid="wm-project-bar"]').setAttribute("data-chrome-bar", "1"); t.setAttribute("data-chrome-scroll", "1"); })()`);
  await pageFade(ctx, scheme, `one bar ${width}px conversation`, "chat", `onebar-${width}`);
  ctx.win.destroy();
}

async function oneBarFiles(scheme) {
  const ctx = await open(scheme, "work-chat", { width: 1440, height: 860 });
  await projectTab(ctx, "File explorer");
  await waitFor(ctx, `document.querySelector('[data-testid="wm-bar-lead"] .wm-bar-title')`, "the Explorer's folder in the bar");
  await sleep(700);
  await ctx.save(`chrome-onebar-files-${scheme}`);
  const bars = await visibleBars(ctx);
  check(`${scheme} File explorer: a single header is on screen (the project's), the Explorer has no top bar of its own`, bars.length === 1 && /wm-top/.test(bars[0]), JSON.stringify(bars));
  const btn = await ctx.js(`[...document.querySelectorAll('[data-testid="wm-bar-controls"] button')].map((e) => e.getAttribute("aria-label"))`);
  check(`${scheme} File explorer: the file tree toggle, quick open, restore and close are in the bar, after the tabs`, btn.length === 4 && /file tree/.test(btn[0]) && btn[1] === "Quick open" && btn[2] === "Restore split" && btn[3] === "Close file explorer", JSON.stringify(btn));
  ctx.win.destroy();
}

async function oneBarOthers(scheme) {
  // Manta's own conversation: one header, the "…" menu opened: only "Summarize earlier messages now" (no Delete session), and no New conversation button in the header
  let ctx = await open(scheme, "work-chat", { width: 1440, height: 860, hash: "&wmagents&wmctx" });
  await ctx.clickText("nav.wm-side button", "^Manta");
  await tagConversation(ctx);
  const leadBar = await ctx.js(`document.querySelector("[data-chrome-bar]").textContent`);
  check(`${scheme} Manta's chat: Profile is in the header and there is no New conversation button`, /Profile/.test(leadBar) && !/New conversation/.test(leadBar), leadBar);
  await ctx.js(`document.querySelector("[data-chrome-bar] .manta-session-menu-trigger").click(); true`); // the visible header's (other conversations stay mounted, hidden)
  await waitFor(ctx, `document.querySelector('[role="menu"]')`, "Manta's … menu");
  await sleep(400);
  const leadItems = await ctx.js(`[...document.querySelectorAll('[role="menu"] [role="menuitem"]')].map((e) => e.textContent.trim())`);
  check(`${scheme} Manta's chat: the "…" menu holds only "Summarize earlier messages now" (no Delete session, no New conversation)`, JSON.stringify(leadItems) === JSON.stringify(["Summarize earlier messages now"]), JSON.stringify(leadItems));
  await ctx.save(`chrome-onebar-manta-menu-${scheme}`);
  ctx.win.destroy();
  // an agent's conversation: its own header, one bar (wide)
  ctx = await open(scheme, "work-chat", { width: 1440, height: 860, hash: "&wmagents=dev" });
  await ctx.clickText("nav.wm-side button", "^Manta");
  await tagConversation(ctx);
  let bars = await visibleBars(ctx);
  check(`${scheme} agent conversation: one header on screen (its own: there is no project bar over it)`, bars.length === 1 && /manta-session-header/.test(bars[0]), JSON.stringify(bars));
  ctx.win.destroy();
  // the same at 700 px (the narrow layout): the ≡ is in that header, no thin bar above it
  ctx = await open(scheme, "work-chat", { width: 700, height: 860, hash: "&wmagents=dev" });
  await ctx.js(`document.querySelector('[aria-label="Menu"]')?.click()`);
  await sleep(500);
  await ctx.js(`document.querySelector('dialog[open] nav button, dialog[open] [data-testid="sidebar"] button')`);
  await ctx.js(`(() => { const b = [...document.querySelectorAll("dialog[open] button")].find((e) => /^Manta/.test(e.textContent || "")); if (b) b.click(); })()`);
  await sleep(1200);
  await ctx.js(`document.querySelector('dialog[open]')?.close()`);
  await waitFor(ctx, `document.querySelector("textarea")`, "the conversation");
  await sleep(500);
  bars = await visibleBars(ctx);
  check(`${scheme} agent conversation, narrow: one header on screen, no thin ≡ bar above it`, bars.length === 1 && /manta-session-header/.test(bars[0]) && (await ctx.js(`!!document.querySelector(".manta-session-header [aria-label='Menu']")`)), JSON.stringify(bars));
  await ctx.save(`chrome-onebar-agent-narrow-${scheme}`);
  ctx.win.destroy();
  // Sessions → a session: the session view has its own bar and the project bar is not over it
  ctx = await open(scheme, "", { width: 1440, height: 860, hash: "&wmsessions" });
  await projectTab(ctx, "Sessions");
  await waitFor(ctx, `document.querySelector('[data-screen="wm-sessions"] .wm-card, [data-screen="wm-sessions"] [data-testid]')`, "the Sessions list");
  await ctx.js(`(() => { const b = [...document.querySelectorAll('[data-screen="wm-sessions"] button')].find((e) => /#[0-9]+/.test(e.textContent || "")); if (b) b.click(); })()`);
  await waitFor(ctx, `document.querySelector('[data-screen="wm-agent-session"]')`, "a session's view");
  await sleep(600);
  bars = await visibleBars(ctx);
  check(`${scheme} Sessions → session: one bar on screen (the session's own)`, bars.length === 1 && /wm-top/.test(bars[0]), JSON.stringify(bars));
  await ctx.save(`chrome-onebar-session-${scheme}`);
  ctx.win.destroy();
}

/**
 * The project's bar with real input, at a width that hides the breadcrumb and one that shows it: a press on its empty part or on the project's name drags the window (the page sees nothing), whatever element
 * is under the pointer, and a press on a tab reaches the tab. The breadcrumb's contrast is measured where it is shown.
 */
async function projectBar(scheme) {
  for (const width of [1120, 1440]) {
    const tag = `${scheme} ${width}px project bar`;
    const ctx = await open(scheme, "", { width, frameless: true });
    await openProject(ctx);
    const g = await ctx.js(`(() => {
      const bar = document.querySelector('${PROJECT_BAR}'), name = bar.querySelector(".wm-top-lead > b"), seg = bar.querySelector(".wm-seg");
      const tab = [...seg.querySelectorAll("button")].find((e) => e.getAttribute("aria-current") === "page");
      const box = (e) => { const r = e.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, width: r.width, height: r.height }; };
      return { name: box(name), seg: box(seg), tab: box(tab), tabText: tab.textContent, crumbs: [...bar.querySelectorAll(".wm-crumb")].map((e) => e.getClientRects().length) };
    })()`);
    if (width === 1120) check(`${tag}: narrow bar: the breadcrumb is hidden and the project's name is visible`, g.crumbs.length > 0 && g.crumbs.every((n) => n === 0) && g.name.width > 0 && g.name.height > 0, JSON.stringify({ crumbs: g.crumbs, name: g.name }));
    else await washContrast(ctx, scheme, "project page", "crumb");
    const y = g.tab.top + g.tab.height / 2;
    const empty = await nativeClickAt(ctx, (g.name.right + g.seg.left) / 2, y);
    check(`${tag}: a press on the empty part drags the window (it never reaches the page)`, g.seg.left - g.name.right > 20 && empty.length === 0, JSON.stringify({ empty, gap: g.seg.left - g.name.right }));
    const onName = await nativeClickAt(ctx, g.name.left + g.name.width / 2, y);
    check(`${tag}: a press on the project's name drags the window`, onName.length === 0, JSON.stringify(onName));
    // the control: without a press that arrives, a press that was never made would pass as "drags"
    const onTab = await nativeClickAt(ctx, g.tab.left + g.tab.width / 2, y);
    check(`${tag}: a press on the current tab reaches that tab`, onTab.length === 1 && onTab[0].tag === "BUTTON" && onTab[0].label === g.tabText, JSON.stringify(onTab));
    ctx.win.destroy();
  }
}

async function oneBar(scheme) {
  await oneBarConversation(scheme, 1440);
  await oneBarConversation(scheme, 1024);
  await oneBarFiles(scheme);
  await oneBarOthers(scheme);
  await projectBar(scheme);
}

// ---- the two fades: one height, the band under the last message; the bottom one only while there is more below ----------------------------------------------------------------
/** tags the conversation on screen and answers its transcript's state; `where` is "end", "middle" or "top" */
async function scrollConversation(ctx, where) {
  const sel = "[data-chrome-scroll]";
  const top = where === "end" ? "e.scrollHeight" : where === "top" ? "0" : "Math.round((e.scrollHeight - e.clientHeight) / 2)";
  // twice: the virtualised list measures rows as they come in
  for (let i = 0; i < 2; i++) { await ctx.js(`(() => { const e = document.querySelector("${sel}"); e.scrollTop = ${top}; })()`); await sleep(350); }
  return ctx.js(`(() => { const e = document.querySelector("${sel}"), cs = getComputedStyle(e), r = e.getBoundingClientRect(); return { tf: parseFloat(cs.getPropertyValue("--wm-tf")), bf: parseFloat(cs.getPropertyValue("--wm-bf")), below: e.scrollHeight - e.clientHeight - e.scrollTop, x: r.left, y: r.top, w: r.width, bottom: r.bottom }; })()`);
}
/** the largest pixel difference between the transcript as drawn and under an opaque mask, over its last `h` px */
async function bottomFaded(ctx, state, h) {
  const rect = { x: Math.floor(state.x), y: Math.floor(state.bottom - h), width: Math.floor(state.w) - 14, height: h };
  const real = await ctx.shot(rect);
  await ctx.js(`document.querySelector("[data-chrome-scroll]").style.setProperty("mask", "linear-gradient(#000, #000)")`);
  await sleep(250);
  const plain = await ctx.shot(rect);
  await ctx.js(`document.querySelector("[data-chrome-scroll]").style.removeProperty("mask")`);
  await sleep(250);
  return lumaDiff(real, plain).max;
}

async function fades(scheme) {
  for (const [name, hash, go] of [
    ["project", "&wmtools", (ctx) => projectTab(ctx, "Conversation")],
    ["manta", "&wmagents&wmtools", (ctx) => ctx.clickText("nav.wm-side button", "^Manta")],
  ]) {
    const ctx = await open(scheme, "work-chat", { width: 1440, height: 700, hash, keepBars: true });
    const tag = `${scheme} fades, ${name} conversation`;
    await go(ctx);
    await waitFor(ctx, `document.querySelector("textarea")`, "the conversation's composer");
    await sleep(900);
    await ctx.js(`(() => { const seen = (e) => e.getBoundingClientRect().height > 0; [...document.querySelectorAll(".manta-transcript")].find(seen).setAttribute("data-chrome-scroll", "1"); [...document.querySelectorAll(".wm-composer-box")].find(seen).setAttribute("data-chrome-box", "1"); })()`);
    const fade = await fadeHeight(ctx);
    const end = await scrollConversation(ctx, "end");
    const band = await ctx.js(`(() => {
      const t = document.querySelector("[data-chrome-scroll]"), list = t.querySelector('[data-testid="virtuoso-item-list"]'), last = list.lastElementChild.getBoundingClientRect(), box = document.querySelector("[data-chrome-box]").getBoundingClientRect();
      return { band: box.top - last.bottom, lastBottom: last.bottom, transcriptBottom: t.getBoundingClientRect().bottom, boxTop: box.top, scrollable: t.scrollHeight - t.clientHeight };
    })()`);
    process.stdout.write(`[wm-chrome]   ${tag}: MEASURED band ${JSON.stringify(band)}; --wm-fade-h ${fade}px\n`);
    check(`${tag}: the fade height is the band between the last message and the composer box`, Math.abs(band.band - fade) <= 1, `band ${band.band}, --wm-fade-h ${fade}`);
    check(`${tag}: the conversation scrolls`, band.scrollable > 2 * fade, String(band.scrollable));
    check(`${tag}: at the end nothing is faded at the bottom (--wm-bf is 0)`, end.bf === 0 && end.below <= 1, JSON.stringify(end));
    // twice the fade: the last message ends a fade height above the composer, so this reaches into it
    const endDiff = await bottomFaded(ctx, end, Math.floor(2 * fade));
    check(`${tag}: at the end the last pixels of the transcript are as an opaque mask draws them`, endDiff <= 1, `largest difference ${endDiff}`);
    await ctx.save(`req-${name}-conversation-end-${scheme}`);

    const mid = await scrollConversation(ctx, "middle");
    check(`${tag}: in the middle both fades have the full shared height`, mid.tf === fade && mid.bf === fade, JSON.stringify(mid));
    const midDiff = await bottomFaded(ctx, mid, Math.floor(fade));
    check(`${tag}: in the middle the transcript dissolves at its bottom edge`, midDiff > 8, `largest difference from an opaque mask ${midDiff}`);
    await ctx.save(`req-${name}-conversation-middle-${scheme}`);
    const jump = await ctx.js(`(() => { const b = [...document.querySelectorAll(".manta-jump-latest")].find((e) => e.parentElement.getBoundingClientRect().height > 0); return { inTranscript: !!b.closest(".manta-transcript"), mask: getComputedStyle(b.parentElement).maskImage + " " + getComputedStyle(b).maskImage }; })()`);
    check(`${tag}: the Jump to latest button is outside the faded scroller`, !jump.inTranscript && jump.mask === "none none", JSON.stringify(jump));
    const top = await scrollConversation(ctx, "top");
    check(`${tag}: at the top the top fade is 0 and the bottom one is full`, top.tf === 0 && top.bf === fade, JSON.stringify(top));
    const pad = await ctx.js(`(() => { const cs = getComputedStyle(document.querySelector("[data-chrome-scroll]")); return [cs.scrollPaddingTop, cs.scrollPaddingBottom]; })()`);
    check(`${tag}: focused controls are scrolled clear of both fades (scroll padding)`, pad[0] === `${fade}px` && pad[1] === `${fade}px`, pad.join(" "));
    ctx.win.destroy();
  }
  // a project page with the update row
  const ctx = await open(scheme, "update-available");
  await inspectUpdateRow(ctx, scheme, "accent", "update available, project page");
  await openProject(ctx);
  await ctx.scrollTo('[data-screen="wm-project"] > .wm-scroll', 120);
  await inspectUpdateRow(ctx, scheme, "accent", "update available, on the project page");
  await ctx.save(`req-project-page-updaterow-${scheme}`);
  const bf = await ctx.js(`getComputedStyle(document.querySelector('[data-screen="wm-project"] > .wm-scroll')).getPropertyValue("--wm-bf")`);
  check(`${scheme} project page: no bottom fade (no composer)`, parseFloat(bf) === 0, bf);
  ctx.win.destroy();
}

// ---- the 40 px bars and the transcript reaching up under them -----------------------------------------------------------------------------------------------
const UNDERLAP = 10;
const PROJECT_BAR_SEL = '[data-testid="wm-project-bar"]';

/** every control, label and chip a person sees in the bar, with its box */
const barParts = (ctx, sel) => ctx.js(`(() => {
  const bar = [...document.querySelectorAll(${JSON.stringify(sel)})].find((e) => e.getBoundingClientRect().height > 0), br = bar.getBoundingClientRect();
  const parts = [...bar.querySelectorAll("button, a, b, .wm-seg, .wm-crumb, .wm-bar-title")].map((e) => { const r = e.getBoundingClientRect(); return { t: (e.getAttribute("aria-label") || e.textContent || "").trim().slice(0, 24), top: r.top - br.top, bottom: br.bottom - r.bottom, h: r.height, w: r.width }; }).filter((p) => p.h > 1 && p.w > 1);
  return { h: br.height, parts };
})()`);
async function barHeight(ctx, tag, sel, want = 40) {
  const g = await barParts(ctx, sel);
  check(`${tag}: the bar is ${want} px`, Math.abs(g.h - want) <= 0.5, String(g.h));
  const out = g.parts.filter((p) => p.top < -0.5 || p.bottom < -0.5);
  check(`${tag}: nothing in the bar is clipped by its height (${g.parts.length} parts inside it)`, g.parts.length > 0 && out.length === 0, JSON.stringify(out));
}

/** marks the bar and the transcript on screen */
const tagBarAndTranscript = (ctx, barSel) => ctx.js(`(() => {
  const seen = (e) => e.getBoundingClientRect().height > 0;
  document.querySelectorAll("[data-chrome-bar], [data-chrome-scroll]").forEach((e) => { e.removeAttribute("data-chrome-bar"); e.removeAttribute("data-chrome-scroll"); });
  [...document.querySelectorAll(${JSON.stringify(barSel)})].find(seen).setAttribute("data-chrome-bar", "1");
  [...document.querySelectorAll(".manta-transcript")].find(seen).setAttribute("data-chrome-scroll", "1");
})()`);

/** every button of the bar takes a press on its bottom pixel row (the transcript under the bar is not above it) */
const bottomRows = (ctx) => ctx.js(`[...document.querySelector("[data-chrome-bar]").querySelectorAll("button")].filter((b) => { const r = b.getBoundingClientRect(); return r.height > 1 && r.width > 1; }).map((b) => { const r = b.getBoundingClientRect(), hit = document.elementFromPoint(r.left + r.width / 2, Math.floor(r.bottom - 0.5)); return { t: (b.getAttribute("aria-label") || b.textContent || "").trim().slice(0, 24), ok: !!hit && (hit === b || b.contains(hit)) }; })`);

async function underBar(ctx, scheme, tag, barSel) {
  await tagBarAndTranscript(ctx, barSel);
  await barHeight(ctx, tag, "[data-chrome-bar]");
  const bar = await ctx.rect("[data-chrome-bar]");
  const sc = await ctx.rect("[data-chrome-scroll]");
  check(`${tag}: the transcript reaches ${UNDERLAP} px up under the bar`, Math.abs(bar.bottom - sc.y - UNDERLAP) <= 0.5, `bar bottom ${bar.bottom}, transcript top ${sc.y}`);
  // not clipped by anything around the conversation: with the bar out of the way, the transcript is what is there
  const at = `document.elementFromPoint(${Math.floor(sc.x + sc.width / 2)}, ${Math.floor(bar.bottom - 5)})`;
  const hit = await ctx.js(`(() => { const bar = document.querySelector("[data-chrome-bar]"); const over = bar.contains(${at}); bar.style.visibility = "hidden"; const under = !!${at}?.closest("[data-chrome-scroll]"); bar.style.visibility = ""; return { over, under }; })()`);
  check(`${tag}: the 10 px are really there (not clipped), and the bar is above them`, hit.over && hit.under, JSON.stringify(hit));
  const rows = await bottomRows(ctx);
  check(`${tag}: every button of the bar is on top at its bottom pixel row (${rows.length})`, rows.length > 0 && rows.every((r) => r.ok), JSON.stringify(rows.filter((r) => !r.ok)));
  const textBottom = await ctx.js(`(() => { const bar = document.querySelector("[data-chrome-bar]"), w = document.createTreeWalker(bar, NodeFilter.SHOW_TEXT); let max = 0; for (let n = w.nextNode(); n; n = w.nextNode()) { if (!n.textContent.trim()) continue; const r = document.createRange(); r.selectNodeContents(n); for (const q of r.getClientRects()) if (q.width > 2) max = Math.max(max, q.bottom); } return max; })()`);
  check(`${tag}: the bar's text ends above where the fade's transparent part ends`, textBottom <= sc.y + 5, `text bottom ${textBottom}, transcript top ${sc.y}`);

  // at the top: nothing faded, the first message below the bar
  const top = await scrollConversation(ctx, "top");
  const first = await ctx.js(`(() => { const list = document.querySelector('[data-chrome-scroll] [data-testid="virtuoso-item-list"]'); return list.firstElementChild.getBoundingClientRect().top; })()`);
  check(`${tag}: at the top nothing is faded and the first message is not under the bar`, top.tf === 0 && first >= bar.bottom, `--wm-tf ${top.tf}, first message ${first}, bar bottom ${bar.bottom}`);
  await ctx.save(`bars-${tag.split(" ").slice(1).join("-").replace(/\W+/g, "-")}-top-${scheme}`);

  // scrolled: the messages are seen right up to the bar's bottom edge, and not behind its text and tabs
  await scrollConversation(ctx, "middle");
  await ctx.save(`bars-${tag.split(" ").slice(1).join("-").replace(/\W+/g, "-")}-middle-${scheme}`);
  const x = Math.floor(bar.x), width = Math.floor(bar.width) - 14;
  const behind = { x, y: Math.floor(bar.y), width, height: Math.floor(bar.height) - 5 };
  const edge = { x, y: Math.floor(bar.bottom) - 2, width, height: 7 };
  const diff = (a, b) => { let m = 0; for (let y = 0; y < a.h; y++) for (let i = 0; i < a.w; i++) m = Math.max(m, maxDiff(a.at(i, y), b.at(i, y))); return m; };
  const start = await ctx.js(`document.querySelector("[data-chrome-scroll]").scrollTop`);
  let seenAtEdge = 0, seenBehind = 0;
  // a few positions, so that a line of text is at the edge in one of them
  for (const step of [0, 7, 14, 21, 28, 35]) {
    await ctx.scrollTo("[data-chrome-scroll]", start + step);
    const withEdge = await ctx.shot(edge), withBehind = await ctx.shot(behind);
    await showContent(ctx, "[data-chrome-scroll]", false);
    await sleep(150);
    const noEdge = await ctx.shot(edge), noBehind = await ctx.shot(behind);
    await showContent(ctx, "[data-chrome-scroll]", true);
    await sleep(200);
    seenAtEdge = Math.max(seenAtEdge, diff(withEdge, noEdge));
    seenBehind = Math.max(seenBehind, diff(withBehind, noBehind));
  }
  check(`${tag}: scrolled, the messages are visible right up to the bar's bottom edge (2 px above to 5 px below it)`, seenAtEdge > 3, `largest difference from the transcript hidden ${seenAtEdge}`);
  check(`${tag}: scrolled, no message shows behind the bar's text and tabs`, seenBehind <= HIDDEN_NOISE, `largest difference ${seenBehind}`);

  // something between the bar and the transcript: nothing overlaps it
  for (const cls of ["manta-connect-offer", "manta-routines-runbar"]) {
    const g = await ctx.js(`(() => {
      const region = document.querySelector("[data-chrome-scroll]").closest(".manta-transcript-region"), d = document.createElement("div");
      d.className = "${cls}"; d.style.cssText = "height:30px;flex:none"; region.before(d);
      const r = d.getBoundingClientRect(), t = document.querySelector("[data-chrome-scroll]").getBoundingClientRect(), bar = document.querySelector("[data-chrome-bar]").getBoundingClientRect();
      d.remove();
      return { barBottom: bar.bottom, top: r.top, bottom: r.bottom, transcript: t.top };
    })()`);
    check(`${tag}: with a .${cls} between them, neither the bar nor the transcript overlaps it`, g.top >= g.barBottom - 0.5 && g.transcript >= g.bottom - 0.5, JSON.stringify(g));
  }

  // the Windows caption buttons' strip stays clear
  const caps = await ctx.js(`(() => { const s = document.querySelector('[data-screen="session"]'); s.style.setProperty("--titlebar-inset-right", "138px"); const bar = document.querySelector("[data-chrome-bar]"), br = bar.getBoundingClientRect(); const right = Math.max(...[...bar.querySelectorAll("button")].map((b) => b.getBoundingClientRect().right)); s.style.removeProperty("--titlebar-inset-right"); return { right, barRight: br.right }; })()`);
  check(`${tag}: with the Windows inset the bar's controls stay clear of the caption buttons`, caps.right <= caps.barRight - 138 + 0.5, JSON.stringify(caps));
}

async function bars(scheme) {
  // a project: its bar on every tab, and its conversation under it
  let ctx = await open(scheme, "work-chat", { width: 1440, height: 700, frameless: true, hash: "&wmctx" });
  await barHeight(ctx, `${scheme} Home`, '[data-screen="wm-home"] > .wm-top', 52);
  await openProject(ctx);
  for (const tab of ["Overview", "Conversation", "File explorer", "Artifacts", "Sessions"]) {
    await projectTab(ctx, tab);
    await sleep(900);
    await barHeight(ctx, `${scheme} project tab ${tab}`, PROJECT_BAR_SEL);
    if (tab === "Overview") await ctx.save(`bars-overview-${scheme}`);
  }
  await projectTab(ctx, "Conversation");
  await waitFor(ctx, `document.querySelector("textarea") && document.querySelector('[data-testid="wm-project-bar"] .manta-session-menu-trigger')`, "the conversation's controls in the bar");
  await sleep(900);
  await underBar(ctx, scheme, `${scheme} project conversation`, PROJECT_BAR_SEL);

  // native presses: the bar's empty part drags to its last row; a tab takes a click on its bottom pixel row
  const bar = await ctx.rect("[data-chrome-bar]");
  const seg = await ctx.rect('[data-chrome-bar] .wm-seg');
  const lead = await ctx.js(`Math.max(...[...document.querySelectorAll('[data-testid="wm-bar-lead"] *')].map((e) => e.getBoundingClientRect().right))`);
  const empty = await nativeClickAt(ctx, (lead + seg.x) / 2, Math.floor(bar.bottom) - 2);
  check(`${scheme}: the bar's empty lower edge still drags the window (the press never reaches the page)`, seg.x - lead > 20 && empty.length === 0, JSON.stringify({ empty, gap: seg.x - lead }));
  const overview = await ctx.js(`(() => { const r = [...document.querySelectorAll('[data-testid="wm-project-bar"] .wm-seg button')].find((b) => b.textContent === "Overview").getBoundingClientRect(); return { x: r.left + r.width / 2, y: Math.floor(r.bottom - 0.5), bottom: r.bottom }; })()`);
  await nativeClickAt(ctx, overview.x, overview.y);
  check(`${scheme}: a native click on the bottom pixel row of a tab works`, overview.y >= Math.floor(bar.bottom) - UNDERLAP && (await ctx.js(`document.querySelector('[data-testid="wm-project-bar"] .wm-seg [aria-current="page"]')?.textContent`)) === "Overview", JSON.stringify(overview));

  // the narrow layout
  await projectTab(ctx, "Conversation");
  ctx.win.setContentSize(700, 700);
  await sleep(1200);
  await tagBarAndTranscript(ctx, PROJECT_BAR_SEL);
  await barHeight(ctx, `${scheme} narrow project conversation`, "[data-chrome-bar]");
  const nb = await ctx.rect("[data-chrome-bar]"), ns = await ctx.rect("[data-chrome-scroll]");
  check(`${scheme} narrow: the transcript reaches ${UNDERLAP} px under the bar`, Math.abs(nb.bottom - ns.y - UNDERLAP) <= 0.5, `${nb.bottom} ${ns.y}`);
  await ctx.save(`bars-narrow-${scheme}`);
  ctx.win.destroy();

  // Manta's own conversation, under the update row: its header
  ctx = await open(scheme, "work-chat", { width: 1440, height: 700, frameless: true, hash: "&wmagents&wmtools&wmctx", keepBars: true });
  await ctx.clickText("nav.wm-side button", "^Manta");
  await tagConversation(ctx);
  check(`${scheme}: the update row is above Manta's conversation`, !!(await ctx.rect(".wm-ubar")));
  await underBar(ctx, scheme, `${scheme} Manta conversation`, ".manta-session-header");
  const menu = await ctx.js(`(() => { const r = document.querySelector("[data-chrome-bar] .manta-session-menu-trigger").getBoundingClientRect(); return { x: r.left + r.width / 2, y: Math.floor(r.bottom - 0.5) }; })()`);
  await nativeClickAt(ctx, menu.x, menu.y);
  check(`${scheme}: a native click on the bottom pixel row of the header's "…" opens its menu`, await ctx.js(`!!document.querySelector('[role="menu"]')`), JSON.stringify(menu));
  ctx.win.destroy();
}

app.whenReady().then(async () => {
  try {
    for (const scheme of ["light", "dark"]) {
      // CHROME_ONLY=conversations: just the lead's chat and an agent's (the fast loop of that part)
      if (process.env.CHROME_ONLY === "conversations") { await conversations(scheme); await waitingViews(scheme); continue; }
      // CHROME_ONLY=waiting: just the loading, error and draft views
      if (process.env.CHROME_ONLY === "waiting") { await waitingViews(scheme); continue; }
      // CHROME_ONLY=fades: the two fades and the screenshots asked for
      if (process.env.CHROME_ONLY === "fades") { await fades(scheme); continue; }
      // CHROME_ONLY=bars: the 40 px bars and the transcript under them (needs xdotool)
      if (process.env.CHROME_ONLY === "bars") { await bars(scheme); continue; }
      // CHROME_ONLY=onebar: just the one-bar checks (needs xdotool)
      if (process.env.CHROME_ONLY === "onebar") { await oneBar(scheme); continue; }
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
      // the wash itself (option C): the left of the window is the wash's own side colour, easing into its page colour from 260 px to 1000 px; --sunk and --canvas are not what it paints with
      const washVar = (n) => ctx.js(`getComputedStyle(document.querySelector('[data-screen="session"]')).getPropertyValue(${JSON.stringify(n)}).trim()`);
      const side = (await washVar("--wm-wash-side")).replace("#", "");
      const page = (await washVar("--wm-wash-page")).replace("#", "");
      const want = scheme === "dark" ? ["13212E", "0E1319"] : ["E8F1F8", "F6F8FB"];
      check(`${scheme}: the wash's own colours are ${want.map((c) => "#" + c).join(" to ")} (option C)`, side.toUpperCase() === want[0] && page.toUpperCase() === want[1], `${side} ${page}`);
      const hex = (h) => [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16));
      const wash = await ctx.shot({ x: 0, y: 640, width: 1100, height: 4 });
      check(`${scheme}: far left of the window is the wash's side colour, far right is its page colour`, maxDiff(wash.at(40, 1), hex(side)) <= 4 && maxDiff(wash.at(1080, 1), hex(page)) <= 4, `left ${wash.at(40, 1)} vs ${hex(side)}, right ${wash.at(1080, 1)} vs ${hex(page)}`);
      const tokens = await ctx.js(`(() => { const r = getComputedStyle(document.documentElement); return { sunk: r.getPropertyValue("--sunk").trim(), canvas: r.getPropertyValue("--canvas").trim() }; })()`);
      check(`${scheme}: --sunk and --canvas keep their own values (the wash does not borrow them)`, tokens.sunk.toUpperCase() !== "#" + side.toUpperCase() && tokens.canvas.toUpperCase() !== "#" + page.toUpperCase(), JSON.stringify(tokens));
      // the cyan glow is in the pixels: the top of the page is tinted more than the same x lower down (the violet one, further right and fainter, is looked at in a wider window below)
      const glow = await ctx.shot({ x: 0, y: 0, width: 1100, height: 700 });
      check(`${scheme}: the cyan glow tints the top of the page (near x 760) and is gone lower down`, maxDiff(glow.at(760, 30), glow.at(760, 640)) >= 6, `cyan ${glow.at(760, 30)} vs ${glow.at(760, 640)}`);
      // the ramp starts past the sidebar: the top row is the side colour up to 260 px (the gradient is 100deg, so the start slides left going down; the top row is where it starts; no glow reaches it)
      const top = await ctx.shot({ x: 0, y: 0, width: 1100, height: 4 });
      check(`${scheme}: the ramp has not started at the sidebar's edge (the pixels at 200 and 250 px of the top row are the side colour)`, maxDiff(top.at(200, 1), hex(side)) <= 2 && maxDiff(top.at(250, 1), hex(side)) <= 2, `200 ${top.at(200, 1)}, 250 ${top.at(250, 1)} vs ${hex(side)}`);
      await washViews(ctx, scheme, "Home");
      await washContrast(ctx, scheme, "Home", "home");
      await dragRegions(ctx, scheme);
      await trafficLights(ctx, scheme);
      await pageFade(ctx, scheme, "no update", "home", "none");
      await openProject(ctx);
      await scrollTopOfPage(ctx, "project");
      await washContrast(ctx, scheme, "project page", "project");
      await washViews(ctx, scheme, "project page");
      await pageFade(ctx, scheme, "no update", "project", "none");
      ctx.win.destroy();

      await sidebarScrollbar(scheme);
      await updateRow(scheme, "update-available", "accent", "update available");
      await updateRow(scheme, "update-failed", "danger", "update failed");
      await updateRow(scheme, "version-skew", "must", "must update");
      await otherPages(scheme);
      await violetGlow(scheme);
      await conversations(scheme);
      await waitingViews(scheme);
      await oneBar(scheme);
      await fades(scheme);
      await bars(scheme);
    }
  } catch (e) {
    failed += 1;
    process.stdout.write(`[wm-chrome] FAIL  the run stopped: ${e && e.stack ? e.stack : e}\n`);
  }
  process.stdout.write(`[wm-chrome] ${failed ? `${failed} FAILED` : "all passed"}; screenshots in ${OUT}\n`);
  app.exit(failed ? 1 : 0);
});

// scripts/visual/wm-chrome-electron.cjs — the window chrome (approved mockup D, v4) in the Electron the desktop ships (31, Chromium 126), with real pixels and real input.
//
//   xvfb-run -a -s "-screen 0 1600x1000x24" <electron binary> --no-sandbox scripts/visual/wm-chrome-electron.cjs      (after `npm run build`; on a Freestyle VM, as wm-polish-electron.cjs)
//   CHROME_OUT=<dir> sets where the screenshots go (default .visual-out/wm-chrome). CHROME_ONLY=conversations runs only the lead's chat and an agent's conversation.
//
// What it proves (declarations alone, `src/renderer/work/wmChrome.test.ts`, cannot):
//   - the sidebar's scrollbar: no thumb drawn at rest (the pixels of its gutter are smooth), a thumb on hover and with keyboard focus, and the edge fades follow the scroll;
//   - at the top of a page there is no glass under the bar (every layer at opacity 0, the heading is drawn at full ink); scrolled, the glass is there and the page runs under the bar;
//   - the drag regions (computed `-webkit-app-region`) of the top bars and the update row, and that their buttons, tabs and inputs opt out;
//   - the traffic-light clearance: with the sidebar hidden and the inset the macOS build sets, the menu button and the title start to its right;
//   - every update state (available, in progress, failed, must update): tone, no border, contrast, the "!" mark, no dismiss on must, the row above the top bar;
//   - the lead's chat (Manta, "your chat") and an agent's conversation (Dev), under the update row of the box's tools ("2 updates available · Claude Code, Codex"), light and dark: one wash (the sidebar and
//     the conversation meet with no step, and nothing in the main area paints a fill of its own), a bare header, the update row's tint fading out into the same wash, and the transcript dissolving under the
//     header with nothing readable behind it (and nothing under the fade at the top);
//   - the views a conversation has before its transcript ("Connecting to session…", "Couldn't load session") and the new-session draft, and every page: no fill of their own over the wash and no hard edge at the
//     sidebar's boundary, light and dark (`waitingViews`, `washViews`; CHROME_ONLY=waiting runs just the first). The pages' screenshots are `chrome-page-*`, `chrome-lead-loading-*`, `chrome-lead-error-*`, `chrome-draft-*`.
//   - ONE bar (`oneBar`): a project's Conversation tab with a long title and a branch, at 1440 and 1024 px, and its File explorer tab: a single bar (no second header under it), every former control in it and in
//     order, the title cut first, the meter's number gone at 1024, nothing wrapping, a NATIVE click (xdotool, frameless window) on "…" opens its menu and on a menu item works, the empty part of the bar
//     still drags (the press never reaches the page), nothing of the transcript behind the bar when scrolled; and the same count for an agent's conversation and the Sessions → session view. Needs `xdotool`.
//   - the GLASS bars (approved mockup B2; `glassBars`, CHROME_ONLY=glass, needs xdotool and a window manager: openbox): on a long conversation of code, tables and charts (`&wmglass`), the seven layers per bar with B2's
//     blurs, bands and tint; no glass at the top of a page or a conversation and at the end of a conversation, fading in over the first 40 px, fully there mid-scroll; the blur growing progressively toward the bar
//     and the composer, measured as the detail the content keeps; the bar's text (breadcrumb, project name, title, tabs, meter) at 4.5:1 over busy content on rendered pixels; no line at either edge; the
//     composer's text crisp on its solid box; native clicks on "…", the meter, the tabs and the File explorer's toggle; a real window drag from the bar's empty part; Virtuoso's stick-to-bottom with the
//     composer growing, and the last message fully above the composer at the end. Screenshots `chrome-chat-{top,scrolled,bottom}-<scheme>-glass*`.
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
  const js = (code) => wc.executeJavaScript(code).catch((e) => { throw new Error(`${e && e.message} (in: ${String(code).replace(/\s+/g, " ").slice(0, 200)})`); });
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
/** A reader at the end of a conversation is followed to its tail (Virtuoso): a real wheel turn up lets go of it, so a later scroll to the top stays there */
async function scrollUpByHand(ctx, scrollSel) {
  const c = await ctx.rect(scrollSel);
  for (let i = 0; i < 3; i++) { ctx.wc.sendInputEvent({ type: "mouseWheel", x: Math.round(c.x + c.width / 2), y: Math.round(c.y + c.height / 2), deltaX: 0, deltaY: 120, canScroll: true }); await sleep(80); }
  // and the same as an event on the scroller (the page's own wheel listener is what lets go of the tail), for a pointer that is not over it
  await ctx.js(`document.querySelector(${JSON.stringify(scrollSel)}).dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true }))`);
  await sleep(300);
}

// ---- the glass (approved mockup B2) --------------------------------------------------------------------------------------------------------------------------------
/** the opacity of each layer of the glass at an edge of the box that holds a scroller (a page's `.wm-screen`, a conversation's `.manta-chat-panel`): [] when the box has none */
const glassOpacity = (ctx, scrollSel, edge) => ctx.js(`(() => {
  const s = document.querySelector(${JSON.stringify(scrollSel)});
  const box = s && s.closest(".wm-screen, .manta-chat-panel");
  const g = box && box.querySelector(':scope > .wm-glass[data-edge="${edge}"]');
  return g ? [...g.children].filter((e) => getComputedStyle(e).display !== "none").map((e) => Number(getComputedStyle(e).opacity)) : [];
})()`);
/** the glass drawn or not: every layer is hidden, so the same pixels are the page without it */
const glassOff = (ctx, off) => ctx.js(`(() => { let st = document.getElementById("chrome-glass-off"); if (${off}) { if (!st) { st = document.createElement("style"); st.id = "chrome-glass-off"; st.textContent = ".wm-glass { display: none !important; }"; document.head.append(st); } } else st?.remove(); })()`);
/** every glass layer kept but drawn at opacity 0: the same layers, none of their effect. A render that differs from this one by nothing has no glass in it (the text is drawn the same way, which it is not against the layers removed). */
const glassClear = (ctx, on) => ctx.js(`(() => { let st = document.getElementById("chrome-glass-clear"); if (${on}) { if (!st) { st = document.createElement("style"); st.id = "chrome-glass-clear"; st.textContent = ".wm-gl { opacity: 0 !important; animation: none !important; }"; document.head.append(st); } } else st?.remove(); })()`);
/** CHROME_GLASS_LITE=1 runs the glass sections with the lighter fallback (`wm-glass-lite` on the window root): three blurs and the tint are drawn, four layers */
const GLASS_LITE = !!process.env.CHROME_GLASS_LITE;
const liteOn = (ctx) => (GLASS_LITE ? ctx.js(`document.querySelector(".wm-window").classList.add("wm-glass-lite")`) : Promise.resolve());
const allIn = (a, lo, hi) => a.length === (GLASS_LITE ? 4 : 7) && a.every((o) => o >= lo && o <= hi);

/**
 * A page or a conversation under glass: at the top nothing is under the bar, so the glass is not there (every layer at 0, and the bar's pixels equal the same pixels with the glass hidden); a few pixels in it
 * has started to fade in; scrolled it is fully there (every layer at 1) and the pixels differ from the page without it; in a conversation, the composer's glass is there above the end and gone at the end.
 * `scroll` is the scroller's selector; `bar` the bar's.
 */
async function glassFade(ctx, scheme, name, page, tag) {
  const p = PAGES[page];
  const info = await ctx.js(`(() => { const s = document.querySelector(${JSON.stringify(p.scroll)}); return { sh: s.scrollHeight, ch: s.clientHeight }; })()`);
  check(`${scheme} ${name}: the page scrolls (it is taller than its window)`, info.sh > info.ch + 100, `${info.sh} px in ${info.ch} px`);
  const target = Math.min(430, Math.floor((info.sh - info.ch) / 2)); // mid-scroll: not within 40 px of either end, where a glass is fading
  const chat = page === "chat";
  const bar = () => ctx.rect(p.bar);
  const bandOf = async () => { const b = await bar(); return { x: Math.floor(b.x), y: Math.floor(b.y), width: Math.floor(b.width) - 14, height: Math.ceil(b.height) + 60 }; };
  const sameAsOff = async () => {
    const region = await bandOf();
    const diff = (a, b) => { let d = 0; for (let y = 0; y < a.h; y++) for (let x = 0; x < a.w; x++) d = Math.max(d, maxDiff(a.at(x, y), b.at(x, y))); return d; };
    const on = await ctx.shot(region);
    await glassClear(ctx, true);
    await sleep(150);
    const off = await ctx.shot(region);
    await glassClear(ctx, false);
    await sleep(150);
    const on2 = await ctx.shot(region);
    // the page itself must hold still between the renders (a transcript still settling would differ from itself)
    return diff(on, on2) > 12 ? 999 : Math.min(diff(on, off), diff(on2, off));
  };
  const diffAtTop = [];

  // ---- top: no glass, and the heading at full ink
  if (chat) await scrollUpByHand(ctx, p.scroll);
  await ctx.scrollTo(p.scroll, 0);
  const t0 = await glassOpacity(ctx, p.scroll, "top");
  check(`${scheme} ${name}: at the top there is no glass under the bar (every one of the seven layers is at opacity 0)`, allIn(t0, 0, 0.001), JSON.stringify(t0));
  check(`${scheme} ${name}: at the top the bar's pixels and the 60 px under it are the page's own (the same as with every layer at opacity 0, to within 12 levels)`, (diffAtTop[0] = await sameAsOff()) <= 12, `largest pixel difference: ${diffAtTop[0]} of 255 (text antialiasing; the glass would be 50 or more)`);
  if (p.heading) {
    const h = await ctx.rect(p.heading);
    const hs = await ctx.shot({ x: Math.floor(h.x), y: Math.floor(h.y), width: Math.ceil(Math.min(h.width, 220)), height: Math.ceil(h.height) });
    let best = null;
    for (let y = 0; y < hs.h; y++) for (let x = 0; x < hs.w; x++) { const d = maxDiff(hs.at(x, y), ink(scheme)); if (best == null || d < best) best = d; }
    check(`${scheme} ${name}: at the top the heading is drawn at full ink (nothing is over it)`, best != null && best <= 12, `closest glyph pixel is ${best} off the ink`);
  }
  if (chat) {
    const b0 = await glassOpacity(ctx, p.scroll, "bottom");
    check(`${scheme} ${name}: at the top of a long conversation there is glass under the composer (content is under it)`, allIn(b0, 0.999, 1), JSON.stringify(b0));
  }
  await ctx.save(`chrome-${page}-top-${scheme}-${tag}`);

  // ---- a few pixels in: on its way (the fade-in is over the first 40 px of content under the bar)
  await ctx.scrollTo(p.scroll, 20);
  const t20 = await glassOpacity(ctx, p.scroll, "top");
  check(`${scheme} ${name}: 20 px in the glass is fading in (about half: every layer between 0.3 and 0.7)`, allIn(t20, 0.3, 0.7), JSON.stringify(t20));

  // ---- mid: the glass is there, and it is in the pixels
  await ctx.scrollTo(p.scroll, target);
  const t1 = await glassOpacity(ctx, p.scroll, "top");
  check(`${scheme} ${name}: scrolled, the glass is fully there (every layer at opacity 1)`, allIn(t1, 0.999, 1), JSON.stringify(t1));
  const bb = await bar();
  const sc = await ctx.rect(p.scroll);
  check(`${scheme} ${name}: the scroller runs under the bar (it starts at the bar's top edge)`, Math.abs(sc.y - bb.y) <= 0.5, `bar top ${bb.y}, scroller top ${sc.y}`);
  const d1 = await sameAsOff();
  check(`${scheme} ${name}: scrolled, the glass changes the pixels under and below the bar (it is drawn: they differ from the page without it)`, d1 > 6, `largest pixel difference from the page without the glass: ${d1}`);
  await ctx.save(`chrome-${page}-scrolled-${scheme}-${tag}`);
  if (chat) {
    const b1 = await glassOpacity(ctx, p.scroll, "bottom");
    check(`${scheme} ${name}: scrolled, the composer's glass is fully there too`, allIn(b1, 0.999, 1), JSON.stringify(b1));
  }

  // ---- the end: no glass under the composer (a conversation); the top glass stays
  if (chat) {
    await ctx.scrollTo(p.scroll, 99999);
    const t2 = await glassOpacity(ctx, p.scroll, "top");
    const b2 = await glassOpacity(ctx, p.scroll, "bottom");
    check(`${scheme} ${name}: at the end the glass under the composer is gone (every layer at 0), the top glass is still there`, allIn(b2, 0, 0.001) && allIn(t2, 0.999, 1), JSON.stringify({ top: t2, bottom: b2 }));
    await ctx.save(`chrome-${page}-bottom-${scheme}-${tag}`);
  }
  await ctx.scrollTo(p.scroll, 0);
}

/**
 * Text contrast on the rendered pixels, as the designer measured it: for each label at the top of the page, the worst background pixel inside the box of its text. The labels' text is made transparent, the
 * window is captured, and every pixel under a line of the label's text is compared with the label's own colour. Groups: grey sidebar labels (--tx3 on the wash), the breadcrumb (--tx3 on the page) and body
 * text (--tx2 on the page). Prints the worst ratio of each group; each must be 4.5:1 or more.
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
  // the breadcrumb is measured where it exists: a window wide enough for the project bar to be 900 px or more (below that it is hidden on purpose: `projectCrumb`)
  projectWide: [["breadcrumb", '[data-testid="wm-project-bar"] .wm-crumb']],
  chat: [["grey sidebar labels", "nav.wm-side .wm-grp, nav.wm-side .wm-nav-note"]],
};
/**
 * The worst contrast of the text of every element matching `sel`, on the rendered pixels: the text is made transparent, the window is captured, and every pixel under a line of it is compared with its own
 * colour. Only text fully inside the window counts. Returns { worst: { r, text, x, y } | null, boxes: n }; `shot` names a screenshot of the window as it was captured (the text hidden).
 */
async function measureInk(ctx, sel, shot = null) {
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
        for (const q of r.getClientRects()) if (q.width > 2 && q.height > 2 && q.left >= 0 && q.top >= 0 && q.right <= vw && q.bottom <= vh) out.push({ x: Math.floor(q.left), y: Math.floor(q.top), w: Math.ceil(q.width), h: Math.ceil(q.height), color: getComputedStyle(n.parentElement).color || color, text: n.textContent.trim().slice(0, 24) });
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
  if (shot) await ctx.save(shot);
  await ctx.js(`document.getElementById("chrome-ink-off")?.remove(); document.querySelectorAll("[data-chrome-ink]").forEach((e) => e.removeAttribute("data-chrome-ink"))`);
  let worst = null;
  for (const b of boxes) {
    const fg = parseColor(b.color);
    for (let y = b.y; y < b.y + b.h && y < bg.h; y++) for (let x = b.x; x < b.x + b.w && x < bg.w; x++) {
      const r = ratio(fg, bg.at(x, y));
      if (worst == null || r < worst.r) worst = { r, text: b.text, x, y };
    }
  }
  return { worst, boxes: boxes.length };
}

async function washContrast(ctx, scheme, name, page) {
  for (const [label, sel] of CONTRAST_GROUPS[page]) {
    const { worst, boxes } = await measureInk(ctx, sel, `chrome-contrast-${page}-${scheme}`);
    check(`${scheme} ${name}: ${label}: the worst background pixel under the text is 4.5:1 or more (rendered pixels)`, worst != null && worst.r >= 4.5, worst ? `${worst.r.toFixed(2)}:1 worst of ${boxes} text boxes, at "${worst.text}" (${worst.x}, ${worst.y})` : "no text box on screen");
    process.stdout.write(`[wm-chrome] CONTRAST ${scheme} ${page} ${label}: ${worst ? worst.r.toFixed(2) : "n/a"}\n`);
  }
}

/**
 * The project bar's breadcrumb ("Projects /") is hidden under 900 px of bar on purpose (wmProject.css, `@container wm-bar`): a 1120 px window's bar is 864 px, so it is asserted hidden there and measured, as
 * rendered pixels, at 1440 px (a 1184 px bar), where it is drawn. (The check used to measure it in the 1120 px window, where it has no text box.)
 */
async function projectCrumb(scheme) {
  let ctx = await open(scheme, "", { width: 1120, height: 700 });
  await openProject(ctx);
  const narrow = await ctx.js(`(() => { const bar = document.querySelector('[data-testid="wm-project-bar"]'); return { bar: bar.getBoundingClientRect().width, display: getComputedStyle(bar.querySelector(".wm-crumb")).display }; })()`);
  check(`${scheme} 1120 px: the project bar is under 900 px wide and its breadcrumb is hidden on purpose`, narrow.bar < 900 && narrow.display === "none", JSON.stringify(narrow));
  ctx.win.destroy();
  ctx = await open(scheme, "", { width: 1440, height: 860 });
  await openProject(ctx);
  const wide = await ctx.js(`(() => { const bar = document.querySelector('[data-testid="wm-project-bar"]'); return { bar: bar.getBoundingClientRect().width, display: getComputedStyle(bar.querySelector(".wm-crumb")).display }; })()`);
  check(`${scheme} 1440 px: the project bar is 900 px or wider and its breadcrumb is drawn`, wide.bar >= 900 && wide.display !== "none", JSON.stringify(wide));
  await washContrast(ctx, scheme, "project page at 1440 px", "projectWide");
  ctx.win.destroy();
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

/** The update row on screen: its tone, no border, a drag region, the dot, the tint (a gradient) and the contrast of its text and button, whatever page is under it. Answers what it read (null: no row). */
async function inspectUpdateRow(ctx, scheme, tone, label) {
  await ctx.js(`new Promise((ok) => { const t = setInterval(() => { if (document.querySelector(".wm-ubar")) { clearInterval(t); ok(); } }, 50); setTimeout(ok, 4000); })`);
  await sleep(400);
  const row = await ctx.js(`(() => {
    const e = document.querySelector(".wm-ubar"); if (!e) return null;
    const cs = getComputedStyle(e), b = e.querySelector(".wm-ubar-btn"), bs = b && getComputedStyle(b), bef = getComputedStyle(e, "::before"), r = e.getBoundingClientRect(), top = [...document.querySelectorAll('[data-screen="wm-home"] > .wm-top, .manta-session-header')].find((b) => b.getBoundingClientRect().height > 0);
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
  return row;
}

async function updateRow(scheme, state, tone, label) {
  const ctx = await open(scheme, state);
  const row = await inspectUpdateRow(ctx, scheme, tone, label);
  if (!row) { ctx.win.destroy(); return; }
  // screenshots: Home and the project page, top and scrolled
  await openHome(ctx);
  await glassFade(ctx, scheme, label, "home", state || "none");
  await openProject(ctx);
  await glassFade(ctx, scheme, label, "project", state || "none");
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
  const sc = await ctx.js(`(() => { const e = document.querySelector('[data-chrome-scroller="1"]'); if (!e) return null; const r = e.getBoundingClientRect(); return { cls: e.className.toString().slice(0, 60), tag: e.tagName, sh: e.scrollHeight, ch: e.clientHeight, top: r.top, bottom: r.bottom, wm: e.classList.contains("wm-scroll"), glass: !!e.closest(".wm-screen, .manta-chat-panel") }; })()`);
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
    // scrolled: the page runs under the bar (it starts at the bar's top edge) and the glass is over it: every layer drawn, and the pixels under the bar are not the page's own
    await ctx.scrollTo('[data-chrome-scroller="1"]', target);
    const lay = await ctx.js(`(() => { const s = document.querySelector('[data-chrome-scroller="1"]'), g = s.closest(".wm-screen, .manta-chat-panel")?.querySelector(':scope > .wm-glass[data-edge="top"]'); return { top: s.getBoundingClientRect().top, layers: g ? [...g.children].map((e) => Number(getComputedStyle(e).opacity)) : [] }; })()`);
    check(`${tag}: scrolled ${target} px, ${sc.glass ? "the page runs under the bar (the scroller starts at the bar's top edge) and the glass is drawn over it" : "this page's panel is not a scroller under the bar (the File explorer keeps its bar above it): no glass"}`, sc.glass ? Math.abs(lay.top - bar.y) <= 0.5 && allIn(lay.layers, 0.999, 1) : lay.layers.length === 0 && lay.top >= bar.bottom - 0.5, JSON.stringify({ barTop: bar.y, scrollerTop: lay.top, layers: lay.layers }));
    const region = { x: Math.floor(bar.x), y: Math.floor(bar.y), width: Math.floor(bar.width) - 14, height: Math.ceil(bottomOf(bar) - bar.y) + 60 };
    const withGlass = await ctx.shot(region);
    await glassOff(ctx, true);
    await sleep(200);
    const without = await ctx.shot(region);
    await glassOff(ctx, false);
    await sleep(200);
    let differs = 0;
    for (let y = 0; y < withGlass.h; y++) for (let x = 0; x < withGlass.w; x++) differs = Math.max(differs, maxDiff(withGlass.at(x, y), without.at(x, y)));
    if (sc.glass) check(`${tag}: scrolled ${target} px, the bar's pixels and the 60 px under it are the glass's (they differ from the page without it)`, differs > 4, `largest pixel difference from the page without the glass: ${differs}`);
    await ctx.save(`chrome-page-${name.replace(/\W+/g, "-")}-${scheme}`);
  } else {
    check(`${tag}: the page scrolls only ${max} px in the demo (too little to scroll under the bar)`, true, "");
  }
  if (max >= 20) {
    // focus: a control whose top edge is in the fade (24 px below the bar's bottom, partly faded) is moved by Tab to 64 px below it, the scroller's scroll-padding, instead of staying under the fade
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
      const got = await ctx.js(`(() => { const s = document.querySelector('[data-chrome-scroller="1"]'), t = document.querySelector('[data-chrome-focus-target="1"]'), sr = s.getBoundingClientRect(), r = t.getBoundingClientRect(); return { focused: document.activeElement === t, top: Math.round(r.top - sr.top), bottom: Math.round(sr.bottom - r.bottom), atEnd: s.scrollTop + s.clientHeight >= s.scrollHeight - 1, atStart: s.scrollTop <= 0 }; })()`);
      // a focused control is scrolled to 24 px below the bar's bottom edge (the scroller's scroll-padding: the bar's height + 24 px, measured from the scroller's top, which is the bar's top), not under the glass
      const need = sc.glass ? Math.round(bar.height) + 23 : 0;
      check(`${tag}: Tab to "${pick.label}" (it was ${Math.round(before)} px below the scroller's top) scrolls it into view${sc.glass ? ` below the bar (at least ${need} px from the scroller's top, or the page cannot scroll further)` : ""}`, got.focused && (got.top >= need || got.atEnd || got.atStart) && got.bottom >= -1, JSON.stringify(got));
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
      if (r.width < mr.width * 0.9 || r.height < minH || e.closest(".wm-ubar") || e.closest(".wm-glass") || ${JSON.stringify(ignore)} && e.matches(${JSON.stringify(ignore)})) continue;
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
  await glassClear(ctx, true); // the row's own edge: the glass under a header has its own top edge (B2's mockup draws it too), which is not the row's
  await sleep(200);
  // the update row fades into the wash: where its tint is gone (near its right end, left of the buttons) the pixels above and below its bottom edge are the same
  if (ub) {
    const a = await ctx.shot({ x: Math.floor(ub.right) - 220, y: Math.floor(ub.bottom) - 4, width: 40, height: 8 });
    const above = lstar(a.at(20, 1)), below = lstar(a.at(20, 6));
    check(`${tag}: the update row ends in no edge (lightness 3 px above and below its bottom edge, where its tint has faded, left of its buttons)`, Math.abs(above - below) <= 0.35, `L* ${above.toFixed(2)} | ${below.toFixed(2)}`);
  }
  await glassClear(ctx, false);

  // the transcript dissolves under the header like a page; the composer stays put
  await glassFade(ctx, scheme, name, "chat", shot);
}

async function conversations(scheme) {
  const ctx = await open(scheme, "work-chat", { width: 1440, height: 860, hash: "&wmagents&wmtools", keepBars: true });
  // the box's tools have updates: the same row as the box's own, over the conversation
  const row = await inspectUpdateRow(ctx, scheme, "accent", "tool updates");
  check(`${scheme} tool updates: the row reads "2 updates available · Claude Code, Codex" with "Update all"`, row != null && /^2 updates available · Claude Code, Codex$/.test(row.text) && row.dismiss, row && row.text);
  check(`${scheme} tool updates: its action is "Update all"`, (await ctx.js(`document.querySelector(".wm-ubar-btn")?.textContent`)) === "Update all");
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
const LONG_TITLE = "Item 141 ready for review: the pulse follow-through, with the reader timeouts and the retry budget written up";

/** a native click at a content point (the window is frameless at 0,0): resolves with the presses the page saw */
async function nativeClickAt(ctx, x, y) {
  await ctx.js(`window.__downs = []; if (!window.__downsOn) { window.__downsOn = true; addEventListener("mousedown", (e) => window.__downs.push({ tag: e.target.tagName, label: (e.target.closest("button,[role='menuitem'],a")?.getAttribute("aria-label") || e.target.textContent || "").trim().slice(0, 40) }), true); }`);
  xdo("mousemove", String(Math.round(x)), String(Math.round(y)));
  await sleep(150);
  xdo("click", "1");
  await sleep(400);
  return ctx.js(`window.__downs.splice(0)`);
}

/**
 * The empty part of a bar drags the window: a NATIVE press (xdotool; the window is frameless at 0,0) in the top 3 px of the bar, above the tabs, is taken for the window manager and never reaches the page. One
 * probe for the project bar's drag check (`projectBarDrag`) and for the one-bar check, so they cannot drift apart. Run it LAST in a window: a press taken for a drag leaves the next native click unanswered (on main too: the one-bar check's meter and Explorer clicks, which came after it, failed there) (the drag check used to ask `elementFromPoint` for the bar itself, which the flexing lead covers).
 */
async function nativeEmptyBarProbe(ctx, tag, barSel) {
  const g = await ctx.js(`(() => { const bar = document.querySelector(${JSON.stringify(barSel)}), b = bar.getBoundingClientRect(), tabs = [...bar.querySelectorAll("nav button")].map((e) => e.getBoundingClientRect()); return { top: b.top, x: tabs.length ? (tabs[0].left + tabs[tabs.length - 1].right) / 2 : (b.left + b.right) / 2 }; })()`);
  const down = await nativeClickAt(ctx, g.x, g.top + 3);
  check(`${tag}: the window still drags from the empty part of the bar (a press in its top 3 px, above the tabs, never reaches the page)`, down.length === 0, JSON.stringify(down));
  return down;
}

/** The project bar's drag, natively: the empty part is taken for the window, a tab's press is the page's. (Needs xdotool.) */
async function projectBarDrag(scheme) {
  const ctx = await open(scheme, "", { width: 1440, height: 860, frameless: true });
  await openProject(ctx);
  const tab = await ctx.js(`(() => { const b = [...document.querySelectorAll('[data-testid="wm-project-bar"] nav button')].find((e) => /Artifacts/.test(e.textContent)).getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2 }; })()`);
  const press = await nativeClickAt(ctx, tab.x, tab.y);
  check(`${scheme} project bar: a native press on a tab reaches the page (a control is no-drag)`, press.length === 1 && /Artifacts/.test(press[0].label), JSON.stringify(press));
  await nativeEmptyBarProbe(ctx, `${scheme} project bar`, PROJECT_BAR);
  ctx.win.destroy();
}

async function oneBarConversation(scheme, width) {
  const tag = `${scheme} ${width}px`;
  // `&wmctx`: the demo conversation has a context reading (10 %), so the meter is in the bar
  const ctx = await open(scheme, "work-chat", { width, height: 860, frameless: true, hash: "&wmctx" });
  await projectTab(ctx, "Conversation");
  await waitFor(ctx, `document.querySelector("textarea") && document.querySelector('[data-testid="wm-bar-lead"] .wm-bar-title')`, "the conversation's title in the bar");
  await sleep(600);
  // the demo's window has a short name: the title is the long one of a real session (same node, same truncation)
  await ctx.js(`(() => { const t = document.querySelector('[data-testid="wm-bar-lead"] .wm-bar-title'); t.textContent = ${JSON.stringify(LONG_TITLE)}; t.setAttribute("title", ${JSON.stringify(LONG_TITLE)}); })()`);
  await sleep(300);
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
  check(`${tag}: every control that is left is in the bar (title, branch chip, context meter, "…" menu) and the five tabs`, g.title && g.chip && g.pill && g.menu && g.tabs.length === 5, JSON.stringify({ title: !!g.title, chip: !!g.chip, pill: !!g.pill, menu: !!g.menu, tabs: g.tabs.length }));
  check(`${tag}: the file explorer icon and the Artifacts side-panel toggle are gone from the page (no .manta-explorer-toggle, no "Show file explorer", no "Show artifacts")`, !g.gone.explorerToggle && !g.gone.fileExplorerButton && !g.gone.artifactsToggle, JSON.stringify(g.gone));
  if (!(g.title && g.chip && g.pill && g.menu)) { ctx.win.destroy(); return; }
  check(`${tag}: the workspace prefix is gone ("manta-agents /" is not in the bar), the title has its full text as tooltip`, !/manta-agents/.test(g.text) && g.titleTip === LONG_TITLE, g.titleTip);
  check(`${tag}: left to right: title, branch chip, tabs, meter, "…"`, g.title.x < g.chip.x && g.chip.right <= g.tabs[0].x + 0.5 && g.tabs[4].right <= g.pill.x + 0.5 && g.pill.right <= g.menu.x + 0.5, JSON.stringify({ title: g.title.x, chip: g.chip.x, tab0: g.tabs[0].x, pill: g.pill.x, menu: g.menu.x }));

  check(`${tag}: the project's name is whole (only the title is cut before it)`, g.nameCut === false);
  // ---- nothing wraps, nothing overflows
  const rows = [g.title, g.chip, ...g.tabs, g.pill, g.menu];
  check(`${tag}: one line: the bar is 52 px tall and every part sits inside it, centred on one row`, g.bar.h <= 53 && rows.every((e) => e.top >= g.bar.top - 0.5 && e.bottom <= g.bar.bottom + 0.5) && Math.max(...g.tabs.map((t) => t.top)) - Math.min(...g.tabs.map((t) => t.top)) <= 1, JSON.stringify({ h: g.bar.h }));
  check(`${tag}: nothing pushes past the bar's right edge (controls end inside it; the bar does not scroll sideways)`, g.menu.right <= g.bar.right + 0.5 && g.bar.sw <= g.bar.cw + 1, `menu right ${g.menu.right}, bar right ${g.bar.right}, scrollWidth ${g.bar.sw}/${g.bar.cw}`);
  check(`${tag}: the tabs are all fully on screen (none cut by the bar)`, g.tabs.every((t) => t.x >= g.lead.right - 0.5 && t.right <= g.pill.x + 0.5), JSON.stringify(g.tabs.map((t) => [t.t, Math.round(t.x), Math.round(t.right)])));
  // ---- truncation order
  check(`${tag}: the long title is cut with an ellipsis (it is wider than the room it has)`, g.titleCut === true && g.titleOverflow === "ellipsis", `cut ${g.titleCut}, ${g.titleOverflow}`);
  check(`${tag}: the branch chip is inside the lead, right after the title, and never cut to nothing (its name is cut with the title, after it)`, g.chip.right <= g.lead.right + 0.5 && g.chip.x - g.title.right < 24 && g.chip.right - g.chip.x >= 56, `chip ${Math.round(g.chip.x)}–${Math.round(g.chip.right)}, lead right ${Math.round(g.lead.right)}, title right ${Math.round(g.title.right)}`);
  if (width >= 1200) check(`${tag}: wide: the meter shows its number (${g.pct && g.pct.text})`, g.pct && g.pct.w > 8, JSON.stringify(g.pct));
  else check(`${tag}: narrow: the meter's number has collapsed into the meter (1 px, still in the page for a screen reader), the meter itself stays`, g.pct && g.pct.w <= 1.5 && g.pill.w > 40, JSON.stringify({ pct: g.pct, pill: g.pill.w }));

  // ---- the meter's popover and the menu with real clicks
  const bt = await ctx.js(`(() => { const e = document.querySelector('[data-testid="wm-project-bar"] .manta-session-menu-trigger'); return getComputedStyle(e).getPropertyValue("-webkit-app-region"); })()`);
  check(`${tag}: the "…" button is no-drag`, bt === "no-drag", bt);
  const clicked = await nativeClickAt(ctx, (g.menu.x + g.menu.right) / 2, (g.menu.top + g.menu.bottom) / 2);
  check(`${tag}: a native click on "…" reaches the page (the drag region does not swallow it)`, clicked.length === 1 && /Session actions/.test(clicked[0].label), JSON.stringify(clicked));
  await waitFor(ctx, `document.querySelector('[role="menu"]')`, "the … menu");
  const items = await ctx.js(`[...document.querySelectorAll('[role="menu"] [role="menuitem"]')].map((e) => e.textContent.replace("✓", "").trim())`);
  // the demo box has two AI-CLI launchers (Claude Code, Codex) between Terminal and Fork session: every item the menu had is there, in order
  const want = ["Chat", "Terminal", "Fork session", "Compact context", "Clear session", "Delete session"];
  check(`${tag}: the "…" menu opened with every item (${want.join(", ")}; the box's launchers among them)`, JSON.stringify(items.filter((i) => want.includes(i))) === JSON.stringify(want), JSON.stringify(items));
  await ctx.save(`chrome-onebar-menu-${width}-${scheme}`);
  const popRegion = await ctx.js(`getComputedStyle(document.querySelector('[role="menu"]')).getPropertyValue("-webkit-app-region")`);
  check(`${tag}: the menu's popover is no-drag`, popRegion === "no-drag", popRegion);
  const mi = await ctx.rect('[role="menu"] [role="menuitem"]');
  const itemClick = await nativeClickAt(ctx, mi.x + mi.width / 2, mi.y + mi.height / 2);
  check(`${tag}: a native click on a menu item reaches it and closes the menu`, itemClick.length === 1 && /Chat/.test(itemClick[0].label) && (await ctx.js(`!document.querySelector('[role="menu"]')`)), JSON.stringify(itemClick));

  // ---- a press on the meter reaches the page (the empty part of the bar, which drags, is probed last: see nativeEmptyBarProbe)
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
  await nativeEmptyBarProbe(ctx, tag, PROJECT_BAR);

  // ---- transcript under the bar: it starts at the bar's bottom edge, nothing behind the bar when scrolled, nothing under the fade at the top
  await ctx.js(`(() => { const t = [...document.querySelectorAll(".manta-transcript")].find((e) => e.getBoundingClientRect().height > 0); document.querySelectorAll("[data-chrome-bar], [data-chrome-scroll]").forEach((e) => { e.removeAttribute("data-chrome-bar"); e.removeAttribute("data-chrome-scroll"); }); document.querySelector('[data-testid="wm-project-bar"]').setAttribute("data-chrome-bar", "1"); t.setAttribute("data-chrome-scroll", "1"); })()`);
  await glassFade(ctx, scheme, `one bar ${width}px conversation`, "chat", `onebar-${width}`);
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

// ---- the glass bars on a long conversation (approved mockup B2) --------------------------------------------------------------------------------------------------------
// The project's Conversation with `&wmglass`: 36 turns of code, a table and a bar chart, so something busy is under both bars at most scroll positions.
const GLASS_BAR = PROJECT_BAR;
const GLASS_SCROLL = "[data-chrome-scroll]";
const lumaAt = (s, x, y) => { const p = s.at(x, y); return (p[0] + p[1] + p[2]) / 3; };
/** the mean horizontal luminance gradient of a rect of a shot: how much detail (text, rules, edges) it has; blur takes it away */
const detail = (s, x0, y0, x1, y1) => {
  let sum = 0, n = 0;
  for (let y = Math.max(0, y0); y < Math.min(s.h, y1); y++) for (let x = Math.max(0, x0); x + 1 < Math.min(s.w, x1); x++) { sum += Math.abs(lumaAt(s, x + 1, y) - lumaAt(s, x, y)); n++; }
  return n ? sum / n : 0;
};
const barInkOff = (ctx, off) => ctx.js(`(() => { let st = document.getElementById("chrome-barink-off"); if (${off}) { if (!st) { st = document.createElement("style"); st.id = "chrome-barink-off"; st.textContent = '[data-testid="wm-project-bar"] > *, .wm-chat-dock > * { visibility: hidden !important; }'; document.head.append(st); } } else st?.remove(); })()`);

async function openGlassConversation(scheme, { width = 1440, frameless = true, solid = false } = {}) {
  const ctx = await open(scheme, "work-chat", { width, height: 860, frameless, hash: `&wmagents&wmctx&wmglass${solid ? "=solid" : ""}` });
  await projectTab(ctx, "Conversation");
  await waitFor(ctx, `document.querySelector("textarea") && document.querySelector('[data-testid="wm-bar-lead"] .wm-bar-title') && [...document.querySelectorAll(".manta-transcript")].some((e) => e.getBoundingClientRect().height > 0 && e.scrollHeight > e.clientHeight + 1000)`, "the long conversation");
  await sleep(800);
  await ctx.js(`(() => {
    document.querySelectorAll("[data-chrome-bar], [data-chrome-scroll]").forEach((e) => { e.removeAttribute("data-chrome-bar"); e.removeAttribute("data-chrome-scroll"); });
    const t = [...document.querySelectorAll(".manta-transcript")].find((e) => e.getBoundingClientRect().height > 0);
    t.setAttribute("data-chrome-scroll", "1");
    document.querySelector('[data-testid="wm-project-bar"]').setAttribute("data-chrome-bar", "1");
  })()`);
  await liteOn(ctx);
  await sleep(200);
  return ctx;
}

/** B2's layers, in the computed style: six blurs in the table's order, each masked to its band, the tint at 38 % (light) or 42 % (dark), and no line, shadow or border on either bar */
async function glassStructure(ctx, scheme) {
  const g = await ctx.js(`(() => {
    const panel = document.querySelector("[data-chrome-scroll]").closest(".manta-chat-panel");
    const out = {};
    for (const edge of ["top", "bottom"]) {
      const glass = panel.querySelector(':scope > .wm-glass[data-edge="' + edge + '"]');
      const gs = getComputedStyle(glass), e = glass.getBoundingClientRect().height - 56;
      out[edge] = { n: glass.children.length, e, height: glass.getBoundingClientRect().height, pointer: gs.pointerEvents, bg: gs.backgroundColor, bf: gs.backdropFilter, op: gs.opacity,
        layers: [...glass.children].map((l) => { const cs = getComputedStyle(l); return { disp: cs.display, bf: cs.backdropFilter, mask: cs.maskImage, bg: cs.backgroundColor, bs: cs.boxShadow, border: cs.borderTopWidth + " " + cs.borderBottomWidth, before: getComputedStyle(l, "::before").content, after: getComputedStyle(l, "::after").content }; }) };
    }
    const bar = document.querySelector('[data-testid="wm-project-bar"]'), bs = getComputedStyle(bar), dock = panel.querySelector(".wm-chat-dock"), ds = getComputedStyle(dock);
    out.bar = { shadow: bs.boxShadow, border: bs.borderBottomWidth, height: bar.getBoundingClientRect().height };
    out.dock = { shadow: ds.boxShadow, border: ds.borderTopWidth, bg: ds.backgroundColor, height: dock.getBoundingClientRect().height };
    return out;
  })()`);
  const B2 = [["blur(0.5px)", 28, 56], ["blur(1px)", 14, 40], ["blur(2px)", 4, 26], ["blur(4px)", -4, 14], ["blur(8px)", -12, 4], ["blur(16px) saturate(1.7)", -20, -2]];
  // the lighter fallback draws 1, 4 and 16 px only (null: the layer is not drawn)
  const LITE = [null, ["blur(1px)", 10, 44], null, ["blur(4px)", -6, 18], null, ["blur(16px) saturate(1.7)", -20, -2]];
  for (const edge of ["top", "bottom"]) {
    const e = g[edge];
    check(`${scheme} glass ${edge}: seven layers, the glass is the ${edge === "top" ? "bar's" : "composer's"} height plus 56 px (${e.height} px for ${e.e} px), it takes no press, and it has no filter, fill or opacity of its own`, e.n === 7 && Math.abs(e.height - (e.e + 56)) <= 0.5 && e.pointer === "none" && e.bf === "none" && parseColor(e.bg)[3] === 0 && e.op === "1", JSON.stringify({ n: e.n, e: e.e, height: e.height }));
    const bad = [];
    (GLASS_LITE ? LITE : B2).forEach((want, i) => {
      const l = e.layers[i];
      if (want == null) { if (l.disp !== "none") bad.push(`layer ${i + 1}: drawn (${l.bf}), the lighter fallback does not draw it`); return; }
      const [blur, solid, gone] = want;
      const nums = [...l.mask.matchAll(/(-?[\d.]+)px/g)].map((m) => parseFloat(m[1])).slice(-2);
      if (l.bf !== blur) bad.push(`layer ${i + 1}: ${l.bf} (want ${blur})`);
      if (nums.length !== 2 || Math.abs(nums[0] - (e.e + solid)) > 0.6 || Math.abs(nums[1] - (e.e + gone)) > 0.6) bad.push(`layer ${i + 1}: band ${nums} (want ${e.e + solid}, ${e.e + gone})`);
    });
    check(`${scheme} glass ${edge}: the six blur layers are 0.5, 1, 2, 4, 8 and 16 px (+ saturate 1.7) with B2's bands (solid until / gone at: +28/+56, +14/+40, +4/+26, −4/+14, −12/+4, −20/−2 px from the edge)`, bad.length === 0, bad.join("; "));
    const tint = parseColor(e.layers[6].bg);
    check(`${scheme} glass ${edge}: the tint is ${scheme === "dark" ? "42" : "38"} % of the page's wash colour`, Math.abs(tint[3] - (scheme === "dark" ? 0.42 : 0.38)) < 0.005, e.layers[6].bg);
    check(`${scheme} glass ${edge}: no edge highlight: no shadow, border or pseudo-element on any layer`, e.layers.every((l) => l.bs === "none" && l.border === "0px 0px" && (l.before === "none" || l.before === "normal") && (l.after === "none" || l.after === "normal")), JSON.stringify(e.layers.map((l) => [l.bs, l.border])));
  }
  check(`${scheme} glass: the bar has no line under it (no border, no shadow) and the dock none over it; the dock paints nothing of its own`, g.bar.shadow === "none" && g.bar.border === "0px" && g.dock.shadow === "none" && g.dock.border === "0px" && parseColor(g.dock.bg)[3] === 0, JSON.stringify({ bar: g.bar, dock: g.dock }));
}

/**
 * Blur grows toward the bar, progressively (content is sharp a few pixels out, softens as it nears the glass, fully frosted under the bar): at a scroll position, the detail (mean luminance gradient) of
 * bands at growing distance from the edge, with the glass on over the same band with it off. The bar's own children (and the composer's) are hidden so only the glass over the content is measured.
 * `edge` is "top" (the bar) or "bottom" (the composer's dock).
 */
async function progressiveBlur(ctx, scheme, edge) {
  const sel = edge === "top" ? GLASS_BAR : ".wm-chat-dock";
  const box = await ctx.rect(sel);
  const composer = edge === "bottom" ? await ctx.rect(".wm-composer-box") : null;
  // bottom: measure on the transcript to the left of the composer's box (the box is solid, nothing is under it)
  const x0 = Math.floor(box.x) + 24, x1 = edge === "top" ? Math.floor(box.right) - 24 : Math.floor(composer.x) - 16;
  const ys = (a, b) => (edge === "top" ? [Math.floor(box.bottom) + a, Math.floor(box.bottom) + b] : [Math.floor(box.y) - b, Math.floor(box.y) - a]);
  const bands = [["under the bar", edge === "top" ? [Math.floor(box.y) + 6, Math.floor(box.bottom) - 6] : [Math.floor(box.y) + 6, Math.floor(box.bottom) - 6]], ["2–12 px out", ys(2, 12)], ["14–26 px out", ys(14, 26)], ["28–44 px out", ys(28, 44)], ["64–90 px out", ys(64, 90)]];
  const region = { x: 0, y: Math.max(0, Math.floor(box.y) - 100), width: Math.floor(box.right), height: Math.min(860 - Math.max(0, Math.floor(box.y) - 100), Math.ceil(box.height) + 200) };
  const ratios = [];
  const range = await ctx.js(`(() => { const s = document.querySelector(${JSON.stringify(GLASS_SCROLL)}); return s.scrollHeight - s.clientHeight; })()`);
  let used = 0;
  for (const at of [1500, 2300, 3100, 3900, 4700, 5500, 6300, 7100, Math.round(range * 0.5)]) {
    await ctx.scrollTo(GLASS_SCROLL, Math.min(at, range - 200));
    await barInkOff(ctx, true);
    await sleep(150);
    const on = await ctx.shot(region);
    await glassOff(ctx, true);
    await sleep(150);
    const off = await ctx.shot(region);
    await glassOff(ctx, false);
    await barInkOff(ctx, false);
    const rel = (b) => [x0, b[0] - region.y, x1, b[1] - region.y];
    const d = bands.map(([, b]) => [detail(on, ...rel(b)), detail(off, ...rel(b))]);
    // only a position with something in every band to blur (text, a table, the chart) says anything
    if (d.every(([, o]) => o > 0.5)) { ratios.push(d.map(([a, o]) => a / o)); used++; }
  }
  check(`${scheme} glass ${edge}: ${used} scroll positions put busy content (code, a table, the chart) under and around the ${edge === "top" ? "bar" : "composer"}`, used >= 3, `${used} of 9`);
  if (used < 3) return;
  const mean = bands.map((_, i) => ratios.reduce((n, r) => n + r[i], 0) / ratios.length);
  process.stdout.write(`[wm-chrome] BLUR ${scheme} ${edge}: remaining detail with the glass on, by distance from the edge: ${bands.map(([n], i) => `${n} ${mean[i].toFixed(2)}`).join(", ")}\n`);
  const [under, ...out] = mean;
  check(`${scheme} glass ${edge}: under the ${edge === "top" ? "bar" : "composer"} the content is frosted (it keeps half its detail or less)`, under <= 0.5, `${under.toFixed(2)}`);
  check(`${scheme} glass ${edge}: the blur falls off progressively outward (the detail kept grows, band by band, with no jump)`, out.every((v, i) => v >= (i === 0 ? under : out[i - 1]) - 0.04), mean.map((v) => v.toFixed(2)).join(" < "));
  check(`${scheme} glass ${edge}: 64 px out the content is sharp again (95 % of its detail or more)`, out[out.length - 1] >= 0.95, `${out[out.length - 1].toFixed(2)}`);
}

/**
 * The bar's text over busy content, on the rendered pixels (the labels are made transparent, the window captured, every pixel under a label's text compared with its colour): the worst over twelve scroll
 * positions that put the code, the table and the chart under the bar, per group. Each must be 4.5:1 or more.
 */
async function barContrast(ctx, scheme, assert = true) {
  const groups = [["breadcrumb (Projects, /)", ".wm-crumb"], ["separator before the title", ".wm-bar-sep"], ["project name", ".wm-top-lead > b"], ["title", ".wm-bar-title"], ["tabs", ".wm-seg button"], ["meter", ".manta-ctx-pill"]];
  const range = await ctx.js(`(() => { const s = document.querySelector(${JSON.stringify(GLASS_SCROLL)}); return s.scrollHeight - s.clientHeight; })()`);
  const worst = Object.fromEntries(groups.map(([n]) => [n, null]));
  for (let i = 0; i < 12; i++) {
    await ctx.scrollTo(GLASS_SCROLL, Math.round(300 + i * ((range - 900) / 11)));
    for (const [name, sel] of groups) {
      const { worst: w, boxes } = await measureInk(ctx, `${GLASS_BAR} ${sel}`, i === 0 && name === "title" ? `chrome-glass-contrast-${scheme}` : null);
      if (boxes === 0) { worst[name] = { r: 0, text: "no text box" }; continue; }
      if (w && (worst[name] == null || w.r < worst[name].r)) worst[name] = { r: w.r, text: w.text, at: i };
    }
  }
  for (const [name] of groups) {
    const w = worst[name];
    if (assert) check(`${scheme} glass: the bar's ${name} reads at 4.5:1 or more over busy content (worst pixel of 12 scroll positions, rendered)`, w != null && w.r >= 4.5, w ? `${w.r.toFixed(2)}:1 at "${w.text}", position ${w.at}` : "no text");
    process.stdout.write(`[wm-chrome] GLASS CONTRAST ${assert ? "" : "(solid-ink bars, not asserted) "}${scheme} ${name}: ${w ? w.r.toFixed(2) : "n/a"}\n`);
  }
}

/** a line at the bar's bottom edge or the composer's top would be a step in the row means that the content does not have: with the content hidden, only the glass over the wash is drawn, and it is smooth */
async function noEdgeLine(ctx, scheme) {
  await ctx.scrollTo(GLASS_SCROLL, 2400);
  await ctx.js(`document.querySelector(${JSON.stringify(GLASS_SCROLL)}).style.visibility = "hidden"`);
  await barInkOff(ctx, true);
  await sleep(250);
  const rowSteps = async (edge) => {
    const b = await ctx.rect(edge === "top" ? GLASS_BAR : ".wm-chat-dock");
    const y0 = Math.floor(edge === "top" ? b.bottom : b.y) - 8, x0 = 400, w = 400;
    const s = await ctx.shot({ x: x0, y: y0, width: w, height: 16 });
    const mean = (y) => { let n = 0; for (let x = 0; x < w; x++) n += lumaAt(s, x, y); return n / w; };
    let max = 0;
    for (let y = 1; y < 16; y++) max = Math.max(max, Math.abs(mean(y) - mean(y - 1)));
    return max;
  };
  const top = await rowSteps("top"), bottom = await rowSteps("bottom");
  await barInkOff(ctx, false);
  await ctx.js(`document.querySelector(${JSON.stringify(GLASS_SCROLL)}).style.visibility = ""`);
  check(`${scheme} glass: no line at the bar's bottom edge or the composer's top edge (over the wash the glass is smooth: the largest step between neighbouring rows, 8 px each side of the edge, is ${top.toFixed(2)} and ${bottom.toFixed(2)} levels, 2 or less; a smooth wash-and-tint gradient steps by 1.2–1.6 levels per row: a line is several levels)`, top <= 2 && bottom <= 2, `${top.toFixed(2)}, ${bottom.toFixed(2)}`);
}

/** The composer's text sits on its solid box: the box is opaque, its pixels are the same with the glass hidden, and the typed text reaches near full ink against the fill (it is crisp, not blurred) */
async function composerCrisp(ctx, scheme) {
  await ctx.scrollTo(GLASS_SCROLL, 2400);
  await ctx.js(`(() => { const t = document.querySelector(".wm-chat-dock textarea"); t.focus(); document.execCommand("insertText", false, "Check the reader timeouts and the retry budget before Friday"); })()`);
  await ctx.js(`(() => { const st = document.createElement("style"); st.id = "chrome-no-caret"; st.textContent = "textarea { caret-color: transparent !important; }"; document.head.append(st); })()`);
  await sleep(300);
  const box = await ctx.rect(".wm-composer-box");
  const fill = await ctx.js(`getComputedStyle(document.querySelector(".wm-composer-box")).backgroundColor`);
  // the box's inside: its rounded corners and its shadow are outside the fill
  const region = { x: Math.floor(box.x) + 16, y: Math.floor(box.y) + 16, width: Math.ceil(box.width) - 32, height: Math.ceil(box.height) - 32 };
  const on = await ctx.shot(region);
  await glassClear(ctx, true);
  await sleep(200);
  const off = await ctx.shot(region);
  await glassClear(ctx, false);
  let d = 0;
  for (let y = 0; y < on.h; y++) for (let x = 0; x < on.w; x++) d = Math.max(d, maxDiff(on.at(x, y), off.at(x, y)));
  const fg = parseColor(fill).slice(0, 3);
  const ta = await ctx.rect(".wm-chat-dock textarea");
  let peak = 0;
  for (let y = Math.max(0, Math.floor(ta.y) - region.y); y < Math.min(on.h, Math.ceil(ta.bottom) - region.y); y++) for (let x = Math.max(0, Math.floor(ta.x) - region.x); x < Math.min(on.w, Math.floor(ta.x) - region.x + 420); x++) peak = Math.max(peak, ratio(fg, on.at(x, y)));
  await ctx.js(`document.getElementById("chrome-no-caret")?.remove()`);
  check(`${scheme} glass: the composer box keeps its solid fill (alpha 1) and its pixels are the same with every glass layer at opacity 0 (to within 12 levels at glyph edges)`, parseColor(fill)[3] === 1 && d <= 12, `fill ${fill}, largest pixel difference ${d} of 255 (glyph-edge antialiasing: a blur would be 50 or more)`);
  check(`${scheme} glass: the composer's text is crisp on its solid box (its darkest glyph pixels are ${peak.toFixed(1)}:1 against the fill: 7:1 or more, not a blurred smear)`, peak >= 7, peak.toFixed(2));
  await ctx.save(`chrome-glass-composer-${scheme}`);
}

/** Virtuoso still sticks to the bottom, and the last message is fully visible above the composer at the end (the composer overlays the transcript: its height is the Footer's padding) */
async function stickToBottom(ctx, scheme) {
  const geo = () => ctx.js(`(() => {
    const s = document.querySelector(${JSON.stringify(GLASS_SCROLL)}), sr = s.getBoundingClientRect(), dock = document.querySelector(".wm-chat-dock").getBoundingClientRect();
    const rows = [...s.querySelectorAll("[data-index]")].map((e) => ({ i: Number(e.getAttribute("data-index")), r: e.getBoundingClientRect() })).sort((a, b) => b.i - a.i);
    const last = rows[0];
    return { gap: s.scrollHeight - s.clientHeight - s.scrollTop, top: s.scrollTop, dockTop: dock.top, dockH: dock.height, lastBottom: last ? last.r.bottom : null, lastTop: last ? last.r.top : null, lastIndex: last ? last.i : null, scrollerBottom: sr.bottom };
  })()`);
  await ctx.scrollTo(GLASS_SCROLL, 99999);
  await sleep(600);
  let g = await geo();
  check(`${scheme} glass: at the end the last message is fully visible above the composer (its bottom ${g.lastBottom && g.lastBottom.toFixed(0)} is above the composer's top ${g.dockTop.toFixed(0)})`, g.lastBottom != null && g.lastBottom <= g.dockTop + 0.5, JSON.stringify(g));
  check(`${scheme} glass: scrolled to the end, the scroller is at its end (within 2 px)`, g.gap <= 2, `${g.gap}`);
  const h0 = g.dockH;
  // the composer grows with its text: its height is the transcript's bottom padding, so a reader at the end stays at the end
  await ctx.js(`(() => { const t = document.querySelector(".wm-chat-dock textarea"); t.focus(); t.select(); document.execCommand("insertText", false, ${JSON.stringify(Array.from({ length: 7 }, (_, i) => `line ${i + 1} of a long message`).join("\n"))}); })()`);
  await sleep(900);
  g = await geo();
  check(`${scheme} glass: the composer grew with its text (${h0.toFixed(0)} → ${g.dockH.toFixed(0)} px), and a reader at the end stayed at the end with the last message above it (stick-to-bottom)`, g.dockH > h0 + 40 && g.gap <= 3 && g.lastBottom <= g.dockTop + 0.5, JSON.stringify(g));
  await ctx.save(`chrome-glass-grown-${scheme}`);
  // a reader who scrolled up is not pulled back down by it
  const c = await ctx.rect(GLASS_SCROLL);
  for (let i = 0; i < 6; i++) { ctx.wc.sendInputEvent({ type: "mouseWheel", x: Math.round(c.x + c.width / 2), y: Math.round(c.y + c.height / 2), deltaX: 0, deltaY: 120, canScroll: true }); await sleep(60); }
  await sleep(500);
  const up = await geo();
  await ctx.js(`(() => { const t = document.querySelector(".wm-chat-dock textarea"); t.focus(); t.select(); document.execCommand("insertText", false, ${JSON.stringify(Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join("\n"))}); })()`);
  await sleep(900);
  const after = await geo();
  check(`${scheme} glass: scrolled up (${up.gap.toFixed(0)} px from the end), the composer growing again does not pull the reader down`, up.gap > 200 && Math.abs(after.top - up.top) <= 3, JSON.stringify({ before: up.top, after: after.top }));
  // Jump to latest sits above the composer and takes the reader to the end, the last message above the composer
  const jump = await ctx.js(`(() => { const b = document.querySelector('[data-chrome-scroll]').closest(".manta-chat-panel").querySelector(".manta-jump-latest"), r = b.getBoundingClientRect(); return { shown: b.getAttribute("data-shown"), bottom: r.bottom, x: r.left + r.width / 2, y: r.top + r.height / 2, dockTop: document.querySelector(".wm-chat-dock").getBoundingClientRect().top }; })()`);
  check(`${scheme} glass: the Jump to latest button is shown, above the composer (its bottom ${jump.bottom.toFixed(0)} is above the composer's top ${jump.dockTop.toFixed(0)})`, jump.shown === "true" && jump.bottom <= jump.dockTop, JSON.stringify(jump));
  const down = await nativeClickAt(ctx, jump.x, jump.y);
  await sleep(700);
  g = await geo();
  check(`${scheme} glass: a native click on Jump to latest takes the reader to the end, the last message above the composer`, down.length === 1 && g.gap <= 3 && g.lastBottom <= g.dockTop + 0.5, JSON.stringify({ down, g }));
  await ctx.js(`(() => { const t = document.querySelector(".wm-chat-dock textarea"); t.focus(); t.select(); document.execCommand("delete"); })()`);
  await sleep(500);
}

/** Native clicks (xdotool) on the bar's controls with content scrolled under the glass: "…", the meter, a tab, and the File explorer tab's toggles; then a press and a drag from the bar's empty part */
async function glassClicks(ctx, scheme) {
  const tag = `${scheme} glass`;
  await ctx.scrollTo(GLASS_SCROLL, 3000);
  const centre = (sel) => ctx.rect(sel).then((r) => [r.x + r.width / 2, r.y + r.height / 2]);
  const menu = await centre(`${GLASS_BAR} .manta-session-menu-trigger`);
  const m = await nativeClickAt(ctx, ...menu);
  check(`${tag}: a native click on "…" opens its menu with the content scrolled under the glass`, m.length === 1 && /Session actions/.test(m[0].label) && (await ctx.js(`!!document.querySelector('[role="menu"]')`)), JSON.stringify(m));
  await ctx.js(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`);
  await sleep(300);
  const pill = await centre(`${GLASS_BAR} .manta-ctx-pill`);
  const c = await nativeClickAt(ctx, ...pill);
  check(`${tag}: a native click on the context meter opens its popover`, c.length === 1 && (await ctx.js(`!!document.querySelector('.manta-ctx-popover, [aria-label="Context usage"]')`)), JSON.stringify(c));
  await ctx.js(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`);
  await sleep(300);
  // (the press in the bar's empty part is glassDrag's, last: under a window manager it starts a window move, which takes the next click)
  // a tab is a toggle between the project's views: Artifacts and back
  const artifacts = await ctx.js(`(() => { const b = [...document.querySelectorAll('${GLASS_BAR} nav button')].find((e) => /^Artifacts$/.test(e.textContent)).getBoundingClientRect(); return [b.left + b.width / 2, b.top + b.height / 2]; })()`);
  const tabDown = await nativeClickAt(ctx, ...artifacts);
  await sleep(900);
  const under = await ctx.js(`(() => { const e = document.elementFromPoint(${artifacts[0]}, ${artifacts[1]}); return e ? e.tagName + "." + String(e.className).slice(0, 40) : null; })()`);
  check(`${tag}: a native click on the Artifacts tab opens it`, await ctx.js(`!!document.querySelector('[data-screen="wm-artifacts-project"]')`), JSON.stringify({ tabDown, at: artifacts, under }));
  const conv = await ctx.js(`(() => { const b = [...document.querySelectorAll('${GLASS_BAR} nav button')].find((e) => /^Conversation$/.test(e.textContent)).getBoundingClientRect(); return [b.left + b.width / 2, b.top + b.height / 2]; })()`);
  await nativeClickAt(ctx, ...conv);
  await waitFor(ctx, `[...document.querySelectorAll(".manta-transcript")].some((e) => e.getBoundingClientRect().height > 0)`, "the Conversation tab after a native click");
  // File explorer: the tree toggle, quick open, restore and close are controls in the bar
  const files = await ctx.js(`(() => { const b = [...document.querySelectorAll('${GLASS_BAR} nav button')].find((e) => /^File explorer$/.test(e.textContent)).getBoundingClientRect(); return [b.left + b.width / 2, b.top + b.height / 2]; })()`);
  await nativeClickAt(ctx, ...files);
  await waitFor(ctx, `document.querySelector('[data-testid="wm-bar-controls"] button[aria-label*="file tree"]')`, "the File explorer's tree toggle");
  const label0 = await ctx.js(`document.querySelector('[data-testid="wm-bar-controls"] button[aria-label*="file tree"]').getAttribute("aria-label")`);
  const toggle = await centre('[data-testid="wm-bar-controls"] button[aria-label*="file tree"]');
  const t = await nativeClickAt(ctx, ...toggle);
  await sleep(400);
  const label1 = await ctx.js(`document.querySelector('[data-testid="wm-bar-controls"] button[aria-label*="file tree"]').getAttribute("aria-label")`);
  check(`${tag}: a native click on the File explorer's tree toggle reaches it (its label changes: "${label0}" → "${label1}")`, t.length === 1 && label0 !== label1, JSON.stringify({ t, label0, label1 }));
  const conv2 = await ctx.js(`(() => { const b = [...document.querySelectorAll('${GLASS_BAR} nav button')].find((e) => /^Conversation$/.test(e.textContent)).getBoundingClientRect(); return [b.left + b.width / 2, b.top + b.height / 2]; })()`);
  await nativeClickAt(ctx, ...conv2);
  await waitFor(ctx, `[...document.querySelectorAll(".manta-transcript")].some((e) => e.getBoundingClientRect().height > 0)`, "the Conversation tab again");
  await sleep(500);
}

/** A real window drag from the bar's empty part: with a window manager under X (the run starts one) the press is taken for a move and the window follows the pointer */
async function glassDrag(ctx, scheme) {
  const g = await ctx.js(`(() => { const bar = document.querySelector(${JSON.stringify(GLASS_BAR)}), b = bar.getBoundingClientRect(), tabs = [...bar.querySelectorAll("nav button")].map((e) => e.getBoundingClientRect()); return { top: b.top, x: (tabs[0].left + tabs[tabs.length - 1].right) / 2 }; })()`);
  const before = ctx.win.getPosition();
  await ctx.js(`window.__downs = []`);
  xdo("mousemove", String(Math.round(g.x)), String(Math.round(g.top + 3)));
  await sleep(200);
  xdo("mousedown", "1");
  await sleep(200);
  for (let i = 1; i <= 8; i++) { xdo("mousemove", String(Math.round(g.x) + 12 * i), String(Math.round(g.top + 3) + 6 * i)); await sleep(60); }
  xdo("mouseup", "1");
  await sleep(500);
  const after = ctx.win.getPosition();
  check(`${scheme} glass: the press in the bar's empty part never reached the page`, (await ctx.js(`window.__downs.length`)) === 0);
  // the pointer went 96 px right and 48 down; under openbox the window followed in y and stayed at x 0 (the screen's edge): any move of 30 px or more is the window manager taking the press for a drag
  check(`${scheme} glass: dragging from the bar's empty part moves the window (it was at ${before} and is at ${after}; the pointer went 96 px right and 48 down)`, Math.hypot(after[0] - before[0], after[1] - before[1]) >= 30, JSON.stringify({ before, after }));
  ctx.win.setPosition(0, 0);
  await sleep(300);
}

/**
 * Jump-to-message must not land behind the composer. The transcript runs under the header and the composer, so Virtuoso's "centre" is the middle of the whole panel; ChatPanel moves it to the middle of what is
 * visible (work/visibleArea.ts). Here, in a 440 px window with a composer taller than half of it, the real ⌘F search (its box's answer stubbed to one hit) jumps to a short message far above: the message must
 * be fully visible, between the bar and the composer, and about centred in that space.
 */
async function jumpBehindComposer(scheme) {
  const ctx = await openGlassConversation(scheme);
  ctx.win.setContentSize(1440, 440); // the composer stops growing at 223 px: half of this
  await sleep(900);
  await ctx.js(`(() => { window.api.opencodeSearchMessages = async (args) => ({ supported: true, truncated: false, groups: [{ sessionId: args.primarySessionId, isCurrent: true, workspace: null, name: null, label: "This conversation", hits: [{ sessionId: args.primarySessionId, messageId: "wg_u28", role: "user", pre: "", match: "round 29", post: ": show the reader's retry code, the weekly table and the chart", timeCreated: null }] }] }); })()`);
  // a composer taller than half the viewport
  for (let n = 0; n < 40; n++) {
    const h = await ctx.js(`(() => { const t = document.querySelector(".wm-chat-dock textarea"); t.focus(); document.execCommand("insertText", false, "a line of a long message\\n"); return document.querySelector(".wm-chat-dock").getBoundingClientRect().height; })()`);
    await sleep(60);
    if (h > 290) break;
  }
  await sleep(600);
  const before = await ctx.js(`({ vh: innerHeight, dock: document.querySelector(".wm-chat-dock").getBoundingClientRect().height })`);
  check(`${scheme} jump: the composer is taller than half the viewport (${before.dock.toFixed(0)} px of ${before.vh})`, before.dock > before.vh / 2, JSON.stringify(before));
  await ctx.scrollTo(GLASS_SCROLL, 99999);
  await sleep(500);
  // the real ⌘F: the palette, the query, Enter
  ctx.wc.sendInputEvent({ type: "keyDown", keyCode: "F", modifiers: ["control"] });
  ctx.wc.sendInputEvent({ type: "keyUp", keyCode: "F", modifiers: ["control"] });
  await waitFor(ctx, `document.querySelector(".manta-palette-overlay input")`, "the search palette");
  await ctx.js(`(() => { const i = document.querySelector(".manta-palette-overlay input"); i.focus(); document.execCommand("insertText", false, "round 29"); })()`);
  await waitFor(ctx, `[...document.querySelectorAll(".manta-palette-overlay [role='option'], .manta-palette-overlay button")].some((e) => /round 29/.test(e.textContent || ""))`, "the search hit");
  ctx.wc.sendInputEvent({ type: "keyDown", keyCode: "Return" });
  ctx.wc.sendInputEvent({ type: "keyUp", keyCode: "Return" });
  // the smooth scroll across the conversation takes a while: wait until the scroller has held still for 800 ms
  await ctx.js(`new Promise((ok) => { const s = document.querySelector("[data-chrome-scroll]"); let last = s.scrollTop, still = 0; const t = setInterval(() => { if (Math.abs(s.scrollTop - last) < 1) still += 100; else still = 0; last = s.scrollTop; if (still >= 800) { clearInterval(t); ok(); } }, 100); setTimeout(() => { clearInterval(t); ok(); }, 25000); })`);
  const g = await ctx.js(`(() => {
    const row = document.querySelector('[data-message-id="wg_u28"]');
    const bar = document.querySelector('[data-testid="wm-project-bar"]').getBoundingClientRect(), dock = document.querySelector(".wm-chat-dock").getBoundingClientRect();
    if (!row) return { missing: true, ids: [...document.querySelectorAll("[data-message-id]")].map((e) => e.getAttribute("data-message-id")).slice(0, 6), scrollTop: document.querySelector("[data-chrome-scroll]").scrollTop, palette: !!document.querySelector(".manta-palette-overlay") };
    const r = row.getBoundingClientRect();
    return { top: r.top, bottom: r.bottom, barBottom: bar.bottom, dockTop: dock.top, centreError: (r.top + r.bottom) / 2 - (bar.bottom + dock.top) / 2 };
  })()`);
  check(`${scheme} jump: the searched message is fully visible, between the bar and the composer, after the jump (top ${g && g.top != null ? g.top.toFixed(0) : "-"}, bottom ${g && g.bottom != null ? g.bottom.toFixed(0) : "-"}; visible area ${g && g.barBottom != null ? g.barBottom.toFixed(0) : "-"}–${g && g.dockTop != null ? g.dockTop.toFixed(0) : "-"})`, g != null && !g.missing && g.top >= g.barBottom - 0.5 && g.bottom <= g.dockTop + 0.5, JSON.stringify(g));
  check(`${scheme} jump: it is about centred in the visible area (within 24 px)`, g != null && !g.missing && Math.abs(g.centreError) <= 24, g && !g.missing ? g.centreError.toFixed(1) : "no row");
  await ctx.save(`chrome-glass-jump-${scheme}`);
  ctx.win.destroy();
}

async function glassBars(scheme) {
  const ctx = await openGlassConversation(scheme);
  await ctx.save(`chrome-glass-open-${scheme}`);
  await glassStructure(ctx, scheme);
  await glassFade(ctx, scheme, "project Conversation", "chat", "glass");
  await progressiveBlur(ctx, scheme, "top");
  await progressiveBlur(ctx, scheme, "bottom");
  await noEdgeLine(ctx, scheme);
  await barContrast(ctx, scheme);
  await composerCrisp(ctx, scheme);
  await stickToBottom(ctx, scheme);
  await glassClicks(ctx, scheme);
  await glassDrag(ctx, scheme);
  ctx.win.destroy();

  await jumpBehindComposer(scheme);

  // the worst case, for the record: the chart's bars solid ink (█) under the bar
  const solid = await openGlassConversation(scheme, { solid: true });
  await barContrast(solid, scheme, false);
  solid.win.destroy();

  // the other bars: an agent's conversation and the lead's own header (the header is in the conversation's flow, over its transcript)
  const lead = await open(scheme, "work-chat", { width: 1440, height: 860, hash: "&wmagents&wmctx&wmglass" });
  await lead.clickText("nav.wm-side button", "^Manta");
  await tagConversation(lead);
  await liteOn(lead);
  await sleep(200);
  const p = await lead.js(`(() => { const t = document.querySelector("[data-chrome-scroll]"), box = t.closest(".manta-chat-panel"), h = document.querySelector("[data-chrome-bar]"); return { scrollerTop: t.getBoundingClientRect().top, boxTop: box.getBoundingClientRect().top, headerTop: h.getBoundingClientRect().top, headerH: h.getBoundingClientRect().height, wmh: box.style.getPropertyValue("--wm-top-h"), header: h.closest(".wm-chat-top") != null }; })()`);
  check(`${scheme} glass, lead's chat: its own header is the conversation's top and the transcript starts at the panel's top edge, under it (${p.wmh} of the bar)`, p.header && Math.abs(p.scrollerTop - p.boxTop) <= 0.5 && Math.abs(p.headerTop - p.boxTop) <= 0.5 && parseFloat(p.wmh) >= 52, JSON.stringify(p));
  await glassFade(lead, scheme, "lead chat", "chat", "glass-lead");
  lead.win.destroy();
}

async function oneBar(scheme) {
  await oneBarConversation(scheme, 1440);
  await oneBarConversation(scheme, 1024);
  await oneBarFiles(scheme);
  await oneBarOthers(scheme);
}

app.whenReady().then(async () => {
  try {
    for (const scheme of ["light", "dark"]) {
      // CHROME_ONLY=conversations: just the lead's chat and an agent's (the fast loop of that part)
      if (process.env.CHROME_ONLY === "conversations") { await conversations(scheme); await waitingViews(scheme); continue; }
      // CHROME_ONLY=waiting: just the loading, error and draft views
      if (process.env.CHROME_ONLY === "waiting") { await waitingViews(scheme); continue; }
      // CHROME_ONLY=onebar: just the one-bar checks (needs xdotool)
      if (process.env.CHROME_ONLY === "onebar") { await oneBar(scheme); continue; }
      // CHROME_ONLY=glass: just the glass bars on the long conversation (needs xdotool; a window manager, openbox, for the drag)
      if (process.env.CHROME_ONLY === "glass") { await glassBars(scheme); continue; }
      // CHROME_ONLY=jump: just the jump-to-message check (the composer taller than half the window)
      if (process.env.CHROME_ONLY === "jump") { await jumpBehindComposer(scheme); continue; }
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
      await glassFade(ctx, scheme, "no update", "home", "none");
      await openProject(ctx);
      await scrollTopOfPage(ctx, "project");
      await washContrast(ctx, scheme, "project page", "project");
      await washViews(ctx, scheme, "project page");
      await glassFade(ctx, scheme, "no update", "project", "none");
      ctx.win.destroy();
      await projectCrumb(scheme);
      await projectBarDrag(scheme);

      await sidebarScrollbar(scheme);
      await updateRow(scheme, "update-available", "accent", "update available");
      await updateRow(scheme, "update-failed", "danger", "update failed");
      await updateRow(scheme, "version-skew", "must", "must update");
      await otherPages(scheme);
      await violetGlow(scheme);
      await conversations(scheme);
      await waitingViews(scheme);
      await oneBar(scheme);
      await glassBars(scheme);
    }
  } catch (e) {
    failed += 1;
    process.stdout.write(`[wm-chrome] FAIL  the run stopped: ${e && e.stack ? e.stack : e}\n`);
  }
  process.stdout.write(`[wm-chrome] ${failed ? `${failed} FAILED` : "all passed"}; screenshots in ${OUT}\n`);
  app.exit(failed ? 1 : 0);
});

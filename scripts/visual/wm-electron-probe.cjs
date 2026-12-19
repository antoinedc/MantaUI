// scripts/visual/wm-electron-probe.cjs — the work-modes P0 platform check, run in the Electron the desktop actually ships (UI build plan §4: "verify, don't assume").
//
//   xvfb-run -a <electron binary> --no-sandbox scripts/visual/wm-electron-probe.cjs      (after `npm run build`; on a Freestyle VM)
//   The VM's `npm ci` does not download the Electron binary; the base snapshot carries 31.7.7 at /root/repo/node_modules/electron/dist/electron.
//
// Prints which of the features the plan's guides lean on exist in THIS Chromium, then drives the built primitives page (?demo&gallery=wm-primitives&ui=wm) with
// real input events: the switch sets data-ui, color-scheme follows the theme, the side panel opens with focus on its heading and closes on Esc, on ×, and — where
// Chromium has no `closedby` — on an outside click through the fallback. Exits 1 on any failed check.

const { app, BrowserWindow } = require("electron");
const path = require("node:path");

app.commandLine.appendSwitch("no-sandbox");
app.disableHardwareAcceleration();

const out = (m) => process.stdout.write(`[wm-electron] ${m}\n`);
let failed = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failed += 1;
  out(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 1300, height: 900, webPreferences: { sandbox: false, contextIsolation: true } });
  const wc = win.webContents;
  const js = (code) => wc.executeJavaScript(code);
  await win.loadFile(path.join(__dirname, "../../out/renderer/index.html"), { search: "demo&desktop&gallery=wm-primitives&ui=wm" });
  await js(`new Promise((ok) => { const t = setInterval(() => { if (document.documentElement.getAttribute("data-ui") === "wm") { clearInterval(t); ok(); } }, 50); })`);

  const features = await js(`(() => ({
    chromium: navigator.userAgent.match(/Chrome\\/([\\d.]+)/)[1],
    electron: ${JSON.stringify(process.versions.electron)},
    "dialog closedby": "closedBy" in HTMLDialogElement.prototype,
    "popover": "popover" in HTMLElement.prototype,
    "invoker commands (commandfor)": "commandForElement" in HTMLButtonElement.prototype,
    "@starting-style": typeof CSSStartingStyleRule !== "undefined",
    "transition-behavior": CSS.supports("transition-behavior", "allow-discrete"),
    "overlay": CSS.supports("overlay", "auto"),
    "light-dark()": CSS.supports("color", "light-dark(#000, #fff)"),
    "color-scheme": CSS.supports("color-scheme", "light dark"),
    "mask (unprefixed)": CSS.supports("mask", "url(a.png) center / contain no-repeat"),
    "document.startViewTransition": typeof document.startViewTransition === "function",
    "Intl.DurationFormat": typeof Intl.DurationFormat === "function",
    "anchor positioning": CSS.supports("anchor-name", "--a"),
    "scrollbar-color": CSS.supports("scrollbar-color", "red blue"),
  }))()`);
  out(`Electron ${features.electron}, Chromium ${features.chromium}`);
  for (const [k, v] of Object.entries(features)) if (k !== "chromium" && k !== "electron") out(`  ${v ? "has    " : "LACKS  "} ${k}`);

  // the guides' premises for Chromium 126: what the plan says is there must be there
  for (const need of ["popover", "@starting-style", "transition-behavior", "overlay", "light-dark()", "color-scheme", "mask (unprefixed)", "document.startViewTransition"]) check(`Chromium ${features.chromium} has ${need}`, features[need] === true);

  // the switch and color-scheme, in the real shell's browser
  const root = await js(`(() => { const cs = getComputedStyle(document.documentElement); return { ui: document.documentElement.getAttribute("data-ui"), scheme: cs.colorScheme, theme: document.documentElement.getAttribute("data-theme"), canvas: cs.getPropertyValue("--canvas").trim() }; })()`);
  check("switch on: data-ui=wm", root.ui === "wm");
  check("color-scheme follows the resolved theme", root.scheme === root.theme, `${root.scheme} / ${root.theme}`);
  check("--canvas is the approved value for that theme", root.canvas === (root.theme === "dark" ? "#0D1118" : "#F3F6FA"), root.canvas);
  for (const pref of ["light", "dark"]) {
    await js(`window.__wmGallery.applyTheme(${JSON.stringify(pref)})`);
    const r = await js(`(() => { const cs = getComputedStyle(document.documentElement); return { scheme: cs.colorScheme, canvas: cs.getPropertyValue("--canvas").trim() }; })()`);
    check(`preference ${pref}: color-scheme ${pref}, canvas ${pref === "dark" ? "#0D1118" : "#F3F6FA"}`, r.scheme === pref && r.canvas === (pref === "dark" ? "#0D1118" : "#F3F6FA"), `${r.scheme} ${r.canvas}`);
  }

  // the side panel, with real input
  const state = () => js(`(() => { const d = document.querySelector("dialog.wm-sheet"); return { open: d.open, headingFocused: document.activeElement === d.querySelector("h1"), invokerFocused: document.activeElement === document.querySelector('[data-testid="wm-open-sheet"]') }; })()`);
  const open = async () => {
    await js(`(() => { const b = document.querySelector('[data-testid="wm-open-sheet"]'); b.focus(); b.click(); })()`);
    await sleep(500);
  };
  const click = async (x, y) => {
    wc.sendInputEvent({ type: "mouseMove", x, y });
    wc.sendInputEvent({ type: "mouseDown", x, y, button: "left", clickCount: 1 });
    wc.sendInputEvent({ type: "mouseUp", x, y, button: "left", clickCount: 1 });
    await sleep(500);
  };
  await open();
  let s = await state();
  check("panel opens modal with focus on its heading", s.open && s.headingFocused);
  wc.sendInputEvent({ type: "keyDown", keyCode: "Escape" });
  wc.sendInputEvent({ type: "keyUp", keyCode: "Escape" });
  await sleep(500);
  s = await state();
  check("Esc closes the panel and focus returns to the button that opened it", !s.open && s.invokerFocused);
  await open();
  await click(900, 40);
  check("a click inside the panel leaves it open", (await state()).open);
  await click(200, 450);
  check(`a click outside closes it (${features["dialog closedby"] ? "native closedby" : "the fallback: this Chromium has no closedby"})`, !(await state()).open);
  await open();
  await js(`document.querySelector('dialog.wm-sheet [aria-label="Close"]').click()`);
  await sleep(300);
  check("× closes it", !(await state()).open);

  app.exit(failed ? 1 : 0);
});

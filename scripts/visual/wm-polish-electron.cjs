// scripts/visual/wm-polish-electron.cjs — Home's project cards in the Electron the desktop ships (31, Chromium 126), where the polish round found the 24-hour strip drawn 0 px wide and
// "24 h" stuck to "N running": Chromium 126's button style is `align-items: flex-start`, so a flex-column card (`.wm-pc` is a <button>) doesn't stretch its children. Playwright's newer
// Chromium stretches them, so `wm-polish.mjs` cannot see it.
//
//   xvfb-run -a <electron binary> --no-sandbox scripts/visual/wm-polish-electron.cjs      (after `npm run build`; on a Freestyle VM, as wm-electron-probe.cjs; the base snapshot has the binary)
//
// Checks every card of the live-shaped demo (`?demo&desktop&wmstate=live`): the strip is as wide as the card's content, its bars have a width, and the axis keeps its two ends apart.
// Writes /work/out/electron-home-<scheme>.png when /work/out exists. Exits 1 on a failed check.

const { app, BrowserWindow, nativeTheme } = require("electron");
const path = require("node:path");
const fs = require("node:fs");

app.commandLine.appendSwitch("no-sandbox");
app.disableHardwareAcceleration();
// a closed window must not quit the app between the two schemes
app.on("window-all-closed", () => {});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failed += 1;
  process.stdout.write(`[wm-polish-electron] ${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

app.whenReady().then(async () => {
  for (const scheme of ["light", "dark"]) {
    nativeTheme.themeSource = scheme;
    const win = new BrowserWindow({ show: false, width: 1300, height: 1800, webPreferences: { sandbox: false, contextIsolation: true } });
    const wc = win.webContents;
    await win.loadFile(path.join(__dirname, "../../out/renderer/index.html"), { search: "demo&desktop&wmstate=live" });
    await wc.executeJavaScript(`new Promise((ok) => { const t = setInterval(() => { if (document.querySelector('[data-testid="wm-project-card"]')) { clearInterval(t); ok(); } }, 50); })`);
    await sleep(500);
    const r = await wc.executeJavaScript(`(() => ({
      chromium: navigator.userAgent.match(/Chrome\\/([\\d.]+)/)[1],
      cards: [...document.querySelectorAll('[data-testid="wm-project-card"]')].map((card) => {
        const cr = card.getBoundingClientRect();
        const pad = parseFloat(getComputedStyle(card).paddingLeft) + parseFloat(getComputedStyle(card).paddingRight);
        const strip = card.querySelector(".wm-strip").getBoundingClientRect();
        const bars = [...card.querySelectorAll(".wm-strip i")].map((i) => i.getBoundingClientRect().width);
        const axis = [...card.querySelector(".wm-axis").children].map((c) => c.getBoundingClientRect());
        return { slug: card.dataset.slug, inner: cr.width - pad - 2, strip: strip.width, minBar: Math.min(...bars), axisGap: axis.length > 1 ? axis[1].left - axis[0].right : null };
      }),
    }))()`);
    process.stdout.write(`[wm-polish-electron] ${scheme}: Chromium ${r.chromium}, ${r.cards.length} cards\n`);
    check(`${scheme}: every card's strip is as wide as the card's content`, r.cards.every((c) => c.strip >= c.inner - 1), r.cards.filter((c) => c.strip < c.inner - 1).map((c) => `${c.slug}: ${c.strip}px of ${c.inner}px`).join(", "));
    check(`${scheme}: every bar has a width`, r.cards.every((c) => c.minBar >= 2), `${Math.min(...r.cards.map((c) => c.minBar))}px`);
    check(`${scheme}: "24 h" and the running count are at the two ends of the axis`, r.cards.every((c) => c.axisGap == null || c.axisGap > 40), r.cards.filter((c) => c.axisGap != null && c.axisGap <= 40).map((c) => `${c.slug}: ${c.axisGap}px`).join(", "));
    if (fs.existsSync("/work/out")) fs.writeFileSync(`/work/out/electron-home-${scheme}.png`, (await wc.capturePage()).toPNG());
    win.destroy();
  }
  app.exit(failed ? 1 : 0);
});

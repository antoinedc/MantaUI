// Item #303 probe: what the project bar's empty part really does (native press) and what colour/contrast the breadcrumb has, at two widths, with two injected faults.
// Run from the repo root as job.sh does. Read-only: it changes nothing in the app; faults are injected styles.
const { app, BrowserWindow, nativeTheme } = require("electron");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
app.commandLine.appendSwitch("no-sandbox");
app.disableHardwareAcceleration();
app.on("window-all-closed", () => {});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const FAULTS = {
  none: "",
  "bar loses drag": ":root .wm-top-project { -webkit-app-region: no-drag !important; }",
  "lead opts out": ":root .wm-top-lead { -webkit-app-region: no-drag !important; }",
};
app.whenReady().then(async () => {
  try {
    for (const scheme of ["light", "dark"]) for (const width of [1120, 1440]) {
      nativeTheme.themeSource = scheme;
      const win = new BrowserWindow({ show: true, width, height: 700, useContentSize: true, frame: false, x: 0, y: 0, webPreferences: { sandbox: false, contextIsolation: true } });
      const js = (c) => win.webContents.executeJavaScript(c);
      await win.webContents.session.clearStorageData({ storages: ["localstorage"] });
      await win.loadFile(path.resolve("out/renderer/index.html"), { search: "demo&desktop" });
      await sleep(2500);
      await js(`[...document.querySelectorAll("nav.wm-side button")].find((b) => /^Envie/.test(b.textContent)).click()`);
      await sleep(1500);
      await js(`window.__d = []; addEventListener("mousedown", (e) => __d.push(e.target.className || e.target.tagName), true)`);
      const press = async (x, y) => {
        await js(`__d.length = 0; 1`);
        execFileSync("xdotool", ["mousemove", String(Math.round(x)), String(Math.round(y))]); await sleep(150);
        execFileSync("xdotool", ["click", "1"]); await sleep(400);
        return js(`__d.slice()`);
      };
      for (const [fault, css] of Object.entries(FAULTS)) {
        await js(`(() => { document.getElementById("fault")?.remove(); const s = document.createElement("style"); s.id = "fault"; s.textContent = ${JSON.stringify(css)}; document.head.append(s); })()`);
        await sleep(500);
        const g = await js(`(() => {
          const reg = (e) => getComputedStyle(e).getPropertyValue("-webkit-app-region");
          const bar = document.querySelector('[data-testid="wm-project-bar"]'), seg = bar.querySelector(".wm-seg"), b = bar.querySelector(".wm-top-lead > b"), r = bar.getBoundingClientRect(), s = seg.getBoundingClientRect(), n = b.getBoundingClientRect();
          const x = (n.right + s.left) / 2, y = r.top + r.height / 2, hit = document.elementFromPoint(x, y);
          let e = hit; while (e && reg(e) === "none") e = e.parentElement;
          const c = bar.querySelector(".wm-crumb"), probe = document.createElement("i"); bar.append(probe);
          const col = (v) => { probe.style.color = v; return getComputedStyle(probe).color; };
          const out = { barWidth: r.width, x, y, hit: hit.className, hitRegion: reg(hit), effective: e && reg(e), barRegion: reg(bar), tab: [s.left + 20, y], name: [n.left + n.width / 2, y], crumbDisplay: getComputedStyle(c).display, crumbColor: getComputedStyle(c).color, crumbBox: c.getBoundingClientRect().width, tx3: col("var(--tx3)"), accent: col("var(--accent)") };
          probe.remove(); return out;
        })()`);
        const empty = await press(g.x, g.y), name = await press(...g.name), tab = await press(...g.tab);
        console.log("[probe]", scheme, width, fault, JSON.stringify({ ...g, pressEmpty: empty, pressName: name, pressTab: tab }));
      }
      require("node:fs").mkdirSync("out-303", { recursive: true });
      require("node:fs").writeFileSync(`out-303/bar-${scheme}-${width}.png`, (await win.webContents.capturePage({ x: 0, y: 0, width, height: 120 })).toPNG());
      win.destroy();
    }
  } catch (e) { console.log("[probe] STOPPED", e.stack); }
  app.exit(0);
});

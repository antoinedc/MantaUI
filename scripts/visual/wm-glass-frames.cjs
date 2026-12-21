// scripts/visual/wm-glass-frames.cjs — the frame cost of scrolling a long conversation, in the Electron the desktop ships (31, Chromium 126).
//
//   xvfb-run -a -s "-screen 0 1600x1000x24" <electron binary> --no-sandbox scripts/visual/wm-glass-frames.cjs      (after `npm run build`; on a Freestyle VM, as wm-chrome-electron.cjs)
//   FRAMES_IDLE=natural|hidden|none (or `active`, the control with both stacks drawn) measures the cost of a glass stack with nothing under it (see below). FRAMES_LITE=1 turns on the lighter three-blur fallback. FRAMES_NOGLASS=1 hides every glass layer (this build's layout without the blur). FRAMES_GPU=1 runs the compositor on the GPU path in software (ANGLE + SwiftShader) instead of the plain software compositor; FRAMES_OUT=<file> also writes the numbers as JSON.
//
// It opens the project's Conversation on the demo's long transcript (`&wmglass`: 36 turns of code, a table and a bar chart; the same fixture on a checkout without the glass), and scrolls it with the
// pointer-less equivalent of a long fling: a requestAnimationFrame loop moves the scroller by a fixed 1400 px/s, up and down between 1500 px from either end, for 8 s per run, and records the time between
// frames (the frame period the page saw). Run it before the glass (origin/main plus the fixture) and after, and compare. Reported per scheme: frames, mean, median, p95, p99 and max frame period, and the
// share of frames over 20 ms and over 33 ms. The VM has no GPU: these are CPU numbers, for the comparison of the two builds, not what a Mac with a GPU would show.
// Exits 1 only if the run could not measure.

const { app, BrowserWindow, nativeTheme } = require("electron");
const fs = require("node:fs");
const path = require("node:path");

app.commandLine.appendSwitch("no-sandbox");
if (process.env.FRAMES_GPU) {
  for (const sw of ["use-angle=swiftshader", "enable-unsafe-swiftshader", "ignore-gpu-blocklist", "enable-gpu-rasterization"]) app.commandLine.appendSwitch(...sw.split("="));
} else app.disableHardwareAcceleration();
app.on("window-all-closed", () => {});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pct = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];

async function run(scheme) {
  nativeTheme.themeSource = scheme;
  const win = new BrowserWindow({ show: true, width: 1440, height: 860, useContentSize: true, webPreferences: { sandbox: false, contextIsolation: true } });
  const wc = win.webContents;
  const js = (code) => wc.executeJavaScript(code);
  await wc.session.clearStorageData({ storages: ["localstorage"] });
  await win.loadFile(path.join(__dirname, "../../out/renderer/index.html"), { search: "demo&desktop&state=work-chat&wmagents&wmctx&wmglass" });
  const waitFor = (cond, what, ms = 15000) => js(`new Promise((ok) => { const end = Date.now() + ${ms}; const t = setInterval(() => { if (${cond}) { clearInterval(t); ok(true); } else if (Date.now() > end) { clearInterval(t); ok(false); } }, 50); })`).then((ok) => { if (!ok) throw new Error(`timed out waiting for ${what}`); });
  await waitFor(`document.querySelector('[data-testid="wm-project-card"]')`, "the project cards");
  await sleep(600);
  await js(`document.querySelector('.wm-ubar [aria-label="Dismiss update"]')?.click()`);
  await js(`[...document.querySelectorAll("nav.wm-side button")].find((e) => /^Envie/.test(e.textContent)).click()`);
  await waitFor(`document.querySelector('[data-testid="wm-project-bar"]')`, "the project page");
  await js(`[...document.querySelectorAll('[data-testid="wm-project-bar"] nav button')].find((e) => /^Conversation$/.test(e.textContent)).click()`);
  await waitFor(`[...document.querySelectorAll(".manta-transcript")].some((e) => e.getBoundingClientRect().height > 0 && e.scrollHeight > e.clientHeight + 1000)`, "the long conversation");
  await sleep(1000);
  const hasGlass = await js(`!!document.querySelector(".wm-glass")`);
  // FRAMES_NOGLASS=1: this build with every glass layer hidden, to tell the cost of the blur from the cost of the new layout
  // FRAMES_LITE=1: the lighter fallback (`wm-glass-lite` on the window root: three blurs and the tint)
  if (process.env.FRAMES_LITE) await js(`document.querySelector(".wm-window").classList.add("wm-glass-lite")`);
  if (process.env.FRAMES_NOGLASS) await js(`(() => { const st = document.createElement("style"); st.textContent = ".wm-glass { display: none !important; }"; document.head.append(st); })()`);
  const runs = [];
  // FRAMES_IDLE=natural|hidden|none: the cost of a glass stack with nothing under it. At the end of the conversation the composer's stack is at opacity 0 (`natural`); `hidden` sets
  // `visibility: hidden` on it, `none` removes both stacks. A block under the composer's glass changes colour on every frame (what streaming text does there), so every frame has something to repaint.
  const idle = process.env.FRAMES_IDLE;
  if (idle) {
    // `active` is the control: scrolled to the middle, where both stacks are drawn, so the same churn must show the cost the other three do not
    await js(`(() => { const s = [...document.querySelectorAll(".manta-transcript")].find((e) => e.getBoundingClientRect().height > 0); s.scrollTop = ${idle === "active" ? "Math.round(s.scrollHeight / 2)" : "s.scrollHeight"}; })()`);
    await sleep(800);
    await js(`(() => {
      const body = [...document.querySelectorAll(".wm-chat-body")].find((e) => e.getBoundingClientRect().height > 0);
      const c = document.createElement("div");
      c.id = "churn"; c.style.cssText = "position:absolute;left:24px;bottom:16px;width:80px;height:40px;z-index:0;background:#888";
      body.append(c);
      const st = document.createElement("style");
      st.textContent = ${JSON.stringify(idle === "hidden" ? '.wm-glass[data-edge="bottom"] { visibility: hidden !important; }' : idle === "none" ? ".wm-glass { display: none !important; }" : "")};
      document.head.append(st);
    })()`);
    await sleep(500);
  }
  for (let i = 0; i < 3; i++) {
    const frames = await js(`new Promise((done) => {
      const churn = document.getElementById("churn");
      let flip = 0;
      const s = [...document.querySelectorAll(".manta-transcript")].find((e) => e.getBoundingClientRect().height > 0);
      const lo = 1500, hi = s.scrollHeight - s.clientHeight - 1500, speed = 1.4; // px per ms
      const dts = []; let last = performance.now(), pos = lo, dir = 1; const end = last + 8000;
      if (!churn) s.scrollTop = lo;
      const tick = (now) => {
        dts.push(now - last);
        const dt = now - last; last = now;
        if (churn) { flip = 1 - flip; churn.style.background = flip ? "#888" : "#777"; } else {
          pos += dir * speed * dt;
          if (pos > hi) { pos = hi; dir = -1; } else if (pos < lo) { pos = lo; dir = 1; }
          s.scrollTop = pos;
        }
        if (now < end) requestAnimationFrame(tick); else done(dts.slice(5));
      };
      requestAnimationFrame(tick);
    })`);
    const sorted = [...frames].sort((a, b) => a - b);
    runs.push({ frames: frames.length, mean: frames.reduce((a, b) => a + b, 0) / frames.length, p50: pct(sorted, 50), p95: pct(sorted, 95), p99: pct(sorted, 99), max: sorted[sorted.length - 1], over20: frames.filter((d) => d > 20).length / frames.length, over33: frames.filter((d) => d > 33.4).length / frames.length });
    await sleep(500);
  }
  win.destroy();
  return { scheme, glass: hasGlass, runs };
}

app.whenReady().then(async () => {
  let code = 0;
  const all = [];
  try {
    for (const scheme of ["light", "dark"]) {
      const r = await run(scheme);
      all.push(r);
      for (const [i, x] of r.runs.entries()) {
        process.stdout.write(`[wm-glass-frames] ${scheme} glass=${r.glass}${process.env.FRAMES_LITE ? " lite" : ""}${process.env.FRAMES_NOGLASS ? " hidden" : ""}${process.env.FRAMES_IDLE ? ` idle-${process.env.FRAMES_IDLE}` : ""} run ${i + 1}: ${x.frames} frames, mean ${x.mean.toFixed(1)} ms, p50 ${x.p50.toFixed(1)}, p95 ${x.p95.toFixed(1)}, p99 ${x.p99.toFixed(1)}, max ${x.max.toFixed(1)}; over 20 ms ${(x.over20 * 100).toFixed(1)} %, over 33 ms ${(x.over33 * 100).toFixed(1)} %\n`);
      }
      const med = (k) => [...r.runs].map((x) => x[k]).sort((a, b) => a - b)[1];
      process.stdout.write(`[wm-glass-frames] ${scheme} glass=${r.glass}${process.env.FRAMES_LITE ? " lite" : ""}${process.env.FRAMES_NOGLASS ? " hidden" : ""}${process.env.FRAMES_IDLE ? ` idle-${process.env.FRAMES_IDLE}` : ""} MEDIAN of 3 runs: mean ${med("mean").toFixed(1)} ms, p50 ${med("p50").toFixed(1)}, p95 ${med("p95").toFixed(1)}, p99 ${med("p99").toFixed(1)}; over 20 ms ${(med("over20") * 100).toFixed(1)} %, over 33 ms ${(med("over33") * 100).toFixed(1)} %\n`);
    }
  } catch (e) {
    code = 1;
    process.stdout.write(`[wm-glass-frames] FAIL the run could not measure: ${e && e.stack ? e.stack : e}\n`);
  }
  if (process.env.FRAMES_OUT) fs.writeFileSync(process.env.FRAMES_OUT, JSON.stringify(all, null, 2));
  app.exit(code);
});

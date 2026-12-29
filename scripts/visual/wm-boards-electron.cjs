// scripts/visual/wm-boards-electron.cjs — mockup boards (the page side) in the Electron the desktop ships (31, Chromium 126): the checks only a real browser can make (visual mockups step 2).
//
//   xvfb-run -a -s "-screen 0 1600x1000x24" <electron binary> --no-sandbox scripts/visual/wm-boards-electron.cjs
//   CHECK_OUT=<dir>   where the screenshots go (default .visual-out)
//
// The page is served by the REAL box code (`createPageView` / `createPageStore`) into a `sandbox="allow-scripts"` frame of a small parent page that sends the app's messages (`mantaTools`, `mantaPins`).
// Input is the browser's own (DevTools `Input.dispatch*`: trusted events). Exits 1 on a failed check.

const { app, BrowserWindow } = require("electron");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

app.commandLine.appendSwitch("no-sandbox");
app.disableHardwareAcceleration();
process.env.ELECTRON_DISABLE_SECURITY_WARNINGS = "true"; // the parent page here has no CSP; the warning is Electron's own, not the page's
app.on("window-all-closed", () => {});

const ROOT = path.join(__dirname, "../..");
const OUT = process.env.CHECK_OUT || path.join(ROOT, ".visual-out");
fs.mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failed += 1;
  process.stdout.write(`[wm-boards] ${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

function bundle(entry) {
  const outfile = path.join(os.tmpdir(), `wm-boards-${process.pid}.cjs`);
  require("esbuild").buildSync({ entryPoints: [entry], bundle: true, platform: "node", format: "cjs", outfile, logLevel: "error" });
  return require(outfile);
}

const NAMES = ["Sidebar", "Top bar", "Split view", "Cards", "Table", "Timeline", "Board", "Calendar", "Inbox", "Focus", "Compact", "Wide"];
const board = (i) => `<section data-manta-board="${NAMES[i]}" class="board"><h2 ${i === 0 ? 'data-feedback="title"' : ""}>${NAMES[i]}</h2><p class="txt">Invoices due this week, with the amount and who pays.</p><button class="go" onclick="window.__clicks.button++">Send reminder</button> <input value="name" size="8"><div class="rows"><i></i><i></i><i></i><i></i></div></section>`;
const pageHtml = (n, canvas = true) => `<!doctype html><html><head><meta charset="utf-8"><title>Boards ${n}</title><style>
  body { font: 15px/1.45 system-ui, sans-serif; margin: 0; padding: 20px 24px; background: #fff; color: #1b2433 }
  h1 { font-size: 22px; margin: 0 0 12px } .row { display: flex; flex-wrap: wrap; gap: 24px }
  .board { width: 340px; height: 460px; box-sizing: border-box; border: 1px solid #c9d1de; border-radius: 14px; padding: 18px; background: #f7f9fc }
  .rows i { display: block; height: 40px; margin-top: 12px; border-radius: 8px; background: #dfe6f2 } .tail { height: 1400px }
</style><script>
  const attach = Element.prototype.attachShadow;
  window.__shadows = [];
  Element.prototype.attachShadow = function (init) { const r = attach.call(this, { ...init, mode: "open" }); window.__shadows.push([this, r]); return r; };
  window.__clicks = { button: 0, board: 0 };
  document.addEventListener("click", (e) => { if (e.target.closest && e.target.closest("[data-manta-board]")) window.__clicks.board++; });
</script></head><body>
<h1 id="head">Which layout for the invoices screen?</h1>
${canvas ? "<div data-manta-canvas>" : "<div>"}<div class="row">${Array.from({ length: n }, (_, i) => board(i)).join("")}</div></div>
<p id="after">Notes below the boards.</p><div class="tail"></div></body></html>`;
const plainHtml = `<!doctype html><html><head><title>plain</title></head><body><h1>No boards</h1><p>Just a page.</p><div style="height:1600px"></div></body></html>`;

const PARENT = `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;height:100%;overflow:hidden}iframe{display:block;border:0;width:100%;height:100%}</style></head><body>
<script>
  window.__got = [];
  addEventListener("message", (e) => { if (frame() && e.source === frame().contentWindow) window.__got.push(e.data); });
  const frame = () => document.querySelector("iframe");
  window.open_ = (id) => new Promise((ok) => { window.__got = []; if (frame()) frame().remove(); const f = document.createElement("iframe"); f.setAttribute("sandbox", "allow-scripts"); f.onload = ok; f.src = "/artifact-pages/" + id; document.body.appendChild(f); });
  window.post = (m) => frame().contentWindow.postMessage(m, "*");
</script></body></html>`;

const ID = (n) => String(n).padStart(2, "0").repeat(32);
const watchdog = setTimeout(() => { process.stdout.write("[wm-boards] FAIL  watchdog: the run took more than 600 s\n"); app.exit(1); }, 600_000);

app.whenReady().then(async () => {
  const { createPageStore, createPageView } = bundle(path.join(ROOT, "src/server/work/pageStore.mjs"));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wm-boards-"));
  const store = createPageStore({ dir: path.join(dir, "pages") });
  const view = createPageView({ store, isAuthorized: () => true });
  const server = http.createServer(async (req, res) => {
    const p = new URL(req.url, "http://x").pathname;
    if (p === "/") return res.writeHead(200, { "content-type": "text/html" }).end(PARENT);
    if (p.startsWith("/artifact-pages/")) return view(req, res, p);
    res.writeHead(404).end();
  });
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  const BASE = `http://127.0.0.1:${server.address().port}`;
  for (const n of [2, 4, 12]) await store.write(ID(n), pageHtml(n));
  await store.write(ID(1), plainHtml);
  await store.write(ID(3), pageHtml(3, false));

  const win = new BrowserWindow({ show: true, useContentSize: true, width: 1440, height: 900, webPreferences: { sandbox: true } });
  const wc = win.webContents;
  const consoled = [];
  wc.on("console-message", (_e, level, message) => consoled.push(`${level}: ${message}`));
  wc.on("render-process-gone", (_e, d) => { check("the renderer is alive", false, JSON.stringify(d)); app.exit(1); });
  // the canvas under a parent that centres its content: the canvas has no width of its own once its row is out of the flow
  const centring = {
    "body as a centred flex column": ["body{display:flex;flex-direction:column;align-items:center}", "", ""],
    "main as a centred flex column": ["main{display:flex;flex-direction:column;align-items:center}", "<main>", "</main>"],
    "body as a grid with place-items: center": ["body{display:grid;place-items:center}", "", ""],
    "a flex row with justify-content: center": [".mid{display:flex;justify-content:center}", '<div class="mid">', "</div>"],
  };
  const CENTRED = (i) => ID(20 + i);
  for (const [i, [css, before, after]] of Object.values(centring).entries()) {
    await store.write(CENTRED(i), pageHtml(4).replace("</style>", `${css}</style>`).replace("<div data-manta-canvas>", `${before}<div data-manta-canvas>`).replace('<p id="after">', `${after}<p id="after">`));
  }
  // layouts where more than the canvas is sized by the row: a wrapper, or the grid's column
  const flexBody = "body{display:flex;flex-direction:column;align-items:center}";
  const canvasPage = (css, fn) => fn(pageHtml(4).replace("</style>", `${css}</style>`).replace('<div class="tail"></div>', ""));
  const shrunk = {
    "a main that holds only the canvas, in a centred flex body": canvasPage(flexBody, (h) => h.replace('<h1 id="head">Which layout for the invoices screen?</h1>', '<header><h1 id="head">Which layout for the invoices screen?</h1></header>').replace("<div data-manta-canvas>", "<main><div data-manta-canvas>").replace('<p id="after">', '</main><p id="after">')),
    "a main with the heading and the canvas, in a centred flex body": canvasPage(flexBody, (h) => h.replace('<h1 id="head">', '<main><h1 id="head">').replace('<p id="after">', '</main><p id="after">')),
    "the canvas in a body grid with place-content: center": canvasPage("body{display:grid;place-content:center;min-height:100vh;box-sizing:border-box}", (h) => h.replace('<h1 id="head">Which layout for the invoices screen?</h1>', "").replace('<p id="after">Notes below the boards.</p>', "")),
  };
  const SHRUNK = (i) => ID(40 + i);
  for (const [i, html] of Object.values(shrunk).entries()) await store.write(SHRUNK(i), html);
  // a focusable button and list outside the boards
  await store.write(ID(30), pageHtml(4).replace('<p id="after">', '<button id="out" onclick="window.__clicks.out=(window.__clicks.out||0)+1">Outside</button> <ul id="list" role="listbox" tabindex="0"><li role="option">one</li><li role="option">two</li></ul><p id="after">'));
  // nothing long under the boards: the page's scrollbar comes and goes with the canvas's height
  await store.write(ID(31), pageHtml(4).replace('<div class="tail"></div>', '<div id="pad"></div>'));
  await win.loadURL(`${BASE}/`);
  wc.debugger.attach("1.3");
  const cdp = (m, p) => wc.debugger.sendCommand(m, p);
  const js = (code) => wc.executeJavaScript(code);
  const frameOf = () => wc.mainFrame.frames.find((f) => { try { return f.url.includes("/artifact-pages/"); } catch { return false; } });
  const inF = async (code) => {
    for (let tries = 0; ; tries++) {
      try { return await frameOf().executeJavaScript(code, true); } catch (e) { if (tries >= 20 || !/disposed/.test(String(e))) throw e; await sleep(200); }
    }
  };
  process.stdout.write(`[wm-boards] Electron ${process.versions.electron}, Chromium ${process.versions.chrome}\n`);

  let size = [1440, 900];
  const resize = async (w, h, { touch = false } = {}) => {
    size = [w, h];
    await cdp("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile: false });
    await cdp("Emulation.setTouchEmulationEnabled", { enabled: touch, maxTouchPoints: touch ? 5 : 1 });
    await sleep(300);
  };
  const tools = (over = {}) => js(`post(${JSON.stringify({ mantaTools: { v: 1, tool: "use", can: "none", latest: 1, dark: false, foot: 0, ack: 0, changes: [], views: [], ...over } })})`);
  const open = async (n, over) => { await js(`open_(${JSON.stringify(ID(n))})`); await sleep(400); await tools(over); await sleep(400); };
  const canvasSaid = () => js(`__got.filter((m) => m.canvas).at(-1)?.canvas`);
  const shot = async (name) => { await sleep(250); fs.writeFileSync(path.join(OUT, `wm-boards-${name}.png`), Buffer.from((await cdp("Page.captureScreenshot", { format: "png" })).data, "base64")); };

  const rect = (sel) => inF(`(() => { const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height, r: r.right, b: r.bottom }; })()`);
  const boardSel = (i) => `.board:nth-of-type(${i + 1})`;
  const transform = () => inF(`document.querySelector("[data-manta-canvas] > *").style.transform`);
  const zoom = async () => Number(/scale\(([\d.e-]+)\)/.exec(await transform())?.[1]);
  const clicks = () => inF(`({ ...window.__clicks })`);
  const scrollY_ = () => inF(`window.scrollY`);
  const names = () => inF(`window.__shadows.filter(([h]) => h.isConnected && h.hasAttribute("data-manta-canvas-ui")).flatMap(([, r]) => [...r.querySelectorAll("button,span")]).map((e) => { const r = e.getBoundingClientRect(); return { tag: e.localName, text: e.textContent, hidden: e.hidden, x: r.left, y: r.top, w: r.width, h: r.height }; })`);

  const mouse = (type, x, y, extra = {}) => cdp("Input.dispatchMouseEvent", { type, x, y, button: type === "mouseMoved" ? "none" : "left", clickCount: type === "mouseMoved" || type === "mouseWheel" ? 0 : 1, ...extra });
  const move = (x, y) => mouse("mouseMoved", x, y);
  const click = async (x, y) => { await move(x, y); await mouse("mousePressed", x, y); await mouse("mouseReleased", x, y); await sleep(250); };
  const drag = async (x, y, dx, dy) => {
    await move(x, y);
    await mouse("mousePressed", x, y);
    for (let i = 1; i <= 8; i++) await mouse("mouseMoved", x + (dx * i) / 8, y + (dy * i) / 8, { button: "left", buttons: 1 });
    await mouse("mouseReleased", x + dx, y + dy);
    await sleep(250);
  };
  const wheel = async (x, y, deltaY, modifiers = 0, deltaX = 0) => { await mouse("mouseWheel", x, y, { deltaX, deltaY, modifiers, button: "none" }); await sleep(200); };
  const KEYS = { " ": ["Space", 32], Escape: ["Escape", 27], Tab: ["Tab", 9], ArrowLeft: ["ArrowLeft", 37], ArrowUp: ["ArrowUp", 38], ArrowRight: ["ArrowRight", 39], ArrowDown: ["ArrowDown", 40], "+": ["Equal", 187], "-": ["Minus", 189], "!": ["Digit1", 49] };
  const keyEvent = (type, key, modifiers = 0) => cdp("Input.dispatchKeyEvent", { type, key, code: KEYS[key][0], windowsVirtualKeyCode: KEYS[key][1], modifiers, ...(type === "keyDown" && key.length === 1 ? { text: key } : {}) });
  const key = async (k, modifiers = 0) => { await keyEvent("keyDown", k, modifiers); await keyEvent("keyUp", k, modifiers); await sleep(200); };
  const touch = (type, points) => cdp("Input.dispatchTouchEvent", { type, touchPoints: points.map(([x, y], id) => ({ x, y, id })) });
  const swipe = async (from, to) => {
    await touch("touchStart", from);
    for (let i = 1; i <= 10; i++) { await touch("touchMove", from.map(([x, y], k) => [x + ((to[k][0] - x) * i) / 10, y + ((to[k][1] - y) * i) / 10])); await sleep(16); }
    await touch("touchEnd", []);
    await sleep(600);
  };

  const fitted = async (n) => {
    const c = await rect("[data-manta-canvas]");
    const boxes = [];
    for (let i = 0; i < n; i++) boxes.push(await rect(boardSel(i)));
    const list = await names();
    const inside = boxes.every((b) => b.x >= c.x - 0.5 && b.r <= c.r + 0.5 && b.y >= c.y - 0.5 && b.b <= c.b + 0.5);
    const seen = c.r <= size[0] + 0.5 && c.b <= size[1] + 0.5;
    const labelled = list.filter((e) => e.tag === "button" && !e.hidden);
    const clear = labelled.slice(0, n).every((e, i) => e.y + e.h <= boxes[i].y + 0.5 && e.h >= 24 && e.w >= 24);
    check(`${size.join("x")}, ${n} boards: all fitted inside the canvas and the window, a 24 px name above each`, inside && seen && labelled.length === n + 1 && clear, `zoom ${list.at(-1)?.text}, canvas ${Math.round(c.w)}x${Math.round(c.h)} at y ${Math.round(c.y)}, names ${labelled.length}, inside ${inside} seen ${seen} clear ${clear}`);
  };

  for (const [w, h] of [[1440, 900], [1024, 768]]) {
    await resize(w, h);
    for (const n of [2, 4, 12]) {
      await open(n);
      await fitted(n);
      await shot(`${w}x${h}-${n}`);
    }
    const said = await canvasSaid();
    check(`${w}x${h}: the frame says it has a canvas`, said && said.v === 1 && said.boards === 12 && said.zoom && !said.narrow && !said.full, JSON.stringify(said));

    await open(4);
    const before = await transform();
    // a click in a board is the board's; a drag is not a click
    let b = await rect(`${boardSel(0)} .go`);
    await click(b.x + b.w / 2, b.y + b.h / 2);
    let c = await clicks();
    check(`${w}x${h}: a click on a board's button reaches it`, c.button === 1 && (await transform()) === before, JSON.stringify(c));
    let p = await rect(`${boardSel(1)} .txt`);
    await drag(p.x + 10, p.y + p.h / 2, 90, 40);
    const c2 = await clicks();
    let p2 = await rect(`${boardSel(1)} .txt`);
    check(`${w}x${h}: a drag on a board moves the view by the pointer's distance and clicks nothing`, c2.board === c.board && Math.abs(p2.x - p.x - 90) < 1 && Math.abs(p2.y - p.y - 40) < 1, `${p2.x - p.x}, ${p2.y - p.y}, ${JSON.stringify(c2)}`);
    // Space + drag from a button: moves, presses nothing
    b = await rect(`${boardSel(1)} .go`);
    await move(b.x + b.w / 2, b.y + b.h / 2);
    await keyEvent("keyDown", " ");
    await drag(b.x + b.w / 2, b.y + b.h / 2, -60, 0);
    await keyEvent("keyUp", " ");
    const b2 = await rect(`${boardSel(1)} .go`);
    check(`${w}x${h}: Space + drag moves the view from a control too, and does not press it`, Math.abs(b2.x - b.x + 60) < 1 && (await clicks()).button === 1 && (await scrollY_()) === 0, `${b2.x - b.x}`);
    // keys
    await move(size[0] - 40, 200);
    p = await rect(boardSel(0));
    await key("ArrowRight");
    p2 = await rect(boardSel(0));
    check(`${w}x${h}: an arrow moves the view`, Math.abs(p2.x - p.x + 60) < 1 && (await scrollY_()) === 0, `${p2.x - p.x}`);
    let s = await zoom();
    await key("+");
    const bigger = await zoom();
    await key("-");
    check(`${w}x${h}: + and - zoom`, bigger > s && Math.abs((await zoom()) - s) < 1e-6, `${s} ${bigger} ${await zoom()}`);
    await key("!", 8);
    check(`${w}x${h}: Shift + 1 fits again`, (await transform()) === before, await transform());
    // the name of a board, then the zoom figure
    let list = await names();
    await click(list[2].x + 5, list[2].y + 12);
    const one = await rect(boardSel(2));
    const cr = await rect("[data-manta-canvas]");
    check(`${w}x${h}: a board's name zooms to it`, (await zoom()) > s && Math.abs(one.x + one.w / 2 - (cr.x + cr.w / 2)) < 1 && one.y >= cr.y && one.b <= cr.b, `zoom ${await zoom()}`);
    list = await names();
    await click(list.at(-1).x + list.at(-1).w / 2, list.at(-1).y + 12);
    check(`${w}x${h}: the zoom figure fits again`, (await transform()) === before, await transform());
    // Ctrl + wheel keeps the point under the pointer
    let worst = 0;
    p = await rect(boardSel(1));
    const at = [Math.round(p.x + p.w * 0.3), Math.round(p.y + p.h * 0.6)];
    for (const delta of [-100, -100, -53, 100, 37, -100, 100, 100]) {
      const was = await rect(boardSel(1));
      const u = [(at[0] - was.x) / was.w, (at[1] - was.y) / was.h];
      await wheel(at[0], at[1], delta, 2);
      const is = await rect(boardSel(1));
      worst = Math.max(worst, Math.abs(is.x + u[0] * is.w - at[0]), Math.abs(is.y + u[1] * is.h - at[1]));
    }
    check(`${w}x${h}: Ctrl + wheel keeps the point under the pointer`, worst < 1 && (await zoom()) !== s && (await scrollY_()) === 0, `worst ${worst.toFixed(3)} px`);
    // a plain wheel is the page's
    const t = await transform();
    await wheel(at[0], at[1], 240);
    await sleep(400);
    check(`${w}x${h}: a plain wheel scrolls the page and leaves the boards alone`, (await scrollY_()) > 100 && (await transform()) === t, `scrollY ${await scrollY_()}`);
  }

  // ---- pins ----
  await resize(1440, 900);
  await open(4);
  const mark = (over = {}) => ({ key: "note:1", n: 1, state: "ask", fresh: true, label: "Note 1", anchor: { id: "title", path: "", ox: 0.5, oy: 0.5, quote: null }, ...over });
  const pins = (over = {}) => js(`post(${JSON.stringify({ mantaPins: { mode: false, show: true, marks: [mark()], ...over } })})`);
  const marker = () => inF(`(() => { const e = window.__shadows.find(([h]) => h.hasAttribute("data-manta-pins"))?.[1]; const b = e && e.querySelector("button"); if (!b) return null; const r = b.getBoundingClientRect(); return { x: r.left, y: r.top, top: (() => { const h = document.elementFromPoint(r.left + 12, r.top + 12); return !!h && h.hasAttribute("data-manta-pins"); })() }; })()`);
  await pins();
  await sleep(300);
  const onElement = async (label) => {
    await sleep(200);
    const el = await rect('[data-feedback="title"]');
    const m = await marker();
    check(`pins: the marker is on its element ${label}`, !!m && Math.abs(m.x - Math.max(4, el.x - 30)) < 1 && Math.abs(m.y - (el.y - 6)) < 1, `${JSON.stringify(m)} element ${el.x.toFixed(1)},${el.y.toFixed(1)}`);
  };
  const zoomTo = async (target) => {
    const el = await rect('[data-feedback="title"]');
    let left = Math.log(target / (await zoom())) / -0.004;
    while (Math.abs(left) > 0.01) {
      const step = Math.max(-100, Math.min(100, left));
      const e = await rect('[data-feedback="title"]');
      await wheel(Math.round(Math.max(60, e.x + 5)), Math.round(Math.max(el.y, e.y) + 4), step, 2);
      left -= step;
    }
  };
  for (const target of [0.3, 1, 2]) {
    await zoomTo(target);
    await onElement(`at ${Math.round((await zoom()) * 100)}%`);
    await shot(`pins-${target * 100}`);
  }
  // moved out of the canvas: not drawn
  await click(1380, 300); // (keys go to the frame that was last pressed, while the pointer is over the canvas)
  for (let i = 0; i < 30; i++) await key("ArrowLeft");
  await sleep(300);
  check("pins: a marker whose element the canvas clips is not drawn", (await marker()) === null, JSON.stringify(await marker()));
  await pins({ reveal: { key: "note:1", seq: 1 } });
  await sleep(600);
  await onElement("after being asked for (the view is moved to it)");
  // adding a note: a drag moves the boards and places no pin; a click places one
  await inF("window.scrollTo(0, 0)");
  await pins({ mode: true });
  await key("!", 8);
  await sleep(300);
  let p = await rect(`${boardSel(1)} .txt`);
  const pinsBefore = await js(`__got.filter((m) => m.pin).length`);
  await drag(p.x + 10, p.y + 5, 50, 0);
  const dragged = await js(`__got.filter((m) => m.pin).length`);
  p = await rect(`${boardSel(1)} .txt`);
  await click(p.x + 10, p.y + 5);
  const clicked = await js(`__got.filter((m) => m.pin).length`);
  check("adding a note: a drag places no pin, a click places one", dragged === pinsBefore && clicked === pinsBefore + 1, `${pinsBefore} ${dragged} ${clicked}`);
  // a name is still pressable then
  let list = await names();
  const was = await zoom();
  await click(list[1].x + 5, list[1].y + 12);
  check("adding a note: a board's name still zooms and places no pin", (await zoom()) > was && (await js(`__got.filter((m) => m.pin).length`)) === clicked, `${await zoom()}`);
  await pins();

  // ---- full size, in light and dark ----
  for (const dark of [false, true]) {
    await open(4, { dark });
    await pins();
    await sleep(300);
    const snapshot = () => inF(`document.body.outerHTML`);
    const markup = await snapshot();
    const t = await transform();
    await tools({ dark, do: { seq: 1, kind: "full" } });
    await sleep(500);
    const c = await rect("[data-manta-canvas]");
    const said = await canvasSaid();
    check("full size: the canvas fills the window and the frame says so", c.x === 0 && c.y === 0 && c.w === size[0] && c.h === size[1] && said.full, `${JSON.stringify(c)} ${JSON.stringify(said)}`);
    check("full size: the rest of the page is inert", await inF(`["#head", "#after", ".tail"].every((s) => document.querySelector(s).matches("[inert]"))`));
    const m = await marker();
    check("full size: a pin is visible above the canvas", !!m && m.top, JSON.stringify(m));
    await shot(`full-${dark ? "dark" : "light"}`);
    const b = await rect(boardSel(0));
    await move(700, 450);
    await wheel(700, 450, 120, 0, 40);
    const b2 = await rect(boardSel(0));
    check("full size: a plain wheel moves the view, not the page", Math.abs(b2.y - b.y + 120) < 1 && Math.abs(b2.x - b.x + 40) < 1 && (await scrollY_()) === 0, `${b2.x - b.x}, ${b2.y - b.y}`);
    await onElement("in full size");
    await key("Escape");
    check("full size: Esc does not leave it", (await rect("[data-manta-canvas]")).h === size[1] && (await canvasSaid()).full);
    const reached = [];
    for (let i = 0; i < 24; i++) {
      await key("Tab");
      reached.push(await inF(`(() => { const a = document.activeElement; return !a || a === document.body ? "" : a.closest("[inert]") ? "INERT" : a.closest("[data-manta-canvas]") ? "canvas" : a.localName + (a.getAttribute("data-manta-canvas-ui") !== null ? " names" : a.getAttribute("data-manta-pins") !== null ? " pins" : " OTHER"); })()`));
    }
    check("full size: Tab stays in the canvas, its names and the pins", reached.every((r) => !/INERT|OTHER/.test(r)) && reached.includes("canvas"), [...new Set(reached)].join(", "));
    await tools({ dark, do: { seq: 2, kind: "unfull" } });
    await sleep(500);
    const after = await snapshot();
    check("full size and back: the markup is exactly what it was", after === markup && (await transform()) === t && !(await canvasSaid()).full, after === markup ? "" : "markup differs");
    await shot(`page-${dark ? "dark" : "light"}`);
  }

  // ---- a board added by the page's script; one foot covered ----
  await open(2);
  await inF(`(() => { const s = document.createElement("section"); s.className = "board"; s.setAttribute("data-manta-board", "Added later"); s.textContent = "new"; document.querySelector(".row").appendChild(s); })()`);
  await sleep(500);
  await fitted(3);
  check("a board added later is counted", (await canvasSaid()).boards === 3);
  await tools({ foot: 300 });
  await sleep(400);
  const covered = await rect("[data-manta-canvas]");
  check("with 300 px of the foot covered the boards are fitted above it", covered.b <= size[1] - 300 + 0.5, `bottom ${covered.b}`);

  // ---- touch, wide ----
  await resize(1024, 768, { touch: true });
  await open(4);
  let t = await transform();
  p = await rect(`${boardSel(0)} .txt`);
  await swipe([[p.x + 40, p.y + 20]], [[p.x + 45, p.y - 180]]);
  check("wide touch: an up swipe scrolls the page", (await scrollY_()) > 100 && (await transform()) === t, `scrollY ${await scrollY_()}`);
  await inF("window.scrollTo(0, 0)");
  await sleep(300);
  p = await rect(`${boardSel(0)} .txt`);
  await swipe([[p.x + 40, p.y + 20]], [[p.x + 190, p.y + 25]]);
  const p2 = await rect(`${boardSel(0)} .txt`);
  check("wide touch: a sideways swipe moves the boards", p2.x - p.x > 100 && (await scrollY_()) === 0, `${p2.x - p.x}`);
  const s = await zoom();
  const c = await rect("[data-manta-canvas]");
  await swipe([[c.x + 400, c.y + 200], [c.x + 500, c.y + 200]], [[c.x + 300, c.y + 200], [c.x + 600, c.y + 200]]);
  check("wide touch: a pinch zooms", (await zoom()) > s * 1.5 && (await scrollY_()) === 0, `${s} -> ${await zoom()}`);

  // ---- phone ----
  await resize(390, 844, { touch: true });
  await open(4);
  const phone = await inF(`({ t: document.querySelector(".row").getAttribute("style"), c: document.querySelector("[data-manta-canvas]").getAttribute("style"), tops: [...document.querySelectorAll(".board")].map((b) => b.getBoundingClientRect().top + scrollY) })`);
  list = await names();
  const said = await canvasSaid();
  check("390x844: no transform and no canvas styles; the boards stack in order; plain names", phone.t === null && phone.c === null && phone.tops.every((v, i) => !i || v > phone.tops[i - 1] + 400) && list.filter((e) => e.tag === "span").length === 4 && !list.some((e) => e.tag === "button" && !e.hidden) && said.narrow && said.zoom, JSON.stringify({ phone, said }));
  await shot("390x844");
  await swipe([[200, 600]], [[200, 250]]);
  check("390x844: a swipe scrolls the page", (await scrollY_()) > 200, `scrollY ${await scrollY_()}`);
  // wide again: handled again
  await resize(1440, 900);
  await inF("window.scrollTo(0, 0)");
  await sleep(500);
  await fitted(4);

  // ---- a parent that centres its content ----
  await resize(1440, 900);
  for (const [i, label] of Object.keys(centring).entries()) {
    await js(`open_(${JSON.stringify(CENTRED(i))})`);
    await sleep(400);
    await tools();
    await sleep(400);
    const got = await inF(`(() => { const c = document.querySelector("[data-manta-canvas]"), p = c.parentElement, s = getComputedStyle(p); return { w: c.getBoundingClientRect().width, avail: p.clientWidth - parseFloat(s.paddingLeft) - parseFloat(s.paddingRight) }; })()`);
    check(`${label}: the canvas keeps the available width`, Math.abs(got.w - got.avail) < 1, JSON.stringify(got));
    if (Math.abs(got.w - got.avail) < 1) await fitted(4);
    await shot(`centred-${i}`);
  }

  // the same when a wrapper or the grid's column has shrunk with the canvas, also after the window is resized
  for (const [i, label] of Object.keys(shrunk).entries()) {
    const fresh = async () => { await resize(1440, 900); await js(`open_(${JSON.stringify(SHRUNK(i))})`); await sleep(400); await tools(); await sleep(400); };
    const widths = () => inF(`(() => { const d = document.documentElement; return { w: document.querySelector("[data-manta-canvas]").getBoundingClientRect().width, avail: document.body.getBoundingClientRect().width - 48, side: d.scrollWidth - d.clientWidth }; })()`);
    const wide = async (when) => {
      const got = await widths();
      const ok = Math.abs(got.w - got.avail) < 1 && got.side <= 0;
      check(`${label}, ${when}: the canvas has the available width and nothing scrolls sideways`, ok, JSON.stringify(got));
      if (ok) await fitted(4);
    };
    await fresh();
    await wide("at load");
    await shot(`shrunk-${i}`);
    const markup = await inF("document.body.outerHTML");
    await tools({ do: { seq: 1, kind: "full" } });
    await sleep(400);
    await tools({ do: { seq: 2, kind: "unfull" } });
    await sleep(400);
    check(`${label}: full size and back leaves the markup as it was`, (await inF("document.body.outerHTML")) === markup);
    for (const [w, h] of [[900, 800], [1440, 900]]) { await resize(w, h); await sleep(400); await wide(`resized to ${w}`); }
    await fresh(); // (unread since the script wrote, so that an empty style attribute left behind shows)
    await resize(390, 844);
    await sleep(500);
    const phone = await inF(`(() => { const d = document.documentElement; return { tops: [...document.querySelectorAll(".board")].map((b) => b.getBoundingClientRect().top), widths: [...document.querySelectorAll(".board")].map((b) => b.getBoundingClientRect().width), side: d.scrollWidth - d.clientWidth, styled: [d, ...d.querySelectorAll("[style]:not([data-manta-canvas-ui]):not([data-manta-board])")].filter((e) => e.getAttribute("style") !== null).map((e) => e.localName + " " + e.getAttribute("style")) }; })()`);
    check(`${label}, 390 px: the boards stack, no sideways scroll, no style attribute left`, phone.tops.every((v, k) => !k || v > phone.tops[k - 1] + 400) && phone.widths.every((v) => v > 300) && phone.side <= 0 && !phone.styled.length, JSON.stringify(phone));
    await resize(1440, 900);
    await sleep(500);
    await wide("back from 390");
  }

  // ---- full size with the foot covered: a board's name keeps the board above it ----
  await open(4);
  await tools({ foot: 188 });
  await tools({ foot: 188, do: { seq: 1, kind: "full" } });
  await sleep(500);
  for (const i of [0, 3]) {
    const list = await names();
    await click(list[i].x + 5, list[i].y + 12);
    const b = await rect(boardSel(i));
    check(`full size, 188 px covered: ${NAMES[i]}'s name zooms to it above the covered part`, b.b <= size[1] - 188 && b.y >= 0, `board ${Math.round(b.y)}..${Math.round(b.b)}, covered from ${size[1] - 188}`);
    await key("!", 8);
  }

  // ---- a focused control outside the boards keeps its keys ----
  await js(`open_(${JSON.stringify(ID(30))})`);
  await sleep(400);
  await tools();
  await sleep(400);
  await inF("window.scrollTo(0, 0)");
  const where = await rect(`${boardSel(1)} .txt`);
  await click(where.x + 5, where.y + 5);
  await inF(`document.querySelector("#out").focus({ preventScroll: true })`);
  await move(where.x + 5, where.y + 5);
  await key(" ");
  check("a focused button outside the boards: Space presses it, pointer over the boards", (await clicks()).out === 1, JSON.stringify(await clicks()));
  await inF(`document.querySelector("#list").focus({ preventScroll: true })`);
  const still = await transform();
  for (const k of ["ArrowRight", "ArrowDown", "+"]) await key(k);
  check("a focused list outside the boards: arrows and + leave the boards alone", (await transform()) === still, `${still} -> ${await transform()}`);

  // ---- no endless refitting when the page's scrollbar comes and goes ----
  for (let h = 624; h <= 636; h += 2) {
    await resize(1300, h);
    await js(`open_(${JSON.stringify(ID(31))})`);
    await sleep(300);
    await tools();
    await sleep(400);
    // end the page just past the window: the scrollbar is there, and narrowing the canvas by it can take it away again
    await inF(`(() => { const d = document.documentElement; document.querySelector("#pad").style.height = Math.max(0, innerHeight + 2 - document.body.getBoundingClientRect().height) + "px"; })()`);
    await sleep(500);
    const seen = await inF(`new Promise((ok) => { const c = document.querySelector("[data-manta-canvas]"); const heights = []; const o = new MutationObserver(() => heights.push(c.style.height)); o.observe(c, { attributes: true, attributeFilter: ["style"] }); setTimeout(() => { o.disconnect(); ok({ writes: heights.length, heights: [...new Set(heights)] }); }, 800); })`);
    check(`1300x${h}: the canvas settles`, seen.writes === 0, JSON.stringify(seen));
  }

  // ---- the page's own style attributes come back exactly ----
  await resize(1440, 900);
  await open(4);
  const styles = () => inF(`[document.documentElement, document.body, document.querySelector("[data-manta-canvas]"), document.querySelector(".row")].map((e) => e.getAttribute("style"))`);
  const html = await styles();
  await tools({ do: { seq: 1, kind: "full" } });
  await sleep(400);
  await tools({ do: { seq: 2, kind: "unfull" } });
  await sleep(400);
  const back = await styles();
  check("full size and back: <html>'s and <body>'s style attributes are as before", back[0] === html[0] && back[1] === html[1], JSON.stringify({ html, back }));
  await open(4); // (again, unread: reading a style attribute before the script takes it away would hide an empty one left behind)
  await resize(390, 844);
  await sleep(400);
  const narrowed = await styles();
  check("narrowed: <html>, <body>, the canvas and the row have no style attribute", narrowed.every((v) => v === null), JSON.stringify(narrowed));

  // ---- pages that get no canvas ----
  for (const [n, label] of [[1, "a page without boards"], [3, "boards without a canvas mark"]]) {
    await js(`open_(${JSON.stringify(ID(n))})`);
    await sleep(300);
    const markup = await inF("document.body.outerHTML");
    await tools();
    await sleep(400);
    const said = await canvasSaid();
    check(`${label}: nothing is changed, and the frame says there is no canvas`, (await inF("document.body.outerHTML")) === markup && !(await inF(`!!document.querySelector("[data-manta-canvas-ui]")`)) && said && !said.zoom && said.boards === (n === 3 ? 3 : 0), JSON.stringify(said));
  }
  check("no console message", consoled.length === 0, consoled.slice(0, 5).join(" | "));
  // the top-level page (the phone opens it directly): no script effect
  await win.loadURL(`${BASE}/artifact-pages/${ID(4)}`);
  await sleep(500);
  const top = await js(`({ ui: !!document.querySelector("[data-manta-canvas-ui]"), c: document.querySelector("[data-manta-canvas]").getAttribute("style"), t: document.querySelector(".row").getAttribute("style") })`);
  check("the page at the top level: no script effect", !top.ui && top.c === null && top.t === null, JSON.stringify(top));

  process.stdout.write(`[wm-boards] ${failed ? `${failed} FAILED` : "all passed"}\n`);
  clearTimeout(watchdog);
  server.close();
  fs.rmSync(dir, { recursive: true, force: true });
  app.exit(failed ? 1 : 0);
}).catch((e) => { process.stdout.write(`[wm-boards] FAIL  ${e.stack}\n`); app.exit(1); });

// scripts/visual/wm-voice-press-electron.cjs — one press on a mockup asked by a voice call (mockups by voice, V1), in the Electron the desktop ships (31, Chromium 126).
//
//   xvfb-run -a -s "-screen 0 1600x1000x24" <electron binary> --no-sandbox scripts/visual/wm-voice-press-electron.cjs   (after `npm run build`; on a Freestyle VM as wm-pins-electron.cjs)
//   CHECK_OUT=<dir>   where the screenshots go (default .visual-out)
//
// The pages are served by the REAL box code (`createPageView` / `createPageStore`), the app is the demo with its real call, real window commands and real page frame. Only the box's side of the call is a
// stand-in: a fake `WebSocket` that records what the window says and delivers `do` messages. Input is the browser's own (DevTools `Input.dispatchMouseEvent`).
//
// Checks: docs/screens/servers/freestyle-mockup.html, its controls read by the box, goes to "Sandbox limit reached" and to the dark theme (checked on what is visible); a click after the words
// presses nothing. On a page with boards: boards dragged away are brought back; Move and Comment let the press through; a text being typed refuses it; its preview is still there afterwards. "Showing" means visible: the owner review's two pages
// (docs/reviews/evidence/mockups-by-voice-v1-2026-12-29/), a smooth-scrolling carousel and side panel (…-v1-round-2-2026-12-29/more.html), a folded panel inside a board dragged away, a drawer beside a box that only clips, and Full size. Exits 1 on a failed check.

const { app, BrowserWindow } = require("electron");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const https = require("node:https");
const os = require("node:os");
const path = require("node:path");

app.commandLine.appendSwitch("no-sandbox");
app.commandLine.appendSwitch("ignore-certificate-errors");
app.commandLine.appendSwitch("use-fake-device-for-media-stream");
app.commandLine.appendSwitch("use-fake-ui-for-media-stream");
app.disableHardwareAcceleration();
app.on("window-all-closed", () => {});

const ROOT = path.join(__dirname, "../..");
const OUT = process.env.CHECK_OUT || path.join(ROOT, ".visual-out");
fs.mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const step = (name) => process.stdout.write(`[wm-voice-press] step  ${name}\n`);
const check = (name, ok, detail = "") => {
  if (!ok) failed += 1;
  process.stdout.write(`[wm-voice-press] ${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};
const bundle = (entry, name) => {
  const outfile = path.join(os.tmpdir(), `wm-press-${process.pid}-${name}.cjs`);
  require("esbuild").buildSync({ entryPoints: [entry], bundle: true, platform: "node", format: "cjs", outfile, logLevel: "error" });
  return require(outfile);
};

// a test can read the closed shadow root of the toolbar
const HOOK = `<script>
  const attach = Element.prototype.attachShadow;
  Element.prototype.attachShadow = function (init) { const root = attach.call(this, { ...init, mode: "open" }); if (this.hasAttribute("data-manta-tools")) window.__toolShadow = root; return root; };
</script>`;
const BOARDS = `<!doctype html><html><head><meta charset="utf-8"><title>Boards</title>${HOOK}<style>
  body { font: 16px/1.5 system-ui, sans-serif; margin: 0; padding: 16px; background: #fff; color: #1b2433 }
  .row { display: flex; gap: 40px } section { width: 520px; height: 420px; border: 1px solid #d6dbe4; border-radius: 10px; padding: 16px; box-sizing: border-box }
</style></head><body>
<div data-manta-canvas><div class="row">
<section data-manta-board="One"><select id="state" data-manta-control="state"><option value="ok" data-manta-shows="s-ok">Usual</option><option value="full" data-manta-shows="s-full">Full</option></select>
<p data-result="s-ok">The usual case</p><p data-result="s-full" hidden>Sandbox limit reached</p><p id="words">Some words</p></section>
<section data-manta-board="Two"><p>The second design</p></section>
</div></div>
<script>document.getElementById("state").addEventListener("change", (e) => { for (const p of document.querySelectorAll("[data-result]")) p.hidden = p.dataset.result !== "s-" + e.target.value; });</script>
</body></html>`;

// a result folded away inside a board, and a drawer parked beside a box that only clips: both opened by their own button
const FOLDED = `<!doctype html><html><head><meta charset="utf-8"><title>Folded</title><style>
  body { font: 16px/1.5 system-ui, sans-serif; margin: 0; padding: 16px; background: #fff; color: #1b2433 }
  .row { display: flex; gap: 40px } section { width: 520px; height: 420px; border: 1px solid #d6dbe4; border-radius: 10px; padding: 16px; box-sizing: border-box }
  .acc { max-height: 0; overflow: hidden; transition: max-height .25s } .acc.on { max-height: 200px }
  .frame { position: relative; overflow: hidden; height: 200px; border: 1px solid #d6dbe4 }
  .drawer { position: absolute; top: 0; right: 0; bottom: 0; width: 200px; background: #eef; transform: translateX(100%); transition: transform .25s } .drawer.on { transform: none }
</style></head><body>
<div data-manta-canvas><div class="row">
<section data-manta-board="One"><button data-manta-control="more" data-manta-shows="r-more">More</button><div class="acc" data-result="r-more"><p>The folded details</p></div></section>
<section data-manta-board="Two"><p>The second design</p><button data-manta-control="side" data-manta-shows="r-side">Side</button><div class="frame"><div class="drawer" data-result="r-side">The drawer</div></div></section>
</div></div>
<script>window.hits = []; for (const b of document.querySelectorAll("button")) b.onclick = () => { hits.push(b.dataset.mantaControl); document.querySelector('[data-result="r-' + b.dataset.mantaControl + '"]').classList.add("on"); };</script>
</body></html>`;

// before any script of the app: a box that says voice is available, and a stand-in for the call's socket
const TRAP = `(() => {
  // (the app installs window.api itself, writable, and says so)
  window.addEventListener("manta-api-installed", () => {
    const api = window.api;
    const get = api.artifactsGet;
    Object.assign(api, { voiceStatus: async () => ({ available: true, language: "en" }), voiceUrl: () => "wss://voice.invalid/voice",
      artifactsGet: async (a) => { const r = await get(a); const p = JSON.parse(sessionStorage.getItem("press_page") || "null"); return r.page && p ? { ...r, page: { ...r.page, url: p.url, feedback: [], views: p.views } } : r; } });
  });
  const Real = window.WebSocket;
  window.__voice = { sent: [] };
  window.WebSocket = function (url, protocols) {
    if (!String(url).includes("voice.invalid")) return new Real(url, protocols);
    const socket = { readyState: 1, send: (d) => { if (typeof d === "string") window.__voice.sent.push(JSON.parse(d)); }, close() {} };
    window.__voice.box = (m) => socket.onmessage({ data: JSON.stringify(m) });
    setTimeout(() => socket.onopen(), 0);
    return socket;
  };
})();`;

const watchdog = setTimeout(() => { process.stdout.write("[wm-voice-press] FAIL  watchdog: the run took more than 300 s\n"); app.exit(1); }, 300_000);
app.whenReady().then(async () => {
  const { createPageStore, createPageView } = bundle(path.join(ROOT, "src/server/work/pageStore.mjs"), "box");
  const { readPageViews } = bundle(path.join(ROOT, "src/server/work/pageViews.mjs"), "views");

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wm-press-"));
  const store = createPageStore({ dir: path.join(dir, "pages") });
  const tls = path.join(dir, "tls");
  fs.mkdirSync(tls);
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", `${tls}/k.pem`, "-out", `${tls}/c.pem`, "-days", "1", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1"], { stdio: "ignore" });
  const view = createPageView({ store, isAuthorized: () => false });
  const server = https.createServer({ key: fs.readFileSync(`${tls}/k.pem`), cert: fs.readFileSync(`${tls}/c.pem`) }, (req, res) => {
    const p = new URL(req.url, "https://x").pathname;
    if (p.startsWith("/artifact-pages/")) return view(req, res, p);
    res.writeHead(404).end();
  });
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  const BASE = `https://127.0.0.1:${server.address().port}`;

  const pageOf = async (id, html) => {
    await store.write(id, html);
    return { url: `${BASE}/artifact-pages/${id}`, views: readPageViews(html).views };
  };
  const mockup = await pageOf("5".repeat(64), fs.readFileSync(path.join(ROOT, "docs/screens/servers/freestyle-mockup.html"), "utf8"));
  const boards = await pageOf("6".repeat(64), BOARDS);
  // the two pages of the owner review that asked for "showing" to mean visible
  const evidence = (name) => fs.readFileSync(path.join(ROOT, "docs/reviews/evidence/mockups-by-voice-v1-2026-12-29", name), "utf8");
  const common = await pageOf("7".repeat(64), evidence("common.html"));
  const rooted = await pageOf("8".repeat(64), evidence("boards.html"));
  // the second round's page: a carousel and a side panel that only clip, in a page that scrolls smoothly
  const smooth = await pageOf("4".repeat(64), fs.readFileSync(path.join(ROOT, "docs/reviews/evidence/mockups-by-voice-v1-round-2-2026-12-29/more.html"), "utf8"));
  const folded = await pageOf("9".repeat(64), FOLDED);

  const win = new BrowserWindow({ show: true, width: 1500, height: 940, webPreferences: { sandbox: false, contextIsolation: true, preload: path.join(ROOT, "out/preload/index.mjs") } });
  const wc = win.webContents;
  wc.on("render-process-gone", (_e, d) => { process.stdout.write(`[wm-voice-press] FAIL  the renderer died: ${JSON.stringify(d)}\n`); app.exit(1); });
  // the debugger answers once there is a renderer
  await win.loadURL("about:blank");
  wc.debugger.attach("1.3");
  await wc.debugger.sendCommand("Page.enable");
  await wc.debugger.sendCommand("Page.addScriptToEvaluateOnNewDocument", { source: TRAP });
  // Talk is offered on a Mac only
  await wc.debugger.sendCommand("Emulation.setUserAgentOverride", { userAgent: wc.getUserAgent().replace(/\(X11[^)]*\)/, "(Macintosh; Intel Mac OS X 10_15_7)"), platform: "MacIntel", userAgentMetadata: { platform: "macOS", platformVersion: "10.15.7", architecture: "x86", model: "", mobile: false } });
  const search = `demo&desktop&wmpages=${encodeURIComponent(BASE)}`;
  step("loading the app");
  await win.loadFile(path.join(ROOT, "out/renderer/index.html"), { search });
  await wc.executeJavaScript(`localStorage.setItem("manta_server", ${JSON.stringify(BASE)})`);

  const js = (code) => wc.executeJavaScript(code);
  const until = async (code, what, ms = 10_000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) { if (await js(code)) return true; await sleep(100); }
    check(`(waiting) ${what}`, false, "timed out");
    return false;
  };
  const frameOf = () => wc.mainFrame.frames.find((f) => { try { return f.url.startsWith(`${BASE}/artifact-pages/`); } catch { return false; } });
  const inFrame = (code) => frameOf().executeJavaScript(code, true);
  const shot = async (name) => fs.writeFileSync(path.join(OUT, `wm-voice-press-${name}.png`), (await wc.capturePage()).toPNG());
  const P = 'dialog[data-testid="wm-artifact-page"]';
  const mouse = (type, x, y, more = {}) => wc.debugger.sendCommand("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1, ...more });
  /** Where something of the page is, in the window's pixels. */
  const spotOf = async (expr) => {
    const f = await js(`(() => { const r = document.querySelector('${P} iframe').getBoundingClientRect(); return { x: r.left, y: r.top }; })()`);
    const r = await inFrame(`(() => { const r = (${expr}).getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
    return { x: f.x + r.x, y: f.y + r.y };
  };
  const realClick = async (expr) => {
    const at = await spotOf(expr);
    await mouse("mouseMoved", at.x, at.y, { button: "none" });
    await mouse("mousePressed", at.x, at.y);
    await mouse("mouseReleased", at.x, at.y);
    await sleep(500);
  };

  let shownId = null;
  let n = 0;
  /** The box asks for one press; what the window answers. `ageMs`: how long ago the words ended. */
  const ask = async (press, ageMs = 200) => {
    const id = `d${++n}`;
    await js(`window.__voice.box(${JSON.stringify({ t: "do", id, name: "show_on_mockup", args: { id: shownId, press, ageMs } })})`);
    await until(`window.__voice.sent.some((m) => m.t === "did" && m.id === "${id}")`, `an answer to ${id}`, 5000);
    const did = await js(`window.__voice.sent.find((m) => m.t === "did" && m.id === "${id}")`);
    return did?.ok ? did.data.verdict : `failed: ${did?.message}`;
  };
  const value = (choice, v) => ({ kind: "value", choice, value: v });

  const HOME = `[...document.querySelectorAll('.wm-side button')].find((b) => /Home/.test(b.textContent))`;
  const TALK = `[...document.querySelectorAll('button')].find((b) => b.textContent === "Talk")`;
  /** A fresh window with a call running (Talk is in a conversation's composer) and this page open in its panel. */
  const open = async (page) => {
    step("starting the call");
    await js(`sessionStorage.setItem("press_page", ${JSON.stringify(JSON.stringify(page))})`);
    await new Promise((ok) => { wc.once("did-finish-load", ok); wc.reload(); });
    await until(`!!document.querySelector('[data-testid="wm-rail-project"]')`, "the project in the rail");
    await js(`document.querySelector('[data-testid="wm-rail-project"]').click()`);
    await until(`[...document.querySelectorAll('button')].some((b) => b.textContent === "Conversation")`, "the Conversation tab");
    await js(`[...document.querySelectorAll('button')].find((b) => b.textContent === "Conversation").click()`);
    await until(`!!(${TALK})`, "Talk in the conversation's composer");
    await js(`(${TALK}).click()`);
    await until(`window.__voice.sent.some((m) => m.t === "hello")`, "the call's hello");
    await js(`window.__voice.box({ t: "ready", callId: "c1" }); setInterval(() => window.__voice.box({ t: "state", state: "listening" }), 2000)`);
    step("opening the page");
    await js(`(${HOME}).click()`);
    await until(`!!document.querySelector('[data-testid="wm-artifact"][data-id="art_p3"]')`, "the page's row is on Home");
    await js(`document.querySelector('[data-testid="wm-artifact"][data-id="art_p3"] .wm-aact button').click()`);
    await until(`!!document.querySelector('${P}[open] iframe')`, "the page opens");
    await until(`window.__voice.sent.some((m) => m.screen?.page?.shown)`, "the box is told the version on screen");
    await sleep(1500);
    const shown = await js(`window.__voice.sent.filter((m) => m.screen?.page?.shown).at(-1).screen.page.shown`);
    shownId = shown.id;
    return shown;
  };

  // ---- the converted mockup ----
  const shown = await open(mockup);
  check("the box is told the version on screen and that it has controls", shown.id === "art_p3" && shown.controls === true, JSON.stringify(shown));
  const seen = () => inFrame(`(() => {
    const visible = (e) => !!e && e.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
    const pill = [...document.querySelectorAll("#sandboxes .pill")].find(visible);
    const [r, g, b] = getComputedStyle(document.body).backgroundColor.match(/[\\d.]+/g).map(Number);
    return { state: document.getElementById("page").dataset.result, pill: pill?.textContent.trim() ?? null, light: (r + g + b) / 3 };
  })()`);
  const before = await seen();
  await shot("mockup-before");
  const full = await ask(value("state", "full"));
  const atLimit = await seen();
  check("“Sandbox limit reached”: done, and the limit screen is what shows", full === "done" && atLimit.state === "servers-full" && atLimit.pill === "Full" && before.pill !== "Full", JSON.stringify({ full, before, atLimit }));
  await shot("mockup-limit");
  const dark = await ask(value("theme", "dark"));
  await sleep(300);
  const inDark = await seen();
  check("the dark theme: pressed and the page is dark", dark === "changed" && before.light > 180 && inDark.light < 90, JSON.stringify({ dark, before: before.light, after: inDark.light }));
  await shot("mockup-dark");
  const again = await ask(value("state", "full"));
  check("asked again: already showing", again === "already", again);
  await realClick(`document.querySelector("#page h1")`);
  const stale = await ask(value("state", "running"), 3000);
  check("a click after the words: nothing is pressed", stale === "stale" && (await seen()).state === "servers-full", stale);
  await sleep(700);
  const later = await ask(value("state", "running"));
  check("a click before the words doesn't refuse, nor does the earlier voice press", later === "done", later);

  // ---- a page with boards ----
  await open(boards);
  const where = () => inFrame(`(() => { const c = document.querySelector("[data-manta-canvas]").getBoundingClientRect(); const r = document.querySelector('[data-manta-board="One"]').getBoundingClientRect(); return { canvas: [c.left, c.right], board: [r.left, r.right] }; })()`);
  const dragAway = async () => {
    // released inside the page: a release outside it would never reach the canvas
    const y = (await spotOf(`document.querySelector('[data-manta-board="Two"] p')`)).y;
    const from = { x: 1420, y };
    await mouse("mouseMoved", from.x, from.y, { button: "none" });
    await mouse("mousePressed", from.x, from.y);
    for (let i = 1; i <= 10; i++) await mouse("mouseMoved", from.x - i * 120, from.y, { buttons: 1 });
    await mouse("mouseReleased", from.x - 1200, from.y);
    await sleep(900);
  };
  await dragAway();
  const gone = await where();
  check("the first board is dragged out of the canvas", gone.board[1] < gone.canvas[0], JSON.stringify(gone));
  await shot("boards-away");
  const brought = await ask(value("state", "full"), 500);
  const back = await where();
  check("moved away: the result is brought back into view and it is done", brought === "done" && back.board[1] > back.canvas[0] && back.board[0] < back.canvas[1], JSON.stringify({ brought, back }));
  await shot("boards-back");

  const tool = async (name) => { await realClick(`window.__toolShadow.querySelector('button[data-tool="${name}"]')`); await sleep(400); };
  await tool("move");
  const moved = await ask(value("state", "ok"), 200);
  check("with Move on the press reaches the control", moved === "done", moved);
  await tool("comment");
  const commented = await ask(value("state", "full"), 200);
  check("with Comment on the press reaches the control", commented === "done", commented);
  await tool("text");
  await realClick(`document.getElementById("words")`);
  await wc.debugger.sendCommand("Input.insertText", { text: "Other words" });
  const typing = await ask(value("state", "ok"), 200);
  check("while a text is typed in place nothing is pressed", typing === "typing" && (await inFrame(`document.getElementById("state").value`)) === "full", typing);
  await shot("boards-typing");
  await tool("use");
  const kept = await inFrame(`document.getElementById("words").textContent`);
  const after = await ask(value("state", "ok"), 200);
  await sleep(300);
  const still = await inFrame(`document.getElementById("words").textContent`);
  check("the edit's preview is still there after a press", after === "done" && kept === "Other words" && still === "Other words", JSON.stringify({ after, kept, still }));
  await shot("boards-preview");

  // ---- "showing" is visible: results folded away, parked off the window, moving in, or below a box's edge ----
  /** Is the middle of this element what a person would hit there: not clipped, not off the window. */
  const onScreen = (selector) => inFrame(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); const r = e.getBoundingClientRect(); const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return r.width * r.height > 0 && !!hit && e.contains(hit); })()`);
  const action = (name) => ({ kind: "action", action: name });
  const hits = () => inFrame(`window.hits.join()`);
  await open(common);
  const dead = await ask(action("dead"));
  check("a dead button on a folded panel: not done", dead === "not-done" && (await hits()) === "dead", dead);
  const OPENED = [["acc", "a folding panel"], ["dr", "a drawer off the window"], ["toast", "a message that slides in"], ["sc", "the bottom of a scrolling box"]];
  for (const [name, what] of OPENED) {
    const first = await ask(action(name));
    await sleep(400);
    const visible = await onScreen(`[data-result="r-${name}"]`);
    check(`${what}: pressed, done, and visible`, first === "done" && visible, JSON.stringify({ first, visible }));
    await shot(`visible-${name}`);
    const before = await hits();
    const second = await ask(action(name));
    check(`${what}, asked again: already, nothing pressed`, second === "already" && (await hits()) === before, JSON.stringify({ second, hits: await hits() }));
  }

  for (const [name, what] of [["slide", "a carousel that clips and scrolls smoothly"], ["side", "a panel parked beside a smooth page that hides sideways overflow"]]) {
    await open(smooth);
    const verdict = await ask(action(name));
    await sleep(1200);
    const visible = await onScreen(`[data-result="r-${name}"]`);
    check(`${what}: pressed, done, and still visible 1.2 s later`, verdict === "done" && (await hits()) === name && visible, JSON.stringify({ verdict, visible, hits: await hits() }));
    await shot(`smooth-${name}`);
  }

  await open(folded);
  const away = () => inFrame(`document.querySelector('[data-manta-board="One"]').getBoundingClientRect().right < document.querySelector("[data-manta-canvas]").getBoundingClientRect().left`);
  await dragAway();
  check("the boards are dragged away", await away());
  const more = await ask(action("more"), 500);
  await sleep(400);
  check("a folded panel inside a board dragged away: done and visible", more === "done" && !(await away()) && (await onScreen('[data-result="r-more"]')), more);
  await shot("visible-folded-board");
  const side = await ask(action("side"));
  await sleep(400);
  const scrolled = await inFrame(`document.querySelector(".frame").scrollLeft`);
  check("a drawer beside a box that only clips: pressed for, not scrolled to", side === "done" && (await hits()) === "more,side" && scrolled === 0 && (await onScreen(".drawer")), JSON.stringify({ side, scrolled }));
  await shot("visible-drawer");

  await open(rooted);
  await js(`document.querySelector('${P} .wm-pfull').click()`);
  await sleep(900);
  const spot = await spotOf(`document.querySelector('[data-manta-board="One"]')`);
  const fitted = await inFrame(`document.querySelector(".row").style.transform`);
  await mouse("mouseWheel", spot.x, spot.y, { deltaX: 0, deltaY: -60, modifiers: 2 });
  await sleep(900);
  const planeView = () => inFrame(`JSON.stringify([document.querySelector(".row").style.transform, document.querySelector("[data-manta-canvas]").matches(":popover-open")])`);
  const mine = await planeView();
  const whole = await ask(value("state", "full"));
  await sleep(300);
  check("Full size, result on the element around the boards: done, his zoom unchanged", whole === "done" && mine.includes("true") && !mine.includes(fitted) && (await planeView()) === mine, JSON.stringify({ whole, mine, after: await planeView() }));
  await shot("visible-full-size");

  server.close();
  clearTimeout(watchdog);
  app.exit(failed ? 1 : 0);
}).catch((e) => {
  process.stdout.write(`[wm-voice-press] FAIL  the script threw: ${e && e.stack ? e.stack : e}\n`);
  app.exit(1);
});

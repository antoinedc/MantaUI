// scripts/visual/wm-pages-electron.cjs — a delivered page in the Electron the desktop ships (31, Chromium 126), the checks only a real browser can make (HTML artifacts step 1).
//
//   xvfb-run -a <electron binary> --no-sandbox scripts/visual/wm-pages-electron.cjs      (after `npm run build`; on a Freestyle VM as wm-electron-probe.cjs; needs xvfb + the libs of wm-chrome-electron.cjs's header and openssl)
//   CHECK_OUT=<dir>   where the screenshots go (default .visual-out)
//
// The page is served by the REAL box code (`createPageView` / `createPageStore` of src/server/work/pageStore.mjs, bundled with esbuild) over HTTPS on 127.0.0.1 (the renderer's CSP is `frame-src https:`),
// and the real main-process guard (`installFrameNavigationGuard` of src/main/windowSecurity.ts) is installed on the window. The app is the demo (`?demo&desktop&wmpages=<address>`: three versions of one page).
//
// The reader's chrome, in light and dark: the head is one row of about 44 px; the sidebar makes room while the page is open and comes back; the composer floats over the frame, the page leaves room at its end so
// its last line scrolls clear, and clicks and the wheel beside the composer reach the page; nothing overlaps at the side panel's width or in a narrow window. Two app-shaped pages with their own scrolling
// pane: one the document can scroll gets that room and no more, one that is locked gets none and the frame stops above the composer; both end clear of it.
//
// Checks, in light and dark: the page opens expanded over the main section and renders; a click on a link inside it reaches the (stubbed) system browser and the frame does not navigate; a script's `location =`
// goes nowhere (`will-frame-navigate`); a `fetch()` inside the page is blocked; the version picker switches to v2 with its band; Share link makes and copies a link; the note goes out; Collapse works; a plain
// browser-tab load of the page's address is a 403. Exits 1 on a failed check.

const { app, BrowserWindow, ipcMain, nativeTheme, clipboard } = require("electron");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const https = require("node:https");
const os = require("node:os");
const path = require("node:path");

app.commandLine.appendSwitch("no-sandbox");
app.commandLine.appendSwitch("ignore-certificate-errors");
app.disableHardwareAcceleration();
app.on("window-all-closed", () => {});

const ROOT = path.join(__dirname, "../..");
const OUT = process.env.CHECK_OUT || path.join(ROOT, ".visual-out");
fs.mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failed += 1;
  process.stdout.write(`[wm-pages-electron] ${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};
const IDS = { v1: "1".repeat(64), v2: "2".repeat(64), v3: "3".repeat(64) };

/** Bundle a source file for node with esbuild (the box's .mjs and the main process's .ts, exactly as they are). */
function bundle(entry, name) {
  const outfile = path.join(os.tmpdir(), `wm-pages-${process.pid}-${name}.cjs`);
  require("esbuild").buildSync({ entryPoints: [entry], bundle: true, platform: "node", format: "cjs", outfile, logLevel: "error" });
  return require(outfile);
}

const pageHtml = (v) => `<!doctype html><html><head><meta charset="utf-8"><title>Onboarding ${v}</title><style>
  body { font: 16px/1.5 system-ui, sans-serif; margin: 0; padding: 28px 32px; background: #fff; color: #1b2433; }
  h1 { font-size: 28px; margin: 0 0 8px } a { color: #1d5fd6 } button { font: inherit; padding: 6px 12px }
  .step { padding: 10px 14px; border: 1px solid #d6dbe4; border-radius: 10px; margin: 8px 0; max-width: 460px }
</style></head><body>
<h1 data-feedback="headline" data-feedback-ask="Does this say what Envie does?">${v === "v3" ? "Get paid on time, every month" : "Welcome to Envie"} (${v})</h1>
<p>Five short steps and your first invoice goes out on its own.</p>
<div class="step" data-feedback="steps" data-feedback-ask="Are these the right steps?">1. Create your account · 2. Add your business · 3. Connect your bank</div>
<p><a id="ext" href="https://example.com/setup">Read the setup guide</a> · <a id="quiet" href="https://example.com/quiet">A link the page itself stops</a> · <button id="nav" onclick="location.href='https://example.org/away'">Leave</button></p>
<pre id="out">booting</pre>
<script>
  // a page can swallow the click before the box's script sees it (so no message follows a real click on this link)
  window.addEventListener("click", (e) => { if (e.target.id === "quiet") e.stopImmediatePropagation(); }, true);
  const out = document.getElementById("out"); const say = (t) => { out.textContent += " | " + t; };
  fetch("${"${BASE}"}/beacon/fetch").then(() => say("fetch:ALLOWED")).catch(() => say("fetch:blocked"));
  try { const i = new Image(); i.onload = () => say("img:ALLOWED"); i.onerror = () => say("img:blocked"); i.src = "${"${BASE}"}/beacon/img"; } catch (e) { say("img:threw"); }
  try { say("beacon:" + navigator.sendBeacon("${"${BASE}"}/beacon/send", "x")); } catch (e) { say("beacon:threw"); }
  try { say("storage:" + typeof localStorage); } catch (e) { say("storage:blocked"); }
  try { say("parent:" + typeof parent.document.body); } catch (e) { say("parent:blocked"); }
  window.__beside = 0; window.addEventListener("mousedown", () => { window.__beside += 1; }, true);
</script>
${Array.from({ length: 30 }, (_, i) => `<div class="step">Detail ${i + 1}: what the person sees at this step, and why it is there.</div>`).join("")}
<p id="last" style="margin:8px 0 0">The last line of the page.</p></body></html>`;

/** An app-shaped page: a shell the height of the window, its own scrolling pane, a bar at the foot. `locked`: the document itself can't scroll. */
const shellHtml = (locked) => `<!doctype html><html><head><meta charset="utf-8"><style>body{font:16px/1.5 system-ui;margin:0;background:#fff}${locked ? "html,body{height:100%;overflow:hidden}" : ""}
.app{height:100vh;display:flex;flex-direction:column}main{flex:1;min-height:0;overflow:auto;padding:0 20px}footer{padding:12px 20px;border-top:1px solid #ccc}</style></head><body><div class="app"><main id="pane">
${Array.from({ length: 60 }, (_, i) => `<p>Row ${i + 1} of the ${locked ? "locked" : "open"} shell</p>`).join("")}<p id="last">The last line of the pane.</p></main><footer id="foot"><button>Save changes</button></footer></div></body></html>`;

// a script that throws, or a window that never answers, must end the run (an Electron app with no window left to close just sits there)
const watchdog = setTimeout(() => { process.stdout.write("[wm-pages-electron] FAIL  watchdog: the run took more than 420 s\n"); app.exit(1); }, 420_000);
app.whenReady().then(async () => {
  const { createPageStore, createPageView } = bundle(path.join(ROOT, "src/server/work/pageStore.mjs"), "box");
  const { installFrameNavigationGuard, createLinkGate, isTrustedPageFrame, openPageLinkChecked } = bundle(path.join(ROOT, "src/main/windowSecurity.ts"), "main");
  const { WIDGET_CSP } = bundle(path.join(ROOT, "src/server/widgets.mjs"), "csp");
  const { sandboxedHtmlHeaders } = bundle(path.join(ROOT, "src/server/htmlHeaders.mjs"), "headers");

  // ---- the box: the real page route on HTTPS ----
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wm-pages-"));
  const store = createPageStore({ dir: path.join(dir, "pages") });
  const pairs = path.join(dir, "tls");
  fs.mkdirSync(pairs);
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", `${pairs}/k.pem`, "-out", `${pairs}/c.pem`, "-days", "1", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1"], { stdio: "ignore" });
  const hits = { beacon: [], pages: [] };
  let BASE = "";
  const view = createPageView({ store, isAuthorized: () => false });
  const server = https.createServer({ key: fs.readFileSync(`${pairs}/k.pem`), cert: fs.readFileSync(`${pairs}/c.pem`) }, async (req, res) => {
    const p = new URL(req.url, "https://x").pathname;
    if (p.startsWith("/beacon/")) { hits.beacon.push(p); res.writeHead(204).end(); return; }
    hits.pages.push({ path: p, dest: req.headers["sec-fetch-dest"] ?? null });
    if (p.startsWith("/artifact-pages/")) return view(req, res, p);
    res.writeHead(404).end();
  });
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  BASE = `https://127.0.0.1:${server.address().port}`;
  for (const v of ["v1", "v2", "v3"]) await store.write(IDS[v], pageHtml(v).replaceAll("${BASE}", BASE));

  // ---- the box's own answers, over a real socket ----
  const get = (urlPath, headers = {}) => new Promise((ok, no) => https.get(BASE + urlPath, { headers, rejectUnauthorized: false }, (res) => { let b = ""; res.on("data", (c) => (b += c)); res.on("end", () => ok({ status: res.statusCode, headers: res.headers, body: b })); }).on("error", no));
  const asTab = await get(`/artifact-pages/${IDS.v3}`, { "sec-fetch-dest": "document" });
  check("a request that says it is a document (a tab) and has no token is a 403", asTab.status === 403 && !asTab.body.includes("Get paid"), `status ${asTab.status}`);
  const noHeader = await get(`/artifact-pages/${IDS.v3}`);
  check("a request that says nothing (a browser omits Sec-Fetch-* on a non-trustworthy http origin) is served with the widget CSP: the id is the secret", noHeader.status === 200 && noHeader.headers["content-security-policy"] === WIDGET_CSP, `status ${noHeader.status}`);
  const asFrame = await get(`/artifact-pages/${IDS.v3}`, { "sec-fetch-dest": "iframe" });
  check("a frame request gets the page with the widget CSP", asFrame.status === 200 && asFrame.headers["content-security-policy"] === WIDGET_CSP && /allow-scripts/.test(WIDGET_CSP) && !/allow-same-origin/.test(WIDGET_CSP) && /connect-src 'none'/.test(WIDGET_CSP), asFrame.headers["content-security-policy"]);
  check("the served page carries the link script", asFrame.body.includes("parent.postMessage"));

  for (const scheme of ["light", "dark"]) {
    nativeTheme.themeSource = scheme;
    hits.beacon.length = 0;
    // the desktop's own bridge: the REAL preload the app ships (in the page's frame too: `nodeIntegrationInSubFrames`, where it only reports a trusted click on a link); the main process answers `openPageLink`
    // with the real gate (windowSecurity.ts) and "opens" into `systemOpened` instead of the OS
    const win = new BrowserWindow({ show: true, width: 1300, height: 860, webPreferences: { sandbox: false, contextIsolation: true, nodeIntegrationInSubFrames: true, preload: path.join(ROOT, "out/preload/index.mjs") } });
    const wc = win.webContents;
    const systemOpened = [];
    const asked = [];
    const gate = createLinkGate();
    const trust = () => ({ boxOrigin: new URL(BASE).origin, appUrl: wc.getURL() });
    ipcMain.removeAllListeners("pages:link-clicked");
    ipcMain.on("pages:link-clicked", (e, href) => { if (e.sender === wc && typeof href === "string" && isTrustedPageFrame(e.senderFrame, trust())) gate.noteLinkClick(href); });
    ipcMain.removeHandler("pages:open-link");
    ipcMain.handle("pages:open-link", async (e, url) => { const out = e.sender === wc && e.senderFrame === wc.mainFrame ? await openPageLinkChecked(gate, url, (href) => { systemOpened.push(href); return Promise.resolve(); }) : { opened: false }; asked.push({ url, ...out }); return out; });
    // the real main-process frame guard, plus a recorder of what it was asked and what it did
    installFrameNavigationGuard(wc, trust);
    const navs = [];
    wc.on("will-frame-navigate", (e) => navs.push({ url: e.url, main: e.isMainFrame, prevented: e.defaultPrevented, frameUrl: e.frame ? e.frame.url : null }));
    await win.loadFile(path.join(ROOT, "out/renderer/index.html"), { search: `demo&desktop&wmpages=${encodeURIComponent(BASE)}` });
    // the demo's own box address is not this server's, and a page frame loads from the address the app is connected to (`frameAddress`): point the app here
    await win.webContents.executeJavaScript(`localStorage.setItem("manta_server", ${JSON.stringify(BASE)})`);
    await new Promise((ok) => { win.webContents.once("did-finish-load", ok); win.webContents.reload(); });
    const js = (code) => wc.executeJavaScript(code);
    const until = async (code, what, ms = 8000) => {
      const t0 = Date.now();
      while (Date.now() - t0 < ms) { if (await js(code)) return true; await sleep(100); }
      check(`(waiting) ${what}`, false, "timed out");
      return false;
    };
    const frameOf = () => wc.mainFrame.framesInSubtree.find((f) => f.url.startsWith(`${BASE}/artifact-pages/`));
    const shot = async (name) => fs.writeFileSync(path.join(OUT, `wm-pages-${name}-${scheme}.png`), (await wc.capturePage()).toPNG());
    await until(`!!document.querySelector('[data-testid="wm-artifact"][data-id="art_p3"]')`, "the page's row is on Home");
    const mainLeft = () => js(`Math.round(document.querySelector('main').getBoundingClientRect().left)`);
    const saved = () => js(`localStorage.getItem('manta:sidebarHidden')`);
    const before0 = { left: await mainLeft(), saved: await saved() };
    process.stdout.write(`[wm-pages-electron] ${scheme}: Chromium ${await js("navigator.userAgent.match(/Chrome\\/([\\d.]+)/)[1]")}\n`);
    await js(`document.querySelector('[data-testid="wm-artifact"][data-id="art_p3"] .wm-aact button').click()`);
    await until(`!!document.querySelector('dialog[data-testid="wm-artifact-page"][open] iframe')`, "the page panel opens");
    await until(`document.querySelector('dialog[data-testid="wm-artifact-page"] .wm-pload') === null || document.querySelector('dialog[data-testid="wm-artifact-page"] .wm-pload').children.length === 0`, "the frame loaded");
    await sleep(700);

    // opens expanded, over the main section
    const box = await js(`(() => { const d = document.querySelector('dialog[data-testid="wm-artifact-page"]'); const r = d.getBoundingClientRect(); const m = document.querySelector('main').getBoundingClientRect(); return { expanded: d.hasAttribute('data-expanded'), left: r.left, width: r.width, mainLeft: m.left, win: innerWidth, frame: !!d.querySelector('iframe'), src: d.querySelector('iframe').src, sandbox: d.querySelector('iframe').getAttribute('sandbox'), srcdoc: d.querySelector('iframe').hasAttribute('srcdoc') }; })()`);
    check(`${scheme}: the page opens expanded over the main section`, box.expanded && Math.abs(box.left - box.mainLeft) <= 2 && Math.abs(box.left + box.width - box.win) <= 2, JSON.stringify({ left: box.left, width: box.width, mainLeft: box.mainLeft, win: box.win }));
    check(`${scheme}: the frame is sandbox="allow-scripts" with a src, no srcdoc`, box.sandbox === "allow-scripts" && !box.srcdoc && box.src === `${BASE}/artifact-pages/${IDS.v3}`, box.src);

    const f = frameOf();
    const text = f ? await f.executeJavaScript("document.body.innerText") : "";
    check(`${scheme}: the page renders (its own content is in the frame)`, /Get paid on time, every month \(v3\)/.test(text), text.slice(0, 80).replace(/\n/g, " "));
    check(`${scheme}: the box answered the frame request with iframe as its destination`, hits.pages.some((h) => h.path === `/artifact-pages/${IDS.v3}` && h.dest === "iframe"));
    await sleep(500);
    const out = f ? await f.executeJavaScript("document.getElementById('out').textContent") : "";
    check(`${scheme}: a fetch() inside the page is blocked (connect-src 'none')`, /fetch:blocked/.test(out) && !/fetch:ALLOWED/.test(out) && !hits.beacon.includes("/beacon/fetch"), out);
    check(`${scheme}: an image, a beacon and the app's page are out of reach too`, /img:blocked/.test(out) && !hits.beacon.includes("/beacon/img") && !hits.beacon.includes("/beacon/send") && /parent:blocked/.test(out), `${out} · hits ${JSON.stringify(hits.beacon)}`);
    const first = navs.find((n) => !n.main && n.url.startsWith(`${BASE}/artifact-pages/`));
    process.stdout.write(`[wm-pages-electron] ${scheme}: will-frame-navigate for the initial load: ${first ? `fired, prevented=${first.prevented}, frame.url=${JSON.stringify(first.frameUrl)}` : "did not fire"}\n`);
    check(`${scheme}: the frame's first load was not refused`, !first || !first.prevented);
    await shot("page-expanded");

    // ---- the reader's chrome: one row, the sidebar out of the way, the composer floating over the page ----
    const D = 'dialog[data-testid="wm-artifact-page"]';
    const head = await js(`(() => { const h = document.querySelector('${D} .wm-sheet-head'); const b = document.querySelector('${D} .wm-pbar'); return Math.round(h.getBoundingClientRect().height + (h.contains(b) ? 0 : b.getBoundingClientRect().height)); })()`);
    process.stdout.write(`[wm-pages-electron] ${scheme}: MEASURED header height ${head} px\n`);
    check(`${scheme}: the header is one row of about 44 px`, head <= 46 && head >= 40, `${head}`);
    check(`${scheme}: the sidebar is out of the way while the page is open, and nothing is saved`, before0.left > 100 && (await mainLeft()) === 0 && (await saved()) === before0.saved, JSON.stringify({ before0, now: await mainLeft() }));
    const inset = await js(`(() => { const d = document.querySelector('${D}'); d.style.setProperty('--tl-inset-x', '76px'); const p = getComputedStyle(d.querySelector('.wm-sheet-head')).paddingLeft; d.style.removeProperty('--tl-inset-x'); return p; })()`);
    check(`${scheme}: the header keeps clear of the macOS traffic lights when it is at the window's edge`, inset === "76px", inset);
    const lay = () => js(`(() => { const d = document.querySelector('${D}'); const r = (s) => { const b = d.querySelector(s).getBoundingClientRect(); return { left: b.left, right: b.right, top: b.top, bottom: b.bottom }; }; return { view: r('.wm-pview'), frame: r('iframe'), card: r('.wm-pcomposer'), noRoom: d.querySelector('.wm-pview').hasAttribute('data-noroom') }; })()`);
    await sleep(1600);
    const g = await lay();
    check(`${scheme}: the frame takes the full height and the composer floats over its foot, centred with a margin`, !g.noRoom && Math.abs(g.frame.bottom - g.view.bottom) <= 1 && g.card.bottom < g.frame.bottom && g.card.bottom > g.frame.bottom - 24 && g.card.top > g.frame.top && Math.abs((g.card.left - g.view.left) - (g.view.right - g.card.right)) <= 2 && g.card.left - g.view.left >= 8, JSON.stringify(g));
    // beside the card, at its height: the page gets the click and the wheel
    if (!wc.debugger.isAttached()) wc.debugger.attach("1.3");
    const at = { x: Math.round(g.card.left - 40), y: Math.round((g.card.top + g.card.bottom) / 2) };
    const input = (type, extra = {}) => wc.debugger.sendCommand("Input.dispatchMouseEvent", { type, ...at, button: type === "mouseMoved" || type === "mouseWheel" ? "none" : "left", clickCount: type === "mouseMoved" || type === "mouseWheel" ? 0 : 1, ...extra });
    await input("mouseMoved");
    await input("mousePressed");
    await input("mouseReleased");
    await sleep(300);
    check(`${scheme}: a click beside the composer reaches the page`, (await f.executeJavaScript("window.__beside")) === 1, JSON.stringify(at));
    await input("mouseWheel", { deltaX: 0, deltaY: 400 });
    await sleep(600);
    check(`${scheme}: the wheel beside the composer scrolls the page`, (await f.executeJavaScript("window.scrollY")) > 100, String(await f.executeJavaScript("window.scrollY")));
    await shot("blur");
    await js(`document.querySelector('${D} .wm-pblur').style.cssText = "backdrop-filter:none;-webkit-backdrop-filter:none"`);
    await sleep(400);
    await shot("no-blur");
    await js(`document.querySelector('${D} .wm-pblur').style.cssText = ""`);
    await f.executeJavaScript("window.scrollTo(0, 1e7)");
    await sleep(700);
    const lastBottom = g.frame.top + (await f.executeJavaScript("document.getElementById('last').getBoundingClientRect().bottom"));
    check(`${scheme}: scrolled to the end, the last line of a long page is clear of the composer`, lastBottom <= g.card.top - 4, JSON.stringify({ lastBottom, cardTop: g.card.top }));
    await shot("scrolled-end");
    // a taller composer (an outcome line, a recording, more text): the room follows
    await js(`document.querySelector('${D} .wm-pcomposer textarea').style.height = '130px'`);
    await sleep(700);
    await f.executeJavaScript("window.scrollTo(0, 1e7)");
    await sleep(500);
    const grown = await lay();
    const lastGrown = grown.frame.top + (await f.executeJavaScript("document.getElementById('last').getBoundingClientRect().bottom"));
    check(`${scheme}: with a taller composer the last line still scrolls clear`, grown.card.top < g.card.top - 80 && lastGrown <= grown.card.top - 4, JSON.stringify({ lastGrown, cardTop: grown.card.top, before: g.card.top }));
    await js(`document.querySelector('${D} .wm-pcomposer textarea').style.height = ''`);
    await f.executeJavaScript("window.scrollTo(0, 0); window.__beside = 0");
    await sleep(400);

    /** No two of the head's parts overlap, and all are inside the panel. */
    const headParts = () => js(`(() => { const d = document.querySelector('${D}'); const box = d.getBoundingClientRect(); const parts = [...d.querySelectorAll('.wm-sheet-title, .wm-pbar > :is(button, span), .wm-sheet-tools button')].map((e) => { const r = e.getBoundingClientRect(); return { what: e.getAttribute('aria-label') || e.textContent.trim().slice(0, 20), l: Math.round(r.left), r: Math.round(r.right), t: Math.round(r.top), b: Math.round(r.bottom) }; }).sort((a, b) => a.l - b.l); const bad = parts.filter((p, i) => p.l < box.left - 1 || p.r > box.right + 1 || (i > 0 && p.l < parts[i - 1].r - 1)); return { parts, bad, head: Math.round(d.querySelector('.wm-sheet-head').getBoundingClientRect().height) }; })()`);
    const wide = await headParts();
    check(`${scheme}: nothing in the header overlaps, expanded`, wide.bad.length === 0, JSON.stringify(wide));

    const geo = await js(`(() => { const r = (e) => e && { x: Math.round(e.getBoundingClientRect().left), w: Math.round(e.getBoundingClientRect().width) }; const d = document.querySelector('dialog[data-testid="wm-artifact-page"]'); return { dialog: r(d), page: r(d.querySelector('.wm-pagecol')), bar: r(d.querySelector('.wm-pbar')), frame: r(d.querySelector('iframe')) }; })()`);
    process.stdout.write(`[wm-pages-electron] ${scheme}: geometry ${JSON.stringify(geo)}\n`);
    check(`${scheme}: the page is not held to the reading measure: the frame is as wide as the panel`, geo.frame.w >= geo.dialog.w - 4, JSON.stringify(geo));

    // ---- links: real input, and what a page can forge ----
    // A REAL click: the pointer moves over the element (the browser reports the link under it), waits, presses and releases. `in` is the frame's element or a selector of the app's own page.
    const centreOf = async (selector, inFrame) => {
      const r = inFrame ? await frameOf().executeJavaScript(`(() => { const b = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2 }; })()`) : await js(`(() => { const b = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2 }; })()`);
      const off = inFrame ? await js(`(() => { const b = document.querySelector('dialog[data-testid="wm-artifact-page"] iframe').getBoundingClientRect(); return { x: b.left, y: b.top }; })()`) : { x: 0, y: 0 };
      return { x: Math.round(off.x + r.x), y: Math.round(off.y + r.y) };
    };
    // Input goes through the browser's own input pipeline (DevTools `Input.dispatchMouseEvent`: routed to the frame under the pointer like a real mouse; `webContents.sendInputEvent` is not routed into
    // a cross-process frame). The page's events are trusted (isTrusted) and the window sees `input-event` and `update-target-url` as it does for a person.
    if (!wc.debugger.isAttached()) wc.debugger.attach("1.3");
    const mouse = (type, x, y) => wc.debugger.sendCommand("Input.dispatchMouseEvent", { type, x, y, button: type === "mouseMoved" ? "none" : "left", clickCount: type === "mouseMoved" ? 0 : 1 });
    const realClick = async (selector, inFrame = true) => {
      const { x, y } = await centreOf(selector, inFrame);
      await mouse("mouseMoved", x, y);
      await sleep(250);
      await mouse("mousePressed", x, y);
      await sleep(50);
      await mouse("mouseReleased", x, y);
      await sleep(500);
    };
    // what a hostile page does: it says "open this" with no one having clicked (run in the frame WITH a user gesture, so the window's transient activation is on: the gate must not care)
    const forge = async (url) => {
      if (!frameOf()) throw new Error(`the page's frame is gone; frames: ${JSON.stringify(wc.mainFrame.framesInSubtree.map((f) => f.url))}; navs: ${JSON.stringify(navs.slice(-4))}`); await frameOf().executeJavaScript(`parent.postMessage({ open: ${JSON.stringify(url)} }, "*")`, true); await sleep(500); };
    const frameUrlBefore = frameOf().url;

    await forge("https://evil.example/forged");
    check(`${scheme}: a page that says "open this" with no click on a link opens nothing, even with the window's activation on (the request reached the main process and was refused)`, systemOpened.length === 0 && asked.length === 1 && asked[0].opened === false, JSON.stringify({ systemOpened, asked }));

    // a script clicks the link (a.click(): isTrusted false) and the box's link script faithfully posts the open: no trusted click, no open
    await frameOf().executeJavaScript(`document.getElementById("ext").click()`, true);
    await sleep(500);
    check(`${scheme}: a script's own a.click() on a link (untrusted) opens nothing`, systemOpened.length === 0 && asked.length === 2 && asked[1].opened === false && frameOf().url === frameUrlBefore, JSON.stringify({ systemOpened, asked }));

    await realClick("#ext");
    check(`${scheme}: a real click on a link reaches the system browser, once, and the frame did not navigate`, systemOpened.length === 1 && systemOpened[0] === "https://example.com/setup" && frameOf().url === frameUrlBefore, `${JSON.stringify(systemOpened)} frame ${frameOf().url === frameUrlBefore ? "unchanged" : frameOf().url}`);

    await forge("https://example.com/setup");
    check(`${scheme}: the same click can't open a second time (one click, one open)`, systemOpened.length === 1, JSON.stringify(systemOpened));

    // a real click on the page's button (no link under the pointer: it navigates by script), then the page forges an open: the script's navigation is refused, and so is the forged open
    const before = navs.length;
    await realClick("#nav");
    await forge("https://example.org/away");
    const attempt = navs.slice(before).find((n) => n.url.startsWith("https://example.org/"));
    check(`${scheme}: a click on a button: the page's own navigation (location = …) is refused by will-frame-navigate, the frame stays, and a forged open for it is refused`, !!attempt && attempt.prevented && frameOf().url === frameUrlBefore && systemOpened.length === 1, attempt ? `prevented=${attempt.prevented}` : "no event");

    // a real click elsewhere in the app (the panel's own title), then a forged open of a link that is on the page
    await realClick('dialog[data-testid="wm-artifact-page"] h1', false);
    await forge("https://example.com/setup");
    check(`${scheme}: a real click elsewhere in the app can't authorize an open of a link the page offers`, systemOpened.length === 1, JSON.stringify(systemOpened));

    // a real click on a link whose click the page swallowed (no message follows), then a timer in the page that fires after the window
    await realClick("#quiet");
    check(`${scheme}: (setup) a click the page swallowed sends no message, so nothing opened`, systemOpened.length === 1);
    await sleep(1700);
    await forge("https://example.com/quiet");
    check(`${scheme}: a timer after a click (past the window) can't authorize an open`, systemOpened.length === 1, JSON.stringify(systemOpened));

    // Enter on a focused link: the keyboard path (information first: reports whether this Electron lets it through)
    await frameOf().executeJavaScript(`document.getElementById('ext').focus()`, true);
    await sleep(300);
    await wc.debugger.sendCommand("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, text: "\r" });
    await wc.debugger.sendCommand("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
    await sleep(600);
    process.stdout.write(`[wm-pages-electron] ${scheme}: Enter on a focused link: system browser got ${JSON.stringify(systemOpened.slice(1))}\n`);
    check(`${scheme}: Enter on a focused link opens it`, systemOpened.length === 2 && systemOpened[1] === "https://example.com/setup", JSON.stringify(systemOpened));

    // the version picker
    await js(`document.querySelector('dialog[data-testid="wm-artifact-page"] .wm-pver-btn').click()`);
    await sleep(300);
    const menuOpen = await js(`document.querySelector('dialog[data-testid="wm-artifact-page"] .wm-pmenu').matches(':popover-open')`);
    const menuItems = await js(`[...document.querySelectorAll('dialog[data-testid="wm-artifact-page"] .wm-pmenu .wm-pmi')].map((b) => b.textContent)`);
    check(`${scheme}: the version picker opens a popover listing the versions (newest first)`, menuOpen && menuItems.length === 3 && menuItems[0].startsWith("v3 · latest") && menuItems[2].startsWith("v1"), JSON.stringify(menuItems));
    // what changed: the band on the version on screen (v3), and each version's text under its line in the menu, the menu inside the window
    const changed = await js(`(() => { const d = document.querySelector('dialog[data-testid="wm-artifact-page"]'); const b = d.querySelector('.wm-pold'); const m = d.querySelector('.wm-pvers').getBoundingClientRect(); return { band: b?.textContent ?? "", cut: b ? b.scrollWidth > b.clientWidth + 1 : true, texts: d.querySelectorAll('.wm-pvers .wm-pmi-changes').length, inside: m.left >= 0 && m.right <= window.innerWidth && m.bottom <= window.innerHeight }; })()`);
    check(`${scheme}: what changed is under the head (whole) and under each later version in the menu`, /^Changed since v2: Get paid/.test(changed.band) && !changed.cut && changed.texts === 2 && changed.inside, JSON.stringify(changed));
    await shot("version-menu");
    await js(`document.querySelectorAll('dialog[data-testid="wm-artifact-page"] .wm-pmenu .wm-pmi')[1].click()`);
    await until(`!!document.querySelector('dialog[data-testid="wm-artifact-page"] .wm-pold')`, "the older-version band");
    await until(`document.querySelector('dialog[data-testid="wm-artifact-page"] iframe').src.endsWith('${IDS.v2}')`, "v2 in the frame");
    await sleep(900);
    const band = await js(`document.querySelector('dialog[data-testid="wm-artifact-page"] .wm-pold').textContent`);
    const v2Text = frameOf() ? await frameOf().executeJavaScript("document.body.innerText") : "";
    check(`${scheme}: picking v2 shows v2 with a band that says so`, /You’re looking at v2/.test(band) && /Welcome to Envie \(v2\)/.test(v2Text), `${band} / ${v2Text.slice(0, 40).replace(/\n/g, " ")}`);
    await shot("older-version");

    // Share link, on the version shown
    clipboard.writeText("");
    win.focus();
    await js(`[...document.querySelectorAll('dialog[data-testid="wm-artifact-page"] .wm-pbar button')].find((b) => /Share link/.test(b.textContent)).click()`);
    await until(`/Link copied|Couldn.t copy/.test(document.querySelector('dialog[data-testid="wm-artifact-page"] .wm-pshare').textContent)`, "the share outcome");
    const share = await js(`({ text: document.querySelector('dialog[data-testid="wm-artifact-page"] .wm-pshare').textContent, url: document.querySelector('dialog[data-testid="wm-artifact-page"] .wm-pshare input')?.value, open: document.querySelector('dialog[data-testid="wm-artifact-page"] .wm-pshare').matches(':popover-open') })`);
    check(`${scheme}: Share link makes a link, says so, shows it and copies it`, share.open && /^Link copied\. Anyone with it can open this copy of v2 until /.test(share.text) && share.url === "https://demo.example/pages/share-0123456789abcdef" && clipboard.readText() === share.url, `${share.text.slice(0, 70)} · clipboard ${JSON.stringify(clipboard.readText())}`);
    await shot("share");
    await js(`document.querySelector('dialog[data-testid="wm-artifact-page"] .wm-pshare').hidePopover()`);

    // the note
    const to = await js(`document.querySelector('dialog[data-testid="wm-artifact-page"] .wm-pto').textContent`);
    check(`${scheme}: the note says where it goes`, to === "To @product-designer · task #212, as one message", to);
    await js(`(() => { const t = document.querySelector('dialog[data-testid="wm-artifact-page"] textarea'); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(t, 'Shorter headline, please.'); t.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await sleep(200);
    // a slow send, to see the button while it is going
    await js(`(() => { const send = window.api.artifactsSendFeedback; window.api.artifactsSendFeedback = async (a) => { await new Promise((r) => setTimeout(r, 1500)); return send(a); }; })()`);
    const btnBox = () => js(`(() => { const b = document.querySelector('dialog[data-testid="wm-artifact-page"] .wm-pcomposer button[aria-label="Send feedback on this page"], dialog[data-testid="wm-artifact-page"] .wm-pcomposer button[aria-label="Sending…"]'); const r = b.getBoundingClientRect(); return { w: r.width, h: r.height, label: b.getAttribute('aria-label'), busy: b.getAttribute('aria-busy'), disabled: b.disabled, spin: !!b.querySelector('.animate-spin') }; })()`);
    const idle = await btnBox();
    await js(`document.querySelector('dialog[data-testid="wm-artifact-page"] [aria-label="Send feedback on this page"]').click()`);
    await sleep(500);
    const going = await btnBox();
    check(`${scheme}: while it sends, the button spins, says Sending…, keeps its size and can't be pressed`, going.label === "Sending…" && going.busy === "true" && going.disabled && going.spin && Math.abs(going.w - idle.w) < 0.5 && Math.abs(going.h - idle.h) < 0.5, JSON.stringify({ idle, going }));
    await shot("sending");
    await until(`/Sent to @product-designer/.test(document.querySelector('dialog[data-testid="wm-artifact-page"] .wm-pcomposer').textContent)`, "the sent line");
    check(`${scheme}: sending says where it went`, /Sent to @product-designer · task #212\. It started a new round\./.test(await js(`document.querySelector('dialog[data-testid="wm-artifact-page"] .wm-pcomposer').textContent`)));
    await shot("sent");

    // Collapse to the side panel, and back
    await js(`document.querySelector('dialog[data-testid="wm-artifact-page"] button[aria-label="Collapse"]').click()`);
    await sleep(600);
    const side = await js(`(() => { const d = document.querySelector('dialog[data-testid="wm-artifact-page"]'); return { expanded: d.hasAttribute('data-expanded'), width: d.getBoundingClientRect().width }; })()`);
    check(`${scheme}: Collapse shrinks it to the side panel`, !side.expanded && side.width < 600, JSON.stringify(side));
    check(`${scheme}: collapsed to the side, the sidebar is back`, (await mainLeft()) === before0.left, `${await mainLeft()}`);
    const narrowHead = await headParts();
    check(`${scheme}: at the side panel's width nothing in the header overlaps, and it is still one row`, narrowHead.bad.length === 0 && narrowHead.head <= 46, JSON.stringify(narrowHead));
    const sideBand = await js(`(() => { const b = document.querySelector('dialog[data-testid="wm-artifact-page"] .wm-pold'); return { lines: b.children.length, cut: b.scrollWidth > b.clientWidth + 1 || b.scrollHeight > b.clientHeight + 1 }; })()`);
    check(`${scheme}: at the side panel's width both facts are in one band, wrapped, nothing cut`, sideBand.lines === 2 && !sideBand.cut, JSON.stringify(sideBand));
    await shot("collapsed");
    await js(`document.querySelector('dialog[data-testid="wm-artifact-page"] .wm-pver-btn').click()`);
    await sleep(300);
    await shot("collapsed-menu");
    await js(`document.querySelector('dialog[data-testid="wm-artifact-page"] .wm-pvers').hidePopover()`);
    await js(`document.querySelector('dialog[data-testid="wm-artifact-page"] button[aria-label="Expand"]').click()`);
    await sleep(500);
    check(`${scheme}: expanded again, the sidebar goes again`, (await mainLeft()) === 0);
    win.setContentSize(520, 860);
    await sleep(900);
    const small = await headParts();
    check(`${scheme}: in a narrow window nothing in the header overlaps`, small.bad.length === 0 && small.head <= 46, JSON.stringify(small));
    await shot("narrow-window");
    win.setContentSize(1300, 860);
    await sleep(900);

    // Esc while the focus is inside the page (information, not a pass/fail)
    wc.focus();
    await frameOf().executeJavaScript(`window.focus(); document.getElementById('ext').focus(); document.activeElement.id`, true);
    await sleep(300);
    const focusInFrame = await js(`document.activeElement && document.activeElement.tagName === "IFRAME"`);
    wc.sendInputEvent({ type: "keyDown", keyCode: "Escape" });
    wc.sendInputEvent({ type: "keyUp", keyCode: "Escape" });
    await sleep(600);
    process.stdout.write(`[wm-pages-electron] ${scheme}: Esc pressed with the focus ${focusInFrame ? "inside the page" : "NOT inside the page (the app's)"}: the panel is ${(await js(`document.querySelector('dialog[data-testid="wm-artifact-page"]').open`)) ? "still open" : "closed"}\n`);

    await js(`(() => { const d = document.querySelector('dialog[data-testid="wm-artifact-page"]'); if (d.open) d.querySelector('button[aria-label="Close"]').click(); })()`);
    await sleep(700);
    check(`${scheme}: closed, the sidebar is back as it was and nothing was saved`, (await mainLeft()) === before0.left && (await saved()) === before0.saved, JSON.stringify({ left: await mainLeft(), saved: await saved() }));

    // a plain browser-tab load of the page's address
    const tab = new BrowserWindow({ show: false, webPreferences: { sandbox: true } });
    await tab.loadURL(`${BASE}/artifact-pages/${IDS.v3}`);
    const tabText = await tab.webContents.executeJavaScript("document.body.innerText");
    check(`${scheme}: opening the page's address as a plain tab shows a 403, not the page`, /forbidden/.test(tabText) && !/Get paid/.test(tabText), tabText.slice(0, 60));
    tab.destroy();
    win.destroy();
  }
  // ---- the one Notes button: nothing yet, the list open, only questions waiting, adding, at full width and at 480 and 360 ----
  {
    const D = 'dialog[data-testid="wm-artifact-page"]';
    for (const scheme of ["light", "dark"]) {
      for (const [state, asked] of [["nothing", false], ["asked", true]]) {
        nativeTheme.themeSource = scheme;
        const win = new BrowserWindow({ show: true, width: 1300, height: 860, webPreferences: { sandbox: false, contextIsolation: true } });
        const wc = win.webContents;
        installFrameNavigationGuard(wc, () => ({ boxOrigin: new URL(BASE).origin, appUrl: wc.getURL() }));
        await win.loadFile(path.join(ROOT, "out/renderer/index.html"), { search: `demo&desktop&wmpages=${encodeURIComponent(BASE)}` });
        await wc.executeJavaScript(`localStorage.setItem("manta_server", ${JSON.stringify(BASE)})`);
        await new Promise((ok) => { wc.once("did-finish-load", ok); wc.reload(); });
        const js = (code) => wc.executeJavaScript(code);
        const until = async (code, what, ms = 8000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await js(code)) return true; await sleep(100); } check(`(waiting) ${what}`, false, "timed out"); return false; };
        await until(`!!document.querySelector('[data-testid="wm-artifact"][data-id="art_p3"]')`, "the page's row is on Home (notes)");
        // the demo's page always has two spots the agent asks about: none, for "nothing yet"
        if (!asked) await js(`(() => { const get = window.api.artifactsGet; window.api.artifactsGet = async (a) => { const r = await get(a); return r.page ? { ...r, page: { ...r.page, feedback: [] } } : r; }; })()`);
        await js(`document.querySelector('[data-testid="wm-artifact"][data-id="art_p3"] .wm-aact button').click()`);
        await until(`!!document.querySelector('${D}[open] .wm-pnotes-btn')`, "the page panel opens (notes)");
        await sleep(1500);
        const press = async (sel) => { await js(`document.querySelector('${D} ${sel}').click()`); await sleep(700); };
        const button = () => js(`(() => { const b = document.querySelector('${D} .wm-pnotes-btn'); return { name: b.getAttribute('aria-label'), text: b.textContent }; })()`);
        /** `list`: the list is opened at each width (it is placed when it opens). */
        const sizes = async (name, want, list = false) => {
          for (const [size, w] of [["full", 1300], ["480", 480], ["360", 360]]) {
            win.setContentSize(w, 860);
            await sleep(900);
            const got = await button();
            // nothing of the bar overlaps or leaves the panel, and "Done" keeps its word
            const fit = await js(`(() => { const d = document.querySelector('${D}'); const box = d.getBoundingClientRect(); const parts = [...d.querySelectorAll('.wm-sheet-title, .wm-pbar > :is(button, span), .wm-sheet-tools button')].map((e) => e.getBoundingClientRect()).sort((a, b) => a.left - b.left); const word = d.querySelector('.wm-pnotes-btn > span'); return { bad: parts.filter((p, i) => p.left < box.left - 1 || p.right > box.right + 1 || (i > 0 && p.left < parts[i - 1].right - 1)).length, word: Math.round(word?.getBoundingClientRect().width ?? 0) }; })()`);
            check(`${scheme} ${size}: ${name}: the button is named "${want}" and the bar fits`, got.name === want && fit.bad === 0 && (name !== "adding" || fit.word > 10), JSON.stringify({ got, fit }));
            if (list) await press(".wm-pnotes-btn");
            fs.writeFileSync(path.join(OUT, `wm-pages-notes-${name}-${size}-${scheme}.png`), (await wc.capturePage()).toPNG());
            if (list) await press(".wm-pnotes-btn");
          }
          win.setContentSize(1300, 860);
          await sleep(900);
        };
        if (!asked) {
          await sizes("nothing", "Add a note");
          await press(".wm-pnotes-btn");
          await sizes("adding", "Done adding notes");
          await press(".wm-pnotes-btn");
          // one note, then the list with it
          await press(".wm-pnotes-btn");
          await js(`window.dispatchEvent(new MessageEvent("message", { source: document.querySelector('${D} iframe').contentWindow, data: { pin: { x: 120, y: 80, rect: { x: 30, y: 60, w: 300, h: 30 }, anchor: { tag: "p", path: "html > body:nth-of-type(1) > p:nth-of-type(1)", text: "Five short steps", quote: { exact: "Five short steps", prefix: "", suffix: "" }, ox: 0.4, oy: 0.5 } } } }))`);
          await sleep(500);
          await js(`(() => { const t = document.querySelector('${D} dialog.wm-pnote-pop textarea'); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(t, 'Too wordy for a first screen.'); t.dispatchEvent(new Event('input', { bubbles: true })); })()`);
          await sleep(200);
          await press("dialog.wm-pnote-pop .wm-btn-p");
          await press(".wm-pnotes-btn");
          await sizes("list", "Notes, 1 note", true);
        } else {
          await sizes("asked", "Notes, 2 questions from the agent", true);
        }
        win.destroy();
      }
    }
  }
  // ---- app-shaped pages (their own scrolling pane): the last line and the foot bar end up clear of the composer whether or not the document can scroll ----
  {
    for (const [v, locked] of [["v3", true], ["v2", false]]) { fs.rmSync(store.file(IDS[v])); await store.write(IDS[v], shellHtml(locked)); }
    nativeTheme.themeSource = "light";
    const win = new BrowserWindow({ show: true, width: 1300, height: 860, webPreferences: { sandbox: false, contextIsolation: true } });
    const wc = win.webContents;
    installFrameNavigationGuard(wc, () => ({ boxOrigin: new URL(BASE).origin, appUrl: wc.getURL() }));
    await win.loadFile(path.join(ROOT, "out/renderer/index.html"), { search: `demo&desktop&wmpages=${encodeURIComponent(BASE)}` });
    await wc.executeJavaScript(`localStorage.setItem("manta_server", ${JSON.stringify(BASE)})`);
    await new Promise((ok) => { wc.once("did-finish-load", ok); wc.reload(); });
    const js = (code) => wc.executeJavaScript(code);
    const until = async (code, what, ms = 8000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await js(code)) return true; await sleep(100); } check(`(waiting) ${what}`, false, "timed out"); return false; };
    const D = 'dialog[data-testid="wm-artifact-page"]';
    await until(`!!document.querySelector('[data-testid="wm-artifact"][data-id="art_p3"]')`, "the page's row is on Home (shells)");
    await js(`document.querySelector('[data-testid="wm-artifact"][data-id="art_p3"] .wm-aact button').click()`);
    await until(`!!document.querySelector('${D}[open] iframe')`, "the page panel opens (shells)");
    wc.debugger.attach("1.3");
    const lay = () => js(`(() => { const d = document.querySelector('${D}'); const r = (s) => { const b = d.querySelector(s).getBoundingClientRect(); return { left: b.left, top: b.top, bottom: b.bottom }; }; return { frame: r('iframe'), card: r('.wm-pcomposer'), noRoom: d.querySelector('.wm-pview').hasAttribute('data-noroom') }; })()`);
    /** Wait out the answer (and the fallback's own wait), then wheel over the pane to the end of whatever scrolls, as a person does. */
    const toTheEnd = async (id) => {
      await until(`document.querySelector('${D} iframe').src.endsWith('${id}')`, "the version in the frame");
      await sleep(2500);
      const g = await lay();
      for (let i = 0; i < 12; i++) {
        await wc.debugger.sendCommand("Input.dispatchMouseEvent", { type: "mouseWheel", x: Math.round(g.frame.left + 60), y: Math.round(g.frame.top + 200), deltaX: 0, deltaY: 800, button: "none" });
        await sleep(150);
      }
      await sleep(700);
      const frame = wc.mainFrame.framesInSubtree.find((f) => f.url === `${BASE}/artifact-pages/${id}`);
      const p = await frame.executeJavaScript(`(() => { const d = document.documentElement; const b = (id) => document.getElementById(id).getBoundingClientRect().bottom; const box = document.querySelector("manta-end-space"); return { last: b("last"), foot: b("foot"), grown: d.scrollHeight - d.clientHeight, room: box ? box.offsetHeight : null }; })()`);
      return { ...p, last: p.last + g.frame.top, foot: p.foot + g.frame.top, card: g.card.top, frameBottom: g.frame.bottom, noRoom: g.noRoom };
    };
    const shut = await toTheEnd(IDS.v3);
    check("locked shell: the box says nothing, so the frame stops above the composer", shut.noRoom && shut.room === null && shut.frameBottom <= shut.card, JSON.stringify(shut));
    check("locked shell: scrolled to the end, the last line and the foot bar are clear of the composer", shut.last <= shut.card && shut.foot <= shut.card, JSON.stringify(shut));
    fs.writeFileSync(path.join(OUT, "wm-pages-shell-locked-end-light.png"), (await wc.capturePage()).toPNG());
    await js(`document.querySelectorAll('${D} .wm-pmenu .wm-pmi')[1].click()`);
    const open = await toTheEnd(IDS.v2);
    check("open shell: the document grows by the room asked for and no more (what the pane clips isn't counted)", !open.noRoom && open.room > 0 && Math.abs(open.grown - open.room) <= 2, JSON.stringify(open));
    check("open shell: scrolled to the end, the last line and the foot bar are clear of the composer", open.last <= open.card && open.foot <= open.card, JSON.stringify(open));
    fs.writeFileSync(path.join(OUT, "wm-pages-shell-open-end-light.png"), (await wc.capturePage()).toPNG());
    win.destroy();
  }
  // ---- an http box: a Tailscale install (http://<tailnet address>:<port>, which the installer supports), on the machine's own NON-LOOPBACK address (loopback is "potentially trustworthy" to Chromium, which then sends Sec-Fetch-*; a tailnet address is not, and the headers are left off) ----
  // The renderer's CSP allows the http scheme for frames; WHICH http origin is the main process's: the paired box's, exactly. A page and a widget of the paired box render; another http origin is refused (no request
  // reaches it); so is a page or widget address of the paired box's origin under the wrong parent or with a query. Same code path for pages and widgets.
  {
    const http = require("node:http");
    const LAN = Object.values(os.networkInterfaces()).flat().find((i) => i && i.family === "IPv4" && !i.internal)?.address;
    check("http box: the machine has a non-loopback address to serve from", !!LAN, LAN ?? "none");
    if (!LAN) throw new Error("no non-loopback IPv4 address on this machine");
    const WID = "9".repeat(64);
    const seen = [];
    const startHttpBox = (tag) => new Promise((ok) => {
      const srv = http.createServer((req, res) => {
        const p = new URL(req.url, "http://x").pathname;
        seen.push({ tag, path: p, dest: req.headers["sec-fetch-dest"] ?? null, host: req.headers.host });
        if (p.startsWith("/artifact-pages/")) return view(req, res, p);
        if (p.startsWith("/widgets/")) { res.writeHead(200, sandboxedHtmlHeaders(WIDGET_CSP)); res.end(`<!doctype html><body><p id="w">widget from ${tag}</p></body>`); return; }
        res.writeHead(404).end();
      });
      srv.listen(0, LAN, () => ok(srv));
    });
    const paired = await startHttpBox("paired");
    const other = await startHttpBox("other");
    const PAIRED = `http://${LAN}:${paired.address().port}`;
    const OTHER = `http://${LAN}:${other.address().port}`;
    for (const v of ["v1", "v2", "v3"]) { fs.rmSync(store.file(IDS[v])); await store.write(IDS[v], pageHtml(v).replaceAll("${BASE}", PAIRED)); }
    nativeTheme.themeSource = "light";
    const win = new BrowserWindow({ show: true, width: 1300, height: 860, webPreferences: { sandbox: false, contextIsolation: true } });
    const wc = win.webContents;
    const trust = () => ({ boxOrigin: new URL(PAIRED).origin, appUrl: wc.getURL() });
    installFrameNavigationGuard(wc, trust);
    const navs = [];
    wc.on("will-frame-navigate", (e) => navs.push({ url: e.url, prevented: e.defaultPrevented }));
    await win.loadFile(path.join(ROOT, "out/renderer/index.html"), { search: `demo&desktop&wmpages=${encodeURIComponent(PAIRED)}` });
    // the demo's own box address is not this server's, and a page frame loads from the address the app is connected to (`frameAddress`): point the app here
    await win.webContents.executeJavaScript(`localStorage.setItem("manta_server", ${JSON.stringify(PAIRED)})`);
    await new Promise((ok) => { win.webContents.once("did-finish-load", ok); win.webContents.reload(); });
    const js = (code) => wc.executeJavaScript(code);
    const until = async (code, what, ms = 8000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await js(code)) return true; await sleep(100); } check(`(waiting) ${what}`, false, "timed out"); return false; };
    await until(`!!document.querySelector('[data-testid="wm-artifact"][data-id="art_p3"]')`, "the page's row is on Home (http box)");
    await js(`document.querySelector('[data-testid="wm-artifact"][data-id="art_p3"] .wm-aact button').click()`);
    await until(`!!document.querySelector('dialog[data-testid="wm-artifact-page"][open] iframe')`, "the page panel opens (http box)");
    await sleep(1500);
    // (a refused frame can be disposed while it is being listed: one whose url can't be read is not loaded)
    const urlOf = (f) => { try { return f.url; } catch { return null; } };
    const frames = () => wc.mainFrame.framesInSubtree.filter((f) => f !== wc.mainFrame && urlOf(f) !== null);
    const pageFrame = frames().find((f) => urlOf(f).startsWith(`${PAIRED}/artifact-pages/`));
    const pageText = pageFrame ? await pageFrame.executeJavaScript("document.body.innerText") : "";
    const pageReq = seen.find((h) => h.tag === "paired" && h.path.startsWith("/artifact-pages/"));
    process.stdout.write(`[wm-pages-electron] http box ${PAIRED}: the page request reached the box with Sec-Fetch-Dest ${JSON.stringify(pageReq ? pageReq.dest : "(no request)")}, host ${pageReq ? pageReq.host : "-"}\n`);
    check("http box (non-loopback address): a page of the paired http origin renders in the app", /Get paid on time, every month \(v3\)/.test(pageText), pageFrame ? urlOf(pageFrame) : `no frame; frames ${JSON.stringify(frames().map(urlOf))}`);
    fs.writeFileSync(path.join(OUT, "wm-pages-http-box-light.png"), (await wc.capturePage()).toPNG());
    // a widget, framed the way WidgetBody frames it
    const addFrame = (src) => js(`(() => { const f = document.createElement("iframe"); f.setAttribute("sandbox", "allow-scripts"); f.setAttribute("referrerpolicy", "no-referrer"); f.src = ${JSON.stringify(src)}; f.style.cssText = "position:fixed;left:0;bottom:0;width:300px;height:80px;z-index:99999"; document.body.appendChild(f); return true; })()`);
    await addFrame(`${PAIRED}/widgets/${WID}`);
    await sleep(1200);
    const widgetFrame = frames().find((f) => urlOf(f) === `${PAIRED}/widgets/${WID}`);
    check("http box: a widget of the paired http origin renders", !!widgetFrame && /widget from paired/.test(await widgetFrame.executeJavaScript("document.body.innerText")), widgetFrame ? "" : JSON.stringify(frames().map(urlOf)));
    // another http origin (another port: another origin), a page or a widget: no request reaches it and nothing loads
    await addFrame(`${OTHER}/widgets/${WID}`);
    await addFrame(`${OTHER}/artifact-pages/${IDS.v3}`);
    await addFrame(`${PAIRED}/widgets/${WID}?x=1`);
    await addFrame(`${PAIRED}/api/download?path=/etc/passwd`);
    await addFrame("http://example.com/");
    await sleep(1500);
    const refused = navs.filter((n) => n.url.startsWith(OTHER) || n.url.includes("?x=1") || n.url.includes("/api/download") || n.url.startsWith("http://example.com/"));
    check("http box: another http origin, a query on a widget address, another route of the box and an outside site are all refused", refused.length >= 5 && refused.every((n) => n.prevented), JSON.stringify(refused));
    check("http box: nothing reached the other http origin", seen.filter((h) => h.tag === "other").length === 0, JSON.stringify(seen.filter((h) => h.tag === "other")));
    check("http box: none of those frames loaded", frames().filter((f) => { const u = urlOf(f); return u.startsWith(OTHER) || u.includes("?x=1") || u.includes("/api/download") || u.startsWith("http://example.com"); }).length === 0, JSON.stringify(frames().map(urlOf)));
    win.destroy();
    paired.close();
    other.close();
  }
  server.close();
  clearTimeout(watchdog);
  app.exit(failed ? 1 : 0);
}).catch((e) => {
  process.stdout.write(`[wm-pages-electron] FAIL  the script threw: ${e && e.stack ? e.stack : e}\n`);
  app.exit(1);
});

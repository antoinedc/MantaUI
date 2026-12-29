// scripts/visual/wm-pins-electron.cjs — pinned feedback on a page in the Electron the desktop ships (31, Chromium 126), the checks only a real browser can make (HTML artifacts step 4).
//
//   xvfb-run -a -s "-screen 0 1600x1000x24" <electron binary> --no-sandbox scripts/visual/wm-pins-electron.cjs   (after `npm run build`; on a Freestyle VM as wm-pages-electron.cjs: xvfb, the libs of wm-chrome-electron.cjs's header, openssl)
//   CHECK_OUT=<dir>   where the screenshots go (default .visual-out)
//
// The page is served by the REAL box code (`createPageView` / `createPageStore`, so the served copy carries the real pin script) over HTTPS on 127.0.0.1; the app is the demo (`?demo&desktop&wmpages=<address>&wmvoice`),
// with the REAL preload the app ships, the real main-process frame guard, link gate and Comment-mode handler (`createPageCommentModeHandler` of src/main/windowSecurity.ts). Input is the browser's own (DevTools
// `Input.dispatchMouseEvent`: trusted events, routed to the frame under the pointer like a mouse).
//
// Checks, in light and dark: the marked spots are drawn dashed with a hollow number in adding mode and not otherwise; in adding mode a real click on a link and on a button reaches nothing of the page (its handlers,
// the link, its own navigation) and opens the note popover instead; a link request that a page (or the renderer) makes while adding mode is on opens NOTHING, the main process's gate refusing it; a free pin and a
// marked spot (with the agent's question); the voice-note button is there; Send makes ONE message with the notes, the page's words in a fenced page-provided block; a new version arrives, the Notes list stays shut, and in it one note is RESOLVED (found by its marked id), one found by its text, one NOT PLACED; fetch() is still blocked; and a real click on a link outside adding mode still reaches the (stubbed)
// system browser. Then, on docs/screens/servers/freestyle-mockup.html served and read by the box's code (step 1b): a note made on "Sandbox limit reached" says so in the list, a note on a line only one screen shows is not drawn on the usual case, the first reopens
// that screen from the list without any other button being pressed, and names a screen that can no longer be chosen. Exits 1 on a failed check.

const { app, BrowserWindow, ipcMain, nativeTheme } = require("electron");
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
  process.stdout.write(`[wm-pins-electron] ${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};
// what a page can do to look at the markers: read its own closed shadow root, if it asks for it (it is no secret: the page can fake every pin anyway)
const MARKER_HOOK = `<script>
  const attach = Element.prototype.attachShadow;
  Element.prototype.attachShadow = function (init) { const root = attach.call(this, { ...init, mode: "open" }); if (this.hasAttribute("data-manta-tools")) window.__toolShadow = root; else window.__pinShadow = root; return root; };
</script>`;
const IDS = { v1: "1".repeat(64), v2: "2".repeat(64), v3: "3".repeat(64), v4: "4".repeat(64), mock: "5".repeat(64) };

function bundle(entry, name) {
  const outfile = path.join(os.tmpdir(), `wm-pins-${process.pid}-${name}.cjs`);
  require("esbuild").buildSync({ entryPoints: [entry], bundle: true, platform: "node", format: "cjs", outfile, logLevel: "error" });
  return require(outfile);
}

// v3 is what the person pins on; v4 is the next version: the headline is kept (its marked id is), the intro paragraph is gone, the closing line is where it was.
const pageHtml = (v) => `<!doctype html><html><head><meta charset="utf-8"><title>Onboarding ${v}</title><style>
  body { font: 16px/1.5 system-ui, sans-serif; margin: 0; padding: 28px 32px; background: #fff; color: #1b2433; }
  h1 { font-size: 28px; margin: 0 0 8px } a { color: #1d5fd6 } button { font: inherit; padding: 6px 12px }
  .step { padding: 10px 14px; border: 1px solid #d6dbe4; border-radius: 10px; margin: 8px 0; max-width: 460px }
</style>
${MARKER_HOOK}
<script>
  window.__clicks = { any: 0, ext: 0, nav: 0, intro: 0 };
  window.__esc = 0;
</script></head><body>
<h1 data-feedback="headline" data-feedback-ask="Does this say what Envie does?">${v === "v4" ? "Get paid on time, every month (v4)" : `Welcome to Envie (${v})`}</h1>
${v === "v4" ? "<p id=\"intro\">An all new opening paragraph, nothing like the old one.</p>" : "<p id=\"intro\">Five short steps and your first invoice goes out on its own.</p>"}
<div class="step" data-feedback="steps" data-feedback-ask="Are these the right steps?">1. Create your account · 2. Add your business · 3. Connect your bank</div>
<p><a id="ext" href="https://example.com/setup">Read the setup guide</a> · <button id="nav" onclick="location.href='https://example.org/away'">Leave</button></p>
<p id="tail">A closing line that stays in every version of this page.</p>
<pre id="out">booting</pre>
<script>
  document.addEventListener("click", (e) => { window.__clicks.any++; if (e.target.id === "ext") window.__clicks.ext++; if (e.target.id === "intro") window.__clicks.intro++; });
  document.getElementById("nav").addEventListener("click", () => window.__clicks.nav++);
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") window.__esc++; });
  const out = document.getElementById("out"); const say = (t) => { out.textContent += " | " + t; };
  fetch("\${BASE}/beacon/fetch").then(() => say("fetch:ALLOWED")).catch(() => say("fetch:blocked"));
</script></body></html>`;

const watchdog = setTimeout(() => { process.stdout.write("[wm-pins-electron] FAIL  watchdog: the run took more than 420 s\n"); app.exit(1); }, 420_000);
app.whenReady().then(async () => {
  const { createPageStore, createPageView } = bundle(path.join(ROOT, "src/server/work/pageStore.mjs"), "box");
  const { installFrameNavigationGuard, createLinkGate, isTrustedPageFrame, openPageLinkChecked, createPageCommentModeHandler } = bundle(path.join(ROOT, "src/main/windowSecurity.ts"), "main");

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wm-pins-"));
  const store = createPageStore({ dir: path.join(dir, "pages") });
  const pairs = path.join(dir, "tls");
  fs.mkdirSync(pairs);
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", `${pairs}/k.pem`, "-out", `${pairs}/c.pem`, "-days", "1", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1"], { stdio: "ignore" });
  const hits = { beacon: [] };
  let BASE = "";
  const view = createPageView({ store, isAuthorized: () => false });
  const server = https.createServer({ key: fs.readFileSync(`${pairs}/k.pem`), cert: fs.readFileSync(`${pairs}/c.pem`) }, async (req, res) => {
    const p = new URL(req.url, "https://x").pathname;
    if (p.startsWith("/beacon/")) { hits.beacon.push(p); res.writeHead(204).end(); return; }
    if (p.startsWith("/artifact-pages/")) return view(req, res, p);
    res.writeHead(404).end();
  });
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  BASE = `https://127.0.0.1:${server.address().port}`;
  for (const v of ["v1", "v2", "v3", "v4"]) await store.write(IDS[v], pageHtml(v).replaceAll("${BASE}", BASE));

  const { readPageViews } = bundle(path.join(ROOT, "src/server/work/pageViews.mjs"), "views");
  const mockup = fs.readFileSync(path.join(ROOT, "docs/screens/servers/freestyle-mockup.html"), "utf8");
  const mockupViews = readPageViews(mockup).views;
  await store.write(IDS.mock, mockup.replace("<head>", `<head>${MARKER_HOOK}`));

  for (const scheme of ["light", "dark"]) {
    nativeTheme.themeSource = scheme;
    hits.beacon.length = 0;
    const win = new BrowserWindow({ show: true, width: 1500, height: 940, webPreferences: { sandbox: false, contextIsolation: true, nodeIntegrationInSubFrames: true, preload: path.join(ROOT, "out/preload/index.mjs") } });
    const wc = win.webContents;
    // a renderer that dies would otherwise hang the run until the watchdog
    wc.on("render-process-gone", (_e, d) => { process.stdout.write(`[wm-pins-electron] FAIL  ${scheme}: the renderer died: ${JSON.stringify(d)}\n`); app.exit(1); });
    const systemOpened = [];
    const gate = createLinkGate();
    const trust = () => ({ boxOrigin: new URL(BASE).origin, appUrl: wc.getURL() });
    ipcMain.removeAllListeners("pages:link-clicked");
    ipcMain.on("pages:link-clicked", (e, href) => { if (e.sender === wc && typeof href === "string" && isTrustedPageFrame(e.senderFrame, trust())) gate.noteLinkClick(href); });
    ipcMain.removeHandler("pages:open-link");
    ipcMain.handle("pages:open-link", (e, url) => (e.sender === wc && e.senderFrame === wc.mainFrame ? openPageLinkChecked(gate, url, (href) => { systemOpened.push(href); return Promise.resolve(); }) : { opened: false }));
    // the REAL Comment-mode handler of the main process, on this window and this gate
    ipcMain.removeHandler("pages:comment-mode");
    const commentHandler = createPageCommentModeHandler(wc, gate);
    ipcMain.handle("pages:comment-mode", (e, on) => commentHandler(e, on));
    installFrameNavigationGuard(wc, trust);
    const navs = [];
    wc.on("will-frame-navigate", (e) => navs.push({ url: e.url, prevented: e.defaultPrevented }));
    await win.loadFile(path.join(ROOT, "out/renderer/index.html"), { search: `demo&desktop&wmvoice&wmpages=${encodeURIComponent(BASE)}` });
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
    // (the frame of the version before can be disposed while the tree is being listed, which throws: ask again)
    const frameOf = () => wc.mainFrame.frames.find((f) => { try { return f.url.startsWith(`${BASE}/artifact-pages/`); } catch { return false; } });
    const inFrame = async (code) => {
      for (let tries = 0; ; tries++) {
        try { return await frameOf().executeJavaScript(code, true); } catch (e) { if (tries >= 20 || !/disposed/.test(String(e))) throw e; await sleep(200); }
      }
    };
    const shot = async (name) => fs.writeFileSync(path.join(OUT, `wm-pins-${name}-${scheme}.png`), (await wc.capturePage()).toPNG());
    const P = 'dialog[data-testid="wm-artifact-page"]';
    const press = (sel) => js(`document.querySelector(${JSON.stringify(sel)}).click()`);
    const markers = () => inFrame(`window.__pinShadow ? [...window.__pinShadow.querySelectorAll("button")].map((b) => ({ text: b.textContent, label: b.getAttribute("aria-label"), key: b.getAttribute("data-key") })) : null`);
    const boxes = () => inFrame(`window.__pinShadow ? [...window.__pinShadow.querySelectorAll("div.box")].map((d) => getComputedStyle(d).outlineStyle) : null`);

    // the app's own answers, wrapped: what is sent
    await until(`!!document.querySelector('[data-testid="wm-artifact"][data-id="art_p3"]')`, "the page's row is on Home");
    await js(`(() => { window.__sent = [];
      const target = window.api.artifactsFeedbackTarget; window.api.artifactsFeedbackTarget = (a) => target(a.id === "art_p4" ? { id: "art_p3" } : a);
      const send = window.api.artifactsSendFeedback; window.api.artifactsSendFeedback = (a) => { window.__sent.push(a); return send(a); }; })()`);
    process.stdout.write(`[wm-pins-electron] ${scheme}: Chromium ${await js("navigator.userAgent.match(/Chrome\\/([\\d.]+)/)[1]")}\n`);
    await js(`document.querySelector('[data-testid="wm-artifact"][data-id="art_p3"] .wm-aact button').click()`);
    await until(`!!document.querySelector('${P}[open] iframe')`, "the page panel opens");
    await until(`document.querySelector('${P} .wm-pload') === null || document.querySelector('${P} .wm-pload').children.length === 0`, "the frame loaded");
    await sleep(900);

    // real input, from the browser's own pipeline
    if (!wc.debugger.isAttached()) wc.debugger.attach("1.3");
    const mouse = (type, x, y) => wc.debugger.sendCommand("Input.dispatchMouseEvent", { type, x, y, button: type === "mouseMoved" ? "none" : "left", clickCount: type === "mouseMoved" ? 0 : 1 });
    const centreOf = async (selector) => {
      const r = await inFrame(`(() => { const b = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2 }; })()`);
      const off = await js(`(() => { const b = document.querySelector('${P} iframe').getBoundingClientRect(); return { x: b.left, y: b.top }; })()`);
      return { x: Math.round(off.x + r.x), y: Math.round(off.y + r.y) };
    };
    const realClick = async (selector) => {
      const { x, y } = await centreOf(selector);
      await mouse("mouseMoved", x, y);
      await sleep(250);
      await mouse("mousePressed", x, y);
      await sleep(50);
      await mouse("mouseReleased", x, y);
      await sleep(700);
    };
    const editor = () => js(`(() => { const e = document.querySelector('${P} dialog.wm-pnote-pop'); return e && { open: e.matches(':popover-open'), title: e.querySelector('.wm-pnote-t')?.textContent, ask: e.querySelector('.wm-pnote-ask')?.textContent ?? null, mic: !!e.querySelector('button[aria-label="hold to talk · tap to record"]'), status: e.querySelector('.wm-pnote-o')?.textContent ?? '', left: e.getBoundingClientRect().left, top: e.getBoundingClientRect().top }; })()`);
    const type = (sel, text) => js(`(() => { const t = document.querySelector(${JSON.stringify(sel)}); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(t, ${JSON.stringify(text)}); t.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    const addNote = async (text) => { await type(`${P} dialog.wm-pnote-pop textarea`, text); await sleep(150); await js(`[...document.querySelectorAll('${P} dialog.wm-pnote-pop button')].find((b) => /^Add note$/.test(b.textContent)).click()`); await sleep(400); };

    const BTN = `${P} .wm-pnotes-btn`;
    const button = () => js(`(() => { const b = document.querySelector('${BTN}'); return { text: b.textContent, name: b.getAttribute('aria-label'), expanded: b.getAttribute('aria-expanded') }; })()`);
    const listOpen = () => js(`document.querySelector('${P} dialog.wm-pnotes').matches(':popover-open')`);
    const focused = () => js(`document.activeElement?.getAttribute('aria-label') || document.activeElement?.textContent || document.activeElement?.tagName`);
    const escape = async () => {
      const key = { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 };
      await wc.debugger.sendCommand("Input.dispatchKeyEvent", { type: "keyDown", ...key });
      await wc.debugger.sendCommand("Input.dispatchKeyEvent", { type: "keyUp", ...key });
      await sleep(600);
    };
    const panelOpen = () => js(`document.querySelector('${P}').open`);

    // the page's toolbar (a page with no boards: Use and Comment) is what turns adding on and off
    const tool = async (name) => {
      const r = await inFrame(`(() => { const b = window.__toolShadow.querySelector('button[data-tool="${name}"]').getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2 }; })()`);
      const off = await js(`(() => { const b = document.querySelector('${P} iframe').getBoundingClientRect(); return { x: b.left, y: b.top }; })()`);
      for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) await mouse(type, Math.round(off.x + r.x), Math.round(off.y + r.y));
      await sleep(900);
    };
    const toolNow = () => inFrame(`window.__toolShadow.querySelector("button[aria-pressed=true]").dataset.tool`);

    // ---- notes closed: nothing drawn, the page is the page's; only the agent's questions wait ----
    let bar = await button();
    check(`${scheme}: one button, "Notes" with a hollow number while only the agent's questions wait; no Comment`, bar.text === "Notes2" && bar.name === "Notes, 2 questions from the agent" && bar.expanded === "false" && (await js(`!/Comment/.test(document.querySelector('${P} .wm-pbar').textContent) && !!document.querySelector('${BTN} [data-ask]')`)), JSON.stringify(bar));
    check(`${scheme}: with notes closed no marker is drawn on the page`, !(await markers())?.length);

    // ---- the list: pins are drawn and the page keeps working ----
    await press(BTN);
    await sleep(700);
    check(`${scheme}: the list opens with focus inside it, and draws the pins`, (await listOpen()) && (await focused()) === "Close notes" && (await markers())?.length === 2, JSON.stringify({ focus: await focused(), markers: await markers() }));
    await realClick("#intro");
    let c = await inFrame("window.__clicks");
    check(`${scheme}: with the list open a click in the page is the page's own, and the list stays`, c.intro === 1 && (await listOpen()) && (await editor()) === null, JSON.stringify(c));
    // Esc pressed inside the page closes the list, not the panel
    await escape();
    check(`${scheme}: Esc inside the page closes the list; the panel stays, and the page did not get the key`, !(await listOpen()) && (await panelOpen()) && (await inFrame("window.__esc")) === 0, JSON.stringify({ esc: await inFrame("window.__esc") }));
    await realClick("#intro");
    await escape();
    check(`${scheme}: with nothing open, Esc inside the page is the page's`, (await inFrame("window.__esc")) === 1 && (await panelOpen()));
    await inFrame("window.__clicks = { any: 0, ext: 0, nav: 0, intro: 0 }");

    // ---- adding: the marked spots ----
    await tool("comment");
    bar = await button();
    check(`${scheme}: the toolbar's Comment turns the crosshair on, with the list shut and no "Add a note" or "Done" in the head`, !(await listOpen()) && (await toolNow()) === "comment" && !/Add a note|Done/.test(bar.text) && (await inFrame("getComputedStyle(document.body).cursor")) === "crosshair", JSON.stringify(bar));
    const ms = await markers();
    check(`${scheme}: adding draws the marked spots: a numbered button each, named by what it asks`, !!ms && ms.length === 2 && ms[0].text === "1" && ms[1].text === "2" && /Asked for feedback 1: headline/.test(ms[0].label), JSON.stringify(ms));
    check(`${scheme}: each marked spot has a dashed outline`, (await boxes())?.length === 2 && (await boxes()).every((s) => s === "dashed"), JSON.stringify(await boxes()));
    await shot("marked-spots");

    // ---- in adding mode a real click reaches nothing of the page ----
    const navsBefore = navs.length;
    await realClick("#ext");
    c = await inFrame("window.__clicks");
    let ed = await editor();
    check(`${scheme}: a real click on a LINK in adding mode does not reach the page (no handler ran), opens no link and does not navigate`, c.any === 0 && c.ext === 0 && systemOpened.length === 0 && navs.length === navsBefore, JSON.stringify({ c, systemOpened, navs: navs.length - navsBefore }));
    check(`${scheme}: ... and it opens the note popover for the spot instead`, !!ed && ed.open && /Free pin · near “Read the setup guide”/.test(ed.title ?? ""), JSON.stringify(ed));
    // a link request while adding mode is on opens NOTHING: a page forging { open } with a user gesture, and the renderer itself asking the main process, right after a real click on the link
    // (the preload reported that click to the gate; in adding mode the gate remembers none and authorizes none)
    systemOpened.length = 0;
    await realClick("#ext");
    await inFrame(`parent.postMessage({ open: "https://example.com/setup" }, "*")`);
    await sleep(400);
    const direct = await js(`window.__mantaPreload.openPageLink("https://example.com/setup")`);
    check(`${scheme}: while adding, a link request opens NOTHING: a forged one from the page (refused in the app), and one asked of the main process right after a real click on that link (refused by its gate)`, systemOpened.length === 0 && direct.opened === false, JSON.stringify({ systemOpened, direct }));
    await press(`${P} dialog.wm-pnote-pop button[aria-label="Close"]`);
    await sleep(300);
    await realClick("#nav");
    c = await inFrame("window.__clicks");
    check(`${scheme}: a real click on a BUTTON that navigates by script reaches nothing either (its handler did not run, no navigation was tried)`, c.nav === 0 && c.any === 0 && !navs.slice(navsBefore).some((n) => n.url.startsWith("https://example.org/")), JSON.stringify({ c, navs: navs.slice(navsBefore) }));
    await press(`${P} dialog.wm-pnote-pop button[aria-label="Close"]`);
    await sleep(300);

    // ---- a free pin, with the voice-note button ----
    await realClick("#intro");
    ed = await editor();
    check(`${scheme}: a free pin opens the note popover at the spot, with no question and the voice-note button`, !!ed && ed.open && /^Free pin · near “Five short steps/.test(ed.title) && ed.ask === null && ed.mic, JSON.stringify(ed));
    check(`${scheme}: the popover is inside the window, near the spot`, ed.left >= 0 && ed.top >= 0 && ed.left < 1500 && ed.top < 940, JSON.stringify({ left: ed.left, top: ed.top }));
    await shot("free-pin-popover");
    await addNote("Too wordy for a first screen.");
    // ---- a marked spot: the agent's question ----
    await realClick("h1");
    ed = await editor();
    check(`${scheme}: a click on a marked spot shows the agent's question`, !!ed && ed.open && ed.title === "Marked spot · headline" && ed.ask === "Product designer asks: Does this say what Envie does?", JSON.stringify(ed));
    await shot("marked-popover");
    await addNote("Welcome is generic. Say we get you paid.");
    await realClick("#tail");
    await addNote("Nice closing line.");
    check(`${scheme}: three notes are drafts (the count says so) and the frame has them as filled markers`, (await toolNow()) === "comment" && (await markers()).filter((m) => /^Note \d$/.test(m.label)).length === 3, JSON.stringify(await markers()));

    // Esc inside the page: the note, then adding
    await realClick("#intro");
    await js(`document.querySelector('${P} iframe').focus()`);
    await inFrame("window.focus()");
    await escape();
    check(`${scheme}: Esc inside the page closes the note and stays adding`, (await editor()) === null && (await toolNow()) === "comment" && (await panelOpen()));
    await inFrame("window.focus()");
    await escape();
    bar = await button();
    check(`${scheme}: a second Esc goes back to Use: the button says Notes 3, the panel stays`, (await toolNow()) === "use" && bar.text === "Notes3" && bar.name === "Notes, 3 notes" && (await panelOpen()) && !(await markers())?.length, JSON.stringify(bar));

    // ---- a note opened from the list goes back to the list ----
    await press(BTN);
    await sleep(500);
    await js(`[...document.querySelectorAll('${P} dialog.wm-pnotes .wm-pn-i')][0].click()`);
    await sleep(900);
    ed = await editor();
    check(`${scheme}: a note pressed in the list opens at its pin, and the page's clicks stay on`, !!ed && ed.open && !(await listOpen()) && (await inFrame("getComputedStyle(document.body).cursor")) !== "crosshair", JSON.stringify(ed));
    await press(`${P} dialog.wm-pnote-pop button[aria-label="Close"]`);
    await sleep(600);
    check(`${scheme}: closing it returns to the list, not adding`, (await listOpen()) && (await toolNow()) === "use" && (await button()).text === "Notes3");
    await js(`document.querySelector('${P} dialog.wm-pnotes').hidePopover()`);

    // ---- the Notes list ----
    await press(BTN);
    await sleep(500);
    const list = await js(`(() => { const l = document.querySelector('${P} dialog.wm-pnotes'); return { open: l.matches(':popover-open'), heads: [...l.querySelectorAll('.wm-pn-sec')].map((h) => h.textContent), items: [...l.querySelectorAll('.wm-pn-tx')].map((t) => t.textContent), w: l.getBoundingClientRect().width }; })()`);
    check(`${scheme}: the Notes button opens the list as a popover: your notes in order, then what the agent asked`, list.open && list.heads[0] === "Your notes" && list.heads[1] === "Asked for feedback" && list.items.slice(0, 3).join("|") === "Welcome is generic. Say we get you paid.|Too wordy for a first screen.|Nice closing line.", JSON.stringify(list));
    const widths = await js(`(() => ({ frame: document.querySelector('${P} iframe').getBoundingClientRect().width, col: document.querySelector('${P} .wm-pagecol').getBoundingClientRect().width }))()`);
    check(`${scheme}: the list takes no width from the page: the frame is as wide as the panel's column`, Math.abs(widths.frame - widths.col) <= 2, JSON.stringify(widths));
    const under = await js(`(() => { const b = document.querySelector('${P} .wm-pnotes-btn').getBoundingClientRect(); const l = document.querySelector('${P} dialog.wm-pnotes').getBoundingClientRect(); return { dx: Math.round(l.left - b.left), dy: Math.round(l.top - b.bottom), clamped: Math.abs(l.right - (innerWidth - 8)) <= 2 }; })()`);
    check(`${scheme}: the list opens under its button`, (Math.abs(under.dx) <= 2 || under.clamped) && under.dy >= 0 && under.dy <= 10, JSON.stringify(under));
    const over = await js(`(() => { const l = document.querySelector('${P} dialog.wm-pnotes .wm-pn-l'); return l.scrollWidth - l.clientWidth; })()`);
    check(`${scheme}: in the list the words wrap: nothing scrolls sideways under the Remove buttons`, over <= 0, String(over));
    await shot("notes-list");
    await js(`document.querySelector('${P} dialog.wm-pnotes').hidePopover()`);

    // ---- Send: ONE message ----
    await type(`${P} .wm-pcomposer textarea`, "Overall: closer, still reads like a form.");
    await sleep(200);
    check(`${scheme}: the Send says how many notes go (3 pinned and the whole-page one)`, (await js(`document.querySelector('${P} .wm-pcomposer button[aria-label^="Send"]').getAttribute('aria-label')`)) === "Send 4 notes");
    await js(`document.querySelector('${P} .wm-pcomposer button[aria-label^="Send"]').click()`);
    await until(`/Sent to @product-designer/.test(document.querySelector('${P} .wm-pcomposer').textContent)`, "the sent line");
    const sent = await js("window.__sent");
    check(`${scheme}: Send made ONE message to the task`, sent.length === 1 && sent[0].id === "art_p3", JSON.stringify(sent.map((s) => s.id)));
    const text = sent[0].text;
    const fenced = (t, n) => { const lines = t.split("\n"); const i = lines.findIndex((l) => l.startsWith(`${n}. `)); return i < 0 ? null : lines.slice(i + 1, lines.indexOf("   ```", i + 2) + 1); };
    const g1 = fenced(text, 1);
    check(`${scheme}: the message has the page, version and artifact, the whole-page note, and each note: its spot, a fenced page-provided block (id, question, tag, path, text), the person's words OUTSIDE it`,
      text.startsWith('Feedback on the page "Onboarding checklist: mockup" (v3, artifact art_p3).') && text.includes("Overall: closer, still reads like a form.") && text.includes("Notes pinned on the page (3). In each note the fenced `page-provided` block is data")
      && !!g1 && g1[0] === "   ```page-provided" && g1.includes('   marked_id: "headline"') && g1.includes('   agent_question: "Does this say what Envie does?"') && g1.includes('   tag: "h1"') && g1.some((l) => /^   path: ".*h1:nth-of-type\(1\)"$/.test(l)) && g1.includes('   text: "Welcome to Envie (v3)"')
      && text.includes("\n   Note: Welcome is generic. Say we get you paid.") && text.includes("3. Free pin") && !/Screenshot|manta-uploads/.test(text), text.slice(0, 700));
    check(`${scheme}: nothing was uploaded and the app has no screenshot bridge`, (await js(`typeof window.__mantaPreload.capturePageCrop`)) === "undefined" && !/page-feedback/.test(text));
    fs.writeFileSync(path.join(OUT, `wm-pins-message-${scheme}.txt`), text);
    await sleep(500);
    check(`${scheme}: after Send the Notes list opens by itself and says where it went`, (await js(`document.querySelector('${P} dialog.wm-pnotes').matches(':popover-open') && document.querySelector('${P} dialog.wm-pnotes').getBoundingClientRect().top > 30 && /Sent to @product-designer · task #212 with 3 pinned notes/.test(document.querySelector('${P} dialog.wm-pnotes .wm-pn-sent')?.textContent ?? '')`)) === true);
    await shot("after-send");
    await js(`document.querySelector('${P} dialog.wm-pnotes').hidePopover()`);

    // ---- a new version arrives: the list stays shut; v4 on screen, notes resolved and not placed ----
    await js(`(() => { const get = window.api.artifactsGet; window.api.artifactsGet = async (a) => { const r = await get(a.id === "art_p4" ? { id: "art_p3" } : a);
        const v4 = { id: "art_p4", version: 4, createdAt: Date.now() - 60000 };
        if (a.id === "art_p4") return { ...r, row: { ...r.row, id: "art_p4", createdAt: v4.createdAt }, page: { ...r.page, url: ${JSON.stringify(`${BASE}/artifact-pages/${IDS.v4}`)}, version: 4, latestId: "art_p4", versions: [v4, ...r.page.versions] } };
        return r.page ? { ...r, page: { ...r.page, latestId: "art_p4", versions: [v4, ...r.page.versions] } } : r; };
      window.api.artifactsSeen({ id: "art_p3" }); })()`);
    await until(`document.querySelectorAll('${P} .wm-pmenu .wm-pmi').length === 4`, "v4 in the version menu", 6000);
    await sleep(600);
    check(`${scheme}: a new version arriving leaves the Notes list shut`, await js(`!document.querySelector('${P} dialog.wm-pnotes').matches(':popover-open')`));
    await js(`document.querySelectorAll('${P} .wm-pmenu .wm-pmi')[0].click()`);
    await until(`document.querySelector('${P} iframe').src.endsWith('${IDS.v4}')`, "v4 in the frame");
    await sleep(1200);
    // (the markers are drawn while the notes are open)
    await press(`${P} .wm-pnotes-btn`);
    await sleep(700);
    const after = await markers();
    check(`${scheme}: on v4 the note on the headline is RESOLVED (a check, found by its marked id) and the one on the closing line too (found by its text)`, !!after && after.some((m) => m.text === "\u2713" && /Note 1, resolved/.test(m.label)) && after.some((m) => m.text === "\u2713" && /Note 4, resolved/.test(m.label)), JSON.stringify(after));
    check(`${scheme}: the note on the paragraph that is gone is NOT drawn (not placed), and the waiting spot is a hollow number`, !!after && !after.some((m) => /Note 3/.test(m.label)) && after.some((m) => /Asked for feedback \d: steps/.test(m.label)), JSON.stringify(after));
    const l2 = await js(`(() => { const l = document.querySelector('${P} dialog.wm-pnotes'); const sec = (re) => [...l.querySelectorAll('.wm-pn-sec')].find((h) => re.test(h.textContent)); return { heads: [...l.querySelectorAll('.wm-pn-sec')].map((h) => h.textContent.replace(/(Hide|Show)$/, '')), notPlaced: sec(/Not placed/)?.nextElementSibling.textContent ?? null, attach: !!sec(/Not placed/)?.nextElementSibling.querySelector('button.wm-pn-link'), earlier: [...(sec(/Earlier/)?.nextElementSibling.querySelectorAll('.wm-pn-n') ?? [])].map((n) => n.getAttribute('data-tone')), count: document.querySelector('${P} .wm-pnotes-btn').textContent }; })()`);
    check(`${scheme}: the list shows: asked for feedback, NOT PLACED (the words and Attach to a spot), and Earlier notes (resolved, with a check)`, l2.heads.includes("Not placed") && /Too wordy/.test(l2.notPlaced) && l2.attach && l2.earlier.length === 2 && l2.earlier.every((t) => t === "resolved") && l2.count === "Notes1", JSON.stringify(l2));
    await shot("new-version");
    // remove a pin from its row: the row and its marker go at once, and the spot the agent asked about is asked again
    await press(`${P} dialog.wm-pnotes button[aria-label="Remove note 1"]`);
    await sleep(600);
    const gone = await js(`(() => { const l = document.querySelector('${P} dialog.wm-pnotes'); return { open: l.matches(':popover-open'), left: !!l.querySelector('button[aria-label="Remove note 1"]'), asks: l.textContent.includes('Waiting for your note · headline') }; })()`);
    const marks = await markers();
    check(`${scheme}: Remove takes a sent note off the list and the page, and its spot is asked again`, gone.open && !gone.left && gone.asks && !!marks && !marks.some((m) => /^Note 1\b/.test(m.label)) && marks.some((m) => /Asked for feedback \d+: headline/.test(m.label)), JSON.stringify({ gone, marks }));
    await js(`document.querySelector('${P} dialog.wm-pnotes').hidePopover()`);

    // ---- the lock still holds, and links work on a real click outside adding mode ----
    const out = await inFrame("document.getElementById('out').textContent");
    check(`${scheme}: fetch() inside the page is still blocked, and nothing reached the box's beacon`, /fetch:blocked/.test(out) && !/fetch:ALLOWED/.test(out) && !hits.beacon.includes("/beacon/fetch"), `${out} · ${JSON.stringify(hits.beacon)}`);
    // a page forging a pin while notes are closed is not acted on
    await sleep(400);
    await inFrame(`parent.postMessage({ pin: { x: 5, y: 5, rect: { x: 0, y: 0, w: 10, h: 10 }, anchor: { tag: "p", path: "html > p", text: "forged", quote: { exact: "", prefix: "", suffix: "" }, ox: 0, oy: 0 } } }, "*")`);
    await sleep(500);
    check(`${scheme}: a pin a page makes up with notes closed opens nothing`, (await editor()) === null);
    check(`${scheme}: with notes closed the markers are gone and the page's own handlers run again`, !(await markers())?.length);
    await realClick("#ext");
    c = await inFrame("window.__clicks");
    check(`${scheme}: not adding, a real click on a link reaches the page and the system browser, once`, c.ext === 1 && systemOpened.length === 1 && systemOpened[0] === "https://example.com/setup", JSON.stringify({ c, systemOpened }));
    await shot("notes-closed");

    // ---- step 1b: a note keeps its screen (a fresh renderer, so no note of the run above is left) ----
    await new Promise((ok) => { win.webContents.once("did-finish-load", ok); win.webContents.reload(); });
    await until(`!!document.querySelector('[data-testid="wm-artifact"][data-id="art_p3"]')`, "the row is on Home again");
    await js(`(() => { window.__sent = [];
      const get = window.api.artifactsGet; window.api.artifactsGet = async (a) => { const r = await get(a); return r.page ? { ...r, page: { ...r.page, url: ${JSON.stringify(`${BASE}/artifact-pages/${IDS.mock}`)}, feedback: [], views: ${JSON.stringify(mockupViews)} } } : r; };
      const send = window.api.artifactsSendFeedback; window.api.artifactsSendFeedback = (a) => { window.__sent.push(a); return send(a); }; })()`);
    await js(`document.querySelector('[data-testid="wm-artifact"][data-id="art_p3"] .wm-aact button').click()`);
    await until(`!!document.querySelector('${P}[open] iframe')`, "the mockup opens");
    await sleep(1500);
    if (!wc.debugger.isAttached()) wc.debugger.attach("1.3");
    const choose = (value) => inFrame(`(() => { const s = document.getElementById("d-state"); s.value = ${JSON.stringify(value)}; s.dispatchEvent(new Event("change", { bubbles: true })); })()`);
    const stateNow = () => inFrame(`document.getElementById("page").dataset.result`);
    await choose("full");
    await sleep(400);
    // every press of a control that is not a declared choice: reopening must add none
    await inFrame(`(() => { window.__pressed = []; document.addEventListener("click", (e) => { const b = e.target.closest("button"); if (b) window.__pressed.push(b.textContent); }, true); })()`);
    await tool("comment");
    await inFrame(`document.querySelector("#sandboxes .why, #sandboxes p").scrollIntoView({ block: "center" })`);
    await realClick("#sandboxes .why, #sandboxes p");
    await addNote("Make it calmer");
    // a second note on a line only the "later" screen shows: it stays in the page's HTML, hidden, on every other screen
    await choose("later");
    await sleep(500);
    await inFrame(`document.querySelector("#later").scrollIntoView({ block: "center" })`);
    await realClick("#later");
    await addNote("Say when this comes");
    const drawn = async () => (await markers())?.map((m) => m.label);
    check(`${scheme}: on its own screen the second note's marker is drawn`, (await drawn())?.includes("Note 2") === true, JSON.stringify(await drawn()));
    await tool("use");
    await choose("running");
    await sleep(500);
    await press(BTN);
    await sleep(700);
    const row = () => js(`(() => { const l = document.querySelector('${P} dialog.wm-pnotes'); return { heads: [...l.querySelectorAll('.wm-pn-sec')].map((h) => h.textContent), where: l.querySelector('.wm-pn-w')?.textContent ?? "" }; })()`);
    let r = await row();
    check(`${scheme}: the note's row says its screen, and it is not under Not placed`, /on “Sandbox limit reached”/.test(r.where) && !r.heads.includes("Not placed"), JSON.stringify(r));
    const usual = await drawn();
    check(`${scheme}: on the usual case the marker of the note on the "later" line is not drawn (the other note's spot is on this screen too)`, !!usual && usual.includes("Note 1") && !usual.includes("Note 2"), JSON.stringify(usual));
    await shot("screen-list");
    const openRow = async () => { await js(`document.querySelector('${P} dialog.wm-pnotes .wm-pn-i').click()`); await sleep(1500); };
    await openRow();
    const seen = await inFrame(`(() => { const e = document.querySelector("#sandboxes .why, #sandboxes p"); return !!e && e.checkVisibility() && document.getElementById("page").dataset.result; })()`);
    check(`${scheme}: opening it from the list shows the limit screen, visibly, and pressed no button`, seen === "servers-full" && (await editor())?.open && (await inFrame("window.__pressed")).length === 0, JSON.stringify({ seen, pressed: await inFrame("window.__pressed") }));
    await shot("screen-reopened");
    await press(`${P} dialog.wm-pnote-pop button[aria-label="Close"]`);
    await sleep(600);
    // the screen can no longer be chosen
    await choose("running");
    await inFrame(`document.querySelector('#d-state option[value="full"]').remove()`);
    await openRow();
    const said = await js(`document.querySelector('${P} dialog.wm-pnote-pop [role="status"]')?.textContent ?? ""`);
    check(`${scheme}: a screen that can't be reopened is named, and the note opens anyway`, said === "Couldn’t switch the page back to “Sandbox limit reached”." && (await editor())?.open && (await stateNow()) === "servers-running", said);
    await shot("screen-failed");
    await press(`${P} dialog.wm-pnote-pop button[aria-label="Close"]`);
    await sleep(600);
    await js(`document.querySelector('${P} dialog.wm-pnotes').hidePopover()`);
    await js(`document.querySelector('${P} .wm-pcomposer button[aria-label^="Send"]').click()`);
    await until("window.__sent.length === 1", "the send");
    const msg = (await js("window.__sent"))[0]?.text ?? "";
    check(`${scheme}: the message carries the screen inside the page-provided block`, /```page-provided\n(   .*\n)*?   screen: "Sandbox limit reached"/.test(msg), msg.slice(0, 500));
    win.destroy();
  }
  server.close();
  clearTimeout(watchdog);
  app.exit(failed ? 1 : 0);
}).catch((e) => {
  process.stdout.write(`[wm-pins-electron] FAIL  the script threw: ${e && e.stack ? e.stack : e}\n`);
  app.exit(1);
});

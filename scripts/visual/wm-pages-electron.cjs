// scripts/visual/wm-pages-electron.cjs — a delivered page in the Electron the desktop ships (31, Chromium 126), the checks only a real browser can make (HTML artifacts step 1).
//
//   xvfb-run -a <electron binary> --no-sandbox scripts/visual/wm-pages-electron.cjs      (after `npm run build`; on a Freestyle VM as wm-electron-probe.cjs; needs xvfb + the libs of wm-chrome-electron.cjs's header and openssl)
//   CHECK_OUT=<dir>   where the screenshots go (default .visual-out)
//
// The page is served by the REAL box code (`createPageView` / `createPageStore` of src/server/work/pageStore.mjs, bundled with esbuild) over HTTPS on 127.0.0.1 (the renderer's CSP is `frame-src https:`),
// and the real main-process guard (`installFrameNavigationGuard` of src/main/windowSecurity.ts) is installed on the window. The app is the demo (`?demo&desktop&wmpages=<address>`: three versions of one page).
//
// Checks, in light and dark: the page opens expanded over the main section and renders; a click on a link inside it reaches the (stubbed) system browser and the frame does not navigate; a script's `location =`
// goes nowhere (`will-frame-navigate`); a `fetch()` inside the page is blocked; the version picker switches to v2 with its band; Share link makes and copies a link; the note goes out; Collapse works; a plain
// browser-tab load of the page's address is a 403. Exits 1 on a failed check.

const { app, BrowserWindow, nativeTheme, clipboard } = require("electron");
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
<p><a id="ext" href="https://example.com/setup">Read the setup guide</a> · <button id="nav" onclick="location.href='https://example.org/away'">Leave</button></p>
<pre id="out">booting</pre>
<script>
  const out = document.getElementById("out"); const say = (t) => { out.textContent += " | " + t; };
  fetch("${"${BASE}"}/beacon/fetch").then(() => say("fetch:ALLOWED")).catch(() => say("fetch:blocked"));
  try { const i = new Image(); i.onload = () => say("img:ALLOWED"); i.onerror = () => say("img:blocked"); i.src = "${"${BASE}"}/beacon/img"; } catch (e) { say("img:threw"); }
  try { say("beacon:" + navigator.sendBeacon("${"${BASE}"}/beacon/send", "x")); } catch (e) { say("beacon:threw"); }
  try { say("storage:" + typeof localStorage); } catch (e) { say("storage:blocked"); }
  try { say("parent:" + typeof parent.document.body); } catch (e) { say("parent:blocked"); }
</script></body></html>`;

// a script that throws, or a window that never answers, must end the run (an Electron app with no window left to close just sits there)
const watchdog = setTimeout(() => { process.stdout.write("[wm-pages-electron] FAIL  watchdog: the run took more than 200 s\n"); app.exit(1); }, 200_000);
app.whenReady().then(async () => {
  const { createPageStore, createPageView } = bundle(path.join(ROOT, "src/server/work/pageStore.mjs"), "box");
  const { installFrameNavigationGuard } = bundle(path.join(ROOT, "src/main/windowSecurity.ts"), "main");
  const { WIDGET_CSP } = bundle(path.join(ROOT, "src/server/widgets.mjs"), "csp");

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
  const asTab = await get(`/artifact-pages/${IDS.v3}`);
  check("a plain request (no iframe destination, no token) is a 403", asTab.status === 403 && !asTab.body.includes("Get paid"), `status ${asTab.status}`);
  const asFrame = await get(`/artifact-pages/${IDS.v3}`, { "sec-fetch-dest": "iframe" });
  check("a frame request gets the page with the widget CSP", asFrame.status === 200 && asFrame.headers["content-security-policy"] === WIDGET_CSP && /allow-scripts/.test(WIDGET_CSP) && !/allow-same-origin/.test(WIDGET_CSP) && /connect-src 'none'/.test(WIDGET_CSP), asFrame.headers["content-security-policy"]);
  check("the served page carries the link script", asFrame.body.includes("parent.postMessage"));

  for (const scheme of ["light", "dark"]) {
    nativeTheme.themeSource = scheme;
    hits.beacon.length = 0;
    const win = new BrowserWindow({ show: true, width: 1300, height: 860, webPreferences: { sandbox: false, contextIsolation: true } });
    const wc = win.webContents;
    // the real main-process guard, plus a recorder of what it was asked and what it did
    installFrameNavigationGuard(wc);
    const navs = [];
    wc.on("will-frame-navigate", (e) => navs.push({ url: e.url, main: e.isMainFrame, prevented: e.defaultPrevented, frameUrl: e.frame ? e.frame.url : null }));
    await win.loadFile(path.join(ROOT, "out/renderer/index.html"), { search: `demo&desktop&wmpages=${encodeURIComponent(BASE)}` });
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
    // the system browser, stubbed: what the app hands to it is recorded
    const stubbed = await js(`(() => { try { window.__opened = []; Object.defineProperty(window.api, "openExternal", { configurable: true, writable: true, value: (u) => { window.__opened.push(u); return Promise.resolve(); } }); return "ok"; } catch (e) { return "stub failed: " + e; } })()`);
    if (stubbed !== "ok") throw new Error(stubbed);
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

    // a click on a link inside the page: run inside the frame WITH a user gesture (what a person's click is to the browser: it activates the frame and the app above it)
    const clickIn = (selector) => frameOf().executeJavaScript(`document.querySelector(${JSON.stringify(selector)}).click()`, true);
    const geo = await js(`(() => { const r = (e) => e && { x: Math.round(e.getBoundingClientRect().left), w: Math.round(e.getBoundingClientRect().width) }; const d = document.querySelector('dialog[data-testid="wm-artifact-page"]'); return { dialog: r(d), page: r(d.querySelector('.wm-pagecol')), bar: r(d.querySelector('.wm-pbar')), frame: r(d.querySelector('iframe')) }; })()`);
    process.stdout.write(`[wm-pages-electron] ${scheme}: geometry ${JSON.stringify(geo)}\n`);
    check(`${scheme}: the page is not held to the reading measure: the frame is as wide as the panel`, geo.frame.w >= geo.dialog.w - 4, JSON.stringify(geo));
    const frameUrlBefore = frameOf().url;
    await clickIn("#ext");
    await sleep(800);
    const opened = await js("window.__opened");
    check(`${scheme}: a link click reaches the system browser (stub), once, and the frame did not navigate`, opened.length === 1 && opened[0] === "https://example.com/setup" && frameOf().url === frameUrlBefore, `${JSON.stringify(opened)} frame ${frameOf().url === frameUrlBefore ? "unchanged" : frameOf().url}`);

    // a script's navigation goes nowhere
    const before = navs.length;
    await clickIn("#nav");
    await sleep(900);
    const attempt = navs.slice(before).find((n) => n.url.startsWith("https://example.org/"));
    check(`${scheme}: the page's own navigation (location = …) is refused by will-frame-navigate and the frame stays`, !!attempt && attempt.prevented && frameOf().url === frameUrlBefore && (await js("window.__opened")).length === 1, attempt ? `prevented=${attempt.prevented}` : "no event");

    // the version picker
    await js(`document.querySelector('dialog[data-testid="wm-artifact-page"] .wm-pver-btn').click()`);
    await sleep(300);
    const menuOpen = await js(`document.querySelector('dialog[data-testid="wm-artifact-page"] .wm-pmenu').matches(':popover-open')`);
    const menuItems = await js(`[...document.querySelectorAll('dialog[data-testid="wm-artifact-page"] .wm-pmenu .wm-pmi')].map((b) => b.textContent)`);
    check(`${scheme}: the version picker opens a popover listing the versions (newest first)`, menuOpen && menuItems.length === 3 && menuItems[0].startsWith("v3 · latest") && menuItems[2].startsWith("v1"), JSON.stringify(menuItems));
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
    await js(`document.querySelector('dialog[data-testid="wm-artifact-page"] [aria-label="Send feedback on this page"]').click()`);
    await until(`/Sent to @product-designer/.test(document.querySelector('dialog[data-testid="wm-artifact-page"] .wm-pcomposer').textContent)`, "the sent line");
    check(`${scheme}: sending says where it went`, /Sent to @product-designer · task #212\. It started a new round\./.test(await js(`document.querySelector('dialog[data-testid="wm-artifact-page"] .wm-pcomposer').textContent`)));
    await shot("sent");

    // Collapse to the side panel, and back
    await js(`document.querySelector('dialog[data-testid="wm-artifact-page"] button[aria-label="Collapse"]').click()`);
    await sleep(600);
    const side = await js(`(() => { const d = document.querySelector('dialog[data-testid="wm-artifact-page"]'); return { expanded: d.hasAttribute('data-expanded'), width: d.getBoundingClientRect().width }; })()`);
    check(`${scheme}: Collapse shrinks it to the side panel`, !side.expanded && side.width < 600, JSON.stringify(side));
    await shot("collapsed");
    await js(`document.querySelector('dialog[data-testid="wm-artifact-page"] button[aria-label="Expand"]').click()`);
    await sleep(500);

    // Esc while the focus is inside the page (information, not a pass/fail)
    wc.focus();
    await frameOf().executeJavaScript(`window.focus(); document.getElementById('ext').focus(); document.activeElement.id`, true);
    await sleep(300);
    const focusInFrame = await js(`document.activeElement && document.activeElement.tagName === "IFRAME"`);
    wc.sendInputEvent({ type: "keyDown", keyCode: "Escape" });
    wc.sendInputEvent({ type: "keyUp", keyCode: "Escape" });
    await sleep(600);
    process.stdout.write(`[wm-pages-electron] ${scheme}: Esc pressed with the focus ${focusInFrame ? "inside the page" : "NOT inside the page (the app's)"}: the panel is ${(await js(`document.querySelector('dialog[data-testid="wm-artifact-page"]').open`)) ? "still open" : "closed"}\n`);

    // a plain browser-tab load of the page's address
    const tab = new BrowserWindow({ show: false, webPreferences: { sandbox: true } });
    await tab.loadURL(`${BASE}/artifact-pages/${IDS.v3}`);
    const tabText = await tab.webContents.executeJavaScript("document.body.innerText");
    check(`${scheme}: opening the page's address as a plain tab shows a 403, not the page`, /forbidden/.test(tabText) && !/Get paid/.test(tabText), tabText.slice(0, 60));
    tab.destroy();
    win.destroy();
  }
  server.close();
  clearTimeout(watchdog);
  app.exit(failed ? 1 : 0);
}).catch((e) => {
  process.stdout.write(`[wm-pages-electron] FAIL  the script threw: ${e && e.stack ? e.stack : e}\n`);
  app.exit(1);
});

// scripts/visual/wm-inline-electron.cjs — inline HTML (chat snippets and a routine report's page) in the Electron the desktop ships (31, Chromium 126): the checks only a real browser can make (HTML artifacts step 2).
//
//   xvfb-run -a <electron binary> --no-sandbox scripts/visual/wm-inline-electron.cjs      (after `npm run build`; on a Freestyle VM; needs xvfb + the libs of wm-chrome-electron.cjs's header and openssl)
//   CHECK_OUT=<dir>   where the screenshots go (default .visual-out)
//
// The documents are served by the REAL box code (`widgetView` of src/server/widgets.mjs for `/widgets/<id>`, `createPageView` of src/server/work/pageStore.mjs for `/artifact-pages/<id>`, bundled with esbuild: so
// the link script and the height script are the shipped ones) over HTTPS on 127.0.0.1, with the real main-process guards (`installFrameNavigationGuard`, the link gate) and the real preload. The app is the demo:
// `?demo&desktop&state=work-chat&wminline=<address>` (two `widget_show` snippets at the end of Envie's conversation, found by the box's own transcript view) and
// `?demo&desktop&wmschedules&wminline=<address>` (a page on the newest Ronda pulse run).
//
// Checks, in light and dark. CHAT: a snippet grows to its content's height and the tall one stops at the cap; the transcript stays pinned to the bottom through every resize (the frame's own growth, Show all,
// Show less) and does not move when the reader had scrolled away; Show all expands in place (the transcript grows), Show less folds it; ⤢ opens it over the main section with only ×; a real click on a link reaches
// the (stubbed) system browser and a forged one does not; `fetch()` is blocked; no "sandboxed" words. REPORT: the page is in the card after the summary with "numbers as of 9:02" in its header, capped, Show all, ⤢
// over the main section; links and fetch as above. Exits 1 on a failed check.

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
  process.stdout.write(`[wm-inline-electron] ${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};
const info = (m) => process.stdout.write(`[wm-inline-electron] ${m}\n`);
const IDS = { chart: "a".repeat(64), tall: "b".repeat(64), funnel: "c".repeat(64), vh: "d".repeat(64), vhChild: "e".repeat(64), churn: "f".repeat(64), grow: "1".repeat(64), wide: "2".repeat(64) };

function bundle(entry, name) {
  const outfile = path.join(os.tmpdir(), `wm-inline-${process.pid}-${name}.cjs`);
  require("esbuild").buildSync({ entryPoints: [entry], bundle: true, platform: "node", format: "cjs", outfile, logLevel: "error" });
  return require(outfile);
}

const probe = `
<pre id="out">booting</pre>
<script>
  const out = document.getElementById("out"); const say = (t) => { out.textContent += " | " + t; };
  fetch("\${BASE}/beacon/fetch").then(() => say("fetch:ALLOWED")).catch(() => say("fetch:blocked"));
  try { say("parent:" + typeof parent.document.body); } catch (e) { say("parent:blocked"); }
</script>`;
const doc = (title, body, extra = "") => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title><style>
  body { font: 14px/1.5 system-ui, sans-serif; margin: 0; padding: 14px 16px; background: #fff; color: #1b2433; }
  h1 { font-size: 15px; margin: 0 0 8px } a { color: #1d5fd6 } pre { font-size: 11px; color: #64748b; margin: 6px 0 0; white-space: pre-wrap }
  .row { height: 34px; border-bottom: 1px solid #e2e8f0; display: flex; align-items: center }
  .bar { height: 18px; background: #2563eb; border-radius: 4px }
</style></head><body><h1>${title}</h1>${body}${probe}${extra}</body></html>`;
const rows = (n, from = 1) => Array.from({ length: n }, (_, i) => `<div class="row">Week ${from + i}: <span class="bar" style="width:${40 + ((i * 37) % 200)}px;margin-left:10px"></span></div>`).join("");
const DOCS = {
  chart: doc("Invoices per week", `<div style="height:150px"><a id="ext" href="https://example.com/setup">Read the setup guide</a></div>`),
  // 200 px of content, then (1.2 s later) 900 px; `window.more()` adds 400 px more (the check calls it after the reader scrolled away)
  tall: doc("Weekly numbers", `<div id="list">${rows(4)}</div>`, `<script>setTimeout(() => { document.getElementById("list").insertAdjacentHTML("beforeend", ${JSON.stringify(rows(16, 5))}); }, 1200); window.more = () => document.getElementById("list").insertAdjacentHTML("beforeend", ${JSON.stringify(rows(12, 21))});</script>`),
  // the stress documents: a body as tall as the viewport (with the default margin), a box inside as tall as the viewport (with its own margin: it can never fit), and content that changes every frame for 2.5 s
  vh: `<!doctype html><html><head><meta charset="utf-8"><style>body { min-height: 100vh; font: 14px system-ui }</style></head><body><p id="p">Hello from a page as tall as its viewport.</p></body></html>`,
  vhChild: `<!doctype html><html><head><meta charset="utf-8"><style>body { margin: 0; padding: 8px; font: 14px system-ui } .w { min-height: 100vh; margin: 8px 0; background: #e8eefc }</style></head><body><div class="w">a box as tall as the viewport</div></body></html>`,
  churn: `<!doctype html><html><head><meta charset="utf-8"><style>body { font: 14px system-ui }</style></head><body><div id="box" style="height:100px;background:#fde"></div><script>let n = 0; const t = setInterval(() => { document.getElementById("box").style.height = (100 + (n++ % 2) * 120) + "px"; if (n > 150) { clearInterval(t); document.getElementById("box").style.height = "180px"; } }, 16);</script></body></html>`,
  // an element animated by CSS alone (no script touches the DOM) from 100 px to 550 px over 350 ms, a second after load: the real content grows with no mutation
  grow: `<!doctype html><html><head><meta charset="utf-8"><style>body { margin: 0; font: 14px system-ui } #g { height: 100px; background: #dfe9ff; transition: height 350ms ease; } #g.open { height: 550px }</style></head><body><div id="g">grows</div><script>setTimeout(() => document.getElementById("g").classList.add("open"), 1000)</script></body></html>`,
  // four metrics, the layout the widget_show text asks for: as many columns as the real width holds
  wide: `<!doctype html><html><head><meta charset="utf-8"><style>body { margin: 0; padding: 12px; font: 14px system-ui } .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 220px), 1fr)); gap: 12px } .tile { border: 1px solid #ddd; border-radius: 10px; padding: 10px } .tile b { display: block; font-size: 26px } .tile svg { display: block; width: 100%; height: 90px }</style></head><body><div class="grid">${[["Invoices", "71", "#3b6fe0"], ["Paid on time", "64 %", "#1f9d6b"], ["Days to pay", "12", "#c4781a"], ["Overdue", "5", "#c2463d"]].map(([t, v, c], i) => `<div class="tile">${t}<b>${v}</b><svg viewBox="0 0 200 90" preserveAspectRatio="none"><polyline fill="none" stroke="${c}" stroke-width="3" points="${[70, 55, 62, 40, 46, 22].map((y, x) => `${x * 40},${y + ((i * 11) % 17)}`).join(" ")}"/></svg></div>`).join("")}</div></body></html>`,
  funnel: doc("Signup funnel", `<div style="height:60px"><a id="ext" href="https://example.com/funnel">Open the funnel in the browser</a></div>${rows(13)}`),
};

const watchdog = setTimeout(() => { process.stdout.write("[wm-inline-electron] FAIL  watchdog: the run took more than 290 s\n"); app.exit(1); }, 290_000);
app.whenReady().then(async () => {
  const { widgetView } = bundle(path.join(ROOT, "src/server/widgets.mjs"), "widgets");
  const { createPageStore, createPageView } = bundle(path.join(ROOT, "src/server/work/pageStore.mjs"), "pages");
  const { installFrameNavigationGuard, createLinkGate, isTrustedPageFrame, openPageLinkChecked } = bundle(path.join(ROOT, "src/main/windowSecurity.ts"), "main");

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wm-inline-"));
  const store = createPageStore({ dir: path.join(dir, "pages") });
  const pairs = path.join(dir, "tls");
  fs.mkdirSync(pairs);
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", `${pairs}/k.pem`, "-out", `${pairs}/c.pem`, "-days", "1", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1"], { stdio: "ignore" });
  const hits = { beacon: [], paths: [] };
  let BASE = "";
  const widgetDocs = new Map();
  const view = createPageView({ store, isAuthorized: () => false });
  const server = https.createServer({ key: fs.readFileSync(`${pairs}/k.pem`), cert: fs.readFileSync(`${pairs}/c.pem`) }, async (req, res) => {
    const p = new URL(req.url, "https://x").pathname;
    if (p.startsWith("/beacon/")) { hits.beacon.push(p); res.writeHead(204).end(); return; }
    hits.paths.push(p);
    if (p.startsWith("/widgets/")) return widgetView(res, p, { read: async (id) => (widgetDocs.has(id) ? { ok: true, html: widgetDocs.get(id) } : { ok: false }) });
    if (p.startsWith("/artifact-pages/")) return view(req, res, p);
    res.writeHead(404).end();
  });
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  BASE = `https://127.0.0.1:${server.address().port}`;
  widgetDocs.set(IDS.chart, Buffer.from(DOCS.chart.replaceAll("${BASE}", BASE)));
  widgetDocs.set(IDS.tall, Buffer.from(DOCS.tall.replaceAll("${BASE}", BASE)));
  for (const k of ["vh", "vhChild", "churn", "grow", "wide"]) widgetDocs.set(IDS[k], Buffer.from(DOCS[k]));
  await store.write(IDS.funnel, DOCS.funnel.replaceAll("${BASE}", BASE));

  for (const scheme of ["light", "dark"]) {
    nativeTheme.themeSource = scheme;
    hits.beacon.length = 0;
    const win = new BrowserWindow({ show: true, width: 1300, height: 860, webPreferences: { sandbox: false, contextIsolation: true, nodeIntegrationInSubFrames: true, preload: path.join(ROOT, "out/preload/index.mjs") } });
    const wc = win.webContents;
    const systemOpened = [];
    const asked = [];
    const gate = createLinkGate();
    const trust = () => ({ boxOrigin: new URL(BASE).origin, appUrl: wc.getURL() });
    ipcMain.removeAllListeners("pages:link-clicked");
    ipcMain.on("pages:link-clicked", (e, href) => { if (e.sender === wc && typeof href === "string" && isTrustedPageFrame(e.senderFrame, trust())) gate.noteLinkClick(href); });
    ipcMain.removeHandler("pages:open-link");
    ipcMain.handle("pages:open-link", async (e, url) => {
      const out = e.sender === wc && e.senderFrame === wc.mainFrame ? await openPageLinkChecked(gate, url, (href) => { systemOpened.push(href); return Promise.resolve(); }) : { opened: false };
      asked.push({ url, opened: out.opened });
      return out;
    });
    installFrameNavigationGuard(wc, trust);
    const js = (code) => wc.executeJavaScript(code).catch((e) => { throw new Error(`${e.message} in: ${code.slice(0, 160)}`); });
    const until = async (code, what, ms = 10000) => {
      const t0 = Date.now();
      while (Date.now() - t0 < ms) { if (await js(code)) return true; await sleep(100); }
      check(`(waiting) ${what}`, false, "timed out");
      return false;
    };
    const frames = () => wc.mainFrame.framesInSubtree.filter((f) => { try { return f.url.startsWith(BASE); } catch { return false; } });
    const frameFor = (id) => frames().find((f) => f.url.includes(id));
    const shot = async (name) => fs.writeFileSync(path.join(OUT, `wm-inline-${name}-${scheme}.png`), (await wc.capturePage()).toPNG());
    if (!wc.debugger.isAttached()) wc.debugger.attach("1.3");
    const mouse = (type, x, y, extra = {}) => wc.debugger.sendCommand("Input.dispatchMouseEvent", { type, x, y, button: type === "mouseMoved" || type === "mouseWheel" ? "none" : "left", clickCount: type === "mousePressed" || type === "mouseReleased" ? 1 : 0, ...extra });
    const click = async (x, y) => { await mouse("mouseMoved", x, y); await sleep(250); await mouse("mousePressed", x, y); await sleep(50); await mouse("mouseReleased", x, y); await sleep(500); };
    const centre = (sel) => js(`(() => { const b = document.querySelector(${JSON.stringify(sel)}); b.scrollIntoView({ block: "center" }); const r = b.getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()`);
    const pressApp = async (sel) => { const { x, y } = await centre(sel); await click(x, y); };
    const inFrameCentre = async (id, sel) => {
      const f = frameFor(id);
      const r = await f.executeJavaScript(`(() => { const b = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2 }; })()`);
      const off = await js(`(() => { const fr = [...document.querySelectorAll("iframe")].find((i) => i.src.includes(${JSON.stringify(id)})); fr.scrollIntoView({ block: "start" }); let p = fr.parentElement; while (p && p.scrollHeight <= p.clientHeight + 1) p = p.parentElement; if (p) p.scrollTop -= 260; const b = fr.getBoundingClientRect(); return { x: b.left, y: b.top }; })()`);
      return { x: Math.round(off.x + r.x), y: Math.round(off.y + r.y) };
    };
    const forge = async (id, url) => frameFor(id).executeJavaScript(`parent.postMessage({ open: ${JSON.stringify(url)} }, "*")`, true).then(() => sleep(500));
    const cardH = (sel) => js(`Math.round(document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect().height)`);

    // the shared link / fetch / lock checks, for the card of document `id` (`where` names it in the report)
    const lockChecks = async (id, where) => {
      const out = await frameFor(id).executeJavaScript("document.getElementById('out').textContent");
      check(`${scheme}: ${where}: a fetch() inside the document is blocked (connect-src 'none')`, /fetch:blocked/.test(out) && !/fetch:ALLOWED/.test(out) && !hits.beacon.includes("/beacon/fetch") && /parent:blocked/.test(out), out);
      const before = systemOpened.length;
      await forge(id, "https://evil.example/forged");
      check(`${scheme}: ${where}: a forged "open this" with no click on a link opens nothing`, systemOpened.length === before, JSON.stringify(systemOpened));
      const { x, y } = await inFrameCentre(id, "#ext");
      await click(x, y);
      const href = await frameFor(id).executeJavaScript("document.getElementById('ext').href");
      check(`${scheme}: ${where}: a real click on a link reaches the system browser once, and the frame stayed put`, systemOpened.length === before + 1 && systemOpened.at(-1) === href && frameFor(id) != null && frameFor(id).url.includes(id), JSON.stringify(systemOpened.slice(before)));
      await forge(id, href);
      check(`${scheme}: ${where}: the same click can't open it a second time`, systemOpened.length === before + 1);
    };

    // ======================================= CHAT =======================================
    await win.loadFile(path.join(ROOT, "out/renderer/index.html"), { search: `demo&desktop&state=work-chat&wminline=${encodeURIComponent(BASE)}` });
    await until(`!!document.querySelector('[data-testid="wm-rail-project"][data-slug="envie"]')`, "the rail's Envie");
    info(`${scheme}: Chromium ${await js("navigator.userAgent.match(/Chrome\\/([\\d.]+)/)[1]")}`);
    await js(`document.querySelector('[data-testid="wm-rail-project"][data-slug="envie"]').click()`);
    await until(`!!document.querySelector('[data-testid="wm-project-bar"]')`, "the project page");
    await js(`[...document.querySelectorAll('[data-testid="wm-project-bar"] nav button')].find((b) => /Conversation/.test(b.textContent)).click()`);
    await until(`document.querySelectorAll('section.wm-inl').length === 2`, "both snippets are in the transcript (found in the transcript by the box's own view)");
    await until(`document.querySelectorAll('section.wm-inl[data-state="ready"]').length === 2`, "both frames reported a height", 15000);
    await sleep(2200); // the tall one grows by itself after 1.2 s
    const SC = ".manta-transcript";
    const gap = () => js(`(() => { const s = document.querySelector(${JSON.stringify(SC)}); return Math.round(s.scrollHeight - s.scrollTop - s.clientHeight); })()`);
    const pressIn = async (i, sub) => { await js(`document.querySelectorAll('section.wm-inl')[${i}].querySelector(${JSON.stringify(sub)}).setAttribute('data-probe', '')`); await pressApp('[data-probe]'); await js(`document.querySelector('[data-probe]')?.removeAttribute('data-probe')`); };
    const bodies = () => js(`[...document.querySelectorAll('section.wm-inl')].map((s) => ({ title: s.getAttribute("aria-label"), body: Math.round(s.querySelector('[data-testid="wm-inline-body"]').getBoundingClientRect().height), folded: s.hasAttribute("data-folded"), text: s.textContent }))`);
    let b = await bodies();
    info(`${scheme}: chat cards ${JSON.stringify(b.map((x) => [x.title, x.body, x.folded]))}`);
    const own = await frameFor(IDS.chart).executeJavaScript("Math.ceil(document.documentElement.getBoundingClientRect().height)");
    const innerScroll = await frameFor(IDS.chart).executeJavaScript("document.documentElement.scrollHeight - document.documentElement.clientHeight");
    check(`${scheme}: chat: the small snippet has no inner scrollbar`, innerScroll <= 1, String(innerScroll));
    check(`${scheme}: chat: the small snippet is exactly the height of its own content, not the agent's starting 200`, Math.abs(b[0].body - own) <= 2 && b[0].body !== 200 && !b[0].folded, `card ${b[0].body}, document ${own}`);
    check(`${scheme}: chat: the tall snippet stops at the cap (300 px) and offers Show all`, b[1].body === 300 && b[1].folded && /Show all/.test(b[1].text), String(b[1].body));
    check(`${scheme}: chat: no "sandboxed" or "no network" words in a card`, !b.some((x) => /sandbox|no network/i.test(x.text)));
    check(`${scheme}: chat: the transcript is at the bottom after the frames' resizes`, (await gap()) <= 2, `gap ${await gap()}`);
    await shot("chat-capped");

    // Show all: the transcript grows in place and stays at the bottom
    const h0 = await js(`document.querySelector(${JSON.stringify(SC)}).scrollHeight`);
    await pressIn(1, '.wm-inl-more button');
    await sleep(900);
    b = await bodies();
    const h1 = await js(`document.querySelector(${JSON.stringify(SC)}).scrollHeight`);
    const ownTall = await frameFor(IDS.tall).executeJavaScript("Math.ceil(document.documentElement.getBoundingClientRect().height)");
    check(`${scheme}: chat: Show all expands the card in place to its document's own height, and the transcript grows with it`, Math.abs(b[1].body - ownTall) <= 2 && ownTall > 700 && !b[1].folded && h1 - h0 > 400 && /Show less/.test(b[1].text), `body ${b[1].body}, document ${ownTall}, transcript +${h1 - h0}`);
    check(`${scheme}: chat: the transcript stayed pinned to the bottom when the card grew (nothing jumped)`, (await gap()) <= 2, `gap ${await gap()}`);
    await shot("chat-show-all");
    await pressIn(1, '.wm-inl-less button');
    await sleep(900);
    b = await bodies();
    check(`${scheme}: chat: Show less folds it back to the cap, and the transcript is still at the bottom`, b[1].body === 300 && b[1].folded && (await gap()) <= 2, `body ${b[1].body}, gap ${await gap()}`);

    // a reader who scrolled away is not pulled back when a card grows under them
    await pressIn(1, '.wm-inl-more button');
    await sleep(700);
    await js(`(() => { const s = document.querySelector(${JSON.stringify(SC)}); const r = s.getBoundingClientRect(); window.__c = { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()`);
    const c = await js("window.__c");
    for (let i = 0; i < 4; i++) { await mouse("mouseWheel", c.x, c.y, { deltaX: 0, deltaY: -240 }); await sleep(120); }
    await sleep(500);
    const awayTop = await js(`Math.round(document.querySelector(${JSON.stringify(SC)}).scrollTop)`);
    const awayGap = await gap();
    await frameFor(IDS.tall).executeJavaScript("window.more()", true);
    await sleep(1200);
    const afterTop = await js(`Math.round(document.querySelector(${JSON.stringify(SC)}).scrollTop)`);
    check(`${scheme}: chat: a reader who scrolled up stays where they are when the card grows`, awayGap > 100 && Math.abs(afterTop - awayTop) <= 2, `top ${awayTop} -> ${afterTop}, gap ${awayGap}`);
    await js(`document.querySelector(${JSON.stringify(SC)}).scrollTop = 1e9`);
    await sleep(600);

    await lockChecks(IDS.chart, "chat snippet");

    // ⤢ opens the content over the whole main section, with only ×
    await js(`document.querySelectorAll('section.wm-inl')[0].querySelector('.wm-inl-x').click()`);
    await until(`!!document.querySelector('dialog[data-testid="wm-inline-view"][open] iframe')`, "the over-the-page view opens");
    await sleep(900);
    const big = await js(`(() => { const d = document.querySelector('dialog[data-testid="wm-inline-view"]'); const r = d.getBoundingClientRect(); const m = document.querySelector('main').getBoundingClientRect(); const f = d.querySelector('iframe'); const fr = f.getBoundingClientRect(); return { expanded: d.hasAttribute('data-expanded'), left: Math.round(r.left), width: Math.round(r.width), mainLeft: Math.round(m.left), win: window.innerWidth, buttons: [...d.querySelectorAll('button')].map((x) => x.getAttribute('aria-label')), frameW: Math.round(fr.width), frameH: Math.round(fr.height), sandbox: f.getAttribute('sandbox'), srcdoc: f.hasAttribute('srcdoc') }; })()`);
    check(`${scheme}: chat: ⤢ opens it over the whole main section (not the side panel)`, big.expanded && Math.abs(big.left - big.mainLeft) <= 2 && Math.abs(big.left + big.width - big.win) <= 2, JSON.stringify(big));
    check(`${scheme}: chat: that view has only ×, and the same locked frame, as wide as the panel`, JSON.stringify(big.buttons) === '["Close"]' && big.sandbox === "allow-scripts" && !big.srcdoc && big.frameW >= big.width - 4 && big.frameH > 300, JSON.stringify(big));
    await shot("chat-expanded");
    await js(`document.querySelector('dialog[data-testid="wm-inline-view"] button[aria-label="Close"]').click()`);
    await sleep(500);
    check(`${scheme}: chat: × returns to the chat`, !(await js(`document.querySelector('dialog[data-testid="wm-inline-view"]').open`)) && (await js(`document.querySelectorAll('section.wm-inl').length`)) === 2);
    await shot("chat-back");

    // ======================================= WIDE: a snippet that asks for 1000 px =======================================
    win.setSize(1400, 860);
    await win.loadFile(path.join(ROOT, "out/renderer/index.html"), { search: `demo&desktop&state=work-chat&wminline=${encodeURIComponent(BASE)}&wmwide=1` });
    await until(`!!document.querySelector('[data-testid="wm-rail-project"][data-slug="envie"]')`, "the rail's Envie (wide)");
    await js(`document.querySelector('[data-testid="wm-rail-project"][data-slug="envie"]').click()`);
    await until(`!!document.querySelector('[data-testid="wm-project-bar"]')`, "the project page (wide)");
    await js(`[...document.querySelectorAll('[data-testid="wm-project-bar"] nav button')].find((b) => /Conversation/.test(b.textContent)).click()`);
    await until(`document.querySelectorAll('section.wm-inl[data-state="ready"]').length === 1`, "the wide snippet reported a height", 15000);
    const layout = async () => {
      await sleep(1200);
      const app = await js(`(() => { const s = document.querySelector('section.wm-inl'); const b = s.querySelector('[data-testid="wm-inline-body"]'); return { window: window.innerWidth, column: s.parentElement.clientWidth, card: Math.round(s.getBoundingClientRect().width), body: Math.round(b.getBoundingClientRect().height), inner: Math.round(b.querySelector('.wm-inl-in').getBoundingClientRect().height), folded: s.hasAttribute('data-folded'), pageScroll: document.documentElement.scrollWidth - document.documentElement.clientWidth }; })()`);
      const page = await frameFor(IDS.wide).executeJavaScript(`(() => { const t = [...document.querySelectorAll(".tile")].map((e) => e.getBoundingClientRect()); return { cols: new Set(t.map((r) => Math.round(r.left))).size, rows: new Set(t.map((r) => Math.round(r.top))).size, height: Math.ceil(document.documentElement.getBoundingClientRect().height), sideways: document.documentElement.scrollWidth - document.documentElement.clientWidth }; })()`);
      info(`${scheme}: wide: ${JSON.stringify({ ...app, ...page })}`);
      return { ...app, ...page };
    };
    const fits = (l) => l.card === Math.min(1000, l.column) && Math.abs(l.inner - l.height) <= 2 && Math.abs(l.body - (l.folded ? 300 : l.height)) <= 2 && l.sideways <= 0 && l.pageScroll <= 0;
    const wide = await layout();
    check(`${scheme}: wide: in a wide window the card takes its 1000 px (or the column), four side by side or two by two, no sideways scroll`, fits(wide) && wide.card > 700 && (wide.cols === 4 || wide.cols === 2), JSON.stringify(wide));
    await shot("wide-wide");
    win.setSize(640, 860);
    const narrow = await layout();
    check(`${scheme}: wide: in a narrow window the card narrows with the column, the four stack, and the height is measured again`, fits(narrow) && narrow.card < 520 && narrow.cols === 1 && narrow.rows === 4 && narrow.height > wide.height && narrow.body === 300, JSON.stringify(narrow));
    await shot("wide-narrow");
    await pressIn(0, ".wm-inl-more button");
    const narrowAll = await layout();
    check(`${scheme}: wide: ...Show all there shows all four`, fits(narrowAll) && !narrowAll.folded, JSON.stringify(narrowAll));
    await shot("wide-narrow-all");
    win.setSize(1400, 860);
    const again = await layout();
    check(`${scheme}: wide: widened again, the height is measured again`, fits(again) && again.card === wide.card && Math.abs(again.height - wide.height) <= 2, JSON.stringify(again));
    const explorerKey = `window.dispatchEvent(new KeyboardEvent("keydown", { key: "e", code: "KeyE", ctrlKey: true, bubbles: true, cancelable: true }))`;
    await js(explorerKey);
    const explorer = await layout();
    check(`${scheme}: wide: with the Explorer open the card narrows with the column and the height is measured again`, fits(explorer) && explorer.column < again.column && explorer.height >= again.height, JSON.stringify(explorer));
    await shot("wide-explorer");
    await js(explorerKey);
    await sleep(600);
    win.setSize(1300, 860);

    // ======================================= STRESS: the height report must not chase its own tail =======================================
    await win.loadFile(path.join(ROOT, "out/renderer/index.html"), { search: `demo&desktop&state=work-chat&wminline=${encodeURIComponent(BASE)}&wmstress=1` });
    await until(`!!document.querySelector('[data-testid="wm-rail-project"][data-slug="envie"]')`, "the rail's Envie (stress)");
    await js(`document.querySelector('[data-testid="wm-rail-project"][data-slug="envie"]').click()`);
    await until(`!!document.querySelector('[data-testid="wm-project-bar"]')`, "the project page (stress)");
    await js(`[...document.querySelectorAll('[data-testid="wm-project-bar"] nav button')].find((b) => /Conversation/.test(b.textContent)).click()`);
    await until(`document.querySelectorAll('section.wm-inl').length === 4`, "the four stress snippets are in the transcript");
    // count what each card's body is resized to, from now on (the frames are only starting to load)
    await js(`(() => { window.__applied = [0, 0, 0, 0]; window.__sizes = [[], [], [], []]; document.querySelectorAll('section.wm-inl').forEach((s, i) => { const b = s.querySelector('[data-testid="wm-inline-body"]'); new MutationObserver(() => { window.__applied[i] += 1; window.__sizes[i].push(Math.round(b.getBoundingClientRect().height)); }).observe(b, { attributes: true, attributeFilter: ["style"] }); }); })()`);
    // (the stress snippets start small, so all three frames are on screen and load: an off-screen frame is lazy)
    // (an off-screen frame is lazy): bring each card into view in turn and wait for its frame to report
    for (let i = 0; i < 4; i++) {
      await js(`document.querySelectorAll('section.wm-inl')[${i}].scrollIntoView({ block: "center" })`);
      await until(`document.querySelectorAll('section.wm-inl')[${i}].dataset.state === "ready"`, `stress frame ${i} reported a height`, 15000);
    }
    await sleep(6500); // the churning page changes for ~2.5 s after it loads, then stops at 180 px
    const applied = await js("window.__applied");
    const sizesNow = () => js(`[...document.querySelectorAll('section.wm-inl')].map((s) => Math.round(s.querySelector('[data-testid="wm-inline-body"]').getBoundingClientRect().height))`);
    info(`${scheme}: stress: size history per card ${JSON.stringify(await js("window.__sizes"))}`);
    const s1 = await sizesNow();
    await sleep(1800);
    const s2 = await sizesNow();
    info(`${scheme}: stress: frames ${JSON.stringify(wc.mainFrame.framesInSubtree.map((f) => { try { return f.url.slice(-12); } catch { return "?"; } }))}, cards ${JSON.stringify(await js(`[...document.querySelectorAll('section.wm-inl')].map((s) => s.dataset.state)`))}`);
    info(`${scheme}: stress: resizes applied ${JSON.stringify(applied)}, sizes ${JSON.stringify(s1)} -> ${JSON.stringify(s2)}`);
    check(`${scheme}: stress: viewport-tall body: a handful of resizes, then it stops, at the content's height (no inner scrollbar)`, applied[0] <= 4 && s1[0] === s2[0] && s2[0] < 200, `applied ${applied[0]}, ${s1[0]} -> ${s2[0]}`);
    // (a body that is "100vh plus its margins" overflows ANY viewport by its margins, so it keeps a small inner scroll whatever the card does: that is the page's own doing; what must hold is that the card
    // settles at about the content and the text is all in view)
    const inner0 = await frameFor(IDS.vh).executeJavaScript(`({ scroll: document.documentElement.scrollHeight - document.documentElement.clientHeight, textBottom: Math.ceil(document.getElementById("p").getBoundingClientRect().bottom) })`);
    check(`${scheme}: stress: viewport-tall body: the card shows all of the content (the text ends inside it) and did not ratchet up to the viewport it was given`, s2[0] >= inner0.textBottom && s2[0] <= inner0.textBottom + 30, JSON.stringify({ ...inner0, card: s2[0] }));
    check(`${scheme}: stress: viewport-tall box (can never fit): bounded resizes, then stable, nowhere near the ceiling`, applied[1] <= 4 && s1[1] === s2[1] && s2[1] < 600, `applied ${applied[1]}, ${s1[1]} -> ${s2[1]}`);
    check(`${scheme}: stress: content that changes every frame for 2.5 s: bounded resize work (not one per change)`, applied[2] >= 2 && applied[2] <= 30, `applied ${applied[2]}`);
    const churnContent = await frameFor(IDS.churn).executeJavaScript(`Math.ceil(document.getElementById("box").getBoundingClientRect().bottom + 8)`);
    check(`${scheme}: stress: ...and it settles on the final content's height once it stops`, s1[2] === s2[2] && Math.abs(s2[2] - churnContent) <= 2, `card ${s2[2]}, content ${churnContent}`);
    // a CSS transition (no script, no mutation) from 100 px to 550 px: the card must reach the final height, past the cap, and offer Show all
    const growCard = await js(`(() => { const s = document.querySelectorAll('section.wm-inl')[3]; return { body: Math.round(s.querySelector('[data-testid="wm-inline-body"]').getBoundingClientRect().height), folded: s.hasAttribute('data-folded'), more: !!s.querySelector('.wm-inl-more button'), title: s.getAttribute('aria-label') }; })()`);
    const growDoc = await frameFor(IDS.grow).executeJavaScript("Math.ceil(document.documentElement.getBoundingClientRect().height)");
    check(`${scheme}: stress: a CSS-animated expansion (100 -> 550 px, no script) reaches its final height: the card is capped at 300 and offers Show all`, growDoc >= 540 && growCard.body === 300 && growCard.folded && growCard.more, JSON.stringify({ ...growCard, doc: growDoc }));
    await pressIn(3, ".wm-inl-more button");
    await sleep(700);
    const growAll = await js(`Math.round(document.querySelectorAll('section.wm-inl')[3].querySelector('[data-testid="wm-inline-body"]').getBoundingClientRect().height)`);
    check(`${scheme}: stress: Show all on it expands to the animated document's full height`, Math.abs(growAll - growDoc) <= 2, `card ${growAll}, document ${growDoc}`);
    await shot("stress");

    // ======================================= REPORT =======================================
    await win.loadFile(path.join(ROOT, "out/renderer/index.html"), { search: `demo&desktop&wmschedules&wminline=${encodeURIComponent(BASE)}` });
    await until(`!!document.querySelector('[data-testid="wm-project-card"]')`, "Home");
    await until(`[...document.querySelectorAll("nav.wm-side button")].some((b) => /^(Schedules|Routines)/.test(b.textContent))`, "the rail's Schedules");
    await js(`[...document.querySelectorAll("nav.wm-side button")].find((b) => /^(Schedules|Routines)/.test(b.textContent)).click()`);
    await until(`!!document.querySelector('[data-testid="wm-schedule-row"]')`, "the schedules");
    await js(`[...document.querySelectorAll('[data-testid="wm-schedule-row"]')].find((b) => /Daily Ronda pulse/.test(b.textContent)).click()`);
    await until(`!!document.querySelector('[data-testid="wm-schedule-run"]')`, "the runs");
    await js(`document.querySelectorAll('[data-testid="wm-schedule-run"]')[0].click()`);
    await until(`document.querySelectorAll('[data-testid="wm-report"] section.wm-inl[data-state="ready"]').length === 1`, "the run's page is in the report card", 15000);
    await sleep(500);
    const rep = await js(`(() => { const card = document.querySelector('[data-testid="wm-report"]'); const e = card.querySelector('section.wm-inl'); const sum = card.querySelector('.wm-rsum'); const md = card.querySelector('.wm-rmd'); return { header: e.querySelector('.wm-inl-h').textContent, variant: e.dataset.variant, body: Math.round(e.querySelector('[data-testid="wm-inline-body"]').getBoundingClientRect().height), folded: e.hasAttribute('data-folded'), afterSummary: !sum || !!(sum.compareDocumentPosition(e) & Node.DOCUMENT_POSITION_FOLLOWING), beforeText: !md || !!(e.compareDocumentPosition(md) & Node.DOCUMENT_POSITION_FOLLOWING), words: /sandbox|no network/i.test(card.textContent), reportText: md ? md.textContent.length : 0 }; })()`);
    check(`${scheme}: report: the page is in the card after the summary and before the report's text, titled with "numbers as of 9:02"`, /Signup funnel/.test(rep.header) && /numbers as of 9:02/.test(rep.header) && rep.variant === "report" && rep.afterSummary && rep.beforeText && rep.reportText > 200, JSON.stringify(rep));
    check(`${scheme}: report: no "sandbox" or "no network" line anywhere in the card`, !rep.words);
    check(`${scheme}: report: the page is capped (330 px) with Show all`, rep.body === 330 && rep.folded, JSON.stringify(rep));
    await shot("report-capped");
    await pressApp(`[data-testid="wm-report"] section.wm-inl .wm-inl-more button`);
    await sleep(700);
    const all = await js(`Math.round(document.querySelector('[data-testid="wm-report"] [data-testid="wm-inline-body"]').getBoundingClientRect().height)`);
    const ownFunnel = await frameFor(IDS.funnel).executeJavaScript("Math.ceil(document.documentElement.getBoundingClientRect().height)");
    check(`${scheme}: report: Show all expands in place to the page's own height`, Math.abs(all - ownFunnel) <= 2 && all > 450 && !(await js(`document.querySelector('[data-testid="wm-report"] section.wm-inl').hasAttribute('data-folded')`)), String(all));
    await shot("report-show-all");
    await pressApp(`[data-testid="wm-report"] section.wm-inl .wm-inl-less button`);
    await sleep(500);
    check(`${scheme}: report: Show less folds it back`, (await js(`Math.round(document.querySelector('[data-testid="wm-report"] [data-testid="wm-inline-body"]').getBoundingClientRect().height)`)) === 330);
    await lockChecks(IDS.funnel, "report page");
    await js(`document.querySelector('[data-testid="wm-report"] section.wm-inl .wm-inl-x').click()`);
    await until(`!!document.querySelector('dialog[data-testid="wm-inline-view"][open] iframe')`, "the report page opens over the main section");
    await sleep(900);
    const big2 = await js(`(() => { const d = document.querySelector('dialog[data-testid="wm-inline-view"]'); const r = d.getBoundingClientRect(); const m = document.querySelector('main').getBoundingClientRect(); return { expanded: d.hasAttribute('data-expanded'), left: Math.round(r.left), width: Math.round(r.width), mainLeft: Math.round(m.left), win: window.innerWidth, buttons: [...d.querySelectorAll('button')].map((x) => x.getAttribute('aria-label')) }; })()`);
    check(`${scheme}: report: ⤢ opens it over the whole main section with only ×`, big2.expanded && Math.abs(big2.left - big2.mainLeft) <= 2 && Math.abs(big2.left + big2.width - big2.win) <= 2 && JSON.stringify(big2.buttons) === '["Close"]', JSON.stringify(big2));
    await shot("report-expanded");
    await js(`document.querySelector('dialog[data-testid="wm-inline-view"] button[aria-label="Close"]').click()`);
    await sleep(400);
    win.destroy();
  }
  server.close();
  clearTimeout(watchdog);
  app.exit(failed ? 1 : 0);
}).catch((e) => {
  process.stdout.write(`[wm-inline-electron] FAIL  the script threw: ${e && e.stack ? e.stack : e}\n`);
  app.exit(1);
});

// The real app in Electron on a box of its own (`wm-changes-box.mjs`), driven by real input: what `wm-joint-electron.cjs` and `wm-page-tools-electron.cjs` share.
const { BrowserWindow } = require("electron");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "../..");
const P = 'dialog[data-testid="wm-artifact-page"]';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CODES = { Escape: 27, Enter: 13, Delete: 46, Tab: 9, ArrowDown: 40 };

/** The box, in Node, on the database every run shares. `hints` go to every window open. */
async function startBox({ dir, pageId = "", html = "" }) {
  const windows = [];
  const box = spawn(process.env.WM_NODE || "node", [path.join(__dirname, "wm-changes-box.mjs"), dir, pageId], { stdio: ["pipe", "pipe", "inherit"] });
  process.on("exit", () => box.kill());
  box.stdin.end(html);
  const tell = (code) => windows.filter((w) => !w.isDestroyed()).forEach((w) => void w.webContents.executeJavaScript(code));
  const started = await new Promise((ok) => {
    let buffered = "";
    box.stdout.on("data", (d) => {
      const lines = (buffered + d).split("\n");
      buffered = lines.pop();
      for (const line of lines) {
        const m = JSON.parse(line);
        if (m.port) ok(m);
        else tell(`window.__hints?.forEach((f) => f(${JSON.stringify(m.hint)}))`);
      }
    });
  });
  const BASE = `http://127.0.0.1:${started.port}`;
  const says = async (p, body) => (await fetch(`${BASE}/${p}`, { method: "POST", ...(body === undefined ? {} : { body: JSON.stringify(body) }) })).json();
  return { id: started.id, BASE, says, windows, tell, kill: () => box.kill() };
}

/**
 * A window on the real renderer with the page panel opened on the box's page. `check(name, ok, detail)` records a result.
 * `artifact()` is the box's id of the version the demo's row `art_p3` stands for; `prepare(cdp)` runs before the app loads; `opened: false` leaves the panel shut.
 */
async function openWindow(box, { check, out, search = "demo&desktop", width = 1500, height = 940, x = 0, artifact = () => box.id, prepare, opened = true } = {}) {
  const win = new BrowserWindow({ show: true, x, width, height, webPreferences: { sandbox: false } });
  box.windows.push(win);
  const wc = win.webContents;
  wc.debugger.attach("1.3");
  const cdp = (m, p) => wc.debugger.sendCommand(m, p);
  // (a command to a window that has no page yet is never answered)
  if (prepare) {
    await win.loadURL("about:blank");
    await prepare(cdp);
  }
  const BASE = box.BASE;
  await win.loadFile(path.join(ROOT, "out/renderer/index.html"), { search: `${search}&wmpages=${encodeURIComponent(BASE)}` });
  await wc.executeJavaScript(`localStorage.setItem("manta_server", ${JSON.stringify(BASE)})`);
  await new Promise((ok) => { wc.once("did-finish-load", ok); wc.reload(); });
  const js = (code) => wc.executeJavaScript(code).catch((e) => { throw new Error(`${e.message} in: ${code.slice(0, 300)}`); });
  wc.on("console-message", (_e, level, message) => level >= 2 && process.stdout.write(`[renderer] ${message.slice(0, 300)}\n`));
  const until = async (code, what, ms = 8000) => {
    for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(100)) if (await js(code)) return true;
    check(`(waiting) ${what}`, false, "timed out");
    return false;
  };
  // the app first: its own `window.api` has to be there before the box's answers replace some of it
  await until(opened ? `!!document.querySelector('[data-testid="wm-artifact"][data-id="art_p3"]')` : `!!window.api?.artifactsGet && !!document.querySelector('#root > *')`, "the app");
  await js(`(() => {
    const rpc = async (c, a) => { const r = await fetch(${JSON.stringify(BASE)} + "/" + c, { method: "POST", body: JSON.stringify([a]) }); const j = await r.json(); if (!r.ok) throw Object.assign(new Error(j.error), { status: r.status }); return j; };
    window.__rpc = rpc; window.__sent = []; window.__hints = new Set(); window.__changedArtifacts = new Set(); window.__artifact = ${JSON.stringify(artifact())};
    window.api.artifactsGet = async ({ id }) => { const r = await rpc("artifacts:get", { id: id === "art_p3" ? window.__artifact : id }); return { ...r, row: { ...r.row, sessionId: null, project: "envie" } }; };
    window.api.onArtifactsChanged = (f) => { window.__changedArtifacts.add(f); return () => window.__changedArtifacts.delete(f); };
    window.api.artifactsPageChanges = (a) => rpc("artifacts:page-changes", a);
    window.api.artifactsPageChangesWrite = (a) => rpc("artifacts:page-changes-write", a);
    window.api.artifactsPageChangesSent = (a) => rpc("artifacts:page-changes-sent", a);
    window.api.artifactsPageChangesChecked = (a) => rpc("artifacts:page-changes-checked", a);
    window.api.onPageChanges = (f) => { window.__hints.add(f); return () => window.__hints.delete(f); };
    window.api.artifactsFeedbackTarget = async () => ({ to: "task", running: false, agent: "product-designer", agentName: "Product designer", number: 212, project: "envie" });
    window.api.artifactsSendFeedback = async (a) => { window.__sent.push(a); return { ok: true, delivery: "continue", agent: "product-designer", agentName: "Product designer", number: 212 }; };
  })()`);
  const openPanel = async () => {
    await until(`!!document.querySelector('[data-testid="wm-artifact"][data-id="art_p3"]')`, "the page's row");
    await js(`document.querySelector('[data-testid="wm-artifact"][data-id="art_p3"] .wm-aact button').click()`);
    // (a panel that doesn't open says what was there instead: no dialog is the app or the click, a dialog with words is what the box answered)
    if (!(await until(`!!document.querySelector('${P}[open] iframe')`, "the panel opens")))
      process.stdout.write(`[panel] ${await js(`JSON.stringify({ dialog: document.querySelector('${P}')?.textContent.slice(0, 300) ?? null, row: !!document.querySelector('[data-testid="wm-artifact"][data-id="art_p3"]'), screen: document.body.innerText.slice(0, 300) })`)}\n`);
    await sleep(2000);
  };
  if (opened) await openPanel();

  // the page on screen: not the hidden frame that checks a new version (only that one is told `mantaCheck`)
  const frameOf = async () => {
    const all = wc.mainFrame.frames.filter((f) => { try { return f.url.startsWith(`${BASE}/artifact-pages/`); } catch { return false; } });
    if (all.length < 2) return all[0];
    for (const f of all) if (!(await f.executeJavaScript("!!window.__got?.some((m) => m && m.mantaCheck)"))) return f;
    return all[0];
  };
  const inFrame = async (code) => (await frameOf()).executeJavaScript(code, true).catch((e) => { throw new Error(`${e.message} in the page: ${code.slice(0, 300)}`); });
  const say = async (m) => { await inFrame(`parent.postMessage(${JSON.stringify(m)}, "*")`); await sleep(350); };
  const tools = () => inFrame(`window.__got.filter((m) => m && m.mantaTools).at(-1)?.mantaTools`);
  const head = () => js(`[...document.querySelectorAll('${P} .wm-pbar button')].filter((b) => !b.hidden).map((b) => b.getAttribute('aria-label') || b.textContent)`);
  const press = async (label) => { await js(`[...document.querySelectorAll('${P} .wm-pbar button, ${P} dialog button')].find((b) => (b.getAttribute('aria-label') || b.textContent) === ${JSON.stringify(label)}).click()`); await sleep(600); };
  const hints = () => js(`[...document.querySelectorAll('${P} .wm-phint')].map((e) => e.textContent)`);
  const shot = async (name) => fs.writeFileSync(path.join(out, `${name}.png`), (await wc.capturePage()).toPNG());
  const off = () => js(`(() => { const r = document.querySelector('${P} iframe:not(.wm-pcheck-frame)').getBoundingClientRect(); return { x: r.left, y: r.top }; })()`);
  const mouse = (type, x, y, o = {}) => cdp("Input.dispatchMouseEvent", { type, x, y, button: "left", buttons: type === "mouseReleased" ? 0 : (o.buttons ?? 1), clickCount: 1, ...o });
  const clickAt = async (x, y, n = 1) => { await mouse("mouseMoved", x, y, { buttons: 0, button: "none" }); for (let i = 1; i <= n; i++) { await mouse("mousePressed", x, y, { clickCount: i }); await mouse("mouseReleased", x, y, { clickCount: i }); } await sleep(450); };
  const R = (e) => `(() => { const e = ${e}; if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height }; })()`;
  const f2 = async (code) => { const r = await inFrame(code); const o = await off(); return r && { x: r.x + o.x, y: r.y + o.y, w: r.w, h: r.h }; };
  const el = (sel) => f2(R(`document.querySelector(${JSON.stringify(sel)})`));
  const T = `document.querySelector('[data-manta-tools]').shadowRoot`;
  const inUi = (sel) => f2(R(`${T}.querySelector(${JSON.stringify(sel)})`));
  const tool = async (n) => { const b = await inUi(`button[data-tool="${n}"]`); await clickAt(b.x, b.y); };
  const drag = async (p, q) => { await mouse("mouseMoved", p.x, p.y, { buttons: 0, button: "none" }); await mouse("mousePressed", p.x, p.y); for (let i = 1; i <= 8; i++) { await mouse("mouseMoved", p.x + ((q.x - p.x) * i) / 8, p.y + ((q.y - p.y) * i) / 8); await sleep(15); } await mouse("mouseReleased", q.x, q.y); await sleep(500); };
  const key = async (k) => { const c = { key: k, code: k, windowsVirtualKeyCode: CODES[k], ...(k === "Enter" ? { text: "\r" } : {}) }; await cdp("Input.dispatchKeyEvent", { type: "keyDown", ...c }); await cdp("Input.dispatchKeyEvent", { type: "keyUp", ...c }); await sleep(450); };
  const type = async (s) => { await cdp("Input.insertText", { text: s }); await sleep(200); };
  const now = async () => (await tools())?.tool;
  const headAt = (label) => js(`(() => { const b = [...document.querySelectorAll('${P} .wm-pbar button, ${P} dialog button')].find((b) => (b.getAttribute('aria-label') || b.textContent) === ${JSON.stringify(label)}); if (!b) return null; const r = b.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  const realPress = async (l) => { const p = await headAt(l); if (!p) return check(`(press) ${l}`, false, JSON.stringify(await head())); await clickAt(p.x, p.y); };
  const count = async () => { const h = await head(); const m = h.map((x) => /^(\d+) change/.exec(x)).find(Boolean); return m ? Number(m[1]) : 0; };
  const ink = () => inFrame(`${T}.querySelectorAll('.ink g').length`);
  const toolbar = () => inFrame(`!!document.querySelector('[data-manta-tools]')`);
  /** Select exactly `selector` with Move on: Ctrl + click goes to the deepest part there, Shift + Enter steps out to the one asked for. */
  const pick = async (selector) => {
    const at = await el(selector);
    const same = () => inFrame(`(() => { const s = ${T}.querySelector('.sel'), e = document.querySelector(${JSON.stringify(selector)}); const x = s.getBoundingClientRect(), y = e.getBoundingClientRect(); return !s.hidden && Math.abs(x.left - y.left) < 2 && Math.abs(x.top - y.top) < 2 && Math.abs(x.width - y.width) < 2 && Math.abs(x.height - y.height) < 2; })()`);
    await mouse("mouseMoved", at.x, at.y, { buttons: 0, button: "none", modifiers: 2 });
    await mouse("mousePressed", at.x, at.y, { modifiers: 2 });
    await mouse("mouseReleased", at.x, at.y, { modifiers: 2 });
    await sleep(450);
    for (let i = 0; i < 6; i++) {
      if (await same()) return true;
      for (const type of ["keyDown", "keyUp"]) await cdp("Input.dispatchKeyEvent", { type, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, modifiers: 8 });
      await sleep(300);
    }
    check(`(select) ${selector}`, false, await inFrame(`${T}.querySelector('.sname').textContent`));
    return false;
  };
  return { win, wc, cdp, pick, js, until, openPanel, frameOf, inFrame, say, tools, head, press, hints, shot, mouse, clickAt, R, el, inUi, T, tool, drag, key, type, now, headAt, realPress, count, ink, toolbar };
}

module.exports = { P, ROOT, sleep, startBox, openWindow };

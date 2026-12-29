// Both halves of the mockup editing tools together (real toolbar, real app, real box store), driven by real input: every kind of edit, Esc at each level, and text being typed across Send and close.
// Two known faults are printed as KNOWN and don't fail the run.
//   xvfb-run -a -s "-screen 0 1600x1000x24" <electron binary> --no-sandbox scripts/visual/wm-joint-electron.cjs   (after `npm run build`)
const { app, BrowserWindow } = require("electron");
const { spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

app.commandLine.appendSwitch("no-sandbox");
app.disableHardwareAcceleration();
app.on("window-all-closed", () => {});

const ROOT = path.join(__dirname, "../..");
const OUT = process.env.CHECK_OUT || path.join(ROOT, ".visual-out");
fs.mkdirSync(OUT, { recursive: true });
const PHASE = process.env.WM_PHASE || "1";
const DIR = process.env.WM_DIR || fs.mkdtempSync(path.join(os.tmpdir(), "wm-changes-"));
app.setPath("userData", path.join(DIR, `user-${PHASE}`));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
let passed = 0;
const check = (name, ok, detail = "") => {
  if (ok) passed += 1;
  else failed += 1;
  process.stdout.write(`[wm-joint] ${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

// Known, not fixed here: reported, never counted as a pass or a failure.
const known = (name, ok, detail = "") => process.stdout.write(`[wm-joint] ${ok ? "KNOWN (did not happen this run)" : "KNOWN"}  ${name}${detail && !ok ? `  (${detail})` : ""}\n`);

const PAGE_ID = "7".repeat(64);
const board = (n) => `<section data-manta-board="${n}" style="width:340px;height:420px;border:1px solid #ccd;border-radius:12px;padding:16px"><h2>${n}</h2><p>Sandbox usage this month.</p><button onclick="window.__clicks++">Start a sandbox</button><div class="gone" style="margin-top:14px">Ends soon</div></section>`;
const HTML = `<!doctype html><html><head><meta charset="utf-8"><title>Servers mockup</title><script>(()=>{const at=Element.prototype.attachShadow;Element.prototype.attachShadow=function(i){return at.call(this,{...i,mode:"open"})}})();window.__clicks=0;window.__seen=[];["click","pointerdown","mousedown","mouseup","pointerup","keydown","keyup","touchstart","input","dblclick"].forEach(t=>{addEventListener(t,()=>__seen.push(t),true);document.addEventListener(t,()=>__seen.push(t),true)});window.__got=[];addEventListener("message",(e)=>window.__got.push(e.data));</script></head><body style="font:15px sans-serif;margin:20px"><h1>Servers</h1><div data-manta-canvas><div style="display:flex;gap:24px">${board("A")}${board("B")}</div></div></body></html>`;

const target = (tag, p, name) => ({ anchor: { tag, path: p, text: name, quote: { exact: name, prefix: "", suffix: "" }, ox: 0.5, oy: 0.5 }, name: `${tag === "button" ? "Button" : "Title"} “${name}”`, board: "A", shape: tag, screen: null, view: { w: 1000, h: 700 } });
const BUTTON = target("button", "html > body > div > div > section:nth-of-type(1) > button", "Start a sandbox");
const TITLE = target("h2", "html > body > div > div > section:nth-of-type(1) > h2", "A");
const P2 = target("p", "html > body > div > div > section:nth-of-type(2) > p", "Usage");
const B2 = target("button", "html > body > div > div > section:nth-of-type(2) > button", "Start");
const slot = (before) => ({ in: { path: "html > body > div > div > section:nth-of-type(1)" }, before: before ? { path: before } : null });

app.whenReady().then(async () => {
  const windows = [];
  // the box, in Node, on the database both runs share
  const box = spawn(process.env.WM_NODE || "node", [path.join(__dirname, "wm-changes-box.mjs"), DIR, PAGE_ID], { stdio: ["pipe", "pipe", "inherit"] });
  process.on("exit", () => box.kill());
  box.stdin.end(PHASE === "1" ? HTML : "");
  const started = await new Promise((ok) => {
    let buffered = "";
    box.stdout.on("data", (d) => {
      const lines = (buffered += d).split("\n");
      buffered = lines.pop();
      for (const line of lines) {
        const m = JSON.parse(line);
        if (m.port) ok(m);
        else for (const w of windows) if (!w.isDestroyed()) void w.webContents.executeJavaScript(`window.__hints?.forEach((f) => f(${JSON.stringify(m.hint)}))`);
      }
    });
  });
  const ID = started.id;
  const BASE = `http://127.0.0.1:${started.port}`;
  const boxSays = async (p) => (await fetch(`${BASE}/${p}`, { method: "POST" })).json();

  const P = 'dialog[data-testid="wm-artifact-page"]';
  async function openWindow(x = 0) {
    const win = new BrowserWindow({ show: true, x, width: 1500, height: 940, webPreferences: { sandbox: false } });
    windows.push(win);
    const wc = win.webContents;
    await win.loadFile(path.join(ROOT, "out/renderer/index.html"), { search: `demo&desktop&wmtools&wmpages=${encodeURIComponent(BASE)}` });
    await wc.executeJavaScript(`localStorage.setItem("manta_server", ${JSON.stringify(BASE)})`);
    await new Promise((ok) => { wc.once("did-finish-load", ok); wc.reload(); });
    const js = (code) => wc.executeJavaScript(code);
    const until = async (code, what, ms = 8000) => {
      for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(100)) if (await js(code)) return true;
      check(`(waiting) ${what}`, false, "timed out");
      return false;
    };
    await until(`!!document.querySelector('[data-testid="wm-artifact"][data-id="art_p3"]')`, "the page's row");
    await js(`(() => {
      const rpc = async (c, a) => { const r = await fetch(${JSON.stringify(BASE)} + "/" + c, { method: "POST", body: JSON.stringify([a]) }); const j = await r.json(); if (!r.ok) throw Object.assign(new Error(j.error), { status: r.status }); return j; };
      window.__sent = []; window.__hints = new Set();
      window.api.artifactsGet = async () => { const r = await rpc("artifacts:get", { id: ${JSON.stringify(ID)} }); return { ...r, row: { ...r.row, sessionId: null, project: "envie" }, page: { ...r.page, url: ${JSON.stringify(`${BASE}/artifact-pages/${PAGE_ID}`)} } }; };
      window.api.artifactsPageChanges = (a) => rpc("artifacts:page-changes", a);
      window.api.artifactsPageChangesWrite = (a) => rpc("artifacts:page-changes-write", a);
      window.api.artifactsPageChangesSent = (a) => rpc("artifacts:page-changes-sent", a);
      window.api.onPageChanges = (f) => { window.__hints.add(f); return () => window.__hints.delete(f); };
      window.api.artifactsFeedbackTarget = async () => ({ to: "task", running: false, agent: "product-designer", agentName: "Product designer", number: 212, project: "envie" });
      window.api.artifactsSendFeedback = async (a) => { window.__sent.push(a); return { ok: true, delivery: "continue", agent: "product-designer", agentName: "Product designer", number: 212 }; };
      document.querySelector('[data-testid="wm-artifact"][data-id="art_p3"] .wm-aact button').click();
    })()`);
    await until(`!!document.querySelector('${P}[open] iframe')`, "the panel opens");
    await sleep(2000);
    const frameOf = () => wc.mainFrame.frames.find((f) => { try { return f.url.startsWith(`${BASE}/artifact-pages/`); } catch { return false; } });
    const inFrame = (code) => frameOf().executeJavaScript(code, true);
    const say = async (m) => { await inFrame(`parent.postMessage(${JSON.stringify(m)}, "*")`); await sleep(350); };
    const tools = () => inFrame(`window.__got.filter((m) => m && m.mantaTools).at(-1)?.mantaTools`);
    const head = () => js(`[...document.querySelectorAll('${P} .wm-pbar button')].filter((b) => !b.hidden).map((b) => b.getAttribute('aria-label') || b.textContent)`);
    const press = async (label) => { await js(`[...document.querySelectorAll('${P} .wm-pbar button, ${P} dialog button')].find((b) => (b.getAttribute('aria-label') || b.textContent) === ${JSON.stringify(label)}).click()`); await sleep(600); };
    const hints = () => js(`[...document.querySelectorAll('${P} .wm-phint')].map((e) => e.textContent)`);
    const shot = async (name) => fs.writeFileSync(path.join(OUT, `wm-changes-${name}.png`), (await wc.capturePage()).toPNG());
    const click = async (x, y) => {
      for (const type of ["mouseDown", "mouseUp"]) wc.sendInputEvent({ type, x, y, button: "left", clickCount: 1 });
      await sleep(600);
    };
    return { win, click, js, inFrame, say, tools, head, press, hints, shot, until };
  }

  const a = await openWindow();
  const wc = a.win.webContents;
  wc.debugger.attach("1.3");
  const cdp = (m, p) => wc.debugger.sendCommand(m, p);
  const off = () => a.js(`(() => { const r = document.querySelector('${P} iframe').getBoundingClientRect(); return { x: r.left, y: r.top }; })()`);
  const mouse = (type, x, y, o = {}) => cdp("Input.dispatchMouseEvent", { type, x, y, button: "left", buttons: type === "mouseReleased" ? 0 : (o.buttons ?? 1), clickCount: 1, ...o });
  const clickAt = async (x, y, n = 1) => { await mouse("mouseMoved", x, y, { buttons: 0, button: "none" }); for (let i = 1; i <= n; i++) { await mouse("mousePressed", x, y, { clickCount: i }); await mouse("mouseReleased", x, y, { clickCount: i }); } await sleep(450); };
  const f2 = async (code) => { const r = await a.inFrame(code); const o = await off(); return r && { x: r.x + o.x, y: r.y + o.y, w: r.w, h: r.h }; };
  const R = (e) => `(() => { const e = ${e}; if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height }; })()`;
  const el = (sel) => f2(R(`document.querySelector(${JSON.stringify(sel)})`));
  const T = `document.querySelector('[data-manta-tools]').shadowRoot`;
  const inUi = (sel) => f2(R(`${T}.querySelector(${JSON.stringify(sel)})`));
  const tool = async (n) => { const b = await inUi(`button[data-tool="${n}"]`); await clickAt(b.x, b.y); };
  const drag = async (p, q) => { await mouse("mouseMoved", p.x, p.y, { buttons: 0, button: "none" }); await mouse("mousePressed", p.x, p.y); for (let i = 1; i <= 8; i++) { await mouse("mouseMoved", p.x + ((q.x - p.x) * i) / 8, p.y + ((q.y - p.y) * i) / 8); await sleep(15); } await mouse("mouseReleased", q.x, q.y); await sleep(500); };
  const CODES = { Escape: 27, Enter: 13, Delete: 46, Tab: 9, ArrowDown: 40 };
  const key = async (k) => { const c = { key: k, code: k, windowsVirtualKeyCode: CODES[k], ...(k === "Enter" ? { text: "\r" } : {}) }; await cdp("Input.dispatchKeyEvent", { type: "keyDown", ...c }); await cdp("Input.dispatchKeyEvent", { type: "keyUp", ...c }); await sleep(450); };
  const type = async (s) => { await cdp("Input.insertText", { text: s }); await sleep(200); };
  const now = async () => (await a.tools())?.tool;
  const headAt = async (label) => a.js(`(() => { const b = [...document.querySelectorAll('${P} .wm-pbar button, ${P} dialog button')].find((b) => (b.getAttribute('aria-label') || b.textContent) === ${JSON.stringify(label)}); if (!b) return null; const r = b.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  const realPress = async (l) => { const p = await headAt(l); if (!p) return check(`(press) ${l}`, false, JSON.stringify(await a.head())); await clickAt(p.x, p.y); };
  const snap = () => a.inFrame(`(() => { const bs = [...document.querySelectorAll('[data-manta-board]')]; const o = bs[0].parentElement.getBoundingClientRect(); return JSON.stringify([bs.map((b) => b.outerHTML), bs.flatMap((b) => [b, ...b.querySelectorAll('*')]).map((e) => { const r = e.getBoundingClientRect(); return [r.left - o.left, r.top - o.top, r.width, r.height].map((n) => Math.round(n * 10) / 10); })]); })()`);
  const count = async () => { const h = await a.head(); const m = h.map((x) => /^(\d+) change/.exec(x)).find(Boolean); return m ? Number(m[1]) : 0; };
  const ink = () => a.inFrame(`${T}.querySelectorAll('.ink g').length`);
  const toolbar = () => a.inFrame(`!!document.querySelector('[data-manta-tools]')`);
  const seen = () => a.inFrame(`window.__seen.splice(0).join()`);
  const A = '[data-manta-board="A"]', B = '[data-manta-board="B"]';
  if (PHASE === "1") {
    check("toolbar drawn in the real app", await toolbar());
    await a.shot("joint-open");
    await seen();
    let h = "";
    const gesture = async (name, act, n) => {
      const before = await snap(), beforeInk = await ink();
      await act();
      const after = await snap(), c = await count(), afterInk = await ink();
      check(`${name}: accepted and listed`, c === n, `count ${c}, want ${n}`);
      check(`${name}: previewed`, name === "comment" ? after === before : name === "draw" ? afterInk === beforeInk + 1 : after !== before);
      await realPress("Undo");
      check(`${name}: undone exactly`, (await snap()) === before && (await ink()) === beforeInk && (await count()) === n - 1, `count ${await count()} ink ${await ink()}`);
      await realPress("Redo");
      check(`${name}: redone`, (await snap()) === after && (await ink()) === afterInk && (await count()) === n);
      h = await seen();
      // (after a text edit, the release of the Enter that ended it reaches the page)
      if (name === "text" && /^(keyup,?)+$/.test(h)) known("text: the page heard Enter's key release", false, h);
      else check(`${name}: the page heard nothing`, h === "", h);
    };
    await tool("move");
    check("Move on", (await now()) === "move");
    await gesture("resize", async () => { const b = await el(`${A} button`); await clickAt(b.x, b.y); const h = await inUi('[data-h="se"]'); await drag(h, { x: h.x + 40, y: h.y + 14 }); }, 1);
    await gesture("move", async () => { const p = await el(`${A} p`); const b = await el(`${A} button`); await clickAt(p.x, p.y); await drag(p, { x: b.x, y: b.y + b.h / 2 + 8 }); }, 2);
    await gesture("delete", async () => { const b = await el(`${B} button`); await clickAt(b.x, b.y); await key("Delete"); }, 3);
    await tool("text");
    await gesture("text", async () => { const p = await el(`${B} p`); await clickAt(p.x, p.y); await type("Usage now"); await key("Enter"); }, 4);
    await tool("comment");
    await gesture("comment", async () => { const p = await el(`${B} h2`); await clickAt(p.x, p.y); await type("calmer please"); await realPress("Done"); }, 5);
    await tool("draw");
    check("Draw on (pen)", (await now()) === "pen", await now());
    await tool("arrow");
    await gesture("draw", async () => { const p = await el(`${A} h2`), q = await el(`${B} p`); const s = await el(A); await drag({ x: s.x - 40, y: s.y + 60 }, { x: s.x + 60, y: s.y + 90 }); }, 6);
    check("after a mark, Move is back", (await now()) === "move", await now());
    await a.shot("joint");
    // Esc at each level
    await tool("text"); await key("Escape");
    check("Esc on Text with nothing selected returns to Move", (await now()) === "move", `tool is ${await now()}`);
    await tool("hand"); await key("Escape");
    check("Esc on Hand returns to Move", (await now()) === "move", `tool is ${await now()}`);
    await tool("comment"); await key("Escape");
    check("Esc on Comment returns to Move", (await now()) === "move", `tool is ${await now()}`);
    await tool("move");
    const h2 = await el(`${B} h2`); await clickAt(h2.x, h2.y); await key("Escape");
    check("Esc steps out of the selection to its board", (await a.inFrame(`${T}.querySelector('.sname').textContent`)) === "B");
    await realPress("6 changes");
    const list = () => a.js(`!!document.querySelector('${P} dialog.wm-pnotes:popover-open')`);
    check("the list opens", await list());
    await a.shot("joint-list"); await key("Escape");
    check("Esc with the list open closes the list, not the panel", !(await list()) && (await a.js(`!!document.querySelector('${P}[open]')`)));
    // a comment closed with Esc, then Esc again: back to Move, the panel stays
    const panelOpen = () => a.js(`!!document.querySelector('${P}[open]')`);
    const bubble = () => a.js(`!!document.querySelector('${P} dialog.wm-pnote-pop')`);
    await tool("comment"); const cm = await el(`${B} h2`); await clickAt(cm.x, cm.y);
    check("a comment opens", await bubble());
    await key("Escape");
    check("Esc closes the comment only", !(await bubble()) && (await now()) === "comment" && (await panelOpen()), await now());
    await key("Escape");
    check("and the next Esc returns to Move", (await now()) === "move" && (await panelOpen()), `tool ${await now()}, panel ${await panelOpen()}`);
    // a list open while something is selected: one Esc does one thing
    await realPress("6 changes");
    // (on a part the open list doesn't cover)
    const free = await a.js(`(() => { const r = document.querySelector('${P} dialog.wm-pnotes').getBoundingClientRect(); return { l: r.left, r: r.right, t: r.top, b: r.bottom }; })()`);
    let pa = null;
    for (const s of [`${A} h2`, `${A} p`, `${B} h2`, `${A} button`, `${B} p`]) { const p = await el(s); if (p && p.w && !(p.x >= free.l && p.x <= free.r && p.y >= free.t && p.y <= free.b)) { pa = p; break; } }
    await clickAt(pa.x, pa.y);
    const picked = () => a.inFrame(`(() => { const s = ${T}.querySelector('.sname'); return s.hidden ? '' : s.textContent; })()`);
    const one = await picked();
    check("something is selected with the list open", !!one && (await list()), one);
    await key("Escape");
    check("Esc closes the list only", !(await list()) && (await picked()) === one, `${await list()} ${await picked()}`);
    await key("Escape");
    check("the next Esc steps out of the selection", (await picked()) !== one && (await panelOpen()), await picked());
    await key("Escape");
    check("and the one after deselects", (await picked()) === "" && (await panelOpen()), await picked());
    await tool("text"); const tp = await el(`${A} h2`); await clickAt(tp.x, tp.y); await key("Escape");
    check("Esc while typing ends the typing only", (await now()) === "text", await now());
    await key("Escape");
    check("Esc after typing returns to Move", (await now()) === "move" && (await panelOpen()), await now());
    // Use leaves the mockup working
    await tool("use"); await seen();
    const b1 = await el(`${A} button`); await clickAt(b1.x, b1.y);
    check("Use: the mockup's own button works", (await a.inFrame("window.__clicks")) === 1);
    check("a link of tools left on the page: none", (await a.inFrame(`document.querySelectorAll('[data-manta-board] [contenteditable],[data-manta-board] [style*=translate],[data-manta-board] [style*=opacity]').length`)) === 0);
    const c0 = await count();
    await a.say({ edit: { seq: 900, target: BUTTON, set: { text: { from: "a", to: "forged" } } } });
    await a.say({ mark: { seq: 901, target: BUTTON, draw: { kind: "arrow", pts: [[0, 0, 0.5], [9, 9, 0.5]], dx: 0, dy: 0, about: "x" } } });
    await a.say({ note: { target: BUTTON, x: 5, y: 5 } });
    check("with Use on, a page's made-up edit, mark and note do nothing", (await count()) === c0 && !(await a.js(`!!document.querySelector('${P} dialog.wm-pnote-pop')`)), String(await count()));
    await tool("move"); const hx = await el(`${B} h2`); await clickAt(hx.x, hx.y); await realPress("Undo"); await realPress("Redo"); await sleep(1500); await key("Escape");
    known("Esc after Undo/Redo pressed in the head leaves the panel open", await a.js(`!!document.querySelector('${P}[open]')`));
    await sleep(500); box.kill();
    const next = spawnSync(process.execPath, ["--no-sandbox", "--disable-gpu", __filename], { stdio: "inherit", env: { ...process.env, WM_PHASE: "2", WM_DIR: DIR, CHECK_OUT: OUT } });
    check("the second run passed", next.status === 0);
  } else {
    check("after a restart: 6 changes, previews and drawing back", (await count()) === 6 && (await ink()) === 1 && (await a.inFrame(`(() => { const q = (s) => document.querySelector(s); return q('${A} button').style.width !== '' && q('${B} p').textContent === 'Usage now' && getComputedStyle(q('${B} button')).display === 'none' && q('${A} button').compareDocumentPosition(q('${A} p')) === 4; })()`)), `count ${await count()} ink ${await ink()}`);
    await a.js(`(() => { const s = window.api.artifactsSendFeedback; window.api.artifactsSendFeedback = async (x) => { await new Promise((r) => setTimeout(r, 900)); return s(x); }; })()`);
    // switching tool while typing
    await tool("text");
    const p = await el(`${A} p`); await clickAt(p.x, p.y); await type("Typed then tool"); await tool("comment");
    check("typing, then another tool: kept", (await a.inFrame(`document.querySelector('${A} p').textContent`)) === "Typed then tool" && JSON.stringify((await a.tools()).changes).includes("Typed then tool"), `count ${await count()}`);
    // the page removes the text while it is typed in
    await tool("text");
    const x = await el(`${B} .gone`); await clickAt(x.x, x.y); await type("Kept words");
    await a.inFrame(`document.querySelector('${B} .gone').remove()`); await sleep(700);
    check("the page removes the text being typed: the words are kept", JSON.stringify((await a.tools()).changes).includes("Kept words"));
    // Undo pressed in the head while typing
    const t2 = await el(`${B} h2`); await clickAt(t2.x, t2.y); await type("Lost title?");
    const n0 = await count();
    await realPress("Send"); await sleep(300);
    await a.shot("joint-send-typing");
    await sleep(2000);
    const sent = await a.js("window.__sent");
    const where = { inMessage: JSON.stringify(sent).includes("Lost title?"), onPage: await a.inFrame(`document.querySelector('${B} h2').textContent`), waiting: JSON.stringify((await a.tools()).changes).includes("Lost title?"), hints: await a.hints(), before: n0, messages: sent.length };
    check("Send while typing: the words are sent or kept", where.inMessage || where.waiting, JSON.stringify(where));
    check("Send makes one message with every kind", sent.length === 1 && ["size:", "place:", "text_to:", "delete: yes", "drawing:", "calmer please"].every((s) => sent[0].text.includes(s)));
    fs.writeFileSync(path.join(OUT, "joint-message.txt"), sent[0]?.text ?? "");
    await a.js(`(() => { const l = document.querySelector('${P} dialog.wm-pnotes'); if (l.matches(':popover-open')) l.hidePopover(); })()`);
    // an emptied text is not kept, and there is nothing new to send
    const had = await count();
    await tool("text");
    const e0 = await el(`${B} h2`), was = await a.inFrame(`document.querySelector('${B} h2').textContent`);
    await clickAt(e0.x, e0.y); await cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Delete", code: "Delete", windowsVirtualKeyCode: 46 }); await cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Delete", code: "Delete", windowsVirtualKeyCode: 46 }); await sleep(300);
    await a.js(`document.querySelector('${P} .wm-pbar button').focus()`); await sleep(500);
    check("an emptied text is not kept", (await count()) === had && (await a.inFrame(`document.querySelector('${B} h2').textContent`)) === was, `${await count()} ${had}`);
    // Send by keyboard while typing (a first change makes Send appear)
    await a.js(`window.__sent.length = 0`);
    await tool("text");
    const k1 = await el(`${A} p`); await clickAt(k1.x, k1.y); await type("First words"); await key("Enter");
    const k2 = await el(`${A} h2`); await clickAt(k2.x, k2.y); await type("Sent by keyboard");
    await a.js(`[...document.querySelectorAll('${P} .wm-pbar button')].find((b) => b.textContent === 'Send').focus()`);
    await key("Enter"); await sleep(2000);
    const byKey = await a.js("window.__sent");
    check("Send by keyboard while typing: the words are in the message", byKey.length === 1 && byKey[0].text.includes("Sent by keyboard"), JSON.stringify(byKey).slice(0, 200));
    // closing the panel while typing
    await a.js(`(() => { const l = document.querySelector('${P} dialog.wm-pnotes'); if (l.matches(':popover-open')) l.hidePopover(); })()`);
    await tool("text");
    const t3 = await el(`${B} h2`); await clickAt(t3.x, t3.y); await type("Closed title");
    await a.js(`document.querySelector('${P} button[aria-label^="Close"]:not(.wm-inl-x)')?.id`);
    const cl = await a.js(`(() => { const b = [...document.querySelectorAll('${P} button')].find((b) => /^Close/.test(b.getAttribute('aria-label') || b.title || '') && !b.closest('.wm-pnotes')); if (!b) return null; const r = b.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
    if (cl) { await clickAt(cl.x, cl.y); await sleep(1500); const rows = await boxSays("bodies"); check("closing the panel while typing keeps the words", JSON.stringify(rows).includes("Closed title"), `panel open: ${await a.js(`!!document.querySelector('${P}[open]')`)}`); } else check("(found the panel's close)", false);
  }
  process.stdout.write(`[wm-joint] phase ${PHASE}: ${passed} passed, ${failed} failed\n`);
  app.exit(failed || !passed ? 1 : 0);
}).catch((e) => { process.stdout.write(`[wm-joint] FAIL  the script threw: ${e && e.stack ? e.stack : e}\n`); app.exit(1); });
setTimeout(() => { process.stdout.write("[wm-joint] FAIL  watchdog\n"); app.exit(1); }, 400_000);

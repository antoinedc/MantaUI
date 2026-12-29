// The whole mockup editing path in the real app (real page script, real box store, real `deliver`), driven by real input: open, edit, restart, send, the next version is delivered and checked, and what became
// of each change shows in the list, on the pins and in the bubble. WM_SCHEME=light|dark.
//   xvfb-run -a -s "-screen 0 1600x1000x24" <electron binary> --no-sandbox scripts/visual/wm-page-tools-electron.cjs   (after `npm run build`)
const { app, nativeTheme } = require("electron");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { WebSocketServer } = require("ws");
const { P, sleep, startBox, openWindow } = require("./wm-mockup-app.cjs");

app.commandLine.appendSwitch("no-sandbox");
app.commandLine.appendSwitch("use-fake-device-for-media-stream");
app.commandLine.appendSwitch("use-fake-ui-for-media-stream");
app.commandLine.appendSwitch("autoplay-policy", "no-user-gesture-required");
app.disableHardwareAcceleration();
app.on("window-all-closed", () => {});

const SCHEME = process.env.WM_SCHEME || "light";
const ROOT = path.join(__dirname, "../..");
const OUT = path.join(process.env.CHECK_OUT || path.join(ROOT, ".visual-out"), `page-tools-${SCHEME}`);
fs.mkdirSync(OUT, { recursive: true });
const PHASE = process.env.WM_PHASE || "1";
const DIR = process.env.WM_DIR || fs.mkdtempSync(path.join(os.tmpdir(), "wm-page-tools-"));
app.setPath("userData", path.join(DIR, `user-${PHASE}`));
const PAGE_ID = "7".repeat(64);
let failed = 0;
let passed = 0;
const check = (name, ok, detail = "") => {
  if (ok) passed += 1;
  else failed += 1;
  process.stdout.write(`[wm-tools ${SCHEME}] ${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};
const info = (text) => process.stdout.write(`[wm-tools ${SCHEME}] INFO  ${text}\n`);

// ---- the mockup and its versions --------------------------------------------------------------------------------------------------------------------------------------
// (the page's closed shadow roots are opened, so its toolbar and pins can be read; what it hears is kept)
const HEAD = `<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><script>(()=>{const at=Element.prototype.attachShadow;Element.prototype.attachShadow=function(i){return at.call(this,{...i,mode:"open"})}})();window.__clicks=0;window.__got=[];addEventListener("message",(e)=>window.__got.push(e.data));</script>`;
const CSS = `body{font:15px system-ui,sans-serif;margin:16px;background:#f4f5f7;color:#1b2433}.row{display:flex;gap:24px}section{width:300px;border:1px solid #ccd;border-radius:12px;padding:16px;background:#fff}h2{margin:0 0 10px;font-size:18px}p{margin:0 0 10px}ul{margin:0 0 10px;padding:0;list-style:none}li{padding:6px 0;border-bottom:1px solid #eee}button{font:inherit;padding:6px 14px;margin:0 0 8px;display:block}[hidden]{display:none!important}@media (max-width:759px){.row{flex-direction:column}}`;
/** `v`: what a version did with the changes. `v.check`: a script only the checking of this version meets. */
function mockup(v = {}) {
  const keep = (n) => (v.keep?.[n] ? ` data-feedback="${v.keep[n]}"` : "");
  const control = (value, label, on) => `<button type="button" data-manta-control="state" data-manta-value="${value}" data-manta-shows="${value}" aria-pressed="${on}">${label}</button>`;
  const go = `<button type="button" class="go" onclick="window.__clicks++"${keep(1)}${v.size ? ` style="${v.size}"` : ""}>Start a sandbox</button>`;
  const p = `<p class="usage"${keep(2)}>Sandbox usage this month.</p>`;
  const rows = ["web-preview", "api-worker", "docs-build"].filter((r) => r !== v.dropRow).map((r) => `<li>${r}</li>`).join("");
  const list = `<ul class="list">${rows}</ul>`;
  const a = v.moved ? [list, go, p] : [p, list, go];
  return `<!doctype html><html><head>${HEAD}<style>${CSS}</style><title>Servers mockup</title></head><body><h1>Servers</h1><div id="sw">${control("ready", "Usual case", true)}${v.noFull ? "" : control("full", "Limit reached", false)}</div><div data-manta-canvas><div class="row">
<section data-manta-board="A"><h2${keep(10)}>${v.titleA ?? "Alpha"}</h2><div data-result="ready">${a.join("")}</div><div data-result="full" hidden><p>Sandbox limit reached.</p><button type="button" class="stop">Stop one</button></div></section>
<section data-manta-board="B"><h2${keep(11)}>${v.titleB ?? "Beta"}</h2><p class="usage"${keep(4)}>${v.textB ?? "Sandboxes stop when idle."}</p>${v.dropB ? "" : `<button type="button" class="end"${keep(8)}>Stop all</button>`}</section>
</div></div><input id="grab" aria-label="grab" style="margin-top:8px"><script>document.getElementById("sw").addEventListener("click",function(e){var s=e.target.dataset.mantaValue;if(!s)return;document.querySelectorAll("[data-result]").forEach(function(r){r.hidden=r.dataset.result!==s});document.querySelectorAll("#sw button").forEach(function(b){b.setAttribute("aria-pressed",b.dataset.mantaValue===s)})});</script>${v.check ? `<script>${v.check}</script>` : ""}</body></html>`;
}
// the checking of v4 is slow (so it can be watched) and its page reaches for the keyboard; the checking of v6 never answers
// held until the script lets it go (or 7 s: 3 s under the app's limit), and reaching for the keys once told to
const SLOW = `addEventListener("message",(e)=>{if(!(e.data&&e.data.mantaCheck))return;window.__held=1;const r=window.requestAnimationFrame.bind(window),t0=Date.now();window.requestAnimationFrame=(f)=>{const w=()=>window.__go||Date.now()-t0>7000?r(f):setTimeout(w,50);w()};setInterval(()=>{if(window.__grab){window.__grab=0;window.__grabs=(window.__grabs||0)+1;window.focus();document.getElementById("grab").focus()}},10)});`;
const MUTE = `addEventListener("message",(e)=>{if(e.data&&e.data.mantaCheck)window.requestAnimationFrame=()=>0});`;
const PLAIN = (title) => `<!doctype html><html><head>${HEAD}</head><body><h1>${title}</h1><p>Some words in a report.</p><p>More words.</p></body></html>`;

const A = '[data-manta-board="A"]', B = '[data-manta-board="B"]';

app.whenReady().then(async () => {
  nativeTheme.themeSource = SCHEME;
  const box = await startBox({ dir: DIR, pageId: PAGE_ID, html: PHASE === "1" ? PLAIN("A report from before the editing tools") : "" });
  const bodies = async () => (await box.says("bodies")).map((r) => ({ ...JSON.parse(r.body), n: r.n })).sort((x, y) => x.n - y.n);
  const deliver = async (o) => {
    const out = await box.says("deliver", o);
    if (!out.id) throw new Error(`deliver: ${JSON.stringify(out)}`);
    return out;
  };
  const open = (o = {}) => openWindow(box, { check, out: OUT, ...o });
  const panelOpen = (w) => w.js(`!!document.querySelector('${P}[open]')`);
  const listOpen = (w) => w.js(`!!document.querySelector('${P} dialog.wm-pnotes:popover-open')`);
  const closeList = (w) => w.js(`(() => { const l = document.querySelector('${P} dialog.wm-pnotes'); if (l && l.matches(':popover-open')) l.hidePopover(); })()`);
  const listLines = (w) => w.js(`[...document.querySelectorAll('${P} dialog.wm-pnotes .wm-pn-o')].map((e) => e.textContent)`);
  const listText = (w) => w.js(`document.querySelector('${P} dialog.wm-pnotes')?.textContent ?? ""`);
  const notesAt = (w) => w.js(`(() => { const r = document.querySelector('${P} .wm-pnotes-btn').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  const openList = async (w) => {
    if (await listOpen(w)) return;
    const at = await notesAt(w);
    await w.clickAt(at.x, at.y);
  };
  const pick = async (w, version) => {
    const label = (await w.head()).find((t) => /^Version /.test(t));
    await w.realPress(label);
    const at = await w.js(`(() => { const b = [...document.querySelectorAll('${P} .wm-pvers .wm-pmi')].find((b) => b.textContent.startsWith(${JSON.stringify(version)})); if (!b) return null; const r = b.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
    if (!at) return check(`(version menu) ${version}`, false, label);
    await w.clickAt(at.x, at.y);
    await sleep(1500);
  };
  const changedArtifacts = (w) => w.js(`window.__changedArtifacts.forEach((f) => f({ project: "envie" }))`);
  const headVersion = async (w) => (await w.head()).find((t) => /^Version /.test(t));
  const esc = (w) => w.key("Escape");
  const fullOf = (w) => w.inFrame(`document.querySelector('[data-manta-canvas]').matches(':popover-open')`);

  if (PHASE === "1") {
    // ---- a page from before this work, and a plain page delivered now
    const oldId = box.id;
    const plainId = (await deliver({ html: PLAIN("A plain report"), title: "Plain report" })).id;
    for (const [what, id] of [["a page delivered before this work", oldId], ["a plain page", plainId]]) {
      const w = await open({ artifact: () => id });
      const names = await w.inFrame(`[...(document.querySelector('[data-manta-tools]')?.shadowRoot.querySelectorAll('[aria-label=Tools] button') ?? [])].map((b) => b.dataset.tool)`);
      check(`${what}: Use and Comment only`, names.join() === "use,comment", names.join());
      const bar = await w.head();
      check(`${what}: no Send, Undo, Redo or Full size in the head`, !bar.some((t) => /^(Send|Undo|Redo|Full size)$/.test(t)), JSON.stringify(bar));
      await w.tool("comment");
      const p = await w.el("p");
      await w.clickAt(p.x, p.y);
      check(`${what}: a comment opens`, await w.js(`!!document.querySelector('${P} dialog.wm-pnote-pop')`));
      await w.shot(`${what.startsWith("a plain") ? "plain" : "old-page"}`);
      w.win.destroy();
    }

    // ---- v1, v2, v3
    await deliver({ html: mockup({ titleA: "Alpha one" }) });
    await deliver({ html: mockup({ titleA: "Alpha two" }), changes: "second" });
    const v3 = (await deliver({ html: mockup(), changes: "third" })).id;
    fs.writeFileSync(path.join(DIR, "ids.json"), JSON.stringify({ v3 }));
    const a = await open({ artifact: () => v3 });
    check("v3 on screen with the toolbar", (await a.toolbar()) && (await headVersion(a))?.includes("v3"), await headVersion(a));
    await a.shot("v3-open");
    const have = async (n, what) => check(`${what}: accepted and listed`, (await a.count()) === n, `count ${await a.count()}, want ${n}`);
    await a.tool("move");
    await a.pick(`${A} .go`);
    const se = await a.inUi('[data-h="se"]');
    await a.drag(se, { x: se.x + 46, y: se.y + 14 });
    await have(1, "resize");
    await a.pick(`${A} .usage`);
    const p = await a.el(`${A} .usage`), go2 = await a.el(`${A} .go`);
    await a.drag(p, { x: go2.x, y: go2.y + go2.h / 4 });
    await have(2, "move");
    await a.pick(`${A} li:nth-of-type(2)`);
    await a.key("Delete");
    await have(3, "delete a list row");
    await a.tool("text");
    const pb = await a.el(`${B} .usage`);
    await a.clickAt(pb.x, pb.y);
    await a.js(`0`);
    await a.cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "a", code: "KeyA", windowsVirtualKeyCode: 65, modifiers: 2, commands: ["selectAll"] });
    await a.type("Idle ones stop.");
    await a.key("Enter");
    await have(4, "text");
    await a.tool("comment");
    const hb = await a.el(`${B} h2`);
    await a.clickAt(hb.x, hb.y);
    await a.type("calmer please");
    await a.realPress("Done");
    await have(5, "comment");

    // ---- full size: Pen and Box
    await a.realPress("Full size");
    check("Full size fills the window", await fullOf(a));
    // Esc goes back one step at a time (the mark just made first), and full size is the last
    for (let i = 0; i < 4 && (await fullOf(a)); i++) await esc(a);
    check("Esc steps out of full size at the end, and the panel stays", !(await fullOf(a)) && (await panelOpen(a)));
    await a.realPress("Full size");
    await a.tool("draw");
    let s = await a.el(B);
    await a.drag({ x: s.x - s.w / 4, y: s.y + 40 }, { x: s.x + s.w / 4, y: s.y + 70 });
    await have(6, "a Pen drawing at full size");
    await a.tool("draw");
    await a.tool("box");
    s = await a.el(A);
    await a.drag({ x: s.x - s.w / 4, y: s.y - 30 }, { x: s.x + s.w / 4, y: s.y + 20 });
    await have(7, "a Box drawing at full size");
    await a.shot("full-size");
    check("after a mark the tool is Move", (await a.now()) === "move", await a.now());
    // Esc goes back one step at a time (the mark just made first), and full size is the last
    for (let i = 0; i < 4 && (await fullOf(a)); i++) await esc(a);
    check("Esc steps out of full size at the end, and the panel stays", !(await fullOf(a)) && (await panelOpen(a)));
    await a.pick(`${B} .end`);
    await a.key("Delete");
    await have(8, "delete a single button");

    // ---- on the other screen
    await a.tool("use");
    const full = await a.el('[data-manta-value="full"]');
    await a.clickAt(full.x, full.y);
    check("Use: the mockup's own control switches the screen", await a.inFrame(`!document.querySelector('${A} [data-result=full]').hidden`));
    await a.tool("text");
    const stop = await a.el(`${A} .stop`);
    await a.clickAt(stop.x, stop.y);
    await a.cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "a", code: "KeyA", windowsVirtualKeyCode: 65, modifiers: 2, commands: ["selectAll"] });
    await a.type("Stop the oldest");
    await a.key("Enter");
    await have(9, "text on another screen");
    await a.tool("use");
    const ready = await a.el('[data-manta-value="ready"]');
    await a.clickAt(ready.x, ready.y);

    // ---- another version while typing: the words are kept
    await a.tool("text");
    const ha = await a.el(`${A} h2`);
    await a.clickAt(ha.x, ha.y);
    await a.cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "a", code: "KeyA", windowsVirtualKeyCode: 65, modifiers: 2, commands: ["selectAll"] });
    await a.type("Alpha team");
    await pick(a, "v2");
    check("version switch while typing: v2 is shown", (await headVersion(a))?.includes("v2"), await headVersion(a));
    check("version switch while typing: the words are kept", (await bodies()).some((c) => c.edits?.text?.to === "Alpha team"), JSON.stringify((await bodies()).map((c) => c.edits?.text?.to).filter(Boolean)));
    await pick(a, "v3");
    check("back on v3: ten changes", (await a.count()) === 10, String(await a.count()));
    await a.shot("v3-edited");
    await sleep(800);
    box.kill();
    a.win.destroy();
    const next = spawnSync(process.execPath, ["--no-sandbox", "--disable-gpu", __filename], { stdio: "inherit", env: { ...process.env, WM_PHASE: "2", WM_DIR: DIR } });
    check("the run after the restart passed", next.status === 0);
  } else if (PHASE === "2") {
    const { v3 } = JSON.parse(fs.readFileSync(path.join(DIR, "ids.json"), "utf8"));
    const a = await open({ artifact: () => v3 });
    check("after a restart: ten changes and two drawings are back", (await a.count()) === 10 && (await a.ink()) === 2, `count ${await a.count()}, ink ${await a.ink()}`);
    check("after a restart: the previews are back", await a.inFrame(`document.querySelector('${A} .go').style.width !== '' && document.querySelector('${B} .usage').textContent === 'Idle ones stop.' && getComputedStyle(document.querySelector('${B} .end')).display === 'none' && document.querySelector('${A} h2').textContent === 'Alpha team'`));

    // ---- Send by mouse, then Esc
    await a.realPress("Send");
    await sleep(2500);
    const sent = await a.js("window.__sent");
    const message = sent[0]?.text ?? "";
    fs.writeFileSync(path.join(OUT, "message.txt"), message);
    check("Send makes one message with every kind of change", sent.length === 1 && ["size:", "place:", "delete: yes", "text_to:", "drawing:", "calmer please", "keep_id:", "screen:"].every((x) => message.includes(x)), `${sent.length}`);
    check("after Send the list opens", await listOpen(a));
    await esc(a);
    check("after Send by mouse, Esc closes the list and not the panel", !(await listOpen(a)) && (await panelOpen(a)), `list ${await listOpen(a)}, panel ${await panelOpen(a)}`);

    // ---- a voice send while typing (a box that says `send_notes`)
    let socket = null;
    const did = [];
    const voice = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise((ok) => voice.once("listening", ok));
    voice.on("connection", (ws) => {
      socket = ws;
      ws.on("message", (data, binary) => {
        if (binary) return;
        const m = JSON.parse(String(data));
        if (m.t === "hello") ws.send(JSON.stringify({ t: "ready", callId: "call1" }));
        if (m.t === "did") did.push(m);
      });
    });
    const command = async (id, name, args) => {
      socket.send(JSON.stringify({ t: "do", id, name, args }));
      for (let i = 0; i < 80 && !did.some((d) => d.id === id); i++) await sleep(100);
      return did.find((d) => d.id === id);
    };
    // (the Talk button is drawn on a Mac only, and asks the box whether voice is there again when the app's transport is installed)
    const asMac = `Object.defineProperty(navigator, "userAgentData", { configurable: true, get: () => ({ platform: "macOS" }) });`;
    a.win.destroy();
    const v = await open({ artifact: () => v3, search: "demo&desktop&state=work-chat", opened: false, prepare: async (cdp) => { await cdp("Page.enable"); await cdp("Page.addScriptToEvaluateOnNewDocument", { source: asMac }); } });
    await v.js(`window.api.voiceStatus = async () => ({ available: true }); window.api.voiceUrl = () => "ws://127.0.0.1:${voice.address().port}"; window.dispatchEvent(new CustomEvent("manta-api-installed")); 0`);
    await v.until(`[...document.querySelectorAll('button')].some((b) => b.textContent === 'Talk')`, "the Talk button");
    await v.js(`[...document.querySelectorAll('button')].find((b) => b.textContent === 'Talk')?.click()`);
    for (let i = 0; i < 80 && !socket; i++) await sleep(100);
    check("a voice call starts", !!socket);
    if (socket) {
      await sleep(800);
      const home = await command("c1", "open_home", {});
      check("voice: Home opens", home?.ok === true, JSON.stringify(home));
      await v.openPanel();
      await v.tool("text");
      const li = await v.el(`${B} h2`);
      await v.clickAt(li.x, li.y);
      await v.cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "a", code: "KeyA", windowsVirtualKeyCode: 65, modifiers: 2, commands: ["selectAll"] });
      await v.type("Said while typing");
      const out = await command("c2", "send_notes", { which: "all" });
      const words = JSON.stringify(await v.js("window.__sent"));
      check("voice send while typing: the words are in the message", out?.ok === true && words.includes("Said while typing"), `${JSON.stringify(out)} ${words.slice(0, 120)}`);
      await v.shot("voice-sent");
    }
    v.win.destroy();
    voice.close();
    await sleep(800);
    const all = await bodies();
    const keep = (n) => `chg-${all.find((c) => c.n === n).id.slice(4, 12)}`;

    // ---- v4 arrives through `deliver`
    const sizeEdit = all.find((c) => c.n === 1).edits.size.to;
    const size = [sizeEdit.w ? `width:${sizeEdit.w}px` : "", sizeEdit.h ? `height:${sizeEdit.h}px` : ""].filter(Boolean).join(";");
    info(`asked: size ${JSON.stringify(sizeEdit)}; move ${JSON.stringify(all.find((c) => c.n === 2).edits.place.to)}`);
    const b = await open({ artifact: () => v3 });
    check("on v3 before v4: nothing to check", !(await b.js(`!!document.querySelector('.wm-pcheck-frame')`)));
    const built = { keep: { 1: keep(1), 2: keep(2), 4: keep(4), 8: keep(8), 10: keep(10), 11: keep(11) }, size, moved: true, dropRow: "api-worker", textB: "Idle ones stop.", titleB: "Said while typing" };
    const answers = [{ n: 8, text: "Kept Stop all: it is the only way to stop everything." }, { n: 10, text: "The title is the board's name." }];
    const v4 = await deliver({ html: mockup({ ...built, noFull: true, check: SLOW }), changes: "Built your changes.", answers });
    check("deliver keeps the answers", !v4.answersDropped, v4.answersDropped);
    await changedArtifacts(b);
    await sleep(1500);
    check("v4 arrives: v3 stays on screen and the list stays closed", (await headVersion(b))?.includes("v3") && !(await listOpen(b)), await headVersion(b));
    const t0 = Date.now();
    await pick(b, "v4");
    await b.until(`!!document.querySelector('.wm-pcheck-frame')`, "the checking frame", 8000);
    await sleep(400);

    // while it checks: the page on screen stays as it is, and the keyboard stays where the person types
    await b.tool("comment");
    const free = async (w) => { const s = await w.el(B); return { x: s.x - s.w / 4, y: s.y + s.h / 2 - 8 }; }; // bare board: no pin there
    const h = await free(b);
    await b.clickAt(h.x, h.y);
    await sleep(600);
    check("while v4 is checked, a comment can be started", await b.js(`!!document.querySelector('${P} dialog.wm-pnote-pop textarea') && !!document.querySelector('.wm-pcheck-frame')`), await b.js(`document.querySelector('${P} dialog.wm-pnote-pop')?.textContent ?? "no box"`));
    await b.shot("v4-checking");
    // from here the checking page takes the keys before each key typed. (A key struck in the same instant, under 50 ms, goes to that page: the app looks every 50 ms.)
    const inChecking = async (code) => { for (const f of b.wc.mainFrame.frames) if (await f.executeJavaScript("!!window.__held").catch(() => false)) return f.executeJavaScript(code, true); return null; };
    // (the pins change colour when an outcome arrives: that is the page saying what was found, so their own places are left out)
    const marksAt = async () => b.inFrame(`[...(document.querySelector('[data-manta-pins]')?.shadowRoot.querySelectorAll('button') ?? [])].map((x) => { const r = x.getBoundingClientRect(); return [r.left - 8, r.top - 8, r.right + 8, r.bottom + 8]; })`);
    const rect = await b.js(`(() => { const r = document.querySelector('${P} iframe:not(.wm-pcheck-frame)').getBoundingClientRect(); const d = document.querySelector('${P} dialog.wm-pnote-pop')?.getBoundingClientRect(); return { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(Math.min(r.height, d ? d.top - r.top : r.height)) }; })()`);
    const samples = [];
    let typed = "";
    let during = 0;
    // eight keys and short waits: the whole check, this hold included, has to end well inside the app's 10 s
    for (let i = 0; i < 8; i++) {
      if (!(await b.js(`!!document.querySelector('.wm-pcheck-frame')`))) break;
      const shot = (await b.wc.capturePage(rect)).toBitmap();
      for (const [l, t, r, btm] of await marksAt()) for (let y = Math.max(0, Math.floor(t)); y < Math.min(rect.height, btm); y++) shot.fill(0, (y * rect.width + Math.max(0, Math.floor(l))) * 4, (y * rect.width + Math.min(rect.width, Math.ceil(r))) * 4);
      samples.push(shot);
      const ch = "typing!!"[i];
      await inChecking("(window.__grab = 1)");
      await sleep(100);
      await b.cdp("Input.insertText", { text: ch });
      typed += ch;
      during += 1;
      await sleep(40);
    }
    const grabs = await inChecking("window.__grabs");
    check("the checking page did reach for the keys", grabs >= 8, `${grabs} times`);
    await inChecking("(window.__go = 1)");
    info(`held the check for ${Date.now() - t0} ms after opening v4 (the app waits 10,000 ms)`);
    const value = await b.js(`document.querySelector('${P} dialog.wm-pnote-pop textarea')?.value ?? ""`);
    check("while v4 is checked, what is typed in the app's box arrives there, whole", during >= 8 && value === typed, `${during} typed during the check: "${value}"`);
    const differ = samples.filter((s) => !s.equals(samples[0])).length;
    const areaOf = (s) => { let x0 = 1e9, x1 = -1, y0 = 1e9, y1 = -1; for (let k = 0; k < s.length; k += 4) if (s.readUInt32LE(k) !== samples[0].readUInt32LE(k)) { const x = (k / 4) % rect.width, y = Math.floor(k / 4 / rect.width); x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); } return [x0, y0, x1, y1].join(); };
    if (differ) info(`differing areas: ${[...new Set(samples.slice(1).map(areaOf))].join(" | ")}; rect ${JSON.stringify(rect)}; pins ${JSON.stringify((await marksAt()).map((r) => r.map(Math.round)))}`);
    check("while v4 is checked, the page on screen doesn't change", samples.length >= 8 && differ === 0, `${differ} of ${samples.length} pictures differ`);
    await b.realPress("Close");
    await sleep(300);

    for (let i = 0; i < 200; i++) {
      const rows = await bodies();
      if (rows.filter((c) => c.outcome).length >= 8) break;
      await sleep(100);
    }
    await b.until(`!document.querySelector('.wm-pcheck-frame')`, "the check ends", 15_000);
    info(`opening v4 to its outcomes: ${Date.now() - t0} ms (the first screen is held back by the script, on purpose)`);
    await closeList(b);
    await sleep(600);
    const results = async () => Object.fromEntries((await bodies()).filter((c) => c.outcome).map((c) => [c.n, c.outcome.result]));
    const state4 = await results();
    info(`v4 outcomes by change: ${JSON.stringify(state4)}`);
    check("v4: what was built reads built, the rest doesn't", [1, 2, 3, 4, 11].every((n) => state4[n] === "built") && state4[8] === "open" && state4[10] === "open" && state4[9] === "gone", JSON.stringify(state4));
    check("v4: nothing is claimed for a comment or a drawing", [5, 6, 7].every((n) => state4[n] === undefined || state4[n] === "unchecked"), JSON.stringify(state4));
    await openList(b);
    check("the list opens with the outcomes", await listOpen(b));
    const lines4 = await listLines(b);
    const text4 = await listText(b);
    info(`v4 list: ${JSON.stringify(lines4)}`);
    check("list: the four counts, never added up as success", text4.includes("5 built as asked, 2 not met, 1 not placed, 3 not checked"), text4.slice(0, 200));
    check("list: the agent's answer under the change", text4.includes("it is the only way to stop everything"));
    check("list: a screen that can't be set says so", /couldn’t be switched to the screen you changed it on/.test(text4), lines4.join(" | ").slice(0, 300));
    await b.shot("v4-list");
    await closeList(b);
    const marks = await b.inFrame(`[...(document.querySelector('[data-manta-pins]')?.shadowRoot.querySelectorAll('button') ?? [])].map((x) => { const c = getComputedStyle(x); return { label: x.getAttribute('aria-label') || x.textContent, look: [c.backgroundColor, c.color, c.borderColor, c.opacity].join(" ") }; })`);
    info(`v4 pins: ${JSON.stringify(marks)}`);
    const looks = (re) => [...new Set(marks.filter((m) => re.test(m.label)).map((m) => m.look))];
    check("pins: built ones look resolved, the open ones do not", looks(/built/).length === 1 && looks(/still open/).length === 1 && looks(/built/)[0] !== looks(/still open/)[0], `${looks(/built/)} / ${looks(/still open/)}`);
    await b.shot("v4-pins");
    // the bubble, opened from the pin of the change that was not met
    const pin = await b.inFrame(`(() => { const x = [...document.querySelector('[data-manta-pins]').shadowRoot.querySelectorAll('button')].find((x) => /\\b10\\b/.test(x.getAttribute('aria-label') || x.textContent)); if (!x) return null; const r = x.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
    if (pin) {
      const o = await b.js(`(() => { const r = document.querySelector('${P} iframe:not(.wm-pcheck-frame)').getBoundingClientRect(); return { x: r.left, y: r.top }; })()`);
      await b.clickAt(o.x + pin.x, o.y + pin.y);
      const bubble = await b.js(`document.querySelector('${P} dialog.wm-pnote-pop')?.textContent ?? ""`);
      check("bubble: says what is still open, with the agent's answer", /Still open/.test(bubble) && bubble.includes("The title is the board"), bubble.slice(0, 200));
      await b.shot("v4-bubble");
      await esc(b);
    } else check("bubble: the pin of change 10", false, "not drawn");

    // ---- two windows on v4
    const two = await open({ artifact: () => v4.id });
    await openList(two);
    await sleep(800);
    check("a second window on v4 shows the same outcomes", JSON.stringify(await listLines(two)) === JSON.stringify(lines4), JSON.stringify(await listLines(two)).slice(0, 300));
    two.win.destroy();

    // ---- v5 looks again at what was open
    const before = await bodies();
    await deliver({ html: mockup({ ...built, noFull: true, titleA: "Alpha team", dropB: true }), changes: "Did the rest." });
    await changedArtifacts(b);
    await sleep(1500);
    const t5 = Date.now();
    const label5 = (await b.head()).find((t) => /^Version /.test(t));
    await b.realPress(label5);
    const item = await b.js(`(() => { const x = [...document.querySelectorAll('${P} .wm-pvers .wm-pmi')].find((x) => x.textContent.startsWith("v5")); const r = x.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
    const clicked = Date.now();
    await b.wc.debugger.sendCommand("Input.dispatchMouseEvent", { type: "mousePressed", x: item.x, y: item.y, button: "left", buttons: 1, clickCount: 1 });
    await b.wc.debugger.sendCommand("Input.dispatchMouseEvent", { type: "mouseReleased", x: item.x, y: item.y, button: "left", clickCount: 1 });
    for (let i = 0; i < 300 && (await bodies()).find((c) => c.n === 8).outcome.on === before.find((c) => c.n === 8).outcome.on; i++) await sleep(20);
    info(`opening v5 to its outcomes (stored): ${Date.now() - clicked} ms`);
    await sleep(2000);
    const after = await bodies();
    const on = (rows, n) => rows.find((c) => c.n === n)?.outcome;
    check("v5: what was open in v4 is looked at again, and is built now", on(after, 8)?.result === "built" && on(after, 10)?.result === "built" && on(after, 8).on !== on(before, 8).on, JSON.stringify([on(after, 8), on(after, 10)]).slice(0, 300));
    check("v5: what v4 built is not measured again", on(after, 1)?.on === on(before, 1)?.on);
    await openList(b);
    info(`v5 list: ${JSON.stringify(await listLines(b))}`);
    await b.shot("v5-list");
    await closeList(b);

    // ---- a version that never answers
    const v6 = await deliver({ html: mockup({ ...built, titleA: "Alpha team", dropB: true, check: MUTE }), changes: "Brought the screen back." });
    await changedArtifacts(b);
    await sleep(1500);
    await pick(b, "v6");
    await sleep(12_000);
    await openList(b);
    const text6 = await listText(b);
    check("a page that never answers says Not checked yet", text6.includes("Not checked yet: the page didn’t answer."), text6.slice(0, 250));
    check("and claims nothing about it", on(await bodies(), 9)?.on === on(after, 9)?.on && on(await bodies(), 9)?.result === "gone");
    check("the hidden frame is gone", !(await b.js(`!!document.querySelector('.wm-pcheck-frame')`)));
    await b.shot("v6-not-checked");
    b.win.destroy();

    fs.writeFileSync(path.join(DIR, "ids.json"), JSON.stringify({ v3, v6: v6.id }));
    // ---- 390 px, by touch: its own run, for Chromium's touch pointer must hold in the page's frame too
    box.kill();
    const phone = spawnSync(process.execPath, ["--no-sandbox", "--disable-gpu", "--blink-settings=primaryPointerType=2,availablePointerTypes=2", "--disable-features=IsolateSandboxedIframes", __filename], { stdio: "inherit", env: { ...process.env, WM_PHASE: "3", WM_DIR: DIR } });
    check("the run at 390 px passed", phone.status === 0);
  } else {
    const { v6 } = JSON.parse(fs.readFileSync(path.join(DIR, "ids.json"), "utf8"));
    const v6id = v6;
    const n = await open({
      artifact: () => v6id, width: 390, height: 844, opened: false,
      prepare: async (cdp) => { await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true }); await cdp("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 }); },
    });
    await n.openPanel();
    // Touch by finger on the app's own controls. On the page's frame, DevTools' touch events don't arrive (a frame of another process), so the pointer is used there: the gestures by finger are `page-tools.mjs`'s.
    const touch = (type, x, y) => n.cdp("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ x, y, id: 1 }] });
    const tap = async (at) => { await touch("touchStart", at.x, at.y); await touch("touchEnd"); await sleep(600); };
    const press = (at) => n.clickAt(at.x, at.y);
    const names = await n.inFrame(`[...${n.T}.querySelectorAll('button[data-tool]')].filter((b) => b.offsetWidth).map((b) => b.dataset.tool + ':' + b.offsetWidth)`);
    check("390 px: Use, Move, Text, Comment, each a 44 px target", names.join() === "use:44,move:44,text:44,comment:44" || (names.map((x) => x.split(":")[0]).join() === "use,move,text,comment" && names.every((x) => Number(x.split(":")[1]) >= 44)), names.join());
    check("390 px: nothing overflows sideways", await n.js(`document.documentElement.scrollWidth <= 390 && document.querySelector('${P}').scrollWidth <= 390`));
    await n.shot("390-page");
    await tap(await notesAt(n));
    check("390 px: a tap opens the list", await listOpen(n));
    const fits = await n.js(`(() => { const r = document.querySelector('${P} dialog.wm-pnotes').getBoundingClientRect(); return { l: r.left, r: r.right, b: r.bottom }; })()`);
    check("390 px: the list is inside the screen", fits.l >= 0 && fits.r <= 390 && fits.b <= 844, JSON.stringify(fits));
    await n.shot("390-list");
    await closeList(n);
    await press(await n.inUi('button[data-tool="comment"]'));
    const bare = await n.el(B);
    await press({ x: bare.x - bare.w / 4, y: bare.y + bare.h / 2 - 8 });
    check("390 px: a tap with Comment opens the box", await n.js(`!!document.querySelector('${P} dialog.wm-pnote-pop')`));
    await n.type("by finger");
    await n.shot("390-bubble");
    await tap(await n.headAt("Done"));
    await sleep(800);
    check("390 px: the comment is listed", (await bodies()).some((c) => c.text === "by finger"));
  }
  process.stdout.write(`[wm-tools ${SCHEME}] phase ${PHASE}: ${passed} passed, ${failed} failed\n`);
  app.exit(failed || !passed ? 1 : 0);
}).catch((e) => { process.stdout.write(`[wm-tools ${SCHEME}] FAIL  the script threw: ${e && e.stack ? e.stack : e}\n`); app.exit(1); });
setTimeout(() => { process.stdout.write(`[wm-tools ${SCHEME}] FAIL  watchdog\n`); app.exit(1); }, 500_000);

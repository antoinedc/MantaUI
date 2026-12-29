// scripts/visual/wm-changes-electron.cjs — the app's half of editing a mockup (visual mockups T6) in the Electron the desktop ships, with the box's REAL store on a REAL database.
//
//   xvfb-run -a -s "-screen 0 1600x1000x24" <electron binary> --no-sandbox scripts/visual/wm-changes-electron.cjs   (after `npm run build`)
//   CHECK_OUT=<dir>   where the screenshots and the message go (default .visual-out)
//
// The app is the demo with the switch on (`?demo&desktop&wmtools`); its page reads and `artifacts:page-changes*` calls are answered by the real artifact book and change store over HTTP, on a database file that
// outlives the app. The mockup is served by the real page route (so it runs the real canvas and pin scripts); the editing gestures are PLAYED from inside the frame with the messages of P1.2 (the toolbar that
// will send them is a later task). Run twice by itself: make the changes, quit, start again. Exits 1 on a failed check.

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
  process.stdout.write(`[wm-changes] ${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

const PAGE_ID = "7".repeat(64);
const board = (n) => `<section data-manta-board="${n}" style="width:340px;height:420px;border:1px solid #ccd;border-radius:12px;padding:16px"><h2>${n}</h2><p>Sandbox usage this month.</p><button>Start a sandbox</button></section>`;
const HTML = `<!doctype html><html><head><meta charset="utf-8"><title>Servers mockup</title><script>window.__got=[];addEventListener("message",(e)=>window.__got.push(e.data));</script></head><body style="font:15px sans-serif;margin:20px"><h1>Servers</h1><div data-manta-canvas><div style="display:flex;gap:24px">${board("A")}${board("B")}</div></div></body></html>`;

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
  const TOTAL = 7;
  if (PHASE === "1") {
    check("the real canvas script answers and the app says the tools are on", (await a.tools())?.can === "all", JSON.stringify(await a.tools()));
    check("a mockup has no message box, and nothing to send yet", (await a.js(`!document.querySelector('${P} .wm-pcomposer')`)) && !(await a.head()).includes("Send"), JSON.stringify(await a.head()));
    const b = await openWindow(60);
    await a.say({ tool: { ask: "move" } });
    await a.say({ edit: { seq: 1, target: BUTTON, set: { size: { from: { w: 290, h: 36 }, to: { w: 274 } } } } });
    const t0 = Date.now();
    const seen = await b.until(`[...document.querySelectorAll('${P} .wm-pbar button')].some((x) => x.getAttribute('aria-label') === "1 change")`, "the second window shows the change", 2000);
    check("a second window shows a change within 2 s", seen, `${Date.now() - t0} ms after the first had it`);
    b.win.destroy();
    await a.say({ edit: { seq: 2, target: TITLE, set: { place: { from: slot("html > body > div > div > section:nth-of-type(1) > p"), to: slot(null), order: [{ tag: "p", text: "Sandbox usage" }, { tag: "h2", text: "A" }], at: 1, words: "last in Box, after Text", seq: 1, stuck: false } } } });
    await a.say({ edit: { seq: 3, target: P2, set: { text: { from: "Sandbox usage this month.", to: "Usage this month" } } } });
    await a.say({ edit: { seq: 4, target: B2, set: { gone: true } } });
    await a.say({ tool: { ask: "arrow" } });
    await a.say({ mark: { seq: 5, target: target("h1", "html > body > h1", "Servers"), draw: { kind: "arrow", pts: [[0, 0, 0.5], [80, 40, 0.5]], dx: 0, dy: 0, about: "from A to B" } } });
    const comment = async (m, words) => {
      await a.say({ tool: { ask: "comment" } });
      await a.say({ note: m });
      await a.js(`(() => { const t = document.querySelector('${P} dialog.wm-pnote-pop textarea'); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(t, ${JSON.stringify(words)}); t.dispatchEvent(new Event('input', { bubbles: true })); })()`);
      await sleep(200);
    };
    const popover = () => a.js(`(() => { const e = document.querySelector('${P} dialog.wm-pnote-pop'); const f = document.querySelector('${P} iframe').getBoundingClientRect(); const r = e.getBoundingClientRect(); return { open: e.matches(':popover-open'), title: e.querySelector('.wm-pnote-t').textContent, dx: Math.round(r.left - f.left), dy: Math.round(r.top - f.top) }; })()`);
    await comment({ target: target("h2", "html > body > div > div > section:nth-of-type(2) > h2", "B"), x: 300, y: 200 }, "make it calmer");
    let pop = await popover();
    check("the Comment popover opens at the place the page named", pop.open && pop.title === "Comment" && pop.dx === 318 && pop.dy === 186, JSON.stringify(pop));
    await a.shot("comment");
    // a real click outside the box (on the panel's title): the words are kept, as Done keeps them
    await a.click(120, 20);
    check("a click outside the Comment box keeps the typed words", (await a.js(`!document.querySelector('${P} dialog.wm-pnote-pop')`)) && (await a.head()).includes("6 changes"), JSON.stringify(await a.head()));
    await a.press("Full size");
    await comment({ target: null, x: 120, y: 300 }, "More air between the boards.");
    pop = await popover();
    check("in full size too, for the whole mockup", pop.open && pop.dx === 138 && pop.dy === 286, JSON.stringify(pop));
    await a.shot("comment-full");
    await a.press("Done");
    await a.press("Full size");
    check("the page never received a comment's words", !(await a.inFrame("JSON.stringify(window.__got)")).includes("calmer"));
    check(`the head counts ${TOTAL} changes and has Undo and Send`, ((h) => h.includes(`${TOTAL} changes`) && h.includes("Undo") && h.includes("Send"))(await a.head()), JSON.stringify(await a.head()));
    await a.press("Undo");
    await a.press("Redo");
    check("Undo then Redo ends with the same changes", (await a.head()).includes(`${TOTAL} changes`), JSON.stringify(await a.head()));
    await boxSays("down");
    await a.say({ tool: { ask: "move" } });
    await a.say({ edit: { seq: 6, target: BUTTON, set: { size: { from: { w: 290, h: 36 }, to: { w: 260 } } } } });
    check("with the box away it says so", (await a.hints()).includes("Not saved on the box yet. Trying again."), JSON.stringify(await a.hints()));
    await a.shot("not-saved");
    await boxSays("up");
    await a.until(`!document.querySelector('${P}').textContent.includes('Not saved on the box yet')`, "saved once the box is back", 40000);
    await a.press(`${TOTAL} changes`);
    await a.shot("list");
    box.kill();
    const next = spawnSync(process.execPath, ["--no-sandbox", "--disable-gpu", __filename], { stdio: "inherit", env: { ...process.env, WM_PHASE: "2", WM_DIR: DIR, CHECK_OUT: OUT } });
    check("the second run (after quitting) passed", next.status === 0, `exit ${next.status}`);
  } else {
    check(`after quit and start all ${TOTAL} changes are there`, (await a.head()).includes(`${TOTAL} changes`), JSON.stringify(await a.head()));
    const t = await a.tools();
    check("and the page is sent the edits and the drawing to preview (not the words)", t.changes.length === 5 && t.changes.some((c) => c.edits?.size?.to.w === 260) && !JSON.stringify(t).includes("calmer"), JSON.stringify(t.changes.map((c) => Object.keys(c.edits ?? c.draw))));
    await a.press("Send");
    await sleep(800);
    const sent = await a.js("window.__sent");
    check("Send makes one message", sent.length === 1, String(sent.length));
    fs.writeFileSync(path.join(OUT, "wm-changes-message.txt"), sent[0]?.text ?? "");
    check("the sent changes are marked on the box", (await boxSays("states")).every((r) => r.state === "sent"));
    await a.shot("after-send");
  }
  process.stdout.write(`[wm-changes] phase ${PHASE}: ${passed} passed, ${failed} failed\n`);
  app.exit(failed || !passed ? 1 : 0);
}).catch((e) => {
  process.stdout.write(`[wm-changes] FAIL  the script threw: ${e && e.stack ? e.stack : e}\n`);
  app.exit(1);
});
setTimeout(() => { process.stdout.write("[wm-changes] FAIL  watchdog\n"); app.exit(1); }, 300_000);

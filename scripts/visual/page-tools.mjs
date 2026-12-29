// The toolbar and the gestures of a mockup (plan task T5) in a real browser: a page served by the box's own code, framed as the app frames it, with a small parent that plays the app (it owns the
// tool, keeps the changes, answers each edit and mark).
//
//   node scripts/visual/page-tools.mjs        Chromium (playwright's; CHROMIUM=<path> picks another); SHOTS=<dir> also writes screenshots
//
// Every message must pass src/shared/pageChanges.mjs. Exits 1 on a failed check. The only change to the served page: its closed shadow roots are opened, so the toolbar can be pressed.

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { chromium } from "playwright";
import { withPageScripts } from "../../src/server/framedHtml.mjs";
import { checkChange, checkDraw, checkEdits, checkTarget } from "../../src/shared/pageChanges.mjs";

const SHOTS = process.env.SHOTS || "";
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>
body{margin:0;font:14px system-ui,sans-serif}#sw{padding:8px}.row{display:flex;gap:40px;padding:20px}.board{width:340px;border:1px solid #ccc;border-radius:8px;padding:16px;background:#fff}
.board h2{margin:0 0 12px;font-size:18px}.board ul{margin:0 0 12px;padding:0;list-style:none}.board li{padding:8px;border-bottom:1px solid #eee}.board button{display:block;padding:8px 14px;margin-bottom:8px}
@media (max-width:759px){.row{flex-direction:column;align-items:center}}
</style></head><body>
<div id="sw"><button type="button" onclick="window.switched=(window.switched||0)+1">Switch state</button></div>
<div data-manta-canvas><div class="row">
${["Ready", "Empty"].map((name, b) => `<section class="board" data-manta-board="${name}"><h2>${name} sandboxes</h2><ul class="list"><li>web-preview ${b}</li><li>api-worker ${b}</li><li>docs ${b}</li></ul><button type="button" onclick="window.started=(window.started||0)+1">Start a sandbox ${b}</button><p>More below</p></section>`).join("")}
</div></div>
<script>window.seen=[];["click","pointerdown","mousedown","keydown","touchstart","touchend","pointerup"].forEach(function(t){document.addEventListener(t,function(){window.seen.push(t)},true);window.addEventListener(t,function(){window.seen.push(t)})})</script>
</body></html>`;

const OPEN = `<script>(function(){var a=Element.prototype.attachShadow;Element.prototype.attachShadow=function(i){return a.call(this,{mode:"open"})}})()</script>`;
const NOBOARD = `<!doctype html><html><head></head><body><h1>A plain report</h1><p>Some words.</p></body></html>`;

/** The app's side, in the parent page: it owns the tool and the changes. */
const APP = `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>html,body{margin:0;height:100%;overflow:hidden}iframe{border:0;width:100%;height:100%;display:block}</style></head><body>
<iframe sandbox="allow-scripts" id="f"></iframe><script>
var f=document.getElementById("f");
window.app={tool:"use",can:"all",ack:0,changes:[],log:[],answer:true,n:0,open:false};
// (as the app does on a mockup: the marks are always drawn, and "open" says whether a comment or the list is)
app.pins=function(){if(app.boards)f.contentWindow.postMessage({mantaPins:{mode:false,show:true,open:app.open,marks:[]}},"*")};
app.send=function(over){Object.assign(app,over||{});app.pins();f.contentWindow.postMessage({mantaTools:{v:1,tool:app.tool,can:app.can,latest:4,dark:false,foot:0,ack:app.ack,changes:app.changes,views:[],do:app.do}},"*");delete app.do}; // (as the app: an order goes once)
function merge(a,b){var o=Object.assign({},a);for(var k in b){if(b[k]===null)delete o[k];else o[k]=b[k]}return o}
window.addEventListener("message",function(e){
  if(e.source!==f.contentWindow)return;var d=e.data;
  if(d.canvas){app.boards=d.canvas.boards;app.pins();return}
  if(d.placed||d.height!==undefined)return;
  app.log.push(d);
  if(d.esc&&app.open){app.open=false;app.pins()}
  if(d.tool)app.send({tool:d.tool.ask});
  if(!app.answer)return;
  if(d.edit){var c=app.changes.find(function(x){return x.key===d.edit.key});
    if(!c){c={key:"chg"+(++app.n),n:app.n,target:d.edit.target,edits:null,draw:null};app.changes.push(c)}
    if(d.edit.set.draw)c.draw=d.edit.set.draw;else{var m=merge(c.edits,d.edit.set);c.edits=Object.keys(m).length?m:null}
    app.changes=app.changes.filter(function(x){return x.edits||x.draw});app.send({ack:d.edit.seq})}
  if(d.mark){app.changes.push({key:"chg"+(++app.n),n:app.n,target:d.mark.target,edits:null,draw:d.mark.draw});app.send({ack:d.mark.seq})}
  if(d.drop){app.changes=app.changes.filter(function(x){return x.key!==d.drop.key});app.send()}
});
</script></body></html>`;

let failed = 0;
let passed = 0;
function check(name, ok, detail = "") {
  if (ok) passed++;
  else failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || !detail ? "" : "  " + detail}`);
}

// ---------------------------------------------------------------- the example's walks (its checks tools, keyboard, phone and locked-frame), on the example's mockup without its names and on a real one
const EXAMPLE_ROWS = [["web-preview", "4 min"], ["api-worker", "11 min"], ["docs-build", "25 min"]];
const board = (name) => `<article class="board" data-manta-board="${name}"><div class="scr"><div class="top"><b class="title">Sandboxes</b><span class="pill"><span>8</span>&nbsp;of 16 running</span></div><div class="body" data-result="ready"><div class="meter"><i></i></div><ul class="rows">${EXAMPLE_ROWS.map((r) => `<li class="row"><b>${r[0]}</b><span class="st">Running</span><span class="age">${r[1]}</span></li>`).join("")}<li class="more"><span>and <span>5</span> more</span></li></ul><button type="button" class="go" onclick="window.started=(window.started||0)+1">Start a sandbox</button><p class="foot">Sandboxes stop after 30 minutes idle.</p></div><div class="body" data-result="full" hidden><p class="banner"><b>Sandbox limit reached.</b> Stop one to start another.</p></div></div></article>`;
const exampleCss = `:root{color-scheme:light dark}body{margin:0;font:14px system-ui,sans-serif;background:light-dark(#f4f5f7,#14171d);color:light-dark(#1b2433,#e8ecf4)}#mbar{padding:6px 14px}.plane{display:flex;gap:28px;padding:24px;align-items:flex-start}
.board{width:322px;border:1px solid #8886;border-radius:12px;background:light-dark(#fff,#202530)}.scr{padding:16px}.top{display:flex;justify-content:space-between;margin-bottom:12px}.body{display:flex;flex-direction:column;gap:12px}
.meter{height:10px;border-radius:5px;background:#8884}.meter i{display:block;height:100%;width:50%;background:#1764D8}.rows{margin:0;padding:0;list-style:none}.row{display:flex;gap:10px;padding:8px 0;border-bottom:1px solid #8883}.row b{flex:1}.more{padding:8px 0}
.go{height:36px;min-height:36px;border:0;border-radius:8px;background:#1764D8;color:#fff;font:inherit}.foot{margin:0;font-size:12px}[hidden]{display:none!important}@media (max-width:759px){.plane{flex-direction:column;align-items:center}.board{width:min(322px,100%)}}`;
const EXAMPLE = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${exampleCss}</style></head><body>
<div id="mbar"><button type="button" data-manta-control="state" data-manta-value="ready" data-manta-shows="ready" aria-pressed="true">Usual case</button> <button type="button" data-manta-control="state" data-manta-value="full" data-manta-shows="full" aria-pressed="false">Limit reached</button></div>
<div data-manta-canvas><div class="plane">${["A", "B", "C"].map((n) => board("Board " + n)).join("")}</div></div>
<script>document.getElementById("mbar").addEventListener("click",function(e){var v=e.target.dataset.mantaValue;if(!v)return;document.querySelectorAll("[data-result]").forEach(function(r){r.hidden=r.dataset.result!==v});document.querySelectorAll("#mbar button").forEach(function(b){b.setAttribute("aria-pressed",String(b.dataset.mantaValue===v))})})</script></body></html>`;
// a real mockup of this repository, with its one screen declared a board
const REAL = fs.readFileSync(new URL("../../docs/screens/servers/freestyle-mockup.html", import.meta.url), "utf8").replace('<div class="frame">', '<div class="frame" data-manta-board="Servers">');
// the policy the box serves a page with (`src/server/artifactPages.mjs`): a locked frame, no network
const CSP = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; form-action 'none'";
let requests = [];
const server = http.createServer((req, res) => {
  const served = (html) => withPageScripts(html).replace("<head>", "<head>" + OPEN);
  const body = req.url === "/page" ? served(PAGE) : req.url === "/noboard" ? served(NOBOARD) : req.url === "/example" ? served(EXAMPLE) : req.url === "/real" ? served(REAL) : APP;
  requests.push(req.url);
  res.writeHead(200, { "content-type": "text/html; charset=utf-8", ...(body === APP ? {} : { "content-security-policy": CSP }) });
  res.end(body);
});
await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
const base = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch(process.env.CHROMIUM ? { executablePath: process.env.CHROMIUM } : {});

/** A fresh app with the page in its frame, and the helpers on it. */
async function open(options, url = "/page") {
  const context = await browser.newContext(options);
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => { if (m.type() === "error" || m.text().startsWith("FAULT")) { errors.push(m.text()); console.log(m.text()); } });
  await page.goto(base);
  await page.evaluate((src) => new Promise((ok) => { const f = document.getElementById("f"); f.onload = ok; f.src = src; }), url);
  const frame = page.frames()[1];
  await page.waitForTimeout(500); // Electron drops the input sent to a frame it has only just drawn
  const t = { context, page, frame, errors };
  t.wait = (ms = 120) => page.waitForTimeout(ms);
  t.send = async (over) => { await page.evaluate((o) => window.app.send(o), over); await t.wait(); };
  t.log = () => page.evaluate(() => window.app.log.splice(0));
  t.seen = () => frame.evaluate(() => window.seen.splice(0).filter((x) => x !== "message"));
  t.rect = (sel) => frame.evaluate((s) => { const r = document.querySelector(s).getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height, cx: r.left + r.width / 2, cy: r.top + r.height / 2 }; }, sel);
  t.click = async (x, y) => { await page.mouse.click(x, y); await t.wait(); };
  t.drag = async (x, y, x2, y2) => { await page.mouse.move(x, y); await page.mouse.down(); await page.mouse.move((x + x2) / 2, (y + y2) / 2, { steps: 4 }); await page.mouse.move(x2, y2, { steps: 4 }); await page.mouse.up(); await t.wait(); };
  t.key = async (k) => { await page.keyboard.press(k); await t.wait(); };
  t.button = (name) => frame.locator(`[data-manta-tools] button[data-tool="${name}"]`);
  t.order = () => frame.evaluate(() => Array.from(document.querySelector("[data-manta-board]").children).map((e) => e.localName).join(","));
  return t;
}

/** The gesture gave exactly this one message (and perhaps asked for a tool), and it passes the shared checks. */
async function one(t, name, kind, also) {
  const log = (await t.log()).filter((m) => !(kind !== "tool" && m.tool) && m.settled === undefined);
  const m = log[0]?.[kind];
  check(`${name}: exactly one ${kind}`, log.length === 1 && !!m, JSON.stringify(log).slice(0, 300));
  if (!m) return null;
  const results = [];
  if (m.target) results.push(checkTarget(m.target));
  const set = kind === "mark" ? { draw: m.draw } : m.set;
  if (set?.draw) results.push(checkDraw(set.draw));
  else if (set) {
    const kept = Object.fromEntries(Object.entries(set).filter(([, v]) => v !== null));
    if (Object.keys(kept).length) results.push(checkEdits(kept));
  }
  check(`${name}: passes pageChanges`, results.every((r) => r.ok), results.map((r) => r.reason).join(";"));
  if (also) check(`${name}: ${also[0]}`, also[1](m), JSON.stringify(m).slice(0, 300));
  return m;
}
const H2 = '[data-manta-board="Ready"] h2';
const BUTTON = '[data-manta-board="Ready"] button';
const shot = (t, name) => SHOTS && t.page.screenshot({ path: path.join(SHOTS, name + ".png") });

// ---------------------------------------------------------------- Chromium at 1440
{
  const t = await open({ viewport: { width: 1440, height: 900 } });
  const tools = () => t.frame.evaluate(() => !!document.querySelector("[data-manta-tools]"));
  check("no message: no toolbar", !(await tools()));
  await t.send({ can: "none", tool: "move" });
  check("can none: no toolbar", !(await tools()));
  const h2 = await t.rect(H2);
  await t.seen();
  await t.click(h2.cx, h2.cy);
  check("can none: the click is the page's", (await t.seen()).includes("click"));

  await t.send({ can: "all", tool: "use" });
  check("toolbar with six tools", (await t.frame.locator("[data-manta-tools] [aria-label=Tools] button").count()) === 6);
  await shot(t, "1440-use");
  await t.button("move").click();
  await t.wait();
  await one(t, "toolbar press", "tool", ["asks for move", (m) => m.ask === "move"]);
  await t.seen();

  // Move, by pointer
  let b = await t.rect(BUTTON);
  await t.click(b.cx, b.cy);
  check("select: no message", (await t.log()).length === 0);
  await shot(t, "1440-selected");
  let title = await t.rect(H2);
  await t.drag(b.cx, b.cy, title.cx, title.y + 2);
  await one(t, "move by mouse", "edit", ["a place", (m) => !!m.set.place]);
  check("move by mouse: the button is first", (await t.order()).startsWith("button"), await t.order());
  // Move, by keyboard
  await t.key("ArrowDown");
  await one(t, "move by keyboard", "edit", ["a place", (m) => "place" in m.set && m.key === "chg1"]);

  // resize
  await t.wait(300); // the moved element slides into place first
  b = await t.rect(BUTTON);
  await t.drag(b.x + b.w, b.y + b.h, b.x + b.w + 40, b.y + b.h + 20);
  await one(t, "resize by mouse", "edit", ["a size", (m) => m.set.size.to.w > 0 && m.set.size.to.h > 0]);
  await t.key("Control+Shift+ArrowRight");
  await one(t, "resize by keyboard", "edit", ["10 px wider", (m) => !!m.set.size]);

  await t.key("Delete");
  await one(t, "delete by keyboard", "edit", ["gone", (m) => m.set.gone === true]);
  check("deleted: not shown", (await t.rect(BUTTON)).w === 0);
  await t.key("Control+z");
  await one(t, "undo key", "step", ["undo", (m) => m === "undo"]);

  // Text
  await t.send({ tool: "text" });
  title = await t.rect(H2);
  await t.click(title.x + 10, title.cy);
  await t.page.keyboard.type("Running");
  await t.key("Enter");
  await one(t, "text by mouse", "edit", ["new words", (m) => m.set.text.to === "Running" && m.set.text.from === "Ready sandboxes"]);
  check("text: shown", (await t.frame.locator(H2).textContent()) === "Running");
  await t.send({ tool: "move" });
  const li = await t.rect('[data-manta-board="Empty"] h2');
  await t.click(li.x + 10, li.cy);
  await t.log();
  await t.key("Enter");
  await t.page.keyboard.type("Nothing yet");
  await t.key("Enter");
  await one(t, "text by keyboard", "edit", ["new words", (m) => m.set.text.to === "Nothing yet"]);

  // Comment
  await t.send({ tool: "comment" });
  const p = await t.rect('[data-manta-board="Ready"] p');
  await t.click(p.x + 5, p.cy);
  await one(t, "comment by mouse", "note", ["on an element", (m) => !!m.target]);
  const canvas = await t.rect("[data-manta-canvas]");
  await t.click(canvas.x + 5, canvas.y + canvas.h - 5);
  await one(t, "comment on empty canvas", "note", ["the whole mockup", (m) => m.target === null]);
  await t.send({ tool: "move" });
  await t.click(p.x + 5, p.cy);
  await t.log();
  await t.key("c");
  await one(t, "comment by keyboard", "note", ["on the selection", (m) => !!m.target]);

  // Draw
  for (const kind of ["pen", "arrow", "box"]) {
    await t.send({ tool: kind });
    const board = await t.rect('[data-manta-board="Empty"]');
    await t.drag(board.x + 20, board.y + 20, board.x + 120, board.y + 90);
    await one(t, `draw ${kind} by mouse`, "mark", ["its kind", (m) => m.draw.kind === kind]);
    check(`draw ${kind}: move comes back`, (await t.page.evaluate(() => window.app.tool)) === "move");
  }
  await shot(t, "1440-drawn");
  const board = await t.rect('[data-manta-board="Empty"]');
  // the last mark (the box) is selected: its left edge is its grip
  await t.drag(board.x + 20, board.y + 55, board.x + 50, board.y + 85);
  await one(t, "drag a drawing", "edit", ["a new offset", (m) => m.set.draw.dx !== 0]);
  await t.key("Delete");
  await one(t, "delete a drawing", "drop", ["its key", (m) => !!m.key]);
  const whole = await t.page.evaluate(() => window.app.changes);
  const ids = whole.map((c, i) => checkChange({ id: "chg_" + String(i).padStart(16, "0"), n: c.n, on: "art_" + "0".repeat(36), version: 1, target: c.target, text: "", voices: [], edits: c.edits, draw: c.draw }));
  check(`the ${whole.length} changes kept by the parent are whole changes`, ids.every((r) => r.ok), ids.map((r) => r.reason).join(";"));

  // Esc: the selection, then nothing
  await t.send({ tool: "comment" });
  await t.click(p.x + 5, p.cy);
  await t.log();
  await t.key("Escape");
  await one(t, "Esc on another tool", "tool", ["back to move", (m) => m.ask === "move"]);

  // Hand
  await t.send({ tool: "hand" });
  const before = await t.rect(H2);
  await t.drag(700, 300, 760, 330);
  check("hand by mouse: the view moved", Math.abs((await t.rect(H2)).x - before.x - 60) < 2);
  await t.key("ArrowLeft");
  check("hand by keyboard: the view moved", Math.abs((await t.rect(H2)).x - before.x - 120) < 2);
  check("hand: no message", (await t.log()).length === 0);

  const seen = await t.seen();
  check("with a tool on, no page handler saw a click, a key or a press", seen.length === 0, seen.slice(0, 8).join(","));
  const sw = await t.rect("#sw button");
  await t.click(sw.cx, sw.cy);
  check("the switcher above the canvas still works", (await t.frame.evaluate(() => window.switched)) === 1);

  // a slow or silent app
  await t.send({ tool: "move" });
  await t.page.evaluate(() => { window.app.answer = false; });
  const x = await t.rect('[data-manta-board="Empty"] p');
  await t.click(x.x + 5, x.cy);
  const was = (await t.rect('[data-manta-board="Empty"] p')).w;
  await t.page.keyboard.press("Control+Shift+ArrowLeft");
  await t.wait(300);
  check("unanswered: shown at once", (await t.rect('[data-manta-board="Empty"] p')).w < was);
  await t.wait(1000);
  check("unanswered after 1 s: back to the app's list", Math.abs((await t.rect('[data-manta-board="Empty"] p')).w - was) < 1);
  await t.log();
  await t.page.evaluate(() => { window.app.answer = true; });

  // older version
  await t.send({ can: "old", tool: "use" });
  check("old: Move is aria-disabled", (await t.button("move").getAttribute("aria-disabled")) === "true");
  await t.button("move").click({ force: true });
  await t.wait();
  check("old: a press says why", ((await t.frame.locator("[data-manta-tools] .status").textContent()) || "").includes("Open v4 to edit"));
  check("old: no ask", (await t.log()).length === 0);

  // Use: the mockup's own controls work
  await t.send({ can: "all", tool: "use" });
  await t.button("use").click();
  await t.log();
  b = await t.rect(BUTTON);
  if (b.w) {
    await t.click(b.cx, b.cy);
    check("Use: the mockup's button works", (await t.frame.evaluate(() => window.started)) === 1);
  } else {
    const other = await t.rect('[data-manta-board="Empty"] button');
    await t.click(other.cx, other.cy);
    check("Use: the mockup's button works", (await t.frame.evaluate(() => window.started)) === 1);
  }
  check("no page error", t.errors.length === 0, t.errors.join("; "));
  await t.context.close();
}

// ---------------------------------------------------------------- a page with no board
{
  const t = await open({ viewport: { width: 1440, height: 900 } }, "/noboard");
  await t.send({ can: "all", tool: "use" });
  const names = await t.frame.locator("[data-manta-tools] [aria-label=Tools] button").evaluateAll((l) => l.map((b) => b.dataset.tool));
  check("no board: Use and Comment only", names.join() === "use,comment", names.join());
  check("no board: no glass", (await t.frame.locator("[data-manta-tools] .glass").count()) === 0);
  await t.button("comment").click();
  await t.wait();
  await one(t, "no board: Comment", "tool", ["asks", (m) => m.ask === "comment"]);
  await t.context.close();
}

// ---------------------------------------------------------------- 390, by finger
{
  const t = await open({ viewport: { width: 390, height: 800 }, hasTouch: true, isMobile: true });
  const cdp = await t.context.newCDPSession(t.page);
  const finger = async (x, y, x2, y2) => {
    const touch = (type, px, py) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ x: px, y: py }] });
    await touch("touchStart", x, y);
    for (let i = 1; i <= 6; i++) await touch("touchMove", x + ((x2 - x) * i) / 6, y + ((y2 - y) * i) / 6);
    await touch("touchEnd");
    await t.wait(200);
    await t.wait(200);
  };
  const tap = async (x, y) => { await t.page.touchscreen.tap(x, y); await t.wait(400); };
  await t.send({ can: "all", tool: "use" });
  const names = await t.frame.locator("[data-manta-tools] [aria-label=Tools] button").evaluateAll((l) => l.map((b) => b.dataset.tool));
  check("phone: Use, Move, Text, Comment", names.join() === "use,move,text,comment", names.join());
  const size = await t.button("move").boundingBox();
  check("phone: 44 px targets", size.width >= 44 && size.height >= 44, JSON.stringify(size));
  await t.button("move").tap();
  await t.wait(300);
  await t.seen();
  let b = await t.rect(BUTTON);
  await tap(b.cx, b.cy);
  const title = await t.rect(H2);
  await finger(b.cx, b.cy, title.cx, title.y + 2);
  await one(t, "phone: move by finger", "edit", ["a place", (m) => !!m.set.place]);
  await shot(t, "390-moved");
  b = await t.rect(BUTTON);
  await finger(b.x + b.w, b.y + b.h, b.x + b.w + 30, b.y + b.h + 20);
  await one(t, "phone: resize by finger", "edit", ["a size", (m) => !!m.set.size]);
  await t.send({ tool: "text" });
  const h = await t.rect(H2);
  await tap(h.x + 10, h.cy);
  await t.page.keyboard.type("Hi");
  await tap(380, h.cy);
  await one(t, "phone: text", "edit", ["new words", (m) => m.set.text.to === "Hi"]);
  await t.send({ tool: "comment" });
  await t.log();
  const p = await t.rect('[data-manta-board="Ready"] p');
  await tap(p.x + 5, p.cy);
  await one(t, "phone: comment", "note", ["on an element", (m) => !!m.target]);
  const seen = await t.seen();
  check("phone: no page handler saw a touch or a click", seen.length === 0, seen.slice(0, 8).join(","));
  check("phone: no page error", t.errors.length === 0, t.errors.join("; "));
  await t.context.close();
}

// ---------------------------------------------------------------- the example's walks
const SEL = (t) => t.frame.evaluate(() => { const h = document.querySelector("[data-manta-tools]"); const s = h && h.shadowRoot.querySelector(".sel"); return s && !s.hidden ? h.shadowRoot.querySelector(".sname").textContent : ""; });
const ui = (t, css) => t.frame.locator("[data-manta-tools] " + css);
const inUi = (t, fn) => t.frame.evaluate(`(() => { const root = document.querySelector("[data-manta-tools]").shadowRoot; return (${fn})(root); })()`);
const focused = (t) => inUi(t, (root) => root.activeElement ? root.activeElement.getAttribute("data-tool") || root.activeElement.className : "page:" + document.activeElement.tagName);
/** The delivered boards as text and places, to compare after undo (the canvas' own pan and zoom is not part of the page). */
const snap = (t) => t.frame.evaluate(() => {
  const ser = (n) => (n.nodeType === 3 ? n.data : n.nodeType !== 1 ? "" : "<" + n.localName + [...n.attributes].map((a) => ` ${a.name}="${a.value}"`).sort().join("") + ">" + [...n.childNodes].map(ser).join("") + "</" + n.localName + ">");
  return [...document.querySelectorAll("[data-manta-board]")].map(ser).join("") + [...document.querySelectorAll("[data-manta-board] *")].map((e) => [e.offsetLeft, e.offsetTop, e.offsetWidth, e.offsetHeight].join(",")).join(";");
});
const A = '[data-manta-board="Board A"] ';
const B = '[data-manta-board="Board B"] ';
const names = (t, sel) => t.frame.evaluate((s) => [...document.querySelector(s).children].map((e) => e.getAttribute("class")).join(">"), sel);
const kept = (t) => t.page.evaluate(() => window.app.changes.length);
/** Ctrl + click goes to the deepest part, Shift + Enter steps out to the one asked for. */
async function pickPart(t, selector) {
  const r = await t.rect(selector);
  await t.page.keyboard.down("Control");
  await t.click(r.cx, r.cy);
  await t.page.keyboard.up("Control");
  for (let i = 0; i < 5; i++) {
    const same = await inUi(t, `(root) => { const a = root.querySelector(".sel").getBoundingClientRect(), b = document.querySelector('${selector}').getBoundingClientRect(); return !root.querySelector(".sel").hidden && Math.abs(a.left - b.left) < 1.5 && Math.abs(a.top - b.top) < 1.5 && Math.abs(a.width - b.width) < 1.5 && Math.abs(a.height - b.height) < 1.5; }`);
    if (same) return;
    await t.key("Shift+Enter");
  }
  check("pick " + selector, false, await SEL(t));
}

// tools.mjs: by mouse, 1280
for (const [label, extra, init] of [["mouse 1280", {}], ["dark 1280", { colorScheme: "dark" }], ["mouse 1024", { viewport: { width: 1024, height: 800 } }], ["mouse 780", { viewport: { width: 780, height: 900 } }]]) {
  const t = await open({ viewport: { width: 1280, height: 900 }, ...extra }, "/example");
  const dark = label.startsWith("dark");
  await t.send({ can: "all", tool: "use", dark });
  const orig = await snap(t);
  await t.wait(200);
  check(label + ": fitted, the toolbar lies over no board", await inUi(t, (root) => { const d = root.querySelector("[aria-label=Tools]").getBoundingClientRect(); return [...document.querySelectorAll("[data-manta-board]")].every((b) => b.getBoundingClientRect().bottom <= d.top); }));
  const go = await t.rect(A + ".go");
  check(label + ": one toolbar, Use pressed, every tool has a name", (await ui(t, "[aria-label=Tools]").count()) === 1 && (await ui(t, "button[aria-pressed=true]").count()) === 1 &&
    (await ui(t, "button[data-tool]").evaluateAll((l) => l.every((b) => b.getAttribute("aria-label") && b.dataset.tip))) && /· V/.test(await t.button("move").getAttribute("data-tip")));
  await t.click(go.cx, go.cy);
  check(label + ": Use: the mockup's own button works", (await t.frame.evaluate(() => window.started)) === 1);
  await t.button("move").click(); await t.wait();
  let r = await t.rect(A + ".row b");
  await t.click(go.cx, go.cy);
  check(label + ": Move: a click selects and does not press", (await t.frame.evaluate(() => window.started)) === 1 && (await SEL(t)) !== "");
  await t.key("Escape"); await t.key("Escape"); await t.key("Escape");
  check(label + ": Esc steps out to nothing", (await SEL(t)) === "", await SEL(t));
  // hover, select, go deeper
  await t.page.mouse.move(r.cx, r.cy); await t.wait();
  const body = await t.rect(A + ".body");
  const hov = await ui(t, ".hov").boundingBox();
  check(label + ": hover outlines what a click would select", !!hov && Math.abs(hov.width - body.w) < 2, JSON.stringify(hov));
  await t.click(r.cx, r.cy);
  const chain = [await SEL(t)];
  check(label + ": the size shows under the selection", /^\d+ × \d+$/.test(await ui(t, ".ssize").textContent()));
  const h = await inUi(t, (root) => [...root.querySelectorAll(".h.c")].filter((e) => !e.hidden).map((e) => [e.offsetWidth, parseFloat(getComputedStyle(e, "::after").width) || e.offsetWidth - 2 * parseFloat(getComputedStyle(e, "::after").left)]));
  check(label + ": four corner handles, 8 px, with 24 px targets", h.length === 4 && h.every((x) => x[0] === 8 && x[1] >= 24), JSON.stringify(h));
  for (let i = 0; i < 3; i++) { await t.page.mouse.dblclick(r.cx, r.cy); await t.wait(); chain.push(await SEL(t)); }
  check(label + ": the outer part first, each double-click one level in", new Set(chain).size === 4 && chain.every(Boolean), chain.join(" > "));
  const other = await t.rect(A + ".row:nth-child(3) b");
  await t.click(other.cx, other.cy);
  check(label + ": once inside, a click picks at that level", (await SEL(t)) !== chain[3] && (await SEL(t)) !== chain[0], await SEL(t));
  await t.page.keyboard.down("Control"); await t.click(r.cx, r.cy); await t.page.keyboard.up("Control");
  check(label + ": Ctrl + click goes to the deepest part", (await SEL(t)) === chain[3], await SEL(t));
  // text in place
  await t.log();
  await t.page.mouse.dblclick(r.cx, r.cy); await t.wait();
  check(label + ": double-click on a text edits it in place", await t.frame.evaluate(() => document.activeElement.isContentEditable));
  await t.page.keyboard.type("api v2 host");
  check(label + ": letters typed in a text do not switch tools", (await t.page.evaluate(() => window.app.tool)) === "move");
  await t.key("Enter");
  check(label + ": Enter keeps the text; one change", (await t.frame.locator(A + ".row b").first().textContent()) === "api v2 host" && (await kept(t)) === 1 && (await t.frame.evaluate(() => !document.querySelector("[contenteditable]"))));
  const up = [];
  for (let i = 0; i < 5; i++) { await t.key("Escape"); up.push(await SEL(t)); }
  check(label + ": Esc goes out one level at a time, then nothing", up[4] === "" && new Set(up).size === 5, up.join(" > "));
  await t.send({ tool: "text" });
  r = await t.rect(B + ".title");
  await t.click(r.cx, r.cy);
  check(label + ": Text tool: one click edits a text", await t.frame.evaluate(() => document.activeElement.classList.contains("title") && document.activeElement.isContentEditable));
  await t.page.keyboard.type("Your sandboxes"); await t.key("Escape");
  check(label + ": Esc leaves the text and keeps it", (await t.frame.locator(B + ".title").textContent()) === "Your sandboxes" && (await kept(t)) === 2);
  r = await t.rect(B + ".more");
  await t.click(r.x + r.w - 5, r.cy);
  check(label + ": a text in several pieces says so and is not changed", /more than one piece/.test(await ui(t, ".status").textContent()) && (await t.frame.evaluate(() => !document.querySelector("[contenteditable]"))));
  // move by dragging the element itself
  await t.send({ tool: "move" });
  await pickPart(t, A + ".meter");
  r = await t.rect(A + ".meter");
  const btn = await t.rect(A + ".go");
  await t.log();
  const before = await names(t, A + ".body");
  await t.page.mouse.move(r.cx, r.cy); await t.page.mouse.down(); await t.page.mouse.move(r.cx, r.cy + 20, { steps: 4 }); await t.page.mouse.move(r.cx, btn.y + 3, { steps: 8 }); await t.wait();
  check(label + ": dragging: a line shows the place, its container is outlined, the order is untouched", (await ui(t, ".drop").isVisible()) && (await ui(t, ".hov").isVisible()) && (await names(t, A + ".body")) === before && (await t.log()).length === 0);
  await t.page.mouse.up(); await t.wait(350);
  check(label + ": dropped: the meter is after the list, still selected", (await names(t, A + ".body")) === "rows>meter>go>foot" && (await SEL(t)) !== "", await names(t, A + ".body"));
  await t.key("ArrowDown");
  check(label + ": arrow keys move one place", (await names(t, A + ".body")) === "rows>go>meter>foot", await names(t, A + ".body"));
  // resize by edge and corner, at the canvas' zoom
  await pickPart(t, B + ".meter");
  const size = () => t.frame.evaluate((s) => { const e = document.querySelector(s); return [e.offsetWidth, e.offsetHeight]; }, B + ".meter");
  const zoom = () => t.frame.evaluate((s) => { const e = document.querySelector(s); return e.getBoundingClientRect().width / e.offsetWidth; }, B.trim());
  const k = await zoom();
  const s0 = await size();
  let g = await ui(t, '[data-h="s"]').boundingBox();
  await t.drag(g.x + g.width / 2, g.y + g.height - 2, g.x + g.width / 2, g.y + g.height - 2 + 16 * k);
  const s1 = await size();
  check(label + ": the bottom edge makes it taller by what the pointer moved", Math.abs(s1[1] - s0[1] - 16) <= 1, `${s0} -> ${s1}`);
  g = await ui(t, '[data-h="se"]').boundingBox();
  await t.drag(g.x + 4, g.y + 4, g.x + 4 - 40 * k, g.y + 4 + 10 * k);
  const s2 = await size();
  check(label + ": a corner changes both", Math.abs(s2[0] - s1[0] + 40) <= 1 && Math.abs(s2[1] - s1[1] - 10) <= 1, `${s1} -> ${s2}`);
  await pickPart(t, A + ".go");
  for (let i = 0; i < 8; i++) await t.key("Control+ArrowUp");
  check(label + ": a size the layout does not give says both, in the warning colour", /× 36 · asked 28 tall$/.test(await ui(t, ".ssize").textContent()) && (await ui(t, ".ssize.warn").count()) === 1, await ui(t, ".ssize").textContent());
  // delete
  await pickPart(t, A + ".foot"); await t.key("Delete");
  check(label + ": Delete takes it out of the preview, not out of the page", (await t.frame.evaluate((s) => { const e = document.querySelector(s); return !!e && e.getClientRects().length === 0; }, A + ".foot")) && (await SEL(t)) === "");
  // comment
  await t.send({ tool: "comment" }); await t.log();
  r = await t.rect(B + ".pill"); await t.click(r.cx, r.cy);
  await one(t, label + ": a comment is one note at the element", "note", ["where the click was", (m) => !!m.target && Math.abs(m.x - r.cx) <= 1]);
  // draw
  check(label + ": the kinds of mark show only while Draw is on", !(await t.button("arrow").isVisible()) && (await t.send({ tool: "pen" }), await t.button("arrow").isVisible()));
  for (const [kind, from, to] of [["pen", ".meter", ".go"], ["arrow", ".title", ".rows"], ["box", ".more", null]]) {
    await t.send({ tool: kind });
    const s = await t.rect(`[data-manta-board="Board C"] ${from}`), e = to && (await t.rect(`[data-manta-board="Board C"] ${to}`));
    if (e) await t.drag(s.cx, s.cy, e.cx, e.cy + 2);
    else await t.drag(s.x - 5, s.y - 5, s.x + s.w + 5, s.y + s.h + 5);
    check(label + ": " + kind + ": one mark, back to Move", (await t.page.evaluate(() => window.app.tool)) === "move" && !!(await one(t, label + ": " + kind, "mark")));
  }
  check(label + ": drawings sit on top; the page under them is unchanged", (await ui(t, ".ink [data-key]").count()) === 3 && (await t.frame.evaluate(() => document.querySelectorAll("[data-manta-board] svg, [data-manta-board] path").length)) === 0);
  await shot(t, label.replace(" ", "-") + "-edit");
  // the hand, Space, zoom, fit
  const at = () => t.rect(A + ".title");
  await t.send({ tool: "move" });
  await inUi(t, (root) => root.querySelector(".surface").focus());
  let p0 = await at();
  await t.page.mouse.wheel(0, 100); await t.wait();
  check(label + ": inside the page a plain wheel is left to the page", (await at()).w === p0.w);
  await t.frame.evaluate(() => scrollTo(0, 0)); await t.wait();
  p0 = await at();
  const selected = await SEL(t);
  await t.page.keyboard.down(" "); const cv = await t.rect("[data-manta-canvas]"); await t.drag(cv.x + cv.w - 30, cv.y + 120, cv.x + cv.w + 20 - 40, cv.y + 140);  await t.page.keyboard.up(" ");
  check(label + ": Space + drag pans, and selects nothing new", Math.abs((await at()).x - p0.x - 10) < 2 && (await SEL(t)) === selected, `${p0.x} -> ${(await at()).x}`);
  p0 = await at();
  await t.page.mouse.move(p0.cx, p0.cy); await t.page.keyboard.down("Control"); await t.page.mouse.wheel(0, -240); await t.page.keyboard.up("Control"); await t.wait(200);
  check(label + ": Ctrl + wheel zooms at the pointer", (await at()).w > p0.w * 1.2 && Math.abs((await at()).cx - p0.cx) < 12);
  await t.send({ tool: "hand" }); p0 = await at(); await t.drag(600, 300, 570, 300);
  check(label + ": the hand pans by a drag", Math.abs((await at()).x - p0.x + 30) < 2);
  await inUi(t, (root) => root.querySelector(".surface").focus());
  await t.key("Shift+Digit1");
  check(label + ": Shift + 1 fits everything", await t.frame.evaluate(() => { const s = document.querySelector("[data-manta-canvas]").getBoundingClientRect(); return [...document.querySelectorAll("[data-manta-board]")].every((b) => { const r = b.getBoundingClientRect(); return r.left >= s.left - 1 && r.right <= s.right + 1; }); }));
  await t.log(); await t.key("Escape");
  await one(t, label + ": Esc leaves the hand for Move", "tool", ["move", (m) => m.ask === "move"]);
  // a selection smaller than a handle's target (a button on fitted boards) is still dragged by its middle
  await t.send({ tool: "move" });
  await pickPart(t, A + ".age");
  const small = () => t.rect(A + ".age");
  for (let i = 0; i < 12 && ((await small()).w >= 26 || (await small()).h >= 26); i++) { const s = await small(); await t.page.mouse.move(s.cx, s.cy); await t.page.keyboard.down("Control"); await t.page.mouse.wheel(0, 120); await t.page.keyboard.up("Control"); await t.wait(150); }
  const tiny = await small();
  const under = await inUi(t, `(root) => { const e = root.elementFromPoint(${tiny.cx}, ${tiny.cy}); return e ? e.getAttribute("data-h") || e.className.baseVal || e.className || e.localName : ""; }`);
  check(label + ": the middle of a small selection moves it, no handle lies on it", tiny.w < 26 && tiny.h < 26 && under === "sel", `${Math.round(tiny.w)} x ${Math.round(tiny.h)}: ${under}`);
  await inUi(t, (root) => root.querySelector(".surface").focus());
  await t.key("Escape"); await t.key("Escape"); await t.key("Escape"); await t.key("Escape");
  await t.key("Shift+Digit1");
  // Full size with a tool on: the app's button sends `do`
  p0 = await at();
  await t.send({ do: { seq: 1, kind: "full" } }); await t.wait(250);
  check(label + ": Full size with a tool on fills the window and keeps the toolbar on top", (await t.frame.evaluate(() => { const c = document.querySelector("[data-manta-canvas]").getBoundingClientRect(); return c.width === innerWidth && c.height === innerHeight; })) && (await t.button("move").isVisible()));
  await t.button("comment").click(); await t.wait();
  await one(t, label + ": Full size: the toolbar can be pressed", "tool", ["comment", (m) => m.ask === "comment"]);
  await t.send({ tool: "move" });
  await pickPart(t, A + ".title"); await t.key("Escape"); await t.key("Escape"); await t.key("Escape");
  check(label + ": Full size: Esc steps out of the selection and does not leave it", (await SEL(t)) === "" && (await t.frame.evaluate(() => document.querySelector("[data-manta-canvas]").matches(":popover-open"))));
  const pre = await t.rect(A + ".title"); await t.page.mouse.move(640, 400); await t.page.mouse.wheel(0, 90); await t.wait(200);
  check(label + ": Full size: a plain wheel pans", (await t.rect(A + ".title")).y < pre.y - 50);
  await t.send({ do: { seq: 2, kind: "unfull" } }); await t.wait(250);
  check(label + ": back in the page", await t.frame.evaluate(() => !document.querySelector("[data-manta-canvas]").matches(":popover-open")));
  // the app undoes everything: an empty list
  await t.page.evaluate(() => { window.app.changes = []; }); await t.send({ tool: "use" }); await t.wait(400);
  const back = await snap(t);
  let i = 0; while (i < orig.length && orig[i] === back[i]) i++;
  check(label + ": an empty list gives back the delivered page exactly", back === orig, back.slice(i - 100, i + 60) + " | was " + orig.slice(i - 100, i + 60));
  const go2 = await t.rect(A + ".go"); await t.click(go2.cx, go2.cy);
  check(label + ": back on Use, the mockup works", (await t.frame.evaluate(() => window.started)) === 2);
  check(label + ": no console message", t.errors.length === 0, t.errors.join("; "));
  await t.context.close();
}

// a first press on a page nothing has been focused on yet
{
  const t = await open({ viewport: { width: 1280, height: 900 } }, "/example");
  await t.send({ can: "all", tool: "move" });
  const r = await t.rect(A + ".go"); await t.click(r.cx, r.cy);
  check("a press draws no ring round the canvas", await inUi(t, (root) => getComputedStyle(root.querySelector(".glass")).outlineStyle === "none"));
  await t.key("Tab");
  check("and a key brings the ring back", await inUi(t, (root) => getComputedStyle(root.querySelector(".glass")).outlineStyle !== "none"));
  await t.context.close();
}

// keyboard.mjs: no pointer, reduced motion
{
  const t = await open({ viewport: { width: 1280, height: 900 }, reducedMotion: "reduce" }, "/example");
  await t.send({ can: "all", tool: "use" });
  await t.frame.locator("#mbar button").first().focus(); // from the top of the page
  const order = [];
  for (let i = 0; i < 24 && order.at(-1) !== "use"; i++) { await t.page.keyboard.press("Tab"); order.push(await t.frame.evaluate(() => (document.activeElement.hasAttribute("data-manta-tools") ? "tools" : document.activeElement.className || document.activeElement.textContent.slice(0, 20)))); if (order.at(-1) === "tools") order[order.length - 1] = await focused(t); }
  check("keys: Tab reaches the toolbar, and the mockup's own button before it", order.at(-1) === "use" && order.includes("go"), order.join(" > "));
  await t.key("Tab");
  check("keys: the toolbar is one Tab stop", !["use", "move", "hand", "text", "comment", "draw"].includes(await focused(t)), await focused(t));
  await t.key("Shift+Tab");
  check("keys: focus is visible on a tool", await inUi(t, (root) => { const c = getComputedStyle(root.activeElement); return c.outlineStyle !== "none" && parseFloat(c.outlineWidth) >= 2; }));
  check("keys: a tool's name shows on keyboard focus", (await inUi(t, (root) => getComputedStyle(root.activeElement, "::after").opacity)) === "1");
  await t.key("ArrowRight"); check("keys: arrows walk the toolbar without switching tools", (await focused(t)) === "move" && (await t.page.evaluate(() => window.app.tool)) === "use", await focused(t));
  await t.key("End"); const last = await focused(t); await t.key("Home");
  check("keys: Home and End jump to its ends", last === "draw" && (await focused(t)) === "use", last);
  await t.key("ArrowRight"); await t.key("Enter");
  check("keys: Enter turns Move on and hands the keys to the canvas", (await t.page.evaluate(() => window.app.tool)) === "move" && (await focused(t)) === "surface", await focused(t));
  check("keys: focus is visible on the canvas", await inUi(t, (root) => getComputedStyle(root.querySelector(".glass")).outlineStyle !== "none"));
  await t.key("Tab");
  check("keys: with a tool on, Tab skips the mockup's own controls", (await focused(t)) !== "page:BUTTON" && !(await t.frame.evaluate(() => document.activeElement.classList.contains("go"))), await focused(t));
  await inUi(t, (root) => root.querySelector(".surface").focus());
  const chain = [];
  // two boxes go by the same word, so what is selected is told apart by where it is
  const spot = async () => (await SEL(t)) + " " + (await inUi(t, (root) => root.querySelector(".sel").getAttribute("style")));
  for (const k of ["Enter", "Enter", "Tab", "Shift+Tab"]) { await t.key(k); chain.push(await spot()); }
  check("keys: Enter selects the first board, Enter goes in, Tab and Shift + Tab walk", new Set(chain).size === 3 && chain[1] === chain[3] && (await focused(t)) === "surface", chain.join(" > "));
  await t.key("Tab"); await t.key("Enter"); await t.key("Tab"); await t.key("Tab");
  check("keys: in again and across, to the button", (await SEL(t)).includes("Start a sandbox"), await SEL(t));
  check("keys: a screen reader hears what is selected", /Start a sandbox.* selected, \d+ by 36/.test(await ui(t, ".vh").textContent()), await ui(t, ".vh").textContent());
  await t.log();
  await t.key("ArrowUp");
  check("keys: an arrow moves it one place, and says where", /is now in .*after/.test(await ui(t, ".status").textContent()) && (await SEL(t)).includes("Start a sandbox"), await ui(t, ".status").textContent());
  await t.log(); await t.key("Control+z");
  await one(t, "keys: Ctrl + Z asks for undo", "step", ["undo", (m) => m === "undo"]);
  await t.key("Control+Shift+z");
  await one(t, "keys: Ctrl + Shift + Z asks for redo", "step", ["redo", (m) => m === "redo"]);
  await t.page.evaluate(() => { window.app.changes = []; }); await t.send();
  await t.key("Control+ArrowLeft"); await t.key("Control+Shift+ArrowLeft");
  check("keys: Ctrl + arrows resize by 1 px, by 10 with Shift", /^279 × 36$/.test(await ui(t, ".ssize").textContent()), await ui(t, ".ssize").textContent());
  await t.log();
  await t.key("Enter");
  check("keys: Enter on a text edits it; the mockup's button is not pressed", (await t.frame.evaluate(() => document.activeElement.isContentEditable && !window.started)));
  await t.key("Control+a"); await t.page.keyboard.type("Go v2"); await t.key("Control+z");
  check("keys: Ctrl + Z while typing undoes typing, not the page", (await t.log()).length === 0 && (await t.frame.evaluate(() => !!document.querySelector("[contenteditable]"))));
  await t.key("Control+a"); await t.page.keyboard.type("Go"); await t.key("Enter");
  check("keys: Enter keeps the text and the selection", (await t.frame.locator(A + ".go").textContent()) === "Go" && (await focused(t)) === "surface" && (await SEL(t)) !== "", await focused(t));
  await t.key("Enter"); await t.page.keyboard.type("Nope"); await t.key("Escape");
  check("keys: Esc leaves a text and keeps what was typed", (await t.frame.locator(A + ".go").textContent()) === "Nope" && (await SEL(t)) !== "");
  await t.log(); await t.key("c");
  await one(t, "keys: C on a selection asks for its comment", "note", ["on it", (m) => !!m.target]);
  await t.key("Shift+Enter"); // from the button to the body
  await t.key("Enter"); await t.key("Tab"); // in, and on to the list
  const list = await t.rect(A + ".rows");
  const on = await ui(t, ".sel").boundingBox();
  check("keys: Shift + Enter goes to the parent, and from there in again to the list", !!on && Math.abs(on.width - list.w) < 1.5 && Math.abs(on.height - list.h) < 1.5, await SEL(t));
  await t.key("Delete");
  check("keys: Delete removes it from the preview", (await t.frame.evaluate((s) => document.querySelector(s).getClientRects().length, A + ".rows")) === 0, await SEL(t));
  await t.key("Enter"); await t.key("Enter");
  const deep = await SEL(t); await t.key("Escape"); const up1 = await SEL(t); await t.key("Escape");
  check("keys: Esc steps out one level at a time, then to nothing", !!deep && !!up1 && deep !== up1 && (await SEL(t)) === "", [deep, up1, await SEL(t)].join(" > "));
  await t.key("t"); await t.key("Escape");
  check("keys: Esc on another tool goes back to Move", (await t.page.evaluate(() => window.app.tool)) === "move");
  check("keys: reduced motion: no animation left running", (await t.frame.evaluate(() => document.getAnimations().length)) === 0);
  await t.log(); await t.frame.locator("#mbar button").first().click(); await t.page.keyboard.press("v"); await t.page.keyboard.press("h");
  check("keys: letters do nothing when the canvas does not have focus", (await t.log()).length === 0);
  // Esc with the app's list open: the list, then the selection, then nothing is left but the app
  await t.send({ tool: "move" });
  await pickPart(t, A + ".title");
  await t.page.evaluate(() => { window.app.open = true; window.app.pins(); });
  await t.wait(); await t.log();
  const had = await SEL(t);
  await t.key("Escape");
  await one(t, "keys: with a list open, Esc is the app's", "esc");
  check("keys: and that one Esc leaves the selection", !!had && (await SEL(t)) === had, had + " / " + (await SEL(t)));
  const ladder = [had];
  for (let i = 0; i < 6 && ladder.at(-1) !== ""; i++) { await t.key("Escape"); ladder.push(await SEL(t)); }
  check("keys: with the list closed, Esc steps out of the selection", ladder.at(-1) === "" && ladder.length > 2 && !(await t.log()).some((m) => m.esc), ladder.join(" > "));
  await t.key("Escape");
  await one(t, "keys: then on Move, Esc is the app's", "esc");
  for (const tool of ["text", "hand", "comment"]) {
    await t.button(tool).click(); await t.wait(); await t.log();
    await t.key("Escape");
    await one(t, "keys: Esc on " + tool + " with nothing selected returns to Move", "tool", ["move", (m) => m.ask === "move"]);
  }
  await t.button("text").click(); await t.wait();
  const title = await t.rect(A + ".title"); await t.click(title.cx, title.cy); await t.page.keyboard.type("Typed"); await t.log();
  await t.key("Escape");
  await one(t, "keys: Esc while typing only ends the typing", "edit", ["the words", (m) => m.set.text.to === "Typed"]);
  await t.key("Escape");
  await one(t, "keys: and the next Esc returns to Move", "tool", ["move", (m) => m.ask === "move"]);
  // typing is submitted when the frame loses the focus, or when the app asks before a send or a close
  const away = async (name, act, words) => {
    await t.send({ tool: "text" });
    const r = await t.rect(A + ".foot"); await t.click(r.cx, r.cy); await t.page.keyboard.type(words); await t.log();
    await act(); await t.wait();
    const sent = await t.page.evaluate(() => window.app.log.map((m) => Object.keys(m)[0]).join());
    check(name + ": the words come first", sent === "edit" || sent === "edit,settled", sent);
    await one(t, name, "edit", ["the words", (m) => m.set.text.to === words]);
    check(name + ": nothing is left editable", await t.frame.evaluate(() => !document.querySelector("[contenteditable]")));
  };
  await t.page.evaluate(() => { const b = document.createElement("button"); b.id = "head"; b.textContent = "Send"; b.style.cssText = "position:fixed;top:0;right:0"; document.body.appendChild(b); });
  await away("a press in the app while typing", () => t.page.click("#head"), "Pressed away");
  await away("the app takes the focus while typing", () => t.page.evaluate(() => document.getElementById("head").focus()), "Focused away");
  await away("the app asks before it sends", () => t.send({ do: { seq: 7, kind: "settle" } }), "Asked first");
  await t.send({ do: { seq: 8, kind: "settle" } });
  check("asked with nothing being typed: it still answers", (await t.log()).some((m) => m.settled === 8));
  await t.page.evaluate(() => document.getElementById("head").remove());
  await t.send({ tool: "text" });
  const foot = await t.rect(A + ".foot"); const before = await t.frame.locator(A + ".foot").textContent();
  await t.click(foot.cx, foot.cy); await t.page.keyboard.press("Control+a"); await t.page.keyboard.press("Delete"); await t.log();
  await t.send({ do: { seq: 9, kind: "settle" } });
  check("an empty text is not kept", !(await t.log()).some((m) => m.edit) && (await t.frame.locator(A + ".foot").textContent()) === before);
  await t.send({ tool: "move" }); await t.log();
  const bn = await t.rect(A.trim());
  await t.click(bn.x + 24, bn.y - 14);
  check("keys: a board's name selects the board and gives the canvas the keys", (await SEL(t)) !== "" && (await focused(t)) === "surface", (await SEL(t)) + " / " + (await focused(t)));
  await t.key("Escape");
  check("keys: and Esc deselects it", (await SEL(t)) === "", await SEL(t));
  check("keys: no console message", t.errors.length === 0, t.errors.join("; "));
  await t.context.close();
}

// phone.mjs: 390 wide, by finger, light and dark
for (const scheme of ["light", "dark"]) {
  const label = "phone " + scheme;
  const t = await open({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2, colorScheme: scheme }, "/example");
  const cdp = await t.context.newCDPSession(t.page);
  const touch = (type, x, y) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ x, y, id: 1 }] });
  const swipe = async (x0, y0, x1, y1) => { await touch("touchStart", x0, y0); for (let i = 1; i <= 10; i++) { await touch("touchMove", x0 + ((x1 - x0) * i) / 10, y0 + ((y1 - y0) * i) / 10); await t.page.waitForTimeout(16); } await touch("touchEnd"); await t.wait(400); };
  const mid = async (sel) => { await t.frame.locator(sel).first().evaluate((e) => e.scrollIntoView({ block: "center" })); await t.wait(250); return t.rect(sel); };
  const tap = async (sel) => { const r = await mid(sel); await t.page.touchscreen.tap(r.cx, r.cy); await t.wait(350); };
  const scrollY = () => t.frame.evaluate(() => window.scrollY);
  await t.send({ can: "all", tool: "use", dark: scheme === "dark" });
  const orig = await snap(t);
  const buttons = await ui(t, "button[data-tool]:visible").evaluateAll((l) => l.map((b) => [b.dataset.tool, b.offsetWidth, b.offsetHeight]));
  check(label + ": four tools, each a 44 px target; no hand, no draw", buttons.map((b) => b[0]).join() === "use,move,text,comment" && buttons.every((b) => b[1] >= 44 && b[2] >= 44), JSON.stringify(buttons));
  check(label + ": no sideways overflow, no zoom figure; the boards stack", await t.frame.evaluate(() => { const r = [...document.querySelectorAll("[data-manta-board]")].map((b) => b.getBoundingClientRect()); const c = document.querySelector("[data-manta-canvas-ui]"); return document.documentElement.scrollWidth <= innerWidth && r[1].top >= r[0].bottom && r[2].top >= r[1].bottom && (!c || !document.querySelector("[data-manta-canvas]").style.transform); }));
  await tap(A + ".go");
  check(label + ": Use: a tap presses the mockup's button", (await t.frame.evaluate(() => window.started)) === 1);
  await t.button("move").tap(); await t.wait(300);
  await t.log();
  const seen = [];
  const areas = [];
  for (let i = 0; i < 4; i++) { await tap(A + ".row b"); seen.push(await SEL(t)); const b = await ui(t, ".sel").boundingBox(); areas.push(b ? Math.round(b.width * b.height) : 0); }
  check(label + ": a tap selects the outer part, each further tap goes one level in", seen.every(Boolean) && areas.every((a, i) => !i || a < areas[i - 1]) && /web-preview/.test(seen[3]), seen.join(" > ") + " " + areas);
  check(label + ": going in does not start typing by itself", await t.frame.evaluate(() => !document.querySelector("[contenteditable]")));
  await tap(A + ".row b");
  check(label + ": a tap on the selected text edits it in place", await t.frame.evaluate(() => document.activeElement.isContentEditable));
  await t.page.keyboard.type("api");
  await shot(t, "390-" + scheme + "-typing");
  await t.button("move").tap(); await t.wait(400);
  check(label + ": a tap on the toolbar keeps the text", (await t.frame.locator(A + ".row b").first().textContent()) === "api" && (await kept(t)) === 1);
  const inSight = () => inUi(t, (root) => { const r = root.querySelector(".dock").getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight && r.left >= 0 && r.right <= innerWidth; });
  const y0 = await scrollY(), had = await SEL(t);
  await swipe(195, 600, 195, 420);
  check(label + ": with Move on, a swipe still scrolls the page and leaves the selection", (await scrollY()) - y0 > 60 && (await SEL(t)) === had, `${(await scrollY()) - y0} ${had} / ${await SEL(t)}`);
  check(label + ": the toolbar stays in sight while the boards scroll", await inSight());
  await tap(A + ".row:nth-child(2) b");
  check(label + ": once inside, a tap picks at that level", /api-worker/.test(await SEL(t)), await SEL(t));
  const order = () => t.frame.evaluate((s) => [...document.querySelector(s).children].map((e) => e.querySelector("b")?.textContent || "more").join(">"), A + ".rows");
  const row = await mid(A + ".row:nth-child(2)");
  const y1 = await scrollY();
  await swipe(row.x + row.w / 2, row.cy, row.x + row.w / 2, row.cy + row.h + 6);
  check(label + ": a finger drag moves the selected element, and the page stays", (await order()) === "api>docs-build>api-worker>more" && (await scrollY()) === y1, await order());
  const handle = () => inUi(t, (root) => { const e = root.querySelector('[data-h="se"]'), r = e.getBoundingClientRect(), a = getComputedStyle(e, "::after"); return [r.left + r.width / 2, r.top + r.height / 2, parseFloat(a.width)]; });
  const h = await handle();
  check(label + ": a handle is a 44 px target", h[2] >= 44, String(h[2]));
  const s0 = await ui(t, ".ssize").textContent();
  await swipe(h[0] + 8, h[1] + 8, h[0] - 40, h[1] + 26);
  check(label + ": a finger drag on a corner resizes", (await ui(t, ".ssize").textContent()) !== s0, s0 + " => " + (await ui(t, ".ssize").textContent()));
  await t.button("text").tap(); await t.wait(300);
  await tap(B + ".title");
  check(label + ": Text: one tap edits a text", await t.frame.evaluate(() => document.activeElement.classList.contains("title") && document.activeElement.isContentEditable));
  await t.page.keyboard.type("Yours");
  await t.button("comment").tap(); await t.wait(400);
  check(label + ": switching tools keeps the text", (await t.frame.locator(B + ".title").textContent()) === "Yours");
  await t.log();
  await tap(B + ".foot");
  await one(t, label + ": Comment by finger", "note", ["on an element", (m) => !!m.target]);
  await shot(t, "390-" + scheme + "-comment");
  await t.page.evaluate(() => { window.app.changes = []; }); await t.send({ tool: "use" }); await t.wait(400);
  const end = await snap(t);
  let at = 0; while (at < orig.length && orig[at] === end[at]) at++;
  check(label + ": an empty list gives back the delivered page exactly", end === orig, end.slice(at - 100, at + 80) + " | was " + orig.slice(at - 100, at + 80));
  await t.button("use").tap(); await t.wait(); await tap(A + ".go");
  check(label + ": back on Use, the mockup works", (await t.frame.evaluate(() => window.started)) === 2);
  check(label + ": no console message", t.errors.length === 0, t.errors.join("; "));
  await t.context.close();
}

// locked-frame.mjs: one of each edit, in the box's locked frame (its sandbox and page policy), then taken back and given again; light and dark
for (const scheme of ["light", "dark"]) {
  const label = "frame " + scheme;
  requests = [];
  const t = await open({ viewport: { width: 1440, height: 1000 }, colorScheme: scheme }, "/example");
  check(label + ": locked (no storage, no origin)", await t.frame.evaluate(() => { try { localStorage.x = 1; return false; } catch { return origin === "null"; } }));
  await t.send({ can: "all", tool: "move", dark: scheme === "dark" });
  const orig = await snap(t);
  await pickPart(t, A + ".meter"); await t.key("Control+Shift+ArrowDown"); await t.key("ArrowDown"); await t.wait(350);
  await pickPart(t, B + ".row:nth-child(3)");
  const r = await t.rect(B + ".row:nth-child(3)"), above = await t.rect(B + ".row:nth-child(2)");
  await t.page.mouse.move(r.cx, r.cy); await t.page.mouse.down(); await t.page.mouse.move(r.cx, r.cy - 8, { steps: 3 }); await t.page.mouse.move(r.cx, above.y + 6, { steps: 8 }); await t.page.mouse.up(); await t.wait(350);
  check(label + ": a dragged row lands where the line showed", (await t.frame.evaluate((q) => [...document.querySelector(q).children].map((e) => e.querySelector("b")?.textContent || "more").join(">"), B + ".rows")) === "web-preview>docs-build>api-worker>more");
  await pickPart(t, B + ".title"); await t.key("Enter"); await t.page.keyboard.type("Mine"); await t.key("Enter");
  await t.wait(8200); // the sentence about the move goes: until then it lies over the foot of the boards
  await pickPart(t, B + ".foot"); await t.key("Delete");
  await t.send({ tool: "pen" });
  const m = await t.rect('[data-manta-board="Board C"] .meter');
  await t.page.mouse.move(m.cx - 40, m.cy); await t.page.mouse.down(); for (let i = 0; i <= 20; i++) await t.page.mouse.move(m.cx - 40 * Math.cos((i / 20) * 6.3), m.cy - 14 * Math.sin((i / 20) * 6.3)); await t.page.mouse.up(); await t.wait();
  check(label + ": the pen draws with the library (a filled outline)", (await ui(t, ".ink [data-key] path.fillink").count()) === 1);
  check(label + ": five changes, as the app keeps them", (await kept(t)) === 5, String(await kept(t)));
  await t.wait(400);
  const full = await snap(t);
  const list = await t.page.evaluate(() => window.app.changes);
  await t.page.evaluate(() => { window.app.changes = []; }); await t.send(); await t.wait(400);
  check(label + ": taking all of it back gives the delivered page exactly", (await snap(t)) === orig);
  await t.page.evaluate((l) => { window.app.changes = l; }, list); await t.send(); await t.wait(400);
  check(label + ": the same list gives the same preview again", (await snap(t)) === full);
  await t.send({ tool: "use" });
  const go = await t.rect(A + ".go"); await t.click(go.cx, go.cy);
  check(label + ": the mockup still works after edits", (await t.frame.evaluate(() => window.started)) === 1);
  check(label + ": no request beyond the page", requests.join() === "/,/example", requests.join());
  check(label + ": no console message", t.errors.length === 0, t.errors.join("; "));
  await t.context.close();
}

// a real mockup of this repository with one board: a plain page, no Hand, no zoom figure
{
  const t = await open({ viewport: { width: 1440, height: 900 } }, "/real");
  await t.send({ can: "all", tool: "use" });
  const tools = await ui(t, "[aria-label=Tools] button").evaluateAll((l) => l.map((b) => b.dataset.tool));
  check("real: no Hand with one board", tools.join() === "use,move,text,comment,draw", tools.join());
  await t.send({ tool: "move" }); await t.log();
  const h = await t.frame.evaluate(() => { const e = document.querySelector("[data-manta-board] h1, [data-manta-board] h2"); e.id = e.id || "first-heading"; return "#" + e.id; });
  await pickPart(t, h); await t.key("Enter"); await t.page.keyboard.type("Machines"); await t.key("Enter");
  await one(t, "real: a heading reworded", "edit", ["new words", (m) => m.set.text.to === "Machines"]);
  await t.key("Delete");
  await one(t, "real: and deleted", "edit", ["gone", (m) => m.set.gone === true]);
  await t.send({ tool: "comment" }); await t.log(); await t.wait(8200);
  const p = await t.frame.locator("[data-manta-board] p:visible").first(); await p.scrollIntoViewIfNeeded(); await t.wait(300);
  const box = await p.boundingBox(), add = { x: box.x, cy: box.y + box.height / 2 };
  await t.click(add.x + 10, add.cy);
  await one(t, "real: a comment", "note", ["on an element", (m) => !!m.target]);
  await shot(t, "1440-real");
  check("real: no console message", t.errors.length === 0, t.errors.join("; "));
  await t.context.close();
}

// §5 of the plan: composing, a text the page removes while it is typed, and contrast
{
  const t = await open({ viewport: { width: 1280, height: 900 } }, "/example");
  await t.send({ can: "all", tool: "text" });
  let r = await t.rect(A + ".title"); await t.click(r.cx, r.cy);
  const cdp = await t.context.newCDPSession(t.page);
  await cdp.send("Input.imeSetComposition", { text: "にほん", selectionStart: 3, selectionEnd: 3 });
  await cdp.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 229 });
  await t.wait();
  check("composing: the Enter that ends a composition does not end the edit", await t.frame.evaluate(() => !!document.querySelector("[contenteditable]")));
  await cdp.send("Input.insertText", { text: "日本" });
  await t.log(); await t.key("Enter");
  await one(t, "composing: then Enter keeps it", "edit", ["the composed words", (m) => m.set.text.to === "日本"]);
  await t.send({ tool: "text" });
  r = await t.rect(B + ".title"); await t.click(r.cx, r.cy); await t.page.keyboard.type("Half typed"); await t.log();
  await t.frame.evaluate((q) => document.querySelector(q).remove(), B + ".title"); await t.wait(300);
  await one(t, "the page removes the text being typed", "edit", ["the words are kept", (m) => m.set.text.to === "Half typed"]);
  check("the page removes the text: nothing is left editable, no error", (await t.frame.evaluate(() => !document.querySelector("[contenteditable]"))) && t.errors.length === 0, t.errors.join("; "));
  await t.context.close();
}
for (const scheme of ["light", "dark"]) {
  const t = await open({ viewport: { width: 1280, height: 900 }, colorScheme: scheme }, "/example");
  await t.send({ can: "all", tool: "move", dark: scheme === "dark" });
  await pickPart(t, A + ".go"); for (let i = 0; i < 8; i++) await t.key("Control+ArrowUp");
  await t.key("ArrowUp");
  const low = await inUi(t, (root) => {
    const rgb = (c) => c.match(/[\d.]+/g).map(Number);
    const lum = (c) => { const [r, g, b] = rgb(c).slice(0, 3).map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
    const ratio = (a, b) => (Math.max(lum(a), lum(b)) + 0.05) / (Math.min(lum(a), lum(b)) + 0.05);
    const bg = (e) => { for (; e; e = e.parentElement) { const c = getComputedStyle(e).backgroundColor; if (rgb(c)[3] !== 0) return c; } return "rgb(255,255,255)"; };
    const out = [];
    const add = (name, fg, back) => out.push([Math.round(ratio(fg, back) * 100) / 100, name]);
    for (const [sel, name] of [[".sname", "name"], [".ssize", "size"], [".status", "status"]]) { const e = root.querySelector(sel); if (!e.hidden) add(name + (e.classList.contains("warn") ? " warning" : ""), getComputedStyle(e).color, bg(e)); }
    for (const b of root.querySelectorAll("[aria-label=Tools] button")) {
      // an icon is held to the same figure as text here
      add(b.dataset.tool + (b.getAttribute("aria-pressed") === "true" ? " pressed" : ""), getComputedStyle(b).color, bg(b));
      const tip = getComputedStyle(b, "::after"); add(b.dataset.tool + " tip", tip.color, tip.backgroundColor);
    }
    return out.sort((a, b) => a[0] - b[0]);
  });
  check(scheme + ": contrast of the tools' words and icons is 4.5 or more", low.length > 10 && low[0][0] >= 4.5, JSON.stringify(low.slice(0, 3)));
  await t.context.close();
}

await browser.close();
server.close();
console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);

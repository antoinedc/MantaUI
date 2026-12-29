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
window.app={tool:"use",can:"all",ack:0,changes:[],log:[],answer:true,n:0};
app.send=function(over){Object.assign(app,over||{});f.contentWindow.postMessage({mantaTools:{v:1,tool:app.tool,can:app.can,latest:4,dark:false,foot:0,ack:app.ack,changes:app.changes,views:[]}},"*")};
function merge(a,b){var o=Object.assign({},a);for(var k in b){if(b[k]===null)delete o[k];else o[k]=b[k]}return o}
window.addEventListener("message",function(e){
  if(e.source!==f.contentWindow)return;var d=e.data;
  if(d.placed||d.canvas||d.height!==undefined)return;
  app.log.push(d);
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

const server = http.createServer((req, res) => {
  const served = (html) => withPageScripts(html).replace("<head>", "<head>" + OPEN);
  const body = req.url === "/page" ? served(PAGE) : req.url === "/noboard" ? served(NOBOARD) : APP;
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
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
  const log = (await t.log()).filter((m) => !(kind !== "tool" && m.tool));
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

await browser.close();
server.close();
console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);

// The check of a next version (`src/server/pageTools/check.mjs`, plan task T7a) in a real browser. Changes are made with the real tools on a served v3, sent to a hidden frame of a v4
// served the same way, and each answer goes through `outcomeOf`. The example's next-version checks (docs/screens/visual-mockups/src/checks/next-version.mjs) are ported.
//
//   node scripts/visual/page-next-version.mjs     Chromium (playwright's; CHROMIUM=<path> picks another)
//
// Every answer must pass src/shared/pageChanges.mjs. Exits 1 on a failed check.

import http from "node:http";
import { chromium } from "playwright";
import { withPageScripts } from "../../src/server/framedHtml.mjs";
import { PAGE_TOOLS_SCRIPT } from "../../src/server/pageTools/index.mjs";
import { checkFound, checkTarget, checkEdits, outcomeOf } from "../../src/shared/pageChanges.mjs";

const VIEWS = [{ name: "state", values: [["ready", "ready"], ["full", "full"]] }];
const ROWS = [["web-preview", "4 min"], ["api-worker", "11 min"], ["docs-build", "25 min"]];
const css = `body{margin:0;font:14px system-ui,sans-serif;background:#f4f5f7;color:#1b2433}#mbar{padding:6px 14px}.plane{display:flex;gap:28px;padding:24px;align-items:flex-start}
.board{width:322px;border:1px solid #8886;border-radius:12px;background:#fff}.scr{padding:16px}.top{display:flex;justify-content:space-between;margin-bottom:12px}.body{display:flex;flex-direction:column;gap:12px}
.meter{height:10px;border-radius:5px;background:#8884}.meter i{display:block;height:100%;width:50%;background:#1764D8}.rows{margin:0;padding:0;list-style:none}.row{display:flex;gap:10px;padding:8px 0;border-bottom:1px solid #8883}.row b{flex:1}.more{padding:8px 0}
.go,.stop{height:36px;min-height:36px;border:0;border-radius:8px;background:#1764D8;color:#fff;font:inherit}.foot{margin:0;font-size:12px}.pair{display:flex;gap:8px}.mini{height:28px;width:90px}.banner{margin:0;height:40px}[hidden]{display:none!important}`;

/** The mockup. `v4` says what the next version did: per element, the attributes and words it got, or that it is gone. */
function mockup(v4 = {}) {
  const keep = (k) => (v4.keep?.[k] ? ` data-feedback="chg-${v4.keep[k]}"` : "");
  const style = (k) => (v4.style?.[k] ? ` style="${v4.style[k]}"` : "");
  const words = (k, was) => v4.words?.[k] ?? was;
  const there = (k, html) => (v4.drop?.includes(k) ? "" : html);
  const board = (n) => {
    const k = (part) => `${n}.${part}`;
    const meter = there(k("meter"), `<div class="meter"${keep(k("meter"))}${style(k("meter"))}><i></i></div>`);
    const rows = there(k("rows"), `<ul class="rows">${ROWS.map((r, i) => there(k("row" + i), `<li class="row"${keep(k("row" + i))}${style(k("row" + i))}><b>${r[0]}</b><span class="st">Running</span><span class="age">${r[1]}</span></li>`)).join("")}<li class="more"><span>and <span>5</span> more</span></li></ul>`);
    const go = there(k("go"), `<button type="button" class="go"${keep(k("go"))}>${words(k("go"), "Start a sandbox")}</button>`);
    const body = [meter, rows, go];
    if (v4.goFirst === n) body.splice(1, 2, go, rows);
    return `<article class="board" data-manta-board="Board ${n}"${keep(k("board"))}><div class="scr"><div class="top"><b class="title"${keep(k("title"))}${style(k("title"))}>${words(k("title"), "Sandboxes")}</b><span class="pill"><span>8</span>&nbsp;of 16 running</span></div>
<div class="body" data-result="ready">${body.join("")}${there(k("foot"), `<p class="foot"${keep(k("foot"))}${style(k("foot"))}>Sandboxes stop after 30 minutes idle.</p>`)}${n === "C" ? `<div class="pair"><button type="button" class="mini"${keep("C.mini")}${style("C.mini")}>Open</button><button type="button" class="mini">Open</button></div>` : ""}</div>
<div class="body" data-result="full" hidden><p class="banner"${keep(k("banner"))}${style(k("banner"))}><b>Sandbox limit reached.</b></p><button type="button" class="stop"${keep(k("stop"))}>${words(k("stop"), "Stop one")}</button></div></div></article>`;
  };
  const control = (value, label, on) => `<button type="button" data-manta-control="state" data-manta-value="${value}" data-manta-shows="${value}" aria-pressed="${on}">${label}</button>`;
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body>
<div id="mbar">${control("ready", "Usual case", true)} ${v4.noFull ? "" : control("full", "Limit reached", false)}</div>
<div data-manta-canvas><div class="plane">${(v4.boards ?? ["A", "B", "C"]).map(board).join("")}</div></div>
<script>window.pressed=[];document.getElementById("mbar").addEventListener("click",function(e){var v=e.target.dataset.mantaValue;if(!v)return;window.pressed.push(v);document.querySelectorAll("[data-result]").forEach(function(r){r.hidden=r.dataset.result!==v});document.querySelectorAll("#mbar button").forEach(function(b){b.setAttribute("aria-pressed",String(b.dataset.mantaValue===v))})})</script></body></html>`;
}

const OPEN = `<script>(function(){var a=Element.prototype.attachShadow;Element.prototype.attachShadow=function(i){return a.call(this,{mode:"open"})}})()</script>`;
/** The app's side: the visible frame with the tools, and the hidden one that checks. */
const APP = `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>html,body{margin:0;height:100%;overflow:hidden}iframe{border:0;width:100%;height:100%;display:block;position:absolute;inset:0}#f{z-index:1;background:#fff}</style></head><body>
<iframe sandbox="allow-scripts" id="f"></iframe><script>
var f=document.getElementById("f");
window.app={tool:"use",ack:0,changes:[],n:0,views:${JSON.stringify(VIEWS)},boards:false,placed:null,spots:[],seq:0};
app.pins=function(marks,reveal){f.contentWindow.postMessage({mantaPins:{mode:false,show:true,marks:marks||[],views:app.views,reveal:reveal}},"*")};
app.send=function(over){Object.assign(app,over||{});app.pins();f.contentWindow.postMessage({mantaTools:{v:1,tool:app.tool,can:"all",latest:3,dark:false,foot:0,ack:app.ack,changes:app.changes,views:app.views}},"*")};
function merge(a,b){var o=Object.assign({},a);for(var k in b){if(b[k]===null)delete o[k];else o[k]=b[k]}return o}
window.addEventListener("message",function(e){
  var d=e.data;
  if(d.checked&&app.check&&e.source===app.check.win){app.check.done(d.checked);return}
  if(e.source!==f.contentWindow)return;
  if(d.placed){app.placed=d.placed.results;return}
  if(d.spot){app.spots.push(d.spot);return}
  if(d.tool)app.send({tool:d.tool.ask});
  if(d.edit){var c=app.changes.find(function(x){return x.key===d.edit.key});
    if(!c){c={key:"chg"+(++app.n),n:app.n,target:d.edit.target,edits:null,draw:null};app.changes.push(c)}
    var m=merge(c.edits,d.edit.set);c.edits=Object.keys(m).length?m:null;app.send({ack:d.edit.seq})}
});
// as the app will: a second frame behind the visible one, inert, sized to the change's view; no pins, no tools; removed when done
window.runCheck=function(url,jobs,view){return new Promise(function(ok,fail){
  var c=document.createElement("iframe");c.setAttribute("sandbox","allow-scripts");c.inert=true;c.setAttribute("aria-hidden","true");c.style.cssText="z-index:0;width:"+view.w+"px;height:"+view.h+"px";
  var seq=++app.seq;var late=setTimeout(function(){c.remove();fail(new Error("no answer in 10 s"))},10000);
  c.onload=function(){app.check={win:c.contentWindow,done:function(r){clearTimeout(late);c.remove();app.check=null;ok(r.seq===seq?r.results:null)}};c.contentWindow.postMessage({mantaCheck:{v:1,seq:seq,views:app.views,jobs:jobs}},"*")};
  c.src=url;document.body.appendChild(c)})};
</script></body></html>`;

let failed = 0;
let passed = 0;
function check(name, ok, detail = "") {
  if (ok) passed++;
  else failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || !detail ? "" : "  " + detail}`);
}

const CSP = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; form-action 'none'";
const pages = new Map();
const server = http.createServer((req, res) => {
  const page = pages.get(req.url);
  res.writeHead(200, { "content-type": "text/html; charset=utf-8", ...(page ? { "content-security-policy": CSP } : {}) });
  res.end(page ? withPageScripts(page).replace("<head>", "<head>" + OPEN) : APP);
});
await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
const base = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch(process.env.CHROMIUM ? { executablePath: process.env.CHROMIUM } : {});

pages.set("/v3", mockup());
const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await context.newPage();
const errors = [];
page.on("pageerror", (e) => errors.push(String(e)));
page.on("console", (m) => { if (m.type() === "error" || m.type() === "warning") errors.push(m.text()); });
await page.goto(base);
const load = async (url) => {
  await page.evaluate((src) => new Promise((ok) => { const f = document.getElementById("f"); f.onload = ok; f.src = src; }), url);
  await page.waitForTimeout(500);
  return page.frames().find((f) => f !== page.mainFrame() && f.url().endsWith(url));
};
let frame = await load("/v3");
const wait = (ms = 120) => page.waitForTimeout(ms);
const send = async (over) => { await page.evaluate((o) => window.app.send(o), over); await wait(); };
const key = async (k) => { await page.keyboard.press(k); await wait(); };
const rect = (sel) => frame.evaluate((s) => { const r = document.querySelector(s).getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height, cx: r.left + r.width / 2, cy: r.top + r.height / 2 }; }, sel);
const click = async (x, y) => { await page.mouse.click(x, y); await wait(); };
const on = (n, part) => `[data-manta-board="Board ${n}"] ${part}`;
/** Ctrl + click goes to the deepest part, Shift + Enter steps out to the one asked for. */
async function pick(selector) {
  const r = await rect(selector);
  await page.keyboard.down("Control");
  await click(r.cx, r.cy);
  await page.keyboard.up("Control");
  for (let i = 0; i < 5; i++) {
    const same = await frame.evaluate((s) => {
      const sel = document.querySelector("[data-manta-tools]").shadowRoot.querySelector(".sel");
      const a = sel.getBoundingClientRect();
      const b = document.querySelector(s).getBoundingClientRect();
      return !sel.hidden && Math.abs(a.left - b.left) < 1.5 && Math.abs(a.top - b.top) < 1.5 && Math.abs(a.width - b.width) < 1.5 && Math.abs(a.height - b.height) < 1.5;
    }, selector);
    if (same) return;
    await key("Shift+Enter");
  }
  check("pick " + selector, false);
}
const count = () => page.evaluate(() => window.app.changes.length);
/** One change on one element: pick it, do `act`, and name the change the app now holds. */
const made = {};
async function edit(name, selector, act) {
  const before = await count();
  await pick(selector);
  await act();
  await wait(350);
  const after = await count();
  check(`made: ${name}`, after === before + 1, `${before} -> ${after}`);
  made[name] = after;
}
const keys = (...list) => async () => { for (const k of list) await key(k); };
const retype = (words) => async () => { await key("Enter"); await page.keyboard.press("Control+a"); await page.keyboard.type(words); await key("Enter"); };
/** Drag the picked element's middle to (x, y). */
const dragTo = (selector, x, y) => async () => {
  const r = await rect(selector);
  await page.mouse.move(r.cx, r.cy);
  await page.mouse.down();
  await page.mouse.move(r.cx, r.cy - 10, { steps: 3 });
  await page.mouse.move(x, y, { steps: 8 });
  await page.mouse.up();
};

await send({ tool: "move" });
await edit("meter taller", on("B", ".meter"), keys("Control+Shift+ArrowDown"));
await edit("footnote narrower", on("B", ".foot"), keys("Control+Shift+ArrowLeft"));
await edit("row narrower", on("A", ".row"), keys("Control+Shift+ArrowLeft"));
{
  const pill = await rect(on("A", ".pill"));
  await edit("meter into title row", on("A", ".meter"), dragTo(on("A", ".meter"), pill.x + pill.w - 3, pill.cy));
}
await edit("delete start C", on("C", ".go"), keys("Delete"));
await edit("delete footnote A", on("A", ".foot"), keys("Delete"));
await edit("title text", on("B", ".title"), retype("Your sandboxes"));
{
  const list = await rect(on("A", ".rows"));
  await edit("start first", on("A", ".go"), dragTo(on("A", ".go"), list.cx, list.y + 2));
}
await edit("row in the list", on("B", ".row:nth-child(2)"), keys("Control+Shift+ArrowDown"));
await edit("delete list B", on("B", ".rows"), keys("Delete"));
await edit("title two edits", on("C", ".title"), retype("Machines"));
await pick(on("C", ".title"));
await keys("Control+Shift+ArrowRight")();
await edit("one of two alike", on("C", ".mini"), keys("Control+Shift+ArrowLeft"));
await edit("delete start B", on("B", ".go"), keys("Delete"));
await edit("delete one row of three", on("C", ".row:nth-child(3)"), keys("Delete"));
// the other screen, through the mockup's own control
await send({ tool: "use" });
{
  const full = await rect('#mbar [data-manta-value="full"]');
  await click(full.cx, full.cy);
}
await send({ tool: "move" });
await edit("banner taller (full)", on("B", ".banner"), keys("Control+Shift+ArrowDown"));
await edit("stop text (full)", on("A", ".stop"), retype("Stop it"));

const changes = await page.evaluate(() => window.app.changes);
const view = changes[0].target.view;
const hex = (n) => String(n).padStart(8, "0");
const jobs = changes.map((c) => ({ id: `chg_${hex(c.n)}00000000`, target: c.target, edits: c.edits }));
check("every change the tools made passes pageChanges", jobs.every((j) => checkTarget(j.target).ok && checkEdits(j.edits).ok));
check("the changes were made on two screens", new Set(jobs.map((j) => j.target.screen?.state)).size === 2);
const job = (name) => jobs[made[name] - 1];
const id = (name) => hex(made[name]);

/** Serve `v4` and measure `which` on it, as the app will: the outcome by change name. */
async function measure(url, v4, which = jobs) {
  pages.set(url, mockup(v4));
  const results = await page.evaluate(([u, j, v]) => window.runCheck(u, j, v), [url, which, view]);
  check(`${url}: one answer per change, all in P1.6's shape`, results?.length === which.length && results.every((r) => checkFound(r).ok), JSON.stringify(results?.map((r) => checkFound(r).reason)));
  const out = {};
  for (const [name, n] of Object.entries(made)) {
    const j = jobs[n - 1];
    const found = results.find((r) => r.id === j.id);
    if (found) out[name] = { found, ...outcomeOf({ edits: j.edits, draw: null }, found) };
  }
  return out;
}

const askedH = job("meter taller").edits.size.to.h;
const builds = {
  keep: {
    "B.meter": id("meter taller"), "A.row0": id("row narrower"), "A.meter": id("meter into title row"), "B.title": id("title text"), "A.go": id("start first"),
    "C.title": id("title two edits"), "B.banner": id("banner taller (full)"), "A.stop": id("stop text (full)"), "B.foot": id("footnote narrower"),
  },
  style: { "B.meter": `height:${askedH}px`, "B.banner": `height:${job("banner taller (full)").edits.size.to.h}px`, "C.mini": `width:${job("one of two alike").edits.size.to.w}px` },
  words: { "B.title": "Your sandboxes", "C.title": "Machines", "B.go": "Launch" },
  drop: ["A.foot", "B.rows", "B.foot"],
  goFirst: "A",
};
const t0 = Date.now();
const v4 = await measure("/v4", builds);
const took = Date.now() - t0;

const expected = {
  "meter taller": ["built", "size built"],
  "row narrower": ["open", "size not met"],
  "meter into title row": ["open", "move refused"],
  "delete start C": ["open", "delete refused"],
  "delete footnote A": ["built", "delete done"],
  "title text": ["built", "text built"],
  "start first": ["built", "move built"],
  "footnote narrower": ["gone", "element gone"],
  "row in the list": ["gone", "row inside the deleted list"],
  "delete list B": ["built", "container deleted"],
  "title two edits": ["open", "several edits, one unmet"],
  "one of two alike": ["gone", "two identical elements"],
  "delete start B": ["gone", "delete of a reworded element"],
  "delete one row of three": ["open", "delete of a row, left as it was"],
  "banner taller (full)": ["built", "size on the other screen"],
  "stop text (full)": ["open", "text on the other screen, not met"],
};
console.log("\noutcome table (v4)\n  change | case | outcome | measured");
for (const [name, [result, what]] of Object.entries(expected)) {
  const o = v4[name];
  console.log(`  ${name} | ${what} | ${o?.result} | ${JSON.stringify({ ...o?.found, id: undefined })}`);
  check(`${what}: ${result}`, o?.result === result, JSON.stringify(o));
}
check("sizes are unzoomed", v4["meter taller"].found.size.h === askedH && v4["meter taller"].found.size.w === 290, JSON.stringify(v4["meter taller"].found.size));

// nothing built at all: not one change may read as built
const same = await measure("/unchanged", {});
check("an unchanged next version: nothing reads as built", Object.values(same).every((o) => o.result !== "built"), JSON.stringify(Object.entries(same).filter(([, o]) => o.result === "built")));
const bare = await measure("/no-ids", { ...builds, keep: {} });
check("the same build without the kept ids: nothing unmet reads as built", ["row narrower", "meter into title row", "delete start C", "title two edits", "delete start B", "stop text (full)", "one of two alike"].every((n) => bare[n].result !== "built"), JSON.stringify(bare));
const dropped = await measure("/one-less", { ...builds, keep: { ...builds.keep, "C.mini": id("one of two alike") }, drop: [...builds.drop, "C.row2", "C.go", "B.go"] });
check("two identical elements, the id kept: built", dropped["one of two alike"].result === "built", JSON.stringify(dropped["one of two alike"]));
check("delete of the only button of its kind: built", dropped["delete start C"].result === "built" && dropped["delete start B"].result === "built", JSON.stringify([dropped["delete start C"], dropped["delete start B"]]));
check("delete of one row of three: built", dropped["delete one row of three"].result === "built", JSON.stringify(dropped["delete one row of three"]));

const unset = await measure("/no-full", { ...builds, noFull: true });
for (const n of ["banner taller (full)", "stop text (full)"]) check(`a screen that can't be set: ${n} is not placed and says which choice`, unset[n].result === "gone" && unset[n].found.screenFailed?.join() === "state" && unset[n].found.size === undefined, JSON.stringify(unset[n]));
check("…and the changes of the other screen are still checked", unset["meter taller"].result === "built");

// a change of screen between jobs: given in mixed order, the control is pressed once each way
{
  const which = [job("banner taller (full)"), job("meter taller"), job("stop text (full)"), job("title text")];
  pages.set("/mixed", mockup(builds));
  const c = page.evaluate(([j, v]) => window.runCheck("/mixed", j, v), [which, view]);
  let presses = [];
  for (let i = 0; i < 200; i++) {
    const f = page.frames().find((x) => x.url().endsWith("/mixed"));
    const now = f && (await f.evaluate(() => window.pressed).catch(() => null));
    if (now) presses = now;
    else if (f === undefined && i > 5) break;
    await wait(5);
  }
  const results = await c;
  check("mixed screens: every change measured on its own", results.every((r) => r.how !== "none" && !r.screenFailed), JSON.stringify(results));
  check("mixed screens: each screen set once", presses.join() === "full,ready" || presses.join() === "full" || presses.length === 0, presses.join());
}

// ---------------------------------------------------------------- one of several alike: rows of a list, deleted with the real tools
const FOUR = ["web-preview", "api-worker", "docs-build", "test-runner"];
const rowsPage = (rows, twins) => `<!doctype html><html><head><meta charset="utf-8"><style>${css}</style></head><body><div data-manta-canvas><div class="plane"><article class="board" data-manta-board="Rows"><div class="scr">
<ul class="rows names">${rows.map((r) => `<li class="row"><b>${r}</b><span class="st">Running</span></li>`).join("")}<li class="more">and more</li></ul>
<ul class="rows twins">${twins.map((r) => `<li class="row"><b>${r}</b></li>`).join("")}</ul></div></article></div></div></body></html>`;
const TWINS = ["Idle", "Idle", "Idle", "Idle"];
pages.set("/rows", rowsPage(FOUR, TWINS));
await page.evaluate(() => Object.assign(window.app, { changes: [], n: 0, ack: 0, tool: "use", views: [], boards: false }));
frame = await load("/rows");
await send({ tool: "move" });
const row = (list, n) => `.${list} li:nth-child(${n})`;
await edit("row 2", row("names", 2), keys("Delete"));
await edit("row 3", row("names", 2 + 1), keys("Delete"));
await edit("twin", row("twins", 2), keys("Delete"));
const rowChanges = await page.evaluate(() => window.app.changes);
const rowJobs = rowChanges.map((c) => ({ id: `chg_${hex(c.n)}00000000`, target: c.target, edits: c.edits }));
check("rows: each change says how many there were, counted on the page as delivered", rowJobs.map((j) => j.target.alike).join() === "4,4,4" && rowJobs.every((j) => checkTarget(j.target).ok), rowJobs.map((j) => j.target.alike).join());
const [two, three, twin] = rowJobs;
const without = (...names) => FOUR.filter((r) => !names.includes(r));
async function rowsAfter(name, which, rows, twins, expected) {
  const url = `/rows-${pages.size}`;
  pages.set(url, rowsPage(rows, twins));
  const results = await page.evaluate(([u, j, v]) => window.runCheck(u, j, v), [url, which, two.target.view]);
  const got = results.map((r, i) => outcomeOf({ edits: which[i].edits, draw: null }, r).result);
  const ok = expected.every((e, i) => (e === "not built" ? got[i] !== "built" : got[i] === e));
  console.log(`  ${name} | ${got.join(", ")}`);
  check(`rows, ${name}: ${expected.join(", ")}`, ok && results.every((r) => checkFound(r).ok), JSON.stringify(results));
}
console.log("\nrows of a list\n  case | outcomes");
await rowsAfter("one of four deleted", [two], without("api-worker"), TWINS, ["built"]);
await rowsAfter("two of four deleted", [two, three], without("api-worker", "docs-build"), TWINS, ["built", "built"]);
await rowsAfter("reworded, still four", [two], ["web-preview", "api-server", "docs-build", "test-runner"], TWINS, ["not built"]);
await rowsAfter("one deleted and one added", [two], [...without("api-worker"), "cron"], TWINS, ["not built"]);
await rowsAfter("two asked, one deleted and one reworded", [two, three], ["web-preview", "docs-site", "test-runner"], TWINS, ["not built", "not built"]);
await rowsAfter("identical words, one deleted", [twin], FOUR, TWINS.slice(1), ["built"]);
await rowsAfter("nothing deleted", rowJobs, FOUR, TWINS, ["not built", "not built", "not built"]);

// ---------------------------------------------------------------- the markers of those changes on the visible v4
await page.evaluate((views) => Object.assign(window.app, { changes: [], views }), VIEWS);
pages.set("/v4-visible", mockup(builds));
frame = await load("/v4-visible");
const marks = (names, plain) => names.map((name, i) => {
  const j = job(name);
  return { key: name, n: i + 1, state: "sent", label: `Note ${i + 1}`, anchor: j.target.anchor, screen: j.target.screen, ...(plain ? {} : { find: j }) };
});
const placed = async (list, reveal) => {
  await page.evaluate(([l, r]) => { window.app.placed = null; window.app.spots = []; window.app.pins(l, r); }, [list, reveal]);
  await wait(900);
  return Object.fromEntries((await page.evaluate(() => window.app.placed)).map((r) => [r.key, r.how]));
};
const shown = await placed(marks(["meter taller", "footnote narrower", "delete start B", "banner taller (full)"]));
check("markers: placed by the engine, none for what it does not find, away on another screen", shown["meter taller"] === "id" && shown["footnote narrower"] === "none" && shown["delete start B"] === "none" && shown["banner taller (full)"] === "away", JSON.stringify(shown));
const buttons = await frame.evaluate(() => [...document.querySelector("[data-manta-pins]").shadowRoot.querySelectorAll("button")].map((b) => b.getAttribute("data-key")));
check("markers: only the found one is drawn", buttons.join() === "meter taller", buttons.join());
await placed(marks(["banner taller (full)"]), { key: "banner taller (full)", seq: 1 });
const drawn = () => frame.evaluate(() => document.querySelector("[data-manta-pins]").shadowRoot.querySelectorAll("button").length);
const spots = await page.evaluate(() => window.app.spots);
check("markers: opening one of another screen sets that screen and places it", (await drawn()) === 1 && spots.length === 1 && !spots[0].failed && (await frame.evaluate(() => window.pressed.join())) === "full", JSON.stringify([await drawn(), spots, await frame.evaluate(() => window.pressed)]));
pages.set("/v4-no-full", mockup({ ...builds, noFull: true }));
frame = await load("/v4-no-full");
const cant = await placed(marks(["banner taller (full)"]), { key: "banner taller (full)", seq: 2 });
check("markers: a screen that can't be set places nothing", cant["banner taller (full)"] !== "id" && (await frame.evaluate(() => document.querySelector("[data-manta-pins]").shadowRoot.querySelectorAll("button").length)) === 0 && (await page.evaluate(() => window.app.spots[0]?.failed?.join())) === "state", JSON.stringify(cant));

check("no page error or warning", errors.length === 0, errors.join("; "));
console.log(`\ntime to check ${jobs.length} changes, frame load included: ${took} ms`);
console.log(`script added to a page: ${PAGE_TOOLS_SCRIPT.length} characters`);
console.log(`${passed} passed, ${failed} failed`);
await browser.close();
server.close();
process.exit(failed ? 1 : 0);

// What became of each sent change on a next version of a mockup, with a picture per change: the same hidden-frame check the app runs (`pageTools/check.mjs`, `outcomeOf`), on a file.
//
//   node scripts/visual/wm-next-version-check.mjs <changes.json> <v4.html> [out folder]     (Chromium by playwright; CHROMIUM=<path> picks another)
//
// `changes.json` is the box's stored changes (`[{ n, id, target, edits, draw, text }]`). Exits 0 whatever the outcomes are: it reports them.

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { chromium } from "playwright";
import { withPageScripts } from "../../src/server/framedHtml.mjs";
import { readPageViews } from "../../src/server/work/pageViews.mjs";
import { outcomeOf } from "../../src/shared/pageChanges.mjs";

const [changesFile, pageFile, out = "next-version-check"] = process.argv.slice(2);
if (!changesFile || !pageFile) {
  console.error("usage: node scripts/visual/wm-next-version-check.mjs <changes.json> <v4.html> [out folder]");
  process.exit(2);
}
fs.mkdirSync(out, { recursive: true });
const changes = JSON.parse(fs.readFileSync(changesFile, "utf8"));
const html = fs.readFileSync(pageFile, "utf8");
const views = (readPageViews(html).views?.choices ?? []).map((c) => ({ name: c.name, values: c.values.map((v) => [v.value, v.shows ?? ""]) }));

const APP = `<!doctype html><html><head><style>html,body{margin:0;height:100%;overflow:hidden}iframe{border:0;position:absolute;left:0;top:0}#f{width:100%;height:100%;z-index:1}</style></head><body><iframe sandbox="allow-scripts" id="f"></iframe><script>
window.heard={};var f=document.getElementById("f"),check=null,seq=0;
addEventListener("message",function(e){var d=e.data;if(d.checked&&check&&e.source===check.win){check.done(d.checked);return}if(e.source!==f.contentWindow)return;if(d.placed)heard.placed=d.placed.results;if(d.spot)heard.spot=d.spot});
window.runCheck=function(jobs,view,views){return new Promise(function(ok,fail){
  var c=document.createElement("iframe");c.setAttribute("sandbox","allow-scripts");c.inert=true;c.style.cssText="z-index:0;width:"+view.w+"px;height:"+view.h+"px";
  var n=++seq,late=setTimeout(function(){c.remove();fail(new Error("the page did not answer in 10 s"))},10000);
  c.onload=function(){check={win:c.contentWindow,done:function(r){clearTimeout(late);c.remove();check=null;ok(r.seq===n?r.results:null)}};c.contentWindow.postMessage({mantaCheck:{v:1,seq:n,views:views,jobs:jobs}},"*")};
  c.src="/page";document.body.appendChild(c)})};
</script></body></html>`;
const CSP = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; form-action 'none'";
const server = http.createServer((req, res) => {
  const page = req.url === "/page";
  res.writeHead(200, { "content-type": "text/html; charset=utf-8", ...(page ? { "content-security-policy": CSP } : {}) });
  res.end(page ? withPageScripts(html) : APP);
});
await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
const browser = await chromium.launch(process.env.CHROMIUM ? { executablePath: process.env.CHROMIUM } : {});
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
await page.goto(`http://127.0.0.1:${server.address().port}/`);

// as the app asks: the changes with something to measure, one view size at a time
const measurable = changes.filter((c) => c.target && c.edits && !c.draw);
const jobOf = (c) => ({ id: c.id, target: c.target, edits: c.edits });
const found = new Map();
for (const key of new Set(measurable.map((c) => JSON.stringify(c.target.view)))) {
  const group = measurable.filter((c) => JSON.stringify(c.target.view) === key);
  const view = JSON.parse(key);
  for (const r of (await page.evaluate(([j, v, w]) => window.runCheck(j, v, w), [group.map(jobOf), view, views])) ?? []) found.set(r.id, r);
}

const asked = (c) => {
  if (c.draw) return `drawing (${c.draw.kind}) ${c.draw.about ?? ""}`;
  const e = c.edits ?? {};
  return [e.size && `size ${JSON.stringify(e.size.from)} -> ${JSON.stringify(e.size.to)}`, e.place && "move", e.text && `text "${e.text.from}" -> "${e.text.to}"`, e.gone && "delete", c.text && `words "${c.text}"`].filter(Boolean).join("; ");
};
const lines = [];
for (const c of [...changes].sort((a, b) => a.n - b.n)) {
  const o = c.edits && !c.draw ? outcomeOf({ edits: c.edits, draw: null }, found.get(c.id) ?? null) : { result: "unchecked", met: {}, found: null };
  const said = { built: "BUILT", open: "NOT MET", gone: "NOT PLACED", unchecked: "NOT CHECKED" }[o.result];
  // the picture: the version on its change's screen, the change's marker on what was found
  if (c.target) {
    const view = c.target.view;
    await page.setViewportSize({ width: Math.max(1, view.w), height: Math.max(1, view.h) });
    await page.evaluate(() => new Promise((ok) => { window.heard = {}; const f = document.getElementById("f"); f.onload = ok; f.src = "/page"; }));
    await page.waitForTimeout(400);
    const find = c.edits && !c.draw ? { find: jobOf(c) } : {};
    const mark = { key: "m", n: c.n, state: "sent", label: `Change ${c.n}`, anchor: c.target.anchor, screen: c.target.screen ?? null, ...find };
    await page.evaluate(([m, v]) => document.getElementById("f").contentWindow.postMessage({ mantaPins: { mode: false, show: true, marks: [m], views: v, reveal: { key: "m", seq: 1 } } }, "*"), [mark, views]);
    await page.waitForTimeout(1200);
    await page.screenshot({ path: path.join(out, `change-${String(c.n).padStart(2, "0")}-${o.result}.png`) });
  }
  lines.push(`${String(c.n).padStart(2)}  ${said.padEnd(11)}  ${c.target?.name ?? "whole page"} · board ${c.target?.board ?? "-"}  ·  asked: ${asked(c)}\n      met ${JSON.stringify(o.met)}  measured ${JSON.stringify(o.found)}`);
}
const report = lines.join("\n");
fs.writeFileSync(path.join(out, "outcomes.txt"), `${report}\n`);
console.log(report);
await browser.close();
server.close();

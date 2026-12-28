// Declared controls in the page (spec 2026-12-28-visual-mockups.md §4, §6), run as the frame runs them: the SHIPPED `PIN_SCRIPT` in a jsdom page whose own script switches
// screens. What is pinned is what a person can see, never what a control reads.
import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { PIN_SCRIPT } from "./pinScript.mjs";

const SOURCE = PIN_SCRIPT.replace(/^<script>/, "").replace(/<\/script>$/, "");

const PAGE = `<!doctype html><html><head><style>.off{display:none}.faded{opacity:0}</style></head><body>
<select id="state" data-manta-control="state"><option value="ok">Usual</option><option value="full">Full</option><option value="dead">Dead</option><option value="faded">Faded</option></select>
<button data-manta-control="density" data-manta-value="roomy" aria-pressed="true">Roomy</button><button data-manta-control="density" data-manta-value="compact" aria-pressed="false">Compact</button>
<button data-manta-control="density" data-manta-value="dud" aria-pressed="false">Dud</button>
<button id="start" data-manta-control="start">Start a sandbox</button><span id="count">0</span><input id="loose" type="checkbox">
<section data-result="s-ok"><p>Usual screen</p></section>
<section data-result="s-full" class="off"><p id="limit">Sandbox limit reached here</p></section>
<div class="faded"><section data-result="s-faded"><p>never seen</p></section></div>
<script>
  var $ = (id) => document.getElementById(id);
  $("state").addEventListener("change", (e) => {
    if (e.target.value === "dead") return;
    for (const s of document.querySelectorAll("section[data-result]")) s.classList.toggle("off", s.dataset.result !== "s-" + e.target.value);
  });
  for (const b of document.querySelectorAll('[data-manta-value="compact"],[data-manta-value="roomy"]')) b.addEventListener("click", () => {
    for (const o of document.querySelectorAll('[data-manta-control="density"]')) o.setAttribute("aria-pressed", String(o === b));
    document.body.dataset.density = b.dataset.mantaValue;
  });
  $("start").addEventListener("click", () => { $("count").textContent = String(+$("count").textContent + 1); });
</script></body></html>`;

const VIEWS = [
  { name: "state", values: [["ok", "s-ok"], ["full", "s-full"], ["dead", "s-dead"], ["faded", "s-faded"]] },
  { name: "density", values: [["roomy", ""], ["compact", ""], ["dud", ""]] },
];

function boot() {
  const dom = new JSDOM(PAGE, { runScripts: "dangerously", pretendToBeVisual: true });
  const { window } = dom;
  const told = [];
  const app = { postMessage: (message) => told.push(message) };
  new Function("window", "document", "parent", SOURCE)(window, window.document, app);
  const send = (mantaPins) => { const e = new window.Event("message"); e.data = { mantaPins }; e.source = app; window.dispatchEvent(e); };
  const $ = (id) => window.document.getElementById(id);
  const choose = (value) => { $("state").value = value; $("state").dispatchEvent(new window.Event("change", { bubbles: true })); };
  const spot = async () => {
    for (let i = 0; i < 100; i++) {
      const found = told.filter((m) => m.spot).at(-1);
      if (found) return found.spot;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error("no spot said");
  };
  const placed = () => told.filter((m) => m.placed).at(-1).placed.results;
  return { window, $, told, send, choose, spot, placed };
}

const mark = (screen, over = {}) => ({ key: "note:1", n: 1, state: "draft", fresh: true, label: "Note 1", screen, anchor: { id: "", path: "#limit", ox: 0.5, oy: 0.5, quote: null }, ...over });
const open = (f, screen, over, mode = false) => f.send({ mode, show: true, views: VIEWS, marks: [mark(screen, over)], reveal: { key: "note:1", seq: 1 } });
const visible = (f) => [...f.window.document.querySelectorAll("section")].filter((s) => f.window.getComputedStyle(s).display !== "none" && !s.parentElement.matches(".faded")).map((s) => s.dataset.result);

test("opening a note sets its screen through the page's own controls, so that screen is what is showing; no action is pressed", async () => {
  const f = boot();
  open(f, { state: "full", density: "compact" });
  const spot = await f.spot();
  assert.deepEqual(visible(f), ["s-full"]);
  assert.equal(f.window.document.body.dataset.density, "compact");
  assert.equal(spot.failed, undefined);
  assert.equal(f.$("count").textContent, "0", "the declared action was not replayed");
  assert.equal(f.placed()[0].how, "path");
});

test("a choice that can't be set is named and the note still opens: a control wired to nothing, a result hidden by opacity, a button that changes nothing, a value that is gone", async () => {
  for (const [screen, failed] of [[{ state: "dead" }, ["state"]], [{ state: "faded" }, ["state"]], [{ density: "dud" }, ["density"]], [{ state: "removed" }, ["state"]], [{ start: "x" }, ["start"]]]) {
    const f = boot();
    open(f, screen);
    const spot = await f.spot();
    assert.deepEqual(spot.failed, failed, JSON.stringify(screen));
    assert.equal(f.$("count").textContent, "0");
  }
});

test("a note's screen is restored while a note is being added too: the script's own press is let through", async () => {
  const f = boot();
  open(f, { density: "compact" }, {}, true);
  await f.spot();
  assert.equal(f.window.document.body.dataset.density, "compact");
});

test("on another screen a note is 'away', not 'not placed'; back on its screen it is found", () => {
  const f = boot();
  f.send({ mode: false, show: true, views: VIEWS, marks: [mark({ state: "full" })] });
  assert.equal(f.placed()[0].how, "away");
  f.choose("full");
  f.send({ mode: false, show: true, views: VIEWS, marks: [mark({ state: "full" })] });
  assert.equal(f.placed()[0].how, "path");
});

test("a pin says the screen it was made on, derived from what is showing and not from what the dropdown reads", () => {
  const f = boot();
  f.choose("full");
  f.$("state").value = "dead"; // the control claims another screen than the one in sight
  f.send({ mode: false, show: true, views: VIEWS, marks: [mark(null, { state: "ask", anchor: { id: "", path: "#limit", ox: 0, oy: 0, quote: null } })], reveal: { key: "note:1", seq: 1 } });
  assert.deepEqual(f.told.filter((m) => m.pin).at(-1).pin.screen, { state: "full", density: "roomy" });
});

test("without declared controls a pin says no screen", () => {
  const f = boot();
  f.send({ mode: false, show: true, marks: [mark(null, { state: "ask" })], reveal: { key: "note:1", seq: 1 } });
  assert.equal("screen" in f.told.filter((m) => m.pin).at(-1).pin, false);
});

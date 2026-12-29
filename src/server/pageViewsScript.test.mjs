// Declared controls in the page (spec 2026-12-28-visual-mockups.md §4, §6), run as the frame runs them: the SHIPPED `PIN_SCRIPT` in a jsdom page whose own script switches
// screens. What is pinned is what a person can see, never what a control reads.
import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { viewsKit } from "./pageViewsScript.mjs";
import { PIN_SCRIPT } from "./pinScript.mjs";

const SOURCE = PIN_SCRIPT.replace(/^<script>/, "").replace(/<\/script>$/, "");

const PAGE = `<!doctype html><html><head><style>.off{display:none}.faded{opacity:0}</style></head><body>
<select id="state" data-manta-control="state"><option value="ok">Usual</option><option value="full">Full</option><option value="dead">Dead</option><option value="faded">Faded</option></select>
<button data-manta-control="density" data-manta-value="roomy" aria-pressed="true">Roomy</button><button data-manta-control="density" data-manta-value="compact" aria-pressed="false">Compact</button>
<button data-manta-control="density" data-manta-value="dud" aria-pressed="false">Dud</button><button data-manta-control="density" data-manta-value="self" aria-pressed="false" onclick="this.setAttribute('aria-pressed','true')">Self</button>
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
  { name: "density", values: [["roomy", ""], ["compact", ""], ["dud", ""], ["self", ""]] },
];

/** The shipped script run in `window`, with the app's side of the talk. */
function runScript(window) {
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
  return { window, $, told, send, choose, spot };
}

function boot() {
  const f = runScript(new JSDOM(PAGE, { runScripts: "dangerously", pretendToBeVisual: true }).window);
  return { ...f, placed: () => f.told.filter((m) => m.placed).at(-1).placed.results };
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

test("opening another note while a screen is still being reopened leaves the first one alone: it presses nothing more", async () => {
  const f = boot();
  const marks = [mark({ state: "dead", density: "compact" }), mark({ density: "roomy" }, { key: "note:2", n: 2 })];
  f.send({ mode: false, show: true, views: VIEWS, marks, reveal: { key: "note:1", seq: 1 } });
  f.send({ mode: false, show: true, views: VIEWS, marks, reveal: { key: "note:2", seq: 2 } });
  // longer than the check of the control wired to nothing, after which the first note would have gone on to its next choice
  await new Promise((r) => setTimeout(r, 900));
  assert.equal(f.window.document.body.dataset.density, undefined);
  assert.deepEqual(f.told.filter((m) => m.spot).map((m) => m.spot.key), ["note:2"]);
});

test("a pin says the screen it was made on, derived from what is showing and not from what the dropdown reads", () => {
  const f = boot();
  f.choose("full");
  f.$("state").value = "dead"; // the control claims another screen than the one in sight
  f.send({ mode: false, show: true, views: VIEWS, marks: [mark(null, { state: "ask", anchor: { id: "", path: "#limit", ox: 0, oy: 0, quote: null } })], reveal: { key: "note:1", seq: 1 } });
  assert.deepEqual(f.told.filter((m) => m.pin).at(-1).pin.screen, { state: "full", density: "roomy" });
});

test("a screen whose result is a `display: contents` wrapper is told by what it holds", () => {
  const f = boot();
  const { window } = f;
  // as the browser: an element without a box of its own is never "visible"
  window.Element.prototype.checkVisibility = function () {
    if (window.getComputedStyle(this).display === "contents") return false;
    for (let n = this; n; n = n.parentElement) if (window.getComputedStyle(n).display === "none") return false;
    return true;
  };
  f.choose("full");
  const shown = window.document.querySelector('section[data-result="s-full"]');
  shown.style.display = "contents";
  f.$("state").value = "dead";
  f.send({ mode: false, show: true, views: VIEWS, marks: [mark(null, { state: "ask", anchor: { id: "", path: "#limit", ox: 0, oy: 0, quote: null } })], reveal: { key: "note:1", seq: 1 } });
  assert.equal(f.told.filter((m) => m.pin).at(-1).pin.screen.state, "full");
});

test("without declared controls a pin says no screen", () => {
  const f = boot();
  f.send({ mode: false, show: true, marks: [mark(null, { state: "ask" })], reveal: { key: "note:1", seq: 1 } });
  assert.equal("screen" in f.told.filter((m) => m.pin).at(-1).pin, false);
});

test("a press says only what a person can see: done, already, not done, changed but unconfirmed, already selected, or nothing to press", async () => {
  const f = boot();
  const kit = viewsKit(f.window, f.window.document);
  const press = (name, value) => new Promise((r) => kit.press(VIEWS.find((c) => c.name === name), value, r));
  assert.equal(await press("state", "ok"), "already");
  assert.equal(await press("state", "full"), "done");
  assert.equal(await press("state", "dead"), "not-done", "a control wired to nothing");
  assert.equal(await press("state", "faded"), "not-done", "the named result is there but can't be seen");
  assert.equal(await press("density", "roomy"), "selected");
  assert.equal(await press("density", "dud"), "not-done");
  assert.equal(await press("density", "self"), "not-done", "only the control itself changed");
  assert.equal(await press("density", "compact"), "changed");
  assert.equal(await press("density", "not-listed"), "nothing");
});

test("an action is pressed only on a marked button without a value that is enabled and in sight; a named result counts only with no other result of its choice showing", async () => {
  const f = boot();
  const kit = viewsKit(f.window, f.window.document);
  const act = (name, shows) => new Promise((r) => kit.act({ name, shows }, VIEWS, r));
  assert.equal(await act("start", ""), "changed");
  assert.equal(f.$("count").textContent, "1");
  assert.equal(await act("start", "s-ok"), "already", "nothing more is pressed");
  assert.equal(f.$("count").textContent, "1");
  assert.equal(await act("start", "s-full"), "not-done");
  // both results of the choice showing is not the screen that was asked for
  f.window.document.querySelector('[data-result="s-full"]').classList.remove("off");
  assert.equal(await act("start", "s-full"), "not-done");
  assert.equal(await act("density", ""), "nothing", "a choice's button is not an action");
  f.$("start").disabled = true;
  assert.equal(await act("start", ""), "nothing");
  f.$("start").disabled = false;
  f.$("start").style.display = "none";
  assert.equal(await act("start", ""), "nothing");
});

test("a screen nobody can see is not reported on the control's word", () => {
  const f = boot();
  for (const s of f.window.document.querySelectorAll("section")) s.classList.add("off");
  assert.deepEqual(viewsKit(f.window, f.window.document).screen(VIEWS), { density: "roomy" });
});

// ---- step 1b ---------------------------------------------------------------------------------------------------------------------------------------------------------
/** A page of two options that show the same result, one that leaves another result showing, and a later choice that resets an earlier one. */
const EDGE = `<!doctype html><html><head><style>.off{display:none}</style></head><body>
<select id="qty" data-manta-control="qty"><option value="few">Few</option><option value="many">Many</option><option value="both">Both</option></select>
<select id="sp" data-manta-control="sp"><option>Sold\u00a0out</option><option>In stock</option></select>
<button id="tab-b" data-manta-control="tab" data-manta-value="b\u00a0c">B</button>
<button data-manta-control="reset" data-manta-value="go">Reset</button>
<section data-result="s-list"><p>List</p></section><section data-result="s-empty" class="off"><p>Empty</p></section>
<section data-result="s-out" class="off">Out</section><section data-result="s-in">In</section><section data-result="s-tab" class="off">Tab</section>
<script>
  var $ = (id) => document.getElementById(id);
  const on = (name, yes) => document.querySelector('[data-result="' + name + '"]').classList.toggle("off", !yes);
  $("qty").addEventListener("change", (e) => { if (e.target.value === "both") on("s-empty", true); else { on("s-list", true); on("s-empty", false); window.__picked = e.target.value; } });
  $("sp").addEventListener("change", (e) => { on("s-out", e.target.selectedIndex === 0); on("s-in", e.target.selectedIndex === 1); });
  $("tab-b").addEventListener("click", () => on("s-tab", true));
  document.querySelector('[data-manta-control="reset"]').addEventListener("click", () => { on("s-list", false); on("s-empty", true); on("s-tab", true); });
</script></body></html>`;

const edge = () => {
  const { window } = new JSDOM(EDGE, { runScripts: "dangerously", pretendToBeVisual: true });
  const kit = viewsKit(window, window.document);
  const $ = (id) => window.document.getElementById(id);
  const restore = (wanted, views) => new Promise((r) => kit.restore(wanted, views, r, () => false));
  const press = (choice, value) => new Promise((r) => kit.press(choice, value, r));
  return { window, kit, $, restore, press };
};
const QTY = { name: "qty", values: [["few", "s-list"], ["many", "s-list"], ["both", "s-empty"]] };

test("two options naming the same result: the control is pressed when its own value differs, not reported as already there", async () => {
  const f = edge();
  assert.equal(f.$("qty").value, "few");
  assert.equal(await f.press(QTY, "many"), "done");
  assert.equal(f.$("qty").value, "many");
  assert.equal(f.window.__picked, "many", "the page's own handler ran");
});

test("a result is only 'done' when no other result of the same choice is showing", async () => {
  const f = edge();
  assert.equal(await f.press(QTY, "both"), "not-done", "s-empty shows but s-list was left showing");
});

test("a later press that undoes an earlier one is named as failed", async () => {
  const f = edge();
  const failed = await f.restore({ qty: "few", reset: "go" }, [QTY, { name: "reset", values: [["go", "s-tab"]] }]);
  assert.deepEqual(failed, ["qty"]);
});

test("a non-breaking space in an option or a button value reopens: the script reads values by the box's space rule", async () => {
  const f = edge();
  const sp = { name: "sp", values: [["Sold out", "s-out"], ["In stock", "s-in"]] };
  assert.deepEqual(f.kit.screen([sp]), { sp: "In stock" });
  assert.equal(await f.press(sp, "Sold out"), "done");
  assert.deepEqual(f.kit.screen([sp]), { sp: "Sold out" });
  assert.equal(await f.press({ name: "tab", values: [["b c", "s-tab"]] }, "b c"), "done");
});

// ---- a note on another screen ("away") -----------------------------------------------------------------------------------------------------------------------------------
/** The limit line is built by the page only on its own screen; the hidden section holds a marked spot with no screen of its own. */
const AWAY = `<!doctype html><html><head><style>.off{display:none} #r:checked ~ .panel{display:none}</style></head><body>
<select id="state" data-manta-control="state"><option value="ok">Usual</option><option value="full">Full</option></select>
<section data-result="s-ok"><p id="usual">Usual screen</p></section>
<section data-result="s-full" class="off"><p id="limit" data-feedback="limit">Sandbox limit reached here</p></section>
<div id="built"></div>
<script>
  var $ = (id) => document.getElementById(id);
  $("state").addEventListener("change", (e) => {
    for (const s of document.querySelectorAll("section[data-result]")) s.classList.toggle("off", s.dataset.result !== "s-" + e.target.value);
    $("built").innerHTML = e.target.value === "full" ? '<p id="only">Only here</p>' : "";
  });
</script></body></html>`;
const STATE = [{ name: "state", values: [["ok", "s-ok"], ["full", "s-full"]] }];

function bootAway(html = AWAY) {
  const { window } = new JSDOM(html, { runScripts: "dangerously", pretendToBeVisual: true });
  let shadow = null;
  const attach = window.Element.prototype.attachShadow;
  window.Element.prototype.attachShadow = function (init) { return (shadow = attach.call(this, { ...init, mode: "open" })); };
  const f = runScript(window);
  const placed = () => Object.fromEntries(f.told.filter((m) => m.placed).at(-1).placed.results.map((r) => [r.key, r.how]));
  const buttons = () => [...(shadow?.querySelectorAll("button") ?? [])].map((b) => b.getAttribute("data-key"));
  return { ...f, placed, buttons };
}
const at = (key, path, screen) => ({ key, n: 1, state: "draft", fresh: true, label: key, ...(screen ? { screen } : {}), anchor: { id: "", path, ox: 0.5, oy: 0.5, quote: null } });
const FULL = { state: "full" };
const marksOf = () => [at("hidden", "#limit", FULL), at("built", "#only", FULL), at("usual", "#usual", { state: "ok" })];

test("a note made on another screen is 'away', not 'not placed', and draws no marker until its screen is showing", async () => {
  const f = bootAway();
  f.send({ mode: false, show: true, views: STATE, marks: marksOf() });
  assert.deepEqual(f.placed(), { hidden: "away", built: "away", usual: "path" });
  assert.deepEqual(f.buttons(), ["usual"]);
  f.choose("full");
  await new Promise((r) => setTimeout(r, 120));
  assert.deepEqual(f.buttons().sort(), ["built", "hidden"]);
});

test("on its own screen a note whose element is gone is 'not placed' as before", () => {
  const f = bootAway();
  f.send({ mode: false, show: true, views: STATE, marks: [at("gone", "#nothing", { state: "ok" })] });
  assert.deepEqual(f.placed(), { gone: "none" });
});

test("opening an away note builds its screen, then says where it is; one whose element is gone there is then 'not placed' and still opens", async () => {
  const f = bootAway();
  f.send({ mode: false, show: true, views: STATE, marks: [at("built", "#only", FULL)], reveal: { key: "built", seq: 1 } });
  assert.equal((await f.spot()).key, "built");
  assert.deepEqual(f.placed(), { built: "path" });
  const g = bootAway();
  g.send({ mode: false, show: true, views: STATE, marks: [at("gone", "#nothing", FULL)], reveal: { key: "gone", seq: 1 } });
  assert.equal((await g.spot()).key, "gone");
  assert.deepEqual(g.placed(), { gone: "none" });
});

test("on a declared page a marked spot that is not displayed is not drawn, and pressing for it records no screen; an undeclared page draws it as before", () => {
  const ask = { key: "ask:limit", n: 2, state: "ask", fresh: true, label: "Asked 2", anchor: { id: "limit", path: "", ox: 0, oy: 0, quote: null } };
  const f = bootAway();
  f.send({ mode: false, show: true, views: STATE, marks: [ask], reveal: { key: "ask:limit", seq: 1 } });
  assert.deepEqual(f.buttons(), []);
  assert.equal("screen" in f.told.filter((m) => m.pin).at(-1).pin, false);
  const g = bootAway();
  g.send({ mode: false, show: true, marks: [ask] });
  assert.deepEqual(g.buttons(), ["ask:limit"]);
});

test("a screen switched by a radio and CSS alone is followed: the markers are drawn again on change", async () => {
  const html = `<!doctype html><html><body>
<input type="radio" name="s" id="r1" data-manta-control="state" data-manta-value="ok" checked><input type="radio" name="s" id="r2" data-manta-control="state" data-manta-value="full"><p id="r2-out">Here</p></body></html>`;
  const f = bootAway(html);
  // jsdom doesn't restyle on :checked; stand in for the CSS, which changes no attribute and so tells no MutationObserver
  f.$("r2-out").checkVisibility = () => !f.$("r2").checked;
  await new Promise((r) => setTimeout(r, 120)); // the page's load event redraws too
  f.send({ mode: false, show: true, views: [{ name: "state", values: [["ok", ""], ["full", ""]] }], marks: [at("note", "#r2-out", { state: "ok" })] });
  assert.deepEqual(f.buttons(), ["note"]);
  f.$("r2").click();
  await new Promise((r) => setTimeout(r, 120));
  assert.deepEqual(f.buttons(), []);
});

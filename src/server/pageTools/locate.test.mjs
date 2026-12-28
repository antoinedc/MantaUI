import assert from "node:assert/strict";
import { test } from "node:test";
import { boot } from "./fixtures.mjs";

const PAGE = `<section data-manta-board="A" data-feedback="whole"><h2>Sandboxes</h2>
<ul class="rows"><li><b>web-preview</b><span>running</span></li><li><b>test-runner</b><span>idle</span></li></ul>
<p class="count">8 of 16 running</p><button type="button" class="pbtn">Start a sandbox</button><div class="meter"></div></section>`;

test("describe gives the element itself, not the marked spot around it, with a name a person can judge", () => {
  const f = boot(PAGE);
  const t = f.locate.describe(f.$("button"));
  assert.equal(t.name, "Button “Start a sandbox”");
  assert.equal(t.board, "A");
  assert.equal(t.shape, "button.pbtn");
  assert.equal(t.anchor.tag, "button");
  assert.equal(t.anchor.id, undefined);
  assert.equal(t.screen, null);
  assert.deepEqual(["li", "ul", "h2", ".meter"].map((s) => f.locate.nameOf(f.$(s))), ["Row “web-preview”", "List", "Title “Sandboxes”", "Box"]);
  assert.equal(f.locate.here(t).el, f.$("button"));
});

test("describe refuses an element its path does not lead back to (closed parts)", () => {
  const f = boot(`<div data-manta-board="A">${"<div>".repeat(14)}<span>deep</span>${"</div>".repeat(14)}${"<div>".repeat(14)}<span>other</span>${"</div>".repeat(14)}</div>`);
  assert.equal(f.locate.describe(f.document.querySelectorAll("span")[1]), null);
  assert.equal(f.locate.ref(f.document.querySelectorAll("span")[1]), null);
});

test("here: a redrawn list that puts another row at the same place is not that row", () => {
  const f = boot(PAGE);
  const t = f.locate.describe(f.$("li"));
  f.$("ul").innerHTML = "<li><b>test-runner</b><span>idle</span></li>";
  assert.equal(f.locate.here(t).el, null);
});

test("here: numbers that ticked are the same element, unless another of its kind reads the same without them", () => {
  const f = boot(PAGE);
  const t = f.locate.describe(f.$(".count"));
  f.$(".count").textContent = "12 of 16 running";
  assert.equal(f.locate.here(t).el, f.$(".count"));
  const g = boot(`<div data-manta-board="A"><p class="i">Item 1</p><p class="i">Item 2</p></div>`);
  const second = g.locate.describe(g.document.querySelectorAll("p")[1]);
  g.document.querySelectorAll("p")[1].textContent = "Item 3";
  assert.equal(g.locate.here(second).el, null);
});

test("here: the same count on another board is not a second one of it", () => {
  const f = boot(`<div data-manta-board="A"><p>8 of 16</p></div><div data-manta-board="B"><p>8 of 16</p></div>`);
  const t = f.locate.describe(f.$("p"));
  f.$("p").textContent = "9 of 16";
  assert.equal(f.locate.here(t).el, f.$("p"));
});

const VIEWS = [{ name: "state", values: [["ready", "r"], ["full", "f"]] }];
const STATES = (s) => `<button data-manta-control="state" data-manta-value="${s}" aria-pressed="true">s</button>
<div data-manta-board="A"><h2>Title</h2><div data-result="${s === "ready" ? "r" : "f"}" id="region"><button class="pbtn">${s === "ready" ? "Start" : "Try again"}</button><i class="dot"></i></div></div>`;

test("here: the same box drawn for another screen holds another element; a title above the switched part stays", () => {
  const f = boot(STATES("ready"));
  f.views(VIEWS);
  const button = f.locate.describe(f.$(".pbtn"));
  const dot = f.locate.describe(f.$(".dot"));
  const title = f.locate.describe(f.$("h2"));
  assert.deepEqual(button.screen, { state: "ready" });
  f.document.body.innerHTML = STATES("full");
  assert.equal(f.locate.here(button).el, null);
  assert.equal(f.locate.here(dot).el, null);
  assert.equal(f.locate.here(title).el, f.$("h2"));
});

// ---- the next version

const NEXT = (list) => `<div data-manta-board="A"><h2>Sandboxes</h2><div class="bar">${list}</div><p>Sandboxes stop after 30 minutes idle.</p></div>`;
const old = (list) => {
  const f = boot(NEXT(list));
  const target = f.locate.describe(f.$(".go"));
  return (later, edits = { size: { to: { w: 9 } } }) => {
    const g = boot(later);
    return g.locate.next(target, edits, "chg_9f2c41d0aaaaaaaa");
  };
};

test("next: the id the agent was asked to keep comes first", () => {
  const find = old(`<button class="go">Start a sandbox</button>`);
  const hit = find(NEXT(`<a data-feedback="chg-9f2c41d0">Other words</a>`));
  assert.deepEqual([hit.how, hit.el.textContent], ["id", "Other words"]);
});

test("next: the same words in the same surroundings, renamed classes or not; two alike are not found", () => {
  const find = old(`<button class="go">Start a sandbox</button>`);
  assert.equal(find(NEXT(`<button class="primary">Start a sandbox</button>`)).how, "quote");
  assert.equal(find(NEXT(`<button>Start a sandbox</button><button>Start a sandbox</button>`)).how, "none");
  assert.equal(find(NEXT(`<button>Start a sandbox</button><button>Start a sandbox</button>`), { gone: true }).how, "none");
  assert.equal(find(NEXT(`<button>Launch</button>`)).how, "none");
  assert.equal(find(NEXT(`<button>Start sandbox</button>`), { text: { from: "Start a sandbox", to: "Start sandbox" } }).how, "quote");
});

test("next: one of two alike removed leaves the other, which is not taken for it", () => {
  const find = old(`<span>web-preview running now</span><button class="go">Stop</button><span>test-runner is idle</span><button>Stop</button>`);
  const later = NEXT(`<span>test-runner is idle</span><button>Stop</button>`);
  assert.equal(find(later).how, "none");
  // a Delete takes any hit: "it is still there" is the careful answer
  assert.equal(find(later, { gone: true }).how, "quote");
});

test("next: a hidden twin on another screen's part is not a second hit", () => {
  const find = old(`<button class="go">Start a sandbox</button>`);
  assert.equal(find(NEXT(`<button>Start a sandbox</button>`) + `<div data-manta-board="A" hidden><button>Start a sandbox</button></div>`).how, "quote");
});

test("next: something with no text is found only at the same path with the same shape", () => {
  const f = boot(NEXT(`<i class="go dot"></i>`));
  const t = f.locate.describe(f.$(".go"));
  const g = boot(NEXT(`<i class="go dot"></i>`));
  assert.equal(g.locate.next(t, null).how, "path");
  assert.equal(boot(NEXT(`<i class="go"></i>`)).locate.next(t, null).how, "none");
  assert.equal(boot(NEXT(`<b></b><span><i class="go dot"></i></span>`)).locate.next(t, null).how, "none");
  assert.equal(boot(NEXT(`<i class="go dot"></i><i class="go dot"></i>`)).locate.next(t, null).how, "none", "two alike");
});

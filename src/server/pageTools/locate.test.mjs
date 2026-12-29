import assert from "node:assert/strict";
import { test } from "node:test";
import { checkTarget } from "../../shared/pageChanges.mjs";
import { boot, change } from "./fixtures.mjs";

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
  assert.equal(find(later, { gone: true }).how, "none", "a correct Delete");
  assert.equal(find(later, { place: {} }).how, "none", "a correct Move");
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

// ---- look-alikes: rows, cards, parts without words

const BOARD = (inner) => `<div data-manta-board="A"><h2>Sandboxes</h2>${inner}</div>`;
/** The target of `pick` on `page`, then where it is on a later page: the element's own id there, or "none". */
const later = (page, pick) => {
  const f = boot(BOARD(page));
  const target = f.locate.describe(f.document.querySelectorAll(pick)[0]);
  return (next, edits = { size: { to: { w: 9 } } }) => {
    const hit = boot(BOARD(next)).locate.next(target, edits, "chg_9f2c41d0aaaaaaaa").el;
    return hit ? hit.getAttribute("data-is") || "hit" : "none";
  };
};
const ROW = (name, extra = "") => `<li>${extra}<i class="dot" data-is="dot-${name}"></i><b>${name}</b><button data-is="stop-${name}">Stop</button></li>`;
const LIST = (...names) => `<ul>${names.map((n) => ROW(n)).join("")}</ul>`;

test("next: a part of a row is never matched to another row's, whether a row was added, removed or swapped", () => {
  for (const [what, pick] of [["a wordless dot", ".dot"], ["a button", "button"]]) {
    const find = later(LIST("web-preview", "test-runner"), pick);
    assert.equal(find(LIST("new-one", "web-preview", "test-runner")), "none", `${what}: row added`);
    assert.equal(find(LIST("test-runner")), "none", `${what}: its row removed`);
    assert.equal(find(LIST("test-runner", "web-preview")), "none", `${what}: rows swapped`);
    assert.equal(find(LIST("test-runner"), { gone: true }), "none", `${what}: deleted as asked`);
  }
  const wordless = later(LIST("web-preview"), ".dot");
  assert.equal(wordless(LIST("web-preview")), "dot-web-preview", "alone of its shape: found");
  assert.equal(wordless(LIST("new-one", "web-preview")), "none", "alone before, not any more");
});

test("next: two cards with the same boilerplate: the one that is left is not taken for the removed one", () => {
  const card = (name) => `<div class="card"><h3>${name}</h3><p>Everything you need to get started today.</p><button data-is="${name}">Choose</button><p>Cancel any time, no card needed to try.</p></div>`;
  const find = later(card("Basic") + card("Pro"), "button");
  assert.equal(find(card("Pro")), "none");
});

test("next: a part without words is refused when its label is another one", () => {
  const icon = (label) => `<button class="edit" aria-label="Rename ${label}" data-is="${label}"></button>`;
  const find = later(icon("web-preview"), ".edit");
  assert.equal(find(icon("web-preview")), "web-preview");
  assert.equal(find(icon("test-runner")), "none");
});

test("next: a part that had a double is still found by the id it keeps", () => {
  const find = later(LIST("web-preview", "test-runner"), "button");
  assert.equal(find(`<a data-feedback="chg-9f2c41d0" data-is="kept">x</a>`), "kept");
});

test("next: an element moved as asked stands between the neighbours it was asked to have", () => {
  const f = boot(BOARD(`<div class="bar"><span>Alpha words here</span><button>Go</button></div><div class="foot"><span>Left</span><span>Right</span></div>`));
  const go = f.$("button");
  const target = f.locate.describe(go);
  f.$(".foot").insertBefore(go, f.$(".foot").lastElementChild);
  const place = f.parts.placeOf(go);
  const moved = (foot) => boot(BOARD(`<div class="bar"><span>Alpha words here</span></div><div class="foot">${foot}</div>`)).locate.next(target, { place }, "chg_0").how;
  assert.equal(moved(`<span>Left</span><button>Go</button><span>Right</span>`), "quote");
  assert.equal(moved(`<span>Left</span><span>Right</span><button>Go</button>`), "none", "somewhere else");
});

test("here: a row removed or sorted does not hand a preview to another row's part", () => {
  for (const pick of [".dot", "button"]) {
    const f = boot(BOARD(LIST("web-preview", "test-runner")));
    const el = f.$(`li ${pick}`);
    const target = f.locate.describe(el);
    assert.equal(f.locate.here(target).el, el);
    f.$("ul").innerHTML = ROW("test-runner") + ROW("web-preview");
    assert.equal(f.locate.here(target).el, null, `${pick}: sorted`);
    f.$("ul").innerHTML = ROW("test-runner");
    assert.equal(f.locate.here(target).el, null, `${pick}: its row removed`);
    f.$("ul").innerHTML = ROW("web-preview") + ROW("test-runner");
    assert.equal(f.locate.here(target).el, f.$(`li ${pick}`), `${pick}: back`);
  }
});

test("here: a double that appears later is held to its surroundings too", () => {
  const f = boot(BOARD(`<p>web-preview</p><button>Stop</button>`));
  const target = f.locate.describe(f.$("button"));
  f.$("div").innerHTML = `<p>test-runner</p><button>Stop</button><p>web-preview</p><button>Stop</button>`;
  assert.equal(f.locate.here(target).el, null);
});

test("here: the row that moves up when one is removed is not it, though they differ in numbers only", () => {
  const row = (day, sum) => `<tr><th>${day} Dec</th><td>$${sum}</td></tr>`;
  const f = boot(BOARD(`<table><tbody>${row(25, 31)}${row(24, 24)}</tbody></table><p>Total for the week</p>`));
  const target = f.locate.describe(f.$("tr"));
  f.$("tr").remove();
  assert.equal(f.locate.here(target).el, null);
});

// ---- this version: rows that differ far from the part (the quote's 32 characters on each side say the same in each)

const SERVER = (name) => `<tr><td>${name}</td><td>Ubuntu 24.04</td><td>2 vCPU</td><td>4 GB</td><td>running</td><td><button>Stop</button><button>Delete</button></td></tr>`;
const PERSON = (name) => `<tr><td>${name}</td><td>Member</td><td>Engineering</td><td>Active today</td><td><button>Edit</button><button>Remove</button></td></tr>`;
const TABLE = (row, names) => `<div data-manta-board="A"><h3>Servers</h3><table><tbody>${names.map(row).join("")}</tbody></table><p>Foot</p></div>`;
const THREE = ["web-preview", "test-runner", "api-gateway"];
const FIVE = [...THREE, "mail-relay", "db-primary"];
const TABLES = [["3 servers", SERVER, THREE], ["5 servers", SERVER, FIVE], ["people", PERSON, ["Zoe Park", "Liam Ford", "Ana Ruiz", "Mo Chen", "Kit Vale"]]];
const orders = (names) => [["name order", [...names].sort()], ["reversed", [...names].reverse()]];
/** The name in the first cell of the row an element is in. */
const rowName = (el) => el.closest("tr").cells[0].textContent;
const redraw = (f, row, names) => { f.$("tbody").innerHTML = names.map(row).join(""); };

test("here: a sorted table never takes a preview to another row, and it is back with the order", () => {
  for (const [what, row, names] of TABLES) {
    const f = boot(TABLE(row, names));
    const parts = [...f.document.querySelectorAll("tbody td, tbody button")];
    const targets = parts.map((el) => ({ target: f.locate.describe(el), name: rowName(el), says: el.textContent, at: parts.indexOf(el) }));
    assert.ok(targets.every((t) => t.target), `${what}: every part can be edited`);
    for (const [order, sorted] of orders(names)) {
      redraw(f, row, sorted);
      for (const t of targets) {
        const el = f.locate.here(t.target).el;
        if (el) assert.equal(rowName(el), t.name, `${what}, ${order}: ${t.says} of ${t.name}`);
      }
      redraw(f, row, names);
      for (const t of targets) assert.equal(f.locate.here(t.target).el, [...f.document.querySelectorAll("tbody td, tbody button")][t.at], `${what}: back after ${order}`);
    }
  }
});

test("a deleted Delete button does not hide another row's when the page sorts its rows", async () => {
  const f = boot(TABLE(SERVER, THREE));
  const button = () => [...f.document.querySelectorAll("button")].filter((b) => b.textContent === "Delete");
  const list = [change(f.locate.describe(button()[2]), { gone: true })];
  f.layer.apply(list);
  redraw(f, SERVER, [...THREE].sort());
  await f.frames();
  assert.deepEqual(button().map((b) => b.style.display), ["", "", ""]);
  redraw(f, SERVER, THREE);
  await f.frames();
  assert.deepEqual(button().map((b) => b.style.display), ["", "", "none"]);
});

test("a second change in the same row leaves the first preview, and a change made while it shows too", () => {
  const f = boot(TABLE(SERVER, THREE));
  const last = f.document.querySelectorAll("tr")[2];
  const [name, del] = [last.cells[0], last.querySelectorAll("button")[1]];
  const first = change(f.locate.describe(del), { gone: true }, "a");
  const second = change(f.locate.describe(name), { text: { from: "api-gateway", to: "api-edge" } }, "b");
  assert.ok(f.layer.apply([first, second]).every((w) => w.el));
  assert.equal(name.textContent, "api-edge");
  assert.equal(del.style.display, "none");
  // described with both on screen: its row's fingerprint is of the page as delivered
  const third = change(f.locate.describe(last.querySelectorAll("button")[0]), { gone: true }, "c");
  assert.ok(f.layer.apply([first, second, third]).every((w) => w.el));
  assert.ok(f.layer.apply([third]).every((w) => w.el));
});

test("describe keeps a fingerprint of the row, not its words, in a form the box accepts", () => {
  const f = boot(TABLE(SERVER, THREE));
  const t = f.locate.describe(f.document.querySelectorAll("button")[5]);
  assert.ok(checkTarget(t).ok, checkTarget(t).reason);
  assert.doesNotMatch(t.anchor.quote.prefix + t.anchor.quote.suffix, /api|Ubuntu|running|Stop|Delete/);
});

test("here: two identical rows show their preview while nothing around them changed, and wait once it did", () => {
  const names = ["web-preview", "test-runner", "web-preview"];
  const f = boot(TABLE(SERVER, names));
  const target = f.locate.describe(f.document.querySelectorAll("button")[5]);
  assert.equal(f.locate.here(target).el, f.document.querySelectorAll("button")[5]);
  redraw(f, SERVER, [...names].sort());
  assert.equal(f.locate.here(target).el, null);
});

test("here: a look-alike that appears later is a second one only where the words around them are the same", () => {
  const f = boot(TABLE(SERVER, ["web-preview"]).replace("Foot", "Servers are billed by the hour of the running plan"));
  const target = f.locate.describe(f.document.querySelectorAll("button")[1]);
  // somewhere else: the row's button stays
  f.$("p").insertAdjacentHTML("afterend", "<div><span>Remove this file?</span><button>Delete</button></div>");
  assert.equal(f.locate.here(target).el, f.document.querySelectorAll("button")[1]);
  // rows loaded later, sorted, that say the same around it
  const g = boot(`<div data-manta-board="A"><p>2 vCPU and 4 GB on the running monthly plan</p><button>Delete</button><p>2 vCPU and 4 GB on the running monthly plan</p></div>`);
  const one = g.locate.describe(g.$("button"));
  g.$("div").insertAdjacentHTML("beforeend", "<button>Delete</button><p>2 vCPU and 4 GB on the running monthly plan</p>");
  assert.equal(g.locate.here(one).el, null);
});

// ---- this version: parts without words

test("here: an icon does not match its copy on another screen that is not declared", () => {
  const screen = (title) => `<div><h3>${title}</h3><button class="ic"></button></div>`;
  const f = boot(`<div data-manta-board="A">${screen("Your files")}</div>`);
  const target = f.locate.describe(f.$(".ic"));
  f.$("[data-manta-board]").innerHTML = screen("Account settings");
  assert.equal(f.locate.here(target).el, null);
  f.$("[data-manta-board]").innerHTML = screen("Your files");
  assert.equal(f.locate.here(target).el, f.$(".ic"));
});

test("here: a size set on Name does not show on Email in the next step of a form", () => {
  const step = (label) => `<label>Your details</label><input placeholder="${label}">`;
  const f = boot(`<div data-manta-board="A">${step("Name")}</div>`);
  const target = f.locate.describe(f.$("input"));
  f.$("[data-manta-board]").innerHTML = step("Email");
  assert.equal(f.locate.here(target).el, null);
});

test("here: a part without words stays while only numbers around it tick", () => {
  const f = boot(`<div data-manta-board="A"><div><span>8 of 16 running, updated 9 seconds ago by the box</span><i class="meter"></i></div></div>`);
  const target = f.locate.describe(f.$("i"));
  f.$("span").textContent = "12 of 16 running, updated 41 seconds ago by the box";
  assert.equal(f.locate.here(target).el, f.$("i"));
});

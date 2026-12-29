// The in-page pin script (HTML artifacts step 4): the SHIPPED string (`PIN_SCRIPT`) is run, as the frame runs it, in a jsdom document with a stand-in `parent`; nothing is called from the function directly.
// What is pinned: it answers the app only; Comment mode stops the page's own handlers, links and keys; a real click is a pin of a fixed shape; markers are drawn only in Comment mode; a mark is found by its
// marked id, else on its own version by its path, else by its text quote (the exact text with context at least 0.8 alike), else it is "none" (not placed).

import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { PAGE_END_SCRIPT } from "./pageEndScript.mjs";
import { PIN_SCRIPT } from "./pinScript.mjs";
import { FRAME_SCRIPTS, LINK_SCRIPT, withEarlyScript, withPageScripts } from "./framedHtml.mjs";
import { PAGE_TOOLS_SCRIPT } from "./pageTools/index.mjs";

const SOURCE = PIN_SCRIPT.replace(/^<script>/, "").replace(/<\/script>$/, "");

/** A document with the script loaded, a stand-in parent that records what it is told, and a way to talk to the frame as the app does. */
function boot(html, { top = false, link = false } = {}) {
  const dom = new JSDOM(html, { runScripts: "outside-only", pretendToBeVisual: true });
  const { window } = dom;
  let shadow = null;
  const attach = window.Element.prototype.attachShadow;
  // the real shadow root is closed (the page can't reach it); the test looks inside it
  window.Element.prototype.attachShadow = function (init) { shadow = attach.call(this, { ...init, mode: "open" }); return shadow; };
  // jsdom makes dispatchEvent() set isTrusted to false (as the spec says); a person's click is trusted. A listener added BEFORE the script, so first in line, stands in for the browser.
  const implOf = (e) => e[Object.getOwnPropertySymbols(e).find((s) => String(s) === "Symbol(impl)")];
  let trustNext = false;
  window.addEventListener("click", (e) => { if (trustNext) implOf(e).isTrusted = true; }, true);
  window.addEventListener("keydown", (e) => { if (trustNext) implOf(e).isTrusted = true; }, true);
  const told = [];
  const app = { postMessage: (message, target) => told.push({ message, target }) };
  const shown = top ? window : app;
  new Function("window", "document", "parent", SOURCE)(window, window.document, shown);
  // the page's own link script, which is added at the end of <body>, after the pin script
  if (link) new Function("window", "document", "parent", LINK_SCRIPT.replace(/^<script>/, "").replace(/<\/script>$/, ""))(window, window.document, shown);
  const send = (data, source = app) => {
    const e = new window.Event("message");
    e.data = data;
    e.source = source;
    window.dispatchEvent(e);
  };
  const click = (el, { x = 10, y = 10, trusted = true } = {}) => {
    const e = new window.MouseEvent("click", { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y });
    trustNext = trusted;
    el.dispatchEvent(e);
    trustNext = false;
    return e;
  };
  const key = (el, k, type = "keydown", { trusted = false, isComposing = false } = {}) => {
    const e = new window.KeyboardEvent(type, { key: k, bubbles: true, cancelable: true, composed: true, isComposing });
    trustNext = trusted;
    el.dispatchEvent(e);
    trustNext = false;
    return e;
  };
  const box = (el, left, top, width, height) => { el.getBoundingClientRect = () => ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top }); };
  const buttons = () => [...(shadow?.querySelectorAll("button") ?? [])];
  const outlines = () => [...(shadow?.querySelectorAll("div.box") ?? [])];
  const mode = (on, marks = [], reveal) => send({ mantaPins: { mode: on, marks, ...(reveal ? { reveal } : {}) } });
  const placed = () => told.filter((t) => t.message.placed).map((t) => t.message.placed.results).at(-1);
  const pins = () => told.filter((t) => t.message.pin).map((t) => t.message.pin);
  return { window, document: window.document, told, send, click, key, box, buttons, outlines, mode, placed, pins, app };
}

const PAGE = `<!doctype html><html><head><title>t</title></head><body>
<main><h1 data-feedback="headline" data-feedback-ask="Does this say what we do?">Get paid faster with Envie</h1>
<p>Create your account in two minutes and send your first invoice today.</p>
<section id="steps"><ol><li>Add your business details</li><li>Connect your bank</li></ol></section>
<a id="help" href="https://example.com/help">Help centre</a> <button id="go">Go</button></main></body></html>`;

const mark = (over = {}) => ({ key: "note:1", n: 1, state: "draft", fresh: true, label: "Note 1", anchor: { id: "", path: "", ox: 0.5, oy: 0.5, quote: null }, ...over });

test("in the top document (no frame around it) the script does nothing: no listener, no answer", () => {
  const f = boot(PAGE, { top: true });
  f.send({ mantaPins: { mode: true, marks: [] } }, f.window);
  assert.deepEqual(f.told, []);
});

test("it answers only the app: a message from another window, or one that is not { mantaPins }, gets no answer", () => {
  const f = boot(PAGE);
  f.send({ mantaPins: { mode: true, marks: [] } }, { postMessage() {} });
  f.send({ other: 1 });
  f.send("mantaPins");
  f.send(null);
  assert.deepEqual(f.told, []);
  f.mode(true);
  assert.deepEqual(f.placed(), [], "the app's own message is answered");
});

test("Comment mode off: the page is the page's (its handlers run, its link is not stopped) and nothing is reported or drawn", () => {
  const f = boot(PAGE);
  let ran = 0;
  f.document.getElementById("go").addEventListener("click", () => ran++);
  f.mode(false, [mark({ anchor: { id: "headline", path: "", ox: 0, oy: 0, quote: null } })]);
  const e = f.click(f.document.getElementById("go"));
  assert.equal(ran, 1);
  assert.equal(e.defaultPrevented, false);
  assert.deepEqual(f.pins(), []);
  assert.deepEqual(f.buttons(), []);
});

test("Comment mode on: a real click never reaches the page's own handlers, on the element or on the document, and a link click does nothing", () => {
  const f = boot(PAGE, { link: true });
  const seen = [];
  const go = f.document.getElementById("go");
  go.addEventListener("click", () => seen.push("element"));
  f.document.addEventListener("click", () => seen.push("document"), true);
  f.document.addEventListener("mousedown", () => seen.push("mousedown"), true);
  go.addEventListener("pointerdown", () => seen.push("pointerdown"));
  f.mode(true);
  const e = f.click(go);
  go.dispatchEvent(new f.window.MouseEvent("mousedown", { bubbles: true, cancelable: true }));
  go.dispatchEvent(new f.window.Event("pointerdown", { bubbles: true, cancelable: true }));
  assert.deepEqual(seen, []);
  assert.equal(e.defaultPrevented, true);
  // a link: the box's link script never hears of the click, so nothing is asked of the app to open
  const link = f.click(f.document.getElementById("help"));
  assert.equal(link.defaultPrevented, true);
  assert.equal(f.told.some((t) => "open" in t.message), false);
  // and back out of the mode, the page is the page's again, and a link click is offered to the app as before
  f.mode(false);
  f.click(go);
  assert.deepEqual(seen, ["document", "element"]);
  f.click(f.document.getElementById("help"));
  assert.deepEqual(f.told.at(-1).message, { open: "https://example.com/help" });
});

test("Comment mode on: Enter and Space on the page don't activate anything; other keys and the markers' own keys are left alone", () => {
  const f = boot(PAGE);
  let ran = 0;
  const go = f.document.getElementById("go");
  go.addEventListener("keydown", () => ran++);
  f.mode(true);
  assert.equal(f.key(go, "Enter").defaultPrevented, true);
  assert.equal(f.key(go, " ", "keyup").defaultPrevented, true);
  assert.equal(f.key(go, "Tab").defaultPrevented, false);
  assert.equal(f.key(go, "Escape").defaultPrevented, false, "a script's Esc is the page's");
  assert.equal(ran, 2, "only Tab and Escape got through");
  f.mode(false);
  assert.equal(f.key(go, "Enter").defaultPrevented, false);
});

test("Comment mode on: the pointer is a crosshair everywhere on the page, over the page's own cursors; off: the page's cursors are back", () => {
  const f = boot(PAGE.replace("</head>", "<style>#go{cursor:pointer}</style></head>"));
  const cursor = (sel) => f.window.getComputedStyle(f.document.querySelector(sel)).cursor;
  f.mode(true);
  f.mode(true, [mark()]);
  assert.deepEqual(["html", "p", "#go"].map(cursor), ["crosshair", "crosshair", "crosshair"]);
  f.mode(false);
  assert.equal(cursor("#go"), "pointer");
  assert.notEqual(cursor("p"), "crosshair");
  assert.equal(f.document.querySelectorAll("style").length, 1);
});

test("a real click in Comment mode is ONE pin of a fixed shape: where, the element's box, and its tag, path, text, quote and the offset inside it", () => {
  const f = boot(PAGE);
  const p = f.document.querySelector("main > p");
  f.box(p, 100, 200, 400, 40);
  f.mode(true);
  f.click(p, { x: 300, y: 210 });
  assert.equal(f.pins().length, 1);
  const [pin] = f.pins();
  assert.deepEqual(Object.keys(f.told.at(-1).message), ["pin"]);
  assert.equal(f.told.at(-1).target, "*");
  assert.deepEqual(pin.rect, { x: 100, y: 200, w: 400, h: 40 });
  assert.equal(pin.x, 300);
  assert.equal(pin.y, 210);
  assert.equal(pin.anchor.tag, "p");
  assert.equal(pin.anchor.id, undefined, "not a marked spot");
  assert.equal(pin.anchor.text, "Create your account in two minutes and send your first invoice today.");
  assert.equal(pin.anchor.ox, 0.5);
  assert.equal(pin.anchor.oy, 0.25);
  assert.equal(f.document.querySelector(pin.anchor.path), p, "the path finds the element again");
  assert.match(pin.anchor.path, /^html > body:nth-of-type\(1\) > main:nth-of-type\(1\) > p:nth-of-type\(1\)$/);
  const words = "Create your account in two minutes and send your first invoice today.";
  assert.deepEqual(pin.anchor.quote, { exact: words.slice(0, 32), prefix: "Get paid faster with Envie", suffix: words.slice(32, 64) });
});

test("a click inside a marked spot is a pin on the SPOT (its id), not on the element under the pointer", () => {
  const f = boot(`<html><body><section data-feedback="hero"  data-feedback-ask="ok?"><p>Inner <b id="x">words</b> here</p></section></body></html>`);
  f.box(f.document.querySelector("section"), 0, 0, 200, 100);
  f.mode(true);
  f.click(f.document.getElementById("x"), { x: 100, y: 50 });
  const [pin] = f.pins();
  assert.equal(pin.anchor.id, "hero");
  assert.equal(pin.anchor.tag, "section");
  assert.equal(pin.anchor.ox, 0.5);
  assert.equal(pin.anchor.oy, 0.5);
});

test("a click the page made itself (script, untrusted) is stopped but makes no pin", () => {
  const f = boot(PAGE);
  f.mode(true);
  const e = f.click(f.document.getElementById("go"), { trusted: false });
  assert.equal(e.defaultPrevented, true);
  assert.deepEqual(f.pins(), []);
});

test("every field of a pin is bounded and has no line break: text at most 120, each part of the quote at most 32, offsets between 0 and 1", () => {
  const long = "word ".repeat(200);
  const f = boot(`<html><body><div id="d">${long}\n\n<span>x</span></div></body></html>`);
  const d = f.document.getElementById("d");
  f.box(d, 0, 0, 100, 100);
  f.mode(true);
  f.click(d, { x: 500, y: -50 });
  const { anchor } = f.pins()[0];
  assert.ok(anchor.text.length <= 120);
  for (const part of Object.values(anchor.quote)) assert.ok(part.length <= 32);
  assert.ok(anchor.ox >= 0 && anchor.ox <= 1 && anchor.oy >= 0 && anchor.oy <= 1);
  assert.equal(anchor.ox, 1);
  assert.equal(anchor.oy, 0);
  assert.doesNotMatch(JSON.stringify(anchor), /\\n/);
});

test("markers are drawn only in Comment mode: a button per mark, in order, named by the app's label; a dashed outline round each marked spot; resolved is a check", () => {
  const f = boot(PAGE);
  const h1 = f.document.querySelector("h1");
  f.box(h1, 50, 40, 300, 30);
  const marks = [
    mark({ key: "ask:headline", n: 1, state: "ask", label: "Asked for feedback: headline", anchor: { id: "headline", path: "", ox: 0, oy: 0, quote: null } }),
    mark({ key: "note:2", n: 2, state: "draft", label: "Note 2", anchor: { id: "headline", path: "", ox: 0.2, oy: 0.2, quote: null } }),
    mark({ key: "note:3", n: 3, state: "resolved", label: "Note 3, done", anchor: { id: "headline", path: "", ox: 0, oy: 0, quote: null } }),
  ];
  f.mode(false, marks);
  assert.deepEqual(f.buttons(), [], "off: nothing drawn");
  f.mode(true, marks);
  assert.deepEqual(f.buttons().map((b) => [b.textContent, b.getAttribute("aria-label"), b.getAttribute("data-key"), b.type]), [
    ["1", "Asked for feedback: headline", "ask:headline", "button"],
    ["2", "Note 2", "note:2", "button"],
    ["\u2713", "Note 3, done", "note:3", "button"],
  ]);
  assert.equal(f.outlines().length, 3);
  assert.match(f.buttons()[0].style.left, /^20px$/, "a marked spot's marker sits outside its top left corner");
  f.mode(false, marks);
  assert.deepEqual(f.buttons(), [], "off again: gone");
});

test("a marker pressed reports { spot: { key, x, y } }, and a click on it is not stopped as a click on the page", () => {
  const f = boot(PAGE);
  f.box(f.document.querySelector("h1"), 50, 40, 300, 30);
  f.mode(true, [mark({ key: "note:7", n: 7, anchor: { id: "headline", path: "", ox: 0, oy: 0, quote: null } })]);
  const [b] = f.buttons();
  f.box(b, 20, 34, 24, 24);
  const e = f.click(b);
  assert.equal(e.defaultPrevented, false);
  assert.deepEqual(f.told.at(-1).message, { spot: { key: "note:7", x: 32, y: 46 } });
  assert.deepEqual(f.pins(), []);
});

test("a hollow marker (a marked spot nobody has written on) pressed is the pin a click on its element would be, so the note opens for it; a marker with a note is a spot", () => {
  const f = boot(PAGE);
  const h1 = f.document.querySelector("h1");
  f.box(h1, 50, 40, 300, 30);
  f.mode(true, [mark({ key: "ask:headline", n: 1, state: "ask", anchor: { id: "headline", path: "", ox: 0, oy: 0, quote: null } })]);
  f.click(f.buttons()[0]);
  assert.equal(f.pins().length, 1);
  assert.equal(f.pins()[0].anchor.id, "headline");
  assert.deepEqual([f.pins()[0].x, f.pins()[0].y], [200, 55]);
  assert.equal(f.told.some((t) => t.message.spot), false);
});

test("where a mark is found: its marked id first; on its own version its path; else its text quote; else none, and it says how in `placed`", () => {
  const f = boot(PAGE);
  const q = { exact: "Connect your bank", prefix: "Add your business details", suffix: "Help centre" };
  f.mode(true, [
    mark({ key: "a", anchor: { id: "headline", path: "html > body > nope", ox: 0, oy: 0, quote: null } }),
    mark({ key: "b", fresh: true, anchor: { id: "", path: "main > p", ox: 0, oy: 0, quote: null } }),
    mark({ key: "c", fresh: false, anchor: { id: "", path: "main > p", ox: 0, oy: 0, quote: null } }),
    mark({ key: "d", fresh: false, anchor: { id: "", path: "", ox: 0, oy: 0, quote: q } }),
    mark({ key: "e", fresh: false, anchor: { id: "gone", path: "", ox: 0, oy: 0, quote: { exact: "Connect your bank", prefix: "x".repeat(25), suffix: "y".repeat(25) } } }),
  ]);
  assert.deepEqual(f.placed().map((r) => [r.key, r.how]), [["a", "id"], ["b", "path"], ["c", "none"], ["d", "quote"], ["e", "none"]]);
  assert.equal(typeof f.placed()[0].x, "number");
  assert.equal(f.placed()[2].x, undefined);
});

test("a quote is placed only with the exact text AND context at least 0.8 alike; a weaker match is not placed rather than put on other text", () => {
  const f = boot(`<html><body><p>Intro text for the page.</p><p>Welcome to the new Envie onboarding</p><p>After words follow in this part.</p></body></html>`);
  const text = "Intro text for the page.Welcome to the new Envie onboardingAfter words follow in this part.";
  const exact = "new Envie onboarding";
  const at = text.indexOf(exact);
  const prefix = text.slice(at - 32, at);
  const suffix = text.slice(at + exact.length, at + exact.length + 32);
  const how = (quote) => { f.mode(true, [mark({ key: "q", fresh: false, anchor: { id: "", path: "", ox: 0, oy: 0, quote } })]); return f.placed()[0].how; };
  assert.equal(how({ exact, prefix, suffix }), "quote", "the real context");
  assert.equal(how({ exact, prefix: prefix.replace("Welcome", "Welcomo"), suffix: suffix.replace("words", "wards") }), "quote", "one typo on each side (about 0.97): still placed");
  assert.equal(how({ exact, prefix: "x".repeat(32), suffix }), "none", "one side wholly different (0.5): refused");
  assert.equal(how({ exact, prefix: "something else entirely, nothing a", suffix: "and the end is not at all the same" }), "none");
  assert.equal(how({ exact: "text that is not there", prefix: "", suffix: "" }), "none", "the exact text must be there");
  assert.equal(how({ exact: "", prefix: "", suffix: "" }), "none", "no text, no quote");
});

test("the same words twice on the page: the quote picks the place whose context matches", () => {
  const f = boot(`<html><body><p>Top. Click here</p><p>Middle bit.</p><p>Bottom. Click here</p></body></html>`);
  const second = f.document.querySelectorAll("p")[2];
  f.box(second, 0, 300, 100, 20);
  f.mode(true, [mark({ key: "q", fresh: false, anchor: { id: "", path: "", ox: 0, oy: 0, quote: { exact: "Click here", prefix: "Middle bit.Bottom. ", suffix: "" } } })]);
  assert.equal(f.placed()[0].how, "quote");
  assert.equal(f.buttons()[0].style.top, "276px", "on the second one (300 - 24)");
});

test("reveal scrolls the mark's element into view once, and says where it is: a note as { spot }, a marked spot waiting as the pin it would be", () => {
  const f = boot(PAGE);
  const h1 = f.document.querySelector("h1");
  f.box(h1, 50, 40, 300, 30);
  const scrolled = [];
  h1.scrollIntoView = (o) => scrolled.push(o);
  const marks = [
    mark({ key: "note:2", n: 2, anchor: { id: "headline", path: "", ox: 0, oy: 0, quote: null } }),
    mark({ key: "ask:headline", n: 1, state: "ask", anchor: { id: "headline", path: "", ox: 0, oy: 0, quote: null } }),
  ];
  f.mode(true, marks, { key: "note:2", seq: 1 });
  assert.deepEqual(scrolled, [{ block: "center" }]);
  assert.deepEqual(f.told.at(-1).message, { spot: { key: "note:2", x: 32, y: 46 } });
  f.mode(true, marks, { key: "note:2", seq: 1 });
  assert.equal(scrolled.length, 1, "the same request is not run twice");
  f.mode(true, marks, { key: "ask:headline", seq: 2 });
  assert.equal(f.pins().length, 1);
  assert.equal(f.pins()[0].anchor.id, "headline");
  f.mode(true, marks, { key: "note:99", seq: 3 });
  assert.equal(f.pins().length, 1, "a key nobody has: nothing");
});

test("notes open but not adding (`show`): the marks are drawn and the page stays the page's (handlers, links, keys, cursor); a marker still opens its note", () => {
  const f = boot(PAGE, { link: true });
  let ran = 0;
  const go = f.document.getElementById("go");
  go.addEventListener("click", () => ran++);
  f.box(f.document.querySelector("h1"), 50, 40, 300, 30);
  const marks = [mark({ key: "note:7", n: 7, anchor: { id: "headline", path: "", ox: 0, oy: 0, quote: null } })];
  f.send({ mantaPins: { mode: false, show: true, marks } });
  assert.equal(f.buttons().length, 1);
  const e = f.click(go);
  assert.equal(ran, 1);
  assert.equal(e.defaultPrevented, false);
  assert.equal(f.key(go, "Enter").defaultPrevented, false);
  f.click(f.document.getElementById("help"));
  assert.deepEqual(f.told.at(-1).message, { open: "https://example.com/help" });
  assert.notEqual(f.window.getComputedStyle(go).cursor, "crosshair");
  assert.deepEqual(f.pins(), []);
  f.click(f.buttons()[0]);
  assert.ok(f.told.at(-1).message.spot);
  f.send({ mantaPins: { mode: false, show: false, marks } });
  assert.deepEqual(f.buttons(), [], "notes closed: gone");
});

/** A key pressed by the person (jsdom's own events are untrusted): the same stand-in as `click`. */
const escapes = (f) => f.told.filter((t) => "esc" in t.message).map((t) => t.message);

test("Esc inside the page reaches the app while notes are open (adding or showing), and the page does not get it; a marker's Esc too", () => {
  for (const state of [{ mode: true, show: true }, { mode: false, show: true }]) {
    const f = boot(PAGE);
    let got = 0;
    const go = f.document.getElementById("go");
    go.addEventListener("keydown", () => got++);
    f.document.addEventListener("keydown", () => got++, true);
    f.box(f.document.querySelector("h1"), 50, 40, 300, 30);
    f.send({ mantaPins: { ...state, marks: [mark({ anchor: { id: "headline", path: "", ox: 0, oy: 0, quote: null } })] } });
    const e = f.key(go, "Escape", "keydown", { trusted: true });
    assert.equal(e.defaultPrevented, true);
    assert.equal(got, 0);
    assert.deepEqual(escapes(f), [{ esc: true }]);
    f.key(f.buttons()[0], "Escape", "keydown", { trusted: true });
    assert.equal(escapes(f).length, 2);
  }
});

test("Esc is the page's when no notes are open, when a script made it, and when it only ends a text composition", () => {
  const f = boot(PAGE);
  let got = 0;
  const go = f.document.getElementById("go");
  go.addEventListener("keydown", () => got++);
  assert.equal(f.key(go, "Escape", "keydown", { trusted: true }).defaultPrevented, false, "before the app said anything");
  f.send({ mantaPins: { mode: false, show: false, marks: [] } });
  assert.equal(f.key(go, "Escape", "keydown", { trusted: true }).defaultPrevented, false);
  f.send({ mantaPins: { mode: true, show: true, marks: [] } });
  assert.equal(f.key(go, "Escape").defaultPrevented, false, "untrusted");
  assert.equal(f.key(go, "Escape", "keydown", { trusted: true, isComposing: true }).defaultPrevented, false);
  assert.equal(got, 4);
  assert.deepEqual(escapes(f), []);
});

test("a malformed mark is skipped, never thrown on", () => {
  const f = boot(PAGE);
  f.mode(true, [null, 5, { key: 1 }, { key: "k", label: "l" }, { key: "k", label: "l", anchor: 3 }, mark({ key: "ok", anchor: { id: "headline", path: 5, ox: "x", oy: null, quote: { exact: 1 } } })]);
  assert.deepEqual(f.placed().map((r) => r.key), ["ok"]);
});

test("the served page: the pin script is first in <head> (else first after <html>, the doctype, or at the top), never inside a comment or a script; the link and height scripts stay before </body>", () => {
  const S = "<!--S-->";
  assert.equal(withEarlyScript("<html><head><title>a</title></head><body></body></html>", S), "<html><head><!--S--><title>a</title></head><body></body></html>");
  assert.equal(withEarlyScript('<!DOCTYPE html><HTML lang="en"><HEAD data-x="1"><meta></HEAD>', S), '<!DOCTYPE html><HTML lang="en"><HEAD data-x="1"><!--S--><meta></HEAD>');
  assert.equal(withEarlyScript("<html><body>x</body></html>", S), "<html><!--S--><body>x</body></html>");
  assert.equal(withEarlyScript("<!doctype html><p>x</p>", S), "<!doctype html><!--S--><p>x</p>");
  assert.equal(withEarlyScript("<p>x</p>", S), "<!--S--><p>x</p>");
  assert.equal(withEarlyScript("<!-- <head> --><script>var s = '<head>'</script><html><head></head>", S), "<!-- <head> --><script>var s = '<head>'</script><html><head><!--S--></head>");
  assert.equal(withEarlyScript("<header>x</header>", S), "<!--S--><header>x</header>", "<header> is not <head>");
  const out = withPageScripts("<html><head></head><body><p>x</p></body></html>");
  assert.equal(out, `<html><head>${PAGE_TOOLS_SCRIPT}</head><body><p>x</p>${FRAME_SCRIPTS}${PAGE_END_SCRIPT}</body></html>`);
  assert.equal(FRAME_SCRIPTS.includes("data-manta-pins"), false, "a widget's scripts carry no pin script");
});

test("the shipped script is one <script> element that can't end itself early", () => {
  assert.match(PIN_SCRIPT, /^<script>\(function pinFrame/);
  assert.equal(PIN_SCRIPT.match(/<\/script>/g).length, 1);
  assert.equal(PIN_SCRIPT.includes("<!--"), false);
});

test("two notes on one spot from different screens: the screen that shows is drawn last, on top, and `placed` keeps the app's order", () => {
  const f = boot(`<select data-manta-control="state"><option value="ready">Ready</option><option value="error">Error</option></select><p data-feedback="more">More</p>`);
  const note = (key, state) => ({ key, n: 1, state: "draft", label: key, screen: { state }, anchor: { id: "more" } });
  f.send({ mantaPins: { mode: false, show: true, marks: [note("here", "ready"), note("elsewhere", "error")], views: [{ name: "state", values: [["ready", ""], ["error", ""]] }] } });
  assert.deepEqual(f.buttons().map((b) => b.dataset.key), ["elsewhere", "here"]);
  assert.deepEqual(f.placed().map((r) => r.key), ["here", "elsewhere"]);
});

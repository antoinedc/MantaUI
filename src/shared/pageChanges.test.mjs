// docs/superpowers/specs/2026-12-28-visual-mockups-technical.md P1.3 (the change and its caps) and P1.6 (`outcomeOf`). Limits and expected verdicts are the plan's.
import { test } from "node:test";
import assert from "node:assert/strict";
import { checkChange, checkDraw, checkEdits, checkFound, checkTarget, outcomeOf } from "./pageChanges.mjs";
import { sampleChange, sampleDraw, sampleTarget } from "./pageChanges.sample.mjs";

const s = (n) => "a".repeat(n);
const sig = { tag: "li", text: "row" };
const place = (over = {}) => ({ from: { in: { path: "body" }, before: null }, to: { in: { path: "body" }, before: { path: "body>p" } }, order: [sig], at: 0, words: "first in List", seq: 1, stuck: false, ...over });
const withTarget = (over) => sampleChange({ target: sampleTarget(over) });
const anchor = (over) => withTarget({ anchor: { ...sampleTarget().anchor, ...over } });
const points = (n) => Array.from({ length: n }, (_, i) => [i, i, 0.5]);
const size = (to) => sampleChange({ edits: { size: { from: { w: 290, h: 40 }, to } } });

/** [what, at the limit, one above, the sentence] */
const CAPS = [
  ["words", sampleChange({ text: s(4000) }), sampleChange({ text: s(4001) }), "the note is longer than 4,000 characters"],
  ["text from", sampleChange({ edits: { text: { from: s(1000), to: "x" } } }), sampleChange({ edits: { text: { from: s(1001), to: "x" } } }), "the old text is longer than 1,000 characters"],
  ["text to", sampleChange({ edits: { text: { from: "x", to: s(1000) } } }), sampleChange({ edits: { text: { from: "x", to: s(1001) } } }), "the new text is longer than 1,000 characters"],
  ["smallest size", size({ w: 8 }), size({ w: 7 }), "a size must be a whole number from 8 to 4,000 pixels"],
  ["largest size", size({ h: 4000 }), size({ h: 4001 }), "a size must be a whole number from 8 to 4,000 pixels"],
  ["pen points", sampleChange({ draw: sampleDraw(points(400)) }), sampleChange({ draw: sampleDraw(points(401)) }), "the drawing has more than 400 points"],
  ["name", withTarget({ name: s(80) }), withTarget({ name: s(81) }), "the element’s name is longer than 80 characters"],
  ["board", withTarget({ board: s(60) }), withTarget({ board: s(61) }), "the board’s name is longer than 60 characters"],
  ["shape", withTarget({ shape: s(160) }), withTarget({ shape: s(161) }), "the element’s shape is longer than 160 characters"],
  ["drawing about", sampleChange({ draw: { ...sampleDraw(), about: s(160) } }), sampleChange({ draw: { ...sampleDraw(), about: s(161) } }), "the drawing’s description is longer than 160 characters"],
  ["move words", sampleChange({ edits: { place: place({ words: s(160) }) } }), sampleChange({ edits: { place: place({ words: s(161) }) } }), "the move’s words is longer than 160 characters"],
  ["order", sampleChange({ edits: { place: place({ order: Array(24).fill(sig) }) } }), sampleChange({ edits: { place: place({ order: Array(25).fill(sig) }) } }), "the order has more than 24 parts"],
  ["sig text", sampleChange({ edits: { place: place({ order: [{ tag: "li", text: s(40) }] }) } }), sampleChange({ edits: { place: place({ order: [{ tag: "li", text: s(41) }] }) } }), "a part’s text is longer than 40 characters"],
  ["anchor path", anchor({ path: s(400) }), anchor({ path: s(401) }), "the element’s path is longer than 400 characters"],
  ["place path", sampleChange({ edits: { place: place({ to: { in: { path: s(400) }, before: null } }) } }), sampleChange({ edits: { place: place({ to: { in: { path: s(401) }, before: null } }) } }), "a place’s path is longer than 400 characters"],
  ["anchor text", anchor({ text: s(120) }), anchor({ text: s(121) }), "the element’s text is longer than 120 characters"],
  ["quote", anchor({ quote: { exact: s(32), prefix: "", suffix: "" } }), anchor({ quote: { exact: s(33), prefix: "", suffix: "" } }), "the element’s quote is longer than 32 characters"],
  ["anchor id", anchor({ id: s(80) }), anchor({ id: s(81) }), "the element’s id is longer than 80 characters"],
];

test("every cap is accepted at the limit and refused one above, with a plain reason", () => {
  for (const [what, at, above, reason] of CAPS) {
    assert.equal(checkChange(at).reason, undefined, `${what} at the limit`);
    assert.deepEqual(checkChange(above), { ok: false, reason }, `${what} one above`);
  }
});

test("one change is at most 16 KB of JSON: exactly that is kept, one byte more is not", () => {
  const owned = (c) => Buffer.byteLength(JSON.stringify(checkChange(c).value));
  const voices = (n, last) => [...Array(n).fill({ id: s(100), durationMs: 1 }), { id: s(last), durationMs: 1 }];
  const base = sampleChange({ voices: voices(100, 1) });
  const room = 16 * 1024 - owned(base);
  assert.ok(room > 0 && room + 1 < 4000, "the test needs the padding to fit in the words");
  const at = { ...base, text: base.text + s(room) };
  assert.equal(owned(at), 16 * 1024);
  assert.deepEqual(checkChange({ ...at, text: `${at.text}a` }), { ok: false, reason: "it is larger than 16 KB" });
});

test("a 400-point pen stroke fits in one change", () => {
  const pts = Array.from({ length: 400 }, (_, i) => [200 + i * 2, 300 + (i % 7), 0.5]);
  const out = checkChange(sampleChange({ draw: sampleDraw(pts) }));
  assert.equal(out.ok, true);
  assert.ok(Buffer.byteLength(JSON.stringify(out.value)) < 16 * 1024);
});

test("what the box owns is dropped, anything unknown is refused, and a drawing never comes with edits", () => {
  const out = checkChange({ ...sampleChange(), state: "sent", sent: { on: "x", version: 9, at: 1 }, outcome: { result: "built" }, rev: 99 });
  assert.deepEqual(Object.keys(out.value).sort(), ["draw", "edits", "id", "n", "on", "target", "text", "version", "voices"]);
  assert.equal(checkChange({ ...sampleChange(), lineage: "abc" }).ok, false);
  assert.equal(checkChange(sampleChange({ edits: { gone: true }, draw: sampleDraw() })).ok, false);
  assert.equal(checkChange(sampleChange({ text: "", edits: null })).ok, false, "nothing at all");
  assert.equal(checkChange(sampleChange({ text: "", edits: { gone: true } })).ok, true, "no words when there is an edit");
  assert.equal(checkChange(sampleChange({ target: null, text: "make it calmer" })).value.target, null, "the whole page");
});

test("a reason never quotes what was sent", () => {
  const secret = "PRIVATE WORDS";
  for (const bad of [sampleChange({ text: secret.repeat(400) }), withTarget({ name: secret.repeat(10) }), anchor({ path: `${secret}\n` }), { ...sampleChange(), [secret]: 1 }]) {
    assert.doesNotMatch(checkChange(bad).reason, /PRIVATE/);
  }
});

test("the parts can be checked alone, and a frame's extra key is refused", () => {
  assert.equal(checkTarget(sampleTarget()).ok, true);
  // how many alike parts its container held: optional, a whole number
  assert.equal(checkTarget(sampleTarget({ alike: 4 })).value.alike, 4);
  assert.equal("alike" in checkTarget(sampleTarget()).value, false);
  for (const alike of [0, 1.5, "4", null, 1_000_001]) assert.equal(checkTarget(sampleTarget({ alike })).ok, false, String(alike));
  assert.equal(checkTarget({ ...sampleTarget(), extra: 1 }).ok, false);
  assert.equal(checkEdits({ gone: true }).ok, true);
  assert.equal(checkEdits({}).ok, false);
  assert.equal(checkDraw(sampleDraw()).ok, true);
  assert.equal(checkDraw({ ...sampleDraw(), kind: "circle" }).ok, false);
  assert.equal(checkTarget(sampleTarget({ screen: Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`c${i}`, "v"])) })).ok, false);
  assert.equal(checkFound({ id: "chg_0000000000000001", how: "none", fewer: true }).ok, true);
  assert.equal(checkFound({ id: "chg_0000000000000001", how: "guess" }).ok, false);
});

// P1.6's table
const sizeEdit = { size: { from: { w: 290, h: 40 }, to: { w: 274 } } };
const found = (over = {}) => ({ id: "chg_0000000000000001", how: "id", ...over });
const ROWS = [
  ["no edits", { edits: null }, found(), "unchecked", {}],
  ["a drawing", { edits: null, draw: sampleDraw() }, found(), "unchecked", {}],
  ["a drawing, whatever else it carries", { edits: { gone: true }, draw: sampleDraw() }, found(), "unchecked", {}],
  ["size within 4 px", { edits: sizeEdit }, found({ size: { w: 278, h: 99 } }), "built", { size: true }],
  ["size 5 px off", { edits: sizeEdit }, found({ size: { w: 279, h: 40 } }), "open", { size: false }],
  ["size not measured", { edits: sizeEdit }, found(), "gone", { size: null }],
  ["place met", { edits: { place: place() } }, found({ place: { ok: true, words: "first" } }), "built", { place: true }],
  ["place not met", { edits: { place: place() } }, found({ place: { ok: false, words: "last" } }), "open", { place: false }],
  ["place: container not found", { edits: { place: place() } }, found({ place: { ok: null, words: "" } }), "gone", { place: null }],
  ["same words, spaces collapsed", { edits: { text: { from: "Start a sandbox", to: "Start sandbox" } } }, found({ text: " Start \n  sandbox " }), "built", { text: true }],
  ["other words", { edits: { text: { from: "Start a sandbox", to: "Start sandbox" } } }, found({ text: "Start a sandbox" }), "open", { text: false }],
  ["delete: gone, container has fewer", { edits: { gone: true } }, found({ how: "none", fewer: true }), "built", { gone: true }],
  ["delete: not found, container unchanged", { edits: { gone: true } }, found({ how: "none", fewer: false }), "gone", { gone: null }],
  ["delete: not found, container unknown", { edits: { gone: true } }, found({ how: "none" }), "gone", { gone: null }],
  ["delete: still there", { edits: { gone: true } }, found(), "open", { gone: false }],
  ["delete, but the screen could not be set", { edits: { gone: true } }, found({ how: "none", fewer: true, screenFailed: ["state"] }), "gone", { gone: true }],
  ["screen failed", { edits: sizeEdit }, found({ size: { w: 274, h: 40 }, screenFailed: ["state"] }), "gone", { size: true }],
  ["element not found", { edits: sizeEdit }, found({ how: "none" }), "gone", { size: null }],
  ["one met, one not", { edits: { ...sizeEdit, text: { from: "a", to: "b" } } }, found({ size: { w: 274, h: 40 }, text: "a" }), "open", { size: true, text: false }],
  ["one met, one undecided", { edits: { ...sizeEdit, text: { from: "a", to: "b" } } }, found({ size: { w: 274, h: 40 } }), "gone", { size: true, text: null }],
  ["no answer for it", { edits: sizeEdit }, null, "gone", { size: null }],
];

test("outcomeOf follows every row of the plan's table", () => {
  for (const [what, change, measured, result, met] of ROWS) assert.deepEqual(outcomeOf({ draw: null, ...change }, measured), { found: measured, result, met }, what);
});

test("size: a change of 1 to 4 px nobody built stays open; a built one is met", () => {
  const ask = (to, got) => outcomeOf({ draw: null, edits: { size: { from: { w: 100, h: 36 }, to: { h: to } } } }, { how: "id", size: { w: 100, h: got } }).result;
  for (const to of [37, 39, 40, 35, 32]) {
    assert.equal(ask(to, 36), "open", `asked ${to}, unchanged`);
    assert.equal(ask(to, to), "built", `asked ${to}, built`);
  }
  assert.equal(ask(60, 63), "built");
  // only the changed axis is judged against the old size
  const both = { draw: null, edits: { size: { from: { w: 100, h: 36 }, to: { w: 103, h: 39 } } } };
  assert.equal(outcomeOf(both, { how: "id", size: { w: 103, h: 36 } }).result, "open");
});

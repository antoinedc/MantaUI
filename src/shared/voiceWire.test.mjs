// The messages of the voice call (`GET /voice`), spec docs/superpowers/specs/2026-12-27-voice-mode-v1.md §5.2.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DID_CODES, END_CODES, FRAME_BYTES, FRAME_MS, MAX_PAYLOAD_BYTES, SAMPLE_RATE, parseToBox, parseToWindow } from "./voiceWire.mjs";

const HOME = { view: "home", project: null, page: null };
const PAGE = {
  view: "page", project: "harbor",
  page: { id: "a1", title: "Login page", current: 2, notes: [{ n: 1, text: "Bigger title", sent: false }, { n: 2, text: "Blue button", sent: true }] },
};

const TO_BOX = [
  { t: "hello", v: 1, screen: HOME },
  { t: "screen", screen: PAGE },
  { t: "text", id: "x1", text: "Open Harbor" },
  { t: "mute", on: true },
  { t: "flushed", n: 3, playing: false },
  { t: "played" },
  { t: "did", id: "d1", ok: true },
  { t: "did", id: "d1", ok: true, data: { n: 1, text: "Bigger title" } },
  { t: "did", id: "d1", ok: false, code: "nothing_there", message: "There is no note 5." },
  { t: "dont_send", id: "p1" },
  { t: "end" },
];

const TO_WINDOW = [
  { t: "ready", callId: "c1" },
  { t: "state", state: "thinking" },
  { t: "heard", id: "h1", text: "open harbor", final: false },
  { t: "said", id: "s1", text: "On it." },
  { t: "flush", n: 1 },
  { t: "do", id: "d1", name: "open_project", args: { project: "harbor" } },
  { t: "pending", id: "p1", title: "Harbor", text: "Centered", ms: 4000 },
  { t: "pending_done", id: "p1", outcome: "not_sent" },
  { t: "pending_done", id: "p1", outcome: "failed", message: "That didn't work." },
  { t: "ended", code: "bye", message: "Bye." },
];

test("the constants are the spec's: 24 kHz, 40 ms frames of 1,920 bytes, 64 KB at most", () => {
  assert.equal(SAMPLE_RATE, 24_000);
  assert.equal(FRAME_MS, 40);
  assert.equal(FRAME_BYTES, 1920);
  assert.equal(MAX_PAYLOAD_BYTES, 65_536);
  assert.deepEqual([...DID_CODES], ["not_found", "nothing_there", "ambiguous", "failed"]);
  assert.deepEqual([...END_CODES], ["off", "no_key", "bad_hello", "user", "bye", "silence", "limit", "taken_over", "service_refused", "service_lost", "box_stopping"]);
});

test("every message to the box is read back, from a JSON text frame or an object", () => {
  for (const msg of TO_BOX) {
    assert.deepEqual(parseToBox(JSON.stringify(msg)), msg);
    assert.deepEqual(parseToBox(msg), msg);
  }
});

test("every message to the window is read back", () => {
  for (const msg of TO_WINDOW) assert.deepEqual(parseToWindow(JSON.stringify(msg)), msg);
});

test("an unknown t, a message of the other direction, and what is not a message are all null", () => {
  for (const bad of ["", "not json", "null", "7", '"end"', "[]", "{}", { t: "nope" }, { t: 4 }, undefined, null]) {
    assert.equal(parseToBox(bad), null, String(JSON.stringify(bad)));
    assert.equal(parseToWindow(bad), null, String(JSON.stringify(bad)));
  }
  assert.equal(parseToBox({ t: "ready", callId: "c1" }), null);
  assert.equal(parseToWindow({ t: "end" }), null);
});

test("extra fields are left out of what is read", () => {
  assert.deepEqual(parseToBox({ t: "end", more: 1 }), { t: "end" });
  assert.deepEqual(parseToBox({ t: "screen", screen: { ...HOME, extra: true } }), { t: "screen", screen: HOME });
});

test("typed text is 1 to 1000 characters", () => {
  assert.ok(parseToBox({ t: "text", id: "x", text: "a".repeat(1000) }));
  assert.equal(parseToBox({ t: "text", id: "x", text: "a".repeat(1001) }), null);
  assert.equal(parseToBox({ t: "text", id: "x", text: "" }), null);
  assert.equal(parseToBox({ t: "text", id: "", text: "hi" }), null);
});

test("a screen carries at most 30 notes of at most 200 characters", () => {
  const withNotes = (notes) => parseToBox({ t: "screen", screen: { ...PAGE, page: { ...PAGE.page, notes } } });
  const note = (n, text = "x") => ({ n, text, sent: false });
  assert.ok(withNotes(Array.from({ length: 30 }, (_, i) => note(i + 1))));
  assert.equal(withNotes(Array.from({ length: 31 }, (_, i) => note(i + 1))), null);
  assert.ok(withNotes([note(1, "a".repeat(200))]));
  assert.equal(withNotes([note(1, "a".repeat(201))]), null);
});

test("a held item says whether it is an answer or a message; one that says neither is read as before", () => {
  const pending = { t: "pending", id: "p1", title: "Harbor", text: "Archive the old invoices", ms: 4000 };
  for (const kind of ["answer", "message"]) assert.deepEqual(parseToWindow({ ...pending, kind }), { ...pending, kind });
  assert.equal("kind" in parseToWindow(pending), false);
  for (const kind of ["note", 3, null]) assert.equal(parseToWindow({ ...pending, kind }), null, String(kind));
});

test("a message with a missing or wrong field is null", () => {
  const toBox = [
    { t: "hello", v: 2, screen: HOME }, { t: "hello", v: 1 }, { t: "screen", screen: { ...HOME, view: "settings" } },
    { t: "screen", screen: { view: "home", page: null } }, { t: "screen", screen: { ...PAGE, page: { id: "a", title: "t", current: null } } },
    { t: "mute", on: "yes" }, { t: "flushed", n: -1, playing: true }, { t: "flushed", n: 1 },
    { t: "did", id: "d", ok: false, code: "nope", message: "m" }, { t: "did", id: "d", ok: false, code: "failed" },
    { t: "did", id: "d" }, { t: "did", id: "d", ok: true, data: 3 }, { t: "dont_send" },
  ];
  for (const msg of toBox) assert.equal(parseToBox(msg), null, JSON.stringify(msg));
  const toWindow = [
    { t: "ready" }, { t: "state", state: "idle" }, { t: "heard", id: "h", text: "x" }, { t: "said", id: "s" }, { t: "flush" },
    { t: "do", id: "d", name: "open_home" }, { t: "pending", id: "p", title: "a", text: "b", ms: 3000 },
    { t: "pending_done", id: "p", outcome: "maybe" }, { t: "ended", code: "boom", message: "m" }, { t: "ended", code: "bye" },
  ];
  for (const msg of toWindow) assert.equal(parseToWindow(msg), null, JSON.stringify(msg));
});

test("a screen may say which version is on screen and whether it has controls; without it, and from an older window, it still parses", () => {
  const withShown = (shown) => ({ t: "screen", screen: { ...PAGE, page: { ...PAGE.page, shown } } });
  assert.deepEqual(parseToBox(withShown({ id: "a2", controls: true })), withShown({ id: "a2", controls: true }));
  assert.deepEqual(parseToBox({ t: "screen", screen: PAGE }), { t: "screen", screen: PAGE });
  assert.deepEqual(parseToBox(withShown({ id: "x".repeat(200), controls: false, extra: 1 })).screen.page.shown, { id: "x".repeat(200), controls: false });
  for (const shown of [null, "a2", {}, { id: "a2" }, { id: "", controls: true }, { id: "x".repeat(201), controls: true }, { id: "a2", controls: "yes" }, { id: 2, controls: true }]) {
    assert.equal(parseToBox(withShown(shown)), null, JSON.stringify(shown));
  }
});

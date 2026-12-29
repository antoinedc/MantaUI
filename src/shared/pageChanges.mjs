// A person's changes to a delivered page: their shapes, caps and the verdict on the next version (docs/superpowers/specs/2026-12-28-visual-mockups-technical.md P1.3, P1.6).
// Pure and browser-safe: the app's frame validators and the box's store use the same checks. Every `check…` answers `{ ok: true, value }` (a copy holding only the
// known fields) or `{ ok: false, reason }`. A reason is a fixed sentence fragment: it never quotes what was sent, which may be what a person typed or page text.

export const CHANGE_CAPS = Object.freeze({
  unsentPerPage: 100,
  rowsPerPage: 500,
  changeBytes: 16 * 1024,
  penPoints: 400,
  words: 4000,
  editText: 1000,
  sizeMin: 8,
  sizeMax: 4000,
  name: 80,
  board: 60,
  about: 160,
  placeWords: 160,
  order: 24,
  sigText: 40,
  path: 400,
  shape: 160,
  // as today's pins (src/renderer/work/pagePins.ts)
  anchorText: 120,
  quote: 32,
  refId: 80,
  // one request
  set: 100,
  remove: 200,
  results: 100,
  // not fixed by the plan: a screen has one entry per declared choice (≤ 8, spec §3.3) with names of ≤ 40
  screenChoices: 8,
  screenName: 40,
  // as the page reader's LABEL_MAX and the app's PIN_VALUE_MAX
  screenValue: 80,
  voiceId: 100,
  number: 1_000_000,
});

/** The longest one message of feedback may be: the box refuses more, and the app says by how much before sending. */
export const FEEDBACK_MAX_CHARS = 60_000;

const C = CHANGE_CAPS;
const COORD_MAX = 1_000_000;
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const CHANGE_ID = /^chg_[0-9a-f]{16}$/;
const ARTIFACT_ID = /^art_[0-9a-f-]{36}$/;
const TAG = /^[a-z][a-z0-9-]{0,31}$/;

class Refused extends Error {}
const no = (reason) => { throw new Refused(reason); };
const need = (cond, reason) => { if (!cond) no(reason); };
const answer = (fn) => (value) => {
  try { return { ok: true, value: fn(value) }; }
  catch (e) { if (e instanceof Refused) return { ok: false, reason: e.message }; throw e; }
};

const thousands = (n) => String(n).replace(/\B(?=(\d{3})+$)/g, ",");
/** An object with every key of `required`, and otherwise only keys of `optional`. */
function shaped(v, what, required, optional = []) {
  need(v !== null && typeof v === "object" && !Array.isArray(v), `${what} is not in the expected form`);
  const keys = Object.keys(v);
  need(required.every((k) => Object.hasOwn(v, k)) && keys.every((k) => required.includes(k) || optional.includes(k)), `${what} is not in the expected form`);
  return v;
}
function str(v, what, max, { min = 0, plain = false } = {}) {
  need(typeof v === "string" && v.length >= min, `${what} is not in the expected form`);
  need(v.length <= max, `${what} is longer than ${thousands(max)} characters`);
  if (plain) need(!CONTROL.test(v), `${what} holds a character that isn’t allowed`);
  return v;
}
function num(v, what, min = -COORD_MAX, max = COORD_MAX) {
  need(typeof v === "number" && Number.isFinite(v) && v >= min && v <= max, `${what} is not a number in range`);
  return v;
}
function int(v, what, min, max) {
  need(Number.isInteger(v) && v >= min && v <= max, `${what} is not a whole number in range`);
  return v;
}
function bool(v, what) { need(typeof v === "boolean", `${what} is not in the expected form`); return v; }
function list(v, what, max, things, item) {
  need(Array.isArray(v), `${what} is not in the expected form`);
  need(v.length <= max, `${what} has more than ${thousands(max)} ${things}`);
  return v.map(item);
}

function anchorOf(v) {
  shaped(v, "the element", ["tag", "path", "text", "quote", "ox", "oy"], ["id"]);
  need(typeof v.tag === "string" && TAG.test(v.tag), "the element is not in the expected form");
  const q = shaped(v.quote, "the element’s quote", ["exact", "prefix", "suffix"]);
  const part = (s) => str(s, "the element’s quote", C.quote, { plain: true });
  return {
    ...(Object.hasOwn(v, "id") ? { id: str(v.id, "the element’s id", C.refId, { min: 1, plain: true }) } : {}),
    tag: v.tag, path: str(v.path, "the element’s path", C.path, { plain: true }), text: str(v.text, "the element’s text", C.anchorText),
    quote: { exact: part(q.exact), prefix: part(q.prefix), suffix: part(q.suffix) }, ox: num(v.ox, "the element’s position", 0, 1), oy: num(v.oy, "the element’s position", 0, 1),
  };
}

function screenOf(v) {
  if (v === null) return null;
  need(typeof v === "object" && !Array.isArray(v), "the screen is not in the expected form");
  const entries = Object.entries(v);
  need(entries.length <= C.screenChoices, `the screen has more than ${C.screenChoices} choices`);
  return Object.fromEntries(entries.map(([k, x]) => [str(k, "a screen’s choice", C.screenName, { min: 1, plain: true }), str(x, "a screen’s value", C.screenValue, { plain: true })]));
}

function target(v) {
  shaped(v, "the element", ["anchor", "name", "board", "shape", "screen", "view"], ["alike"]);
  const view = shaped(v.view, "the frame’s size", ["w", "h"]);
  return {
    anchor: anchorOf(v.anchor), name: str(v.name, "the element’s name", C.name), board: v.board === null ? null : str(v.board, "the board’s name", C.board),
    shape: str(v.shape, "the element’s shape", C.shape), screen: screenOf(v.screen), view: { w: num(view.w, "the frame’s size", 0), h: num(view.h, "the frame’s size", 0) },
    ...(Object.hasOwn(v, "alike") ? { alike: int(v.alike, "the number of alike parts", 1, C.number) } : {}),
  };
}

function ref(v) {
  shaped(v, "a place", ["path"], ["id"]);
  return { path: str(v.path, "a place’s path", C.path, { plain: true }), ...(Object.hasOwn(v, "id") ? { id: str(v.id, "a place’s id", C.refId, { min: 1, plain: true }) } : {}) };
}
function slot(v) {
  shaped(v, "a place", ["in", "before"]);
  return { in: ref(v.in), before: v.before === null ? null : ref(v.before) };
}
function sig(v) {
  shaped(v, "the order", ["tag", "text"], ["id"]);
  need(typeof v.tag === "string" && TAG.test(v.tag), "the order is not in the expected form");
  return { tag: v.tag, text: str(v.text, "a part’s text", C.sigText), ...(Object.hasOwn(v, "id") ? { id: str(v.id, "a part’s id", C.refId, { min: 1, plain: true }) } : {}) };
}

function edits(v) {
  shaped(v, "the edit", [], ["size", "place", "text", "gone"]);
  need(Object.keys(v).length > 0, "the edit is empty");
  const out = {};
  if (Object.hasOwn(v, "size")) {
    const size = shaped(v.size, "the new size", ["from", "to"]);
    const from = shaped(size.from, "the old size", ["w", "h"]);
    const to = shaped(size.to, "the new size", [], ["w", "h"]);
    need(Object.keys(to).length > 0, "the new size is empty");
    const px = (n) => { need(Number.isInteger(n) && n >= C.sizeMin && n <= C.sizeMax, `a size must be a whole number from ${C.sizeMin} to ${thousands(C.sizeMax)} pixels`); return n; };
    out.size = { from: { w: num(from.w, "the old size", 0), h: num(from.h, "the old size", 0) }, to: Object.fromEntries(Object.entries(to).map(([k, n]) => [k, px(n)])) };
  }
  if (Object.hasOwn(v, "place")) {
    const p = shaped(v.place, "the move", ["from", "to", "order", "at", "words", "seq", "stuck"]);
    out.place = {
      from: slot(p.from), to: slot(p.to), order: list(p.order, "the order", C.order, "parts", sig), at: int(p.at, "the position", 0, COORD_MAX),
      words: str(p.words, "the move’s words", C.placeWords), seq: int(p.seq, "the move’s order", 0, Number.MAX_SAFE_INTEGER), stuck: bool(p.stuck, "the move"),
    };
  }
  if (Object.hasOwn(v, "text")) {
    const t = shaped(v.text, "the new text", ["from", "to"]);
    out.text = { from: str(t.from, "the old text", C.editText), to: str(t.to, "the new text", C.editText) };
  }
  if (Object.hasOwn(v, "gone")) { need(v.gone === true, "the edit is not in the expected form"); out.gone = true; }
  return out;
}

function draw(v) {
  shaped(v, "the drawing", ["kind", "pts", "dx", "dy", "about"]);
  need(v.kind === "pen" || v.kind === "arrow" || v.kind === "box", "the drawing is not in the expected form");
  const point = (p) => { need(Array.isArray(p) && p.length === 3, "the drawing is not in the expected form"); return p.map((n) => num(n, "a drawing’s point")); };
  return { kind: v.kind, pts: list(v.pts, "the drawing", C.penPoints, "points", point), dx: num(v.dx, "the drawing’s position"), dy: num(v.dy, "the drawing’s position"), about: str(v.about, "the drawing’s description", C.about) };
}

function voice(v) {
  shaped(v, "a voice note", ["id", "durationMs"]);
  return { id: str(v.id, "a voice note’s id", C.voiceId, { min: 1, plain: true }), durationMs: num(v.durationMs, "a voice note’s length", 0, Number.MAX_SAFE_INTEGER) };
}

/** What a client owns of a change. `state`, `sent`, `outcome` and `rev` are the box's: they are accepted in the input and dropped. */
function change(v) {
  shaped(v, "it", ["id", "n", "on", "version", "target", "text", "voices", "edits", "draw"], ["state", "sent", "outcome", "rev"]);
  need(typeof v.id === "string" && CHANGE_ID.test(v.id), "its id is not in the expected form");
  need(typeof v.on === "string" && ARTIFACT_ID.test(v.on), "its page version is not in the expected form");
  const out = {
    id: v.id, n: int(v.n, "its number", 0, C.number), on: v.on, version: int(v.version, "its version", 1, C.number),
    target: v.target === null ? null : target(v.target), text: str(v.text, "the note", C.words),
    voices: list(v.voices, "the change", C.changeBytes, "voice notes", voice), edits: v.edits === null ? null : edits(v.edits), draw: v.draw === null ? null : draw(v.draw),
  };
  need(!(out.edits && out.draw), "a change is either an edit or a drawing, not both");
  need(out.text !== "" || out.edits || out.draw || out.voices.length > 0, "it is empty");
  need(new TextEncoder().encode(JSON.stringify(out)).length <= C.changeBytes, "it is larger than 16 KB");
  return out;
}

/** One answer of the hidden frame about one change (P1.6). */
function found(v) {
  shaped(v, "a result", ["id", "how"], ["screenFailed", "size", "text", "place", "fewer"]);
  need(typeof v.id === "string" && CHANGE_ID.test(v.id), "a result’s id is not in the expected form");
  need(v.how === "id" || v.how === "quote" || v.how === "path" || v.how === "none", "a result is not in the expected form");
  const out = { id: v.id, how: v.how };
  if (Object.hasOwn(v, "screenFailed")) out.screenFailed = list(v.screenFailed, "a result", C.screenChoices, "failed choices", (s) => str(s, "a failed choice", C.screenName, { plain: true }));
  if (Object.hasOwn(v, "size")) { const s = shaped(v.size, "a measured size", ["w", "h"]); out.size = { w: num(s.w, "a measured size", 0), h: num(s.h, "a measured size", 0) }; }
  if (Object.hasOwn(v, "text")) out.text = str(v.text, "a measured text", C.editText);
  if (Object.hasOwn(v, "place")) {
    const p = shaped(v.place, "a measured place", ["ok", "words"]);
    out.place = { ok: p.ok === null ? null : bool(p.ok, "a measured place"), words: str(p.words, "a measured place’s words", C.placeWords) };
  }
  if (Object.hasOwn(v, "fewer")) out.fewer = bool(v.fewer, "a result");
  return out;
}

export const checkTarget = answer(target);
export const checkEdits = answer(edits);
export const checkDraw = answer(draw);
export const checkChange = answer(change);
export const checkFound = answer(found);

const SIZE_SLACK_PX = 4;
const collapsed = (s) => s.replace(/\s+/g, " ").trim();

/**
 * P1.6's verdict on one sent change, from what was measured on the next version. `met` says per edit: true, false, or null (not decided).
 * Only `built` reads as resolved.
 */
export function outcomeOf(ch, measured) {
  const result = (r, met) => ({ found: measured ?? null, result: r, met });
  if (!ch.edits || ch.draw) return result("unchecked", {});
  const here = !!measured && measured.how !== "none";
  const { size, place, text, gone } = ch.edits;
  const met = {};
  // within the slack AND closer to the asked size than to the old one: a change no bigger than the slack that nobody built is not met
  const near = ([axis, px]) => {
    const got = measured.size[axis];
    const was = size.from[axis];
    return Math.abs(got - px) <= SIZE_SLACK_PX && (px === was || Math.abs(got - px) < Math.abs(got - was));
  };
  if (size) met.size = here && measured.size ? Object.entries(size.to).every(near) : null;
  if (place) met.place = here ? measured.place?.ok ?? null : null;
  if (text) met.text = here && typeof measured.text === "string" ? collapsed(measured.text) === collapsed(text.to) : null;
  // a Delete is met only when the element is nowhere AND its container lost one like it: a reworded element must not read as deleted
  if (gone) met.gone = here ? false : measured?.fewer === true ? true : null;
  const values = Object.values(met);
  if (values.includes(false)) return result("open", met);
  if (values.includes(null) || measured?.screenFailed?.length || (!here && met.gone !== true)) return result("gone", met);
  return result("built", met);
}

// The wire of a voice call, `GET /voice` (spec docs/superpowers/specs/2026-12-27-voice-mode-v1.md §5.2): what the box and the window send
// each other. Binary frames are 16-bit mono PCM at 24 kHz (window to box in 40 ms frames); text frames are JSON with `t`.
// Used by both sides, so no Node or browser imports here.

export const VOICE_PROTOCOL = 1;
export const SAMPLE_RATE = 24_000;
export const FRAME_MS = 40;
export const FRAME_BYTES = (SAMPLE_RATE / 1000) * FRAME_MS * 2;
export const MAX_PAYLOAD_BYTES = 64 * 1024;

export const TEXT_MAX = 1000;
export const NOTES_MAX = 30;
export const NOTE_TEXT_MAX = 200;
export const SHOWN_ID_MAX = 200;
export const HELLO_MS = 5000;
export const DID_MS = 5000;
export const SEND_NOTES_DID_MS = 30_000;
export const PENDING_MS = 4000;

export const VIEWS = Object.freeze(["home", "project", "conversation", "page", "other"]);
export const DID_CODES = Object.freeze(["not_found", "nothing_there", "ambiguous", "failed"]);
export const CALL_STATES = Object.freeze(["listening", "thinking", "speaking"]);
export const PENDING_OUTCOMES = Object.freeze(["sent", "not_sent", "needs_tap", "failed"]);
// What a held item is: an answer to a project's question, or his words passed to a project's chat. A `pending` with none is an answer.
export const PENDING_KINDS = Object.freeze(["answer", "message"]);
// What the window and the page say of one press on a mockup (`show_on_mockup`). "needs" comes with the choice it needs first.
export const VIEW_VERDICTS = Object.freeze(["done", "changed", "not-done", "already", "selected", "needs", "gone", "stale", "typing"]);
export const END_CODES = Object.freeze(["off", "no_key", "bad_hello", "user", "bye", "silence", "limit", "taken_over", "service_refused", "service_lost", "box_stopping"]);

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const str = (v) => typeof v === "string";
const id = (v) => str(v) && v.length > 0;
const bool = (v) => typeof v === "boolean";
const count = (v) => Number.isInteger(v) && v >= 0;

function readScreen(s) {
  if (!isObject(s) || !VIEWS.includes(s.view) || !(s.project === null || str(s.project))) return null;
  if (s.page === null) return { view: s.view, project: s.project, page: null };
  const p = s.page;
  if (!isObject(p) || !id(p.id) || !str(p.title) || !(p.current === null || Number.isInteger(p.current))) return null;
  if (!Array.isArray(p.notes) || p.notes.length > NOTES_MAX) return null;
  const notes = [];
  for (const n of p.notes) {
    if (!isObject(n) || !Number.isInteger(n.n) || !str(n.text) || n.text.length > NOTE_TEXT_MAX || !bool(n.sent)) return null;
    notes.push({ n: n.n, text: n.text, sent: n.sent });
  }
  const page = { id: p.id, title: p.title, current: p.current, notes };
  // the version on screen and whether it has controls; absent until its document has loaded, and from an older window
  if (p.shown !== undefined) {
    const v = p.shown;
    if (!isObject(v) || !id(v.id) || v.id.length > SHOWN_ID_MAX || !bool(v.controls)) return null;
    page.shown = { id: v.id, controls: v.controls };
  }
  return { view: s.view, project: s.project, page };
}

function withScreen(out, screen) {
  const read = readScreen(screen);
  return read && { ...out, screen: read };
}

const TO_BOX = {
  hello: (m) => (m.v === VOICE_PROTOCOL ? withScreen({ t: "hello", v: m.v }, m.screen) : null),
  screen: (m) => withScreen({ t: "screen" }, m.screen),
  text: (m) => (id(m.id) && str(m.text) && m.text.length > 0 && m.text.length <= TEXT_MAX ? { t: "text", id: m.id, text: m.text } : null),
  mute: (m) => (bool(m.on) ? { t: "mute", on: m.on } : null),
  flushed: (m) => (count(m.n) && bool(m.playing) ? { t: "flushed", n: m.n, playing: m.playing } : null),
  played: () => ({ t: "played" }),
  did: (m) => {
    if (!id(m.id)) return null;
    if (m.ok === true) {
      if (m.data === undefined) return { t: "did", id: m.id, ok: true };
      return isObject(m.data) ? { t: "did", id: m.id, ok: true, data: m.data } : null;
    }
    return m.ok === false && DID_CODES.includes(m.code) && str(m.message) ? { t: "did", id: m.id, ok: false, code: m.code, message: m.message } : null;
  },
  dont_send: (m) => (id(m.id) ? { t: "dont_send", id: m.id } : null),
  end: () => ({ t: "end" }),
};

const TO_WINDOW = {
  ready: (m) => (id(m.callId) ? { t: "ready", callId: m.callId } : null),
  state: (m) => (CALL_STATES.includes(m.state) ? { t: "state", state: m.state } : null),
  heard: (m) => (id(m.id) && str(m.text) && bool(m.final) ? { t: "heard", id: m.id, text: m.text, final: m.final } : null),
  said: (m) => (id(m.id) && str(m.text) ? { t: "said", id: m.id, text: m.text } : null),
  flush: (m) => (count(m.n) ? { t: "flush", n: m.n } : null),
  do: (m) => (id(m.id) && id(m.name) && isObject(m.args) ? { t: "do", id: m.id, name: m.name, args: m.args } : null),
  pending: (m) => {
    if (!id(m.id) || !str(m.title) || !str(m.text) || m.ms !== PENDING_MS || !(m.kind === undefined || PENDING_KINDS.includes(m.kind))) return null;
    return { t: "pending", id: m.id, title: m.title, text: m.text, ms: m.ms, ...(m.kind === undefined ? {} : { kind: m.kind }) };
  },
  pending_done: (m) => {
    if (!id(m.id) || !PENDING_OUTCOMES.includes(m.outcome) || !(m.message === undefined || str(m.message))) return null;
    return { t: "pending_done", id: m.id, outcome: m.outcome, ...(m.message === undefined ? {} : { message: m.message }) };
  },
  ended: (m) => (END_CODES.includes(m.code) && str(m.message) ? { t: "ended", code: m.code, message: m.message } : null),
};

function parse(table, raw) {
  let m = raw;
  if (str(m)) {
    try {
      m = JSON.parse(m);
    } catch {
      return null; // not a message: the contract is null, and the caller decides what to do about it
    }
  }
  return isObject(m) && str(m.t) && Object.hasOwn(table, m.t) ? table[m.t](m) : null;
}

/** A text frame (or its parsed object) from the window, or null when it is not a valid one. */
export function parseToBox(raw) {
  return parse(TO_BOX, raw);
}

/** A text frame (or its parsed object) from the box, or null when it is not a valid one. */
export function parseToWindow(raw) {
  return parse(TO_WINDOW, raw);
}

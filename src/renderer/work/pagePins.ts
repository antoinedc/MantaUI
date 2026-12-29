// What a page's frame may say about pins, and what the app says to it (HTML artifacts step 4, spec §4.D). Pure.
//
// The frame's script (`src/server/pinScript.mjs`) runs in the PAGE's realm, so every message is a claim a page can fake: it is accepted only from this frame's own window (`PageFrame.tsx`), only in one of four
// fixed shapes, and only when every field is what the script sends and within its bounds. Anything else is nothing (dropped without a word, as for a link or a height). A page can fake a pin for itself and nothing more:
// the worst a made-up message does is put a pin of the page's own making in the person's notes.
//   { pin:   { x, y, rect: { x, y, w, h }, anchor } }   a real click in Comment mode: where, the element's box, and the element
//   { spot:  { key, x, y } }                            a marker pressed (or revealed): which mark, and where it is on screen
//   { esc: true }                                       the person pressed Esc inside the page while their notes were open
//   { placed: { results: [{ key, how, x?, y? }] } }     where each mark the app sent was found in this document ("none": not placed)

import type { Edits, Target } from "../../shared/pageChanges.mjs";

export type PinQuote = { exact: string; prefix: string; suffix: string };
/** The element under a pin, as the agent and the re-anchoring need it. `id` is the agent's own `data-feedback` id when the element is (or sits in) a marked spot. */
export type PinAnchor = { id?: string; tag: string; path: string; text: string; quote: PinQuote; ox: number; oy: number };
export type PinRect = { x: number; y: number; w: number; h: number };
/** Which value each declared control of a page showed, by control name (mockups, spec 2026-12-28-visual-mockups.md §6). */
export type Screen = Record<string, string>;
/** A page's declared controls as the frame's script reads them: each value with the result it names ("" when it names none). */
export type FrameViews = Array<{ name: string; values: Array<[string, string]> }>;
export type FramePin = { x: number; y: number; rect: PinRect; anchor: PinAnchor; screen?: Screen };
/** "away": the mark was made on another screen than the one showing. */
export type Placement = "id" | "path" | "quote" | "none" | "away";
export type FrameMessage =
  | { kind: "pin"; pin: FramePin }
  | { kind: "spot"; key: string; x: number; y: number; failed?: string[] }
  | { kind: "esc" }
  | { kind: "placed"; results: Array<{ key: string; how: Placement; x?: number; y?: number }> };

export const PIN_TEXT_MAX = 120;
export const PIN_QUOTE_MAX = 32;
export const PIN_PATH_MAX = 400;
export const PIN_ID_MAX = 80;
const KEY_MAX = 100;
const RESULTS_MAX = 200;
const CHOICES_MAX = 8;
export const PIN_VALUE_MAX = 80;
const CHOICE_NAME = /^[a-z][a-z0-9-]{0,39}$/;
const COORD_MAX = 1_000_000;

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
// eslint-disable-next-line no-control-regex
const CONTROLS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
/** An object whose keys are exactly `required`, plus any of `optional`. */
const shaped = (v: unknown, required: string[], optional: string[] = []): v is Record<string, unknown> => {
  if (!isObject(v)) return false;
  const keys = Object.keys(v);
  return required.every((k) => keys.includes(k)) && keys.every((k) => required.includes(k) || optional.includes(k));
};
const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= COORD_MAX;
const unit = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1;
/** A string of at most `max` characters with no control character (a real page has none in what the script reads; a made-up one is dropped). */
const plain = (v: unknown, max: number, min = 0): v is string => typeof v === "string" && v.length >= min && v.length <= max && !CONTROL.test(v);

const rectOf = (v: unknown): PinRect | null => (shaped(v, ["x", "y", "w", "h"]) && num(v.x) && num(v.y) && num(v.w) && v.w >= 0 && num(v.h) && v.h >= 0 ? { x: v.x, y: v.y, w: v.w, h: v.h } : null);

function screenOf(v: unknown): Screen | null {
  if (!isObject(v)) return null;
  const entries = Object.entries(v);
  if (entries.length > CHOICES_MAX || !entries.every(([name, value]) => CHOICE_NAME.test(name) && plain(value, PIN_VALUE_MAX, 1))) return null;
  return Object.fromEntries(entries) as Screen;
}

function anchorOf(v: unknown): PinAnchor | null {
  if (!shaped(v, ["tag", "path", "text", "quote", "ox", "oy"], ["id"])) return null;
  const q = v.quote;
  if (!shaped(q, ["exact", "prefix", "suffix"]) || !plain(q.exact, PIN_QUOTE_MAX) || !plain(q.prefix, PIN_QUOTE_MAX) || !plain(q.suffix, PIN_QUOTE_MAX)) return null;
  if (typeof v.tag !== "string" || !/^[a-z][a-z0-9-]{0,31}$/.test(v.tag)) return null;
  if (!plain(v.path, PIN_PATH_MAX) || typeof v.text !== "string" || v.text.length > PIN_TEXT_MAX || !unit(v.ox) || !unit(v.oy)) return null;
  if ("id" in v && !plain(v.id, PIN_ID_MAX, 1)) return null;
  const anchor: PinAnchor = { tag: v.tag, path: v.path, text: v.text.replace(CONTROLS, " "), quote: { exact: q.exact, prefix: q.prefix, suffix: q.suffix }, ox: v.ox, oy: v.oy };
  if (typeof v.id === "string") anchor.id = v.id;
  return anchor;
}

/** The message a page's frame sent about pins, or null (anything that is not exactly one of the three shapes, within bounds). */
export function pinMessageFromFrame(data: unknown): FrameMessage | null {
  if (!isObject(data)) return null;
  const keys = Object.keys(data);
  if (keys.length !== 1) return null;
  if (keys[0] === "pin") {
    const p = data.pin;
    if (!shaped(p, ["x", "y", "rect", "anchor"], ["screen"]) || !num(p.x) || !num(p.y)) return null;
    const rect = rectOf(p.rect);
    const anchor = anchorOf(p.anchor);
    if (!rect || !anchor) return null;
    const screen = "screen" in p ? screenOf(p.screen) : undefined;
    if (screen === null) return null;
    return { kind: "pin", pin: { x: p.x, y: p.y, rect, anchor, ...(screen ? { screen } : {}) } };
  }
  if (keys[0] === "spot") {
    const s = data.spot;
    if (!shaped(s, ["key", "x", "y"], ["failed"]) || !plain(s.key, KEY_MAX, 1) || !num(s.x) || !num(s.y)) return null;
    const failed = s.failed;
    if (failed !== undefined && !(Array.isArray(failed) && failed.length <= CHOICES_MAX && failed.every((n) => typeof n === "string" && CHOICE_NAME.test(n)))) return null;
    return { kind: "spot", key: s.key, x: s.x, y: s.y, ...(failed === undefined ? {} : { failed: failed as string[] }) };
  }
  if (keys[0] === "esc") return data.esc === true ? { kind: "esc" } : null;
  if (keys[0] === "placed") {
    const r = isObject(data.placed) && shaped(data.placed, ["results"]) ? data.placed.results : null;
    if (!Array.isArray(r) || r.length > RESULTS_MAX) return null;
    const results: Array<{ key: string; how: Placement; x?: number; y?: number }> = [];
    for (const item of r) {
      if (!shaped(item, ["key", "how"], ["x", "y"]) || !plain(item.key, KEY_MAX, 1)) return null;
      const how = item.how;
      if (how !== "id" && how !== "path" && how !== "quote" && how !== "none" && how !== "away") return null;
      if (how === "none" || how === "away") {
        if ("x" in item || "y" in item) return null;
        results.push({ key: item.key, how });
      } else {
        if (!num(item.x) || !num(item.y)) return null;
        results.push({ key: item.key, how, x: item.x, y: item.y });
      }
    }
    return { kind: "placed", results };
  }
  return null;
}

// ---- what the app tells the frame ----------------------------------------------------------------------------------------------------------------------------------
export type MarkState = "ask" | "draft" | "sent" | "resolved";
/** One spot to find and draw. `fresh`: made on the version on screen (its path is still good). `label` names the button for a screen reader. */
export type FrameMark = { key: string; n: number; state: MarkState; fresh: boolean; label: string; /** the screen the note was made on: opening the mark reopens it */ screen?: Screen; /** a change made on an older version: what to find it by on this one */ find?: { id: string; target: Target; edits: Edits | null }; anchor: { id: string; path: string; ox: number; oy: number; quote: PinQuote | null } };
/** `mode`: a note is being added (the page's clicks are off). `show`: the markers are drawn (adding, or the person's notes are open). */
export type FramePinsMessage = { mantaPins: { mode: boolean; show: boolean; marks: FrameMark[]; /** only on a page that declares choices */ views?: FrameViews; reveal?: { key: string; seq: number }; /** a mockup only: a comment or the notes list is open, so Esc inside the page is the app's */ open?: boolean } };

// ---- room at the page's end ----------------------------------------------------------------------------------------------------------------------------------------
// The composer floats over the foot of the page, and a sandboxed document can't be styled from the app: the box's script (`src/server/pageEndScript.mjs`) leaves that much room at the page's end.
//   { mantaEndSpace: { px } }   app → page: how much room
//   { endSpace: px }            page → app: it is there (a box without the script never says it)
export const END_SPACE_MAX = 1000;
export type FrameEndSpaceMessage = { mantaEndSpace: { px: number } };

/** The page's answer, or null for anything that is not exactly it, within bounds. */
export function endSpaceFromFrame(data: unknown): number | null {
  if (!shaped(data, ["endSpace"])) return null;
  const px = data.endSpace;
  return typeof px === "number" && Number.isInteger(px) && px >= 0 && px <= END_SPACE_MAX ? px : null;
}

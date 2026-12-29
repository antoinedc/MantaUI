// The messages between the app and a page's frame about mockup boards and tools (spec 2026-12-28-visual-mockups-technical.md P1.2). Pure.
//
// As for pins (`pagePins.ts`): the frame's script runs in the PAGE's realm, so what it says is a claim a page can fake. It is accepted only from this frame's own window (`PageFrame.tsx`), only with exactly
// these keys and within these caps; anything else is dropped. A faked message can only mislead the person's own view of that page.

import { CHANGE_CAPS, checkDraw, checkEdits, checkFound, checkTarget, type Draw, type Edits, type Found, type Target } from "../../shared/pageChanges.mjs";
import { VIEW_VERDICTS, type ViewPress, type ViewVerdict } from "../../shared/voiceWire.mjs";
import type { FrameViews } from "./pagePins";

/** The editing tools of a mockup are on. Off (tests only), the frame draws no toolbar and no tool can be on. */
export const PAGE_TOOLS: boolean = true;
let toolsOn = PAGE_TOOLS;
export const pageToolsOn = (): boolean => toolsOn;
/** Tests only: not a setting. */
export const setPageTools = (on: boolean): void => void (toolsOn = on);

export type Tool = "use" | "move" | "hand" | "text" | "comment" | "pen" | "arrow" | "box";
/** How long a press of Full size waits for the page to say it did it. */
export const FULL_ANSWER_MS = 1500;
/** How long Send and close wait for the page to submit what is being typed. */
export const SETTLE_MS = 1000;
/** How long a press asked by voice waits for the page's verdict (the page looks for up to 600 ms). */
export const PRESS_ANSWER_MS = 2000;
export const FOOT_MAX = 1000;
export const BOARDS_MAX = 1000;

// ---- app → frame ---------------------------------------------------------------------------------------------------------------------------------------------------
/** `settle`: submit what is being typed, then answer `{ settled: seq }`. */
export type FrameDo = { seq: number; kind: "full" | "unfull" | "settle" };
export type FrameToolsMessage = {
  mantaTools: {
    v: 1;
    tool: Tool;
    can: "none" | "all" | "old" | "sending";
    latest: number;
    dark: boolean;
    foot: number;
    ack: number;
    changes: FrameChange[];
    do?: FrameDo;
  };
};

export type FrameChange = { key: string; n: number; target: Target; edits: Edits | null; draw: Draw | null };
/** The app's state the frame draws from. */
export type ToolState = { tool: Tool; can: FrameToolsMessage["mantaTools"]["can"]; ack: number; changes: FrameChange[] };
const IDLE: ToolState = { tool: "use", can: "none", ack: 0, changes: [] };

export function toolsMessage({ latest, dark, foot, act, state = IDLE }: { latest: number; dark: boolean; foot: number; act?: FrameDo; state?: ToolState }): FrameToolsMessage {
  return {
    mantaTools: {
      v: 1,
      tool: state.tool,
      can: state.can,
      latest,
      dark,
      foot: Math.min(FOOT_MAX, Math.max(0, Math.ceil(foot))),
      ack: state.ack,
      changes: state.changes,
      ...(act ? { do: act } : {}),
    },
  };
}

// ---- one press asked by voice (2026-12-29-mockups-by-voice-technical.md §2.5): app → frame; its answer is `{ pressed }`, below ---------------------------------------
export type FrameAction = { name: string; shows: string; when: Array<[string, string]> };
export type FramePressMessage = { mantaPress: { v: 1; seq: number; ageMs: number; views: FrameViews; actions: FrameAction[]; press: ViewPress } };
export type Pressed = { verdict: ViewVerdict; /** with "needs" only: the choice to set first */ choice?: string };

// ---- the next version's check (P1.6): app → hidden frame, and its answer ------------------------------------------------------------------------------------------
/** How long the hidden frame has to load and answer. */
export const CHECK_WAIT_MS = 10_000;
export type CheckJob = { id: string; target: Target; edits: Edits };
export type FrameCheckMessage = { mantaCheck: { v: 1; seq: number; views: FrameViews; jobs: CheckJob[] } };

/** `{ checked: { seq, results } }` for this `seq`, keeping only the jobs asked about; null for a wrong `seq` or anything malformed. */
export function checkedFromFrame(data: unknown, seq: number, jobs: readonly CheckJob[]): Found[] | null {
  if (!exactly(data, ["checked"])) return null;
  const c = data.checked;
  if (!exactly(c, ["seq", "results"]) || c.seq !== seq || !Array.isArray(c.results) || c.results.length > CHANGE_CAPS.results) return null;
  const out: Found[] = [];
  for (const item of c.results) {
    const found = checkFound(item);
    if (!found.ok) return null;
    if (jobs.some((j) => j.id === found.value.id)) out.push(found.value);
  }
  return out;
}

// ---- frame → app ---------------------------------------------------------------------------------------------------------------------------------------------------
/** What the page's script says about its canvas. `zoom`: it has a valid one. */
export type FrameCanvas = { boards: number; narrow: boolean; full: boolean; zoom: boolean };

const exactly = (v: unknown, keys: string[]): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v) && Object.keys(v).length === keys.length && keys.every((k) => Object.prototype.hasOwnProperty.call(v, k));

/** `{ canvas: { v: 1, boards, narrow, full, zoom } }`, or null for anything that is not exactly it. */
export function canvasFromFrame(data: unknown): FrameCanvas | null {
  if (!exactly(data, ["canvas"])) return null;
  const c = data.canvas;
  if (!exactly(c, ["v", "boards", "narrow", "full", "zoom"]) || c.v !== 1) return null;
  const { boards, narrow, full, zoom } = c;
  if (typeof boards !== "number" || !Number.isInteger(boards) || boards < 0 || boards > BOARDS_MAX) return null;
  if (typeof narrow !== "boolean" || typeof full !== "boolean" || typeof zoom !== "boolean") return null;
  return { boards, narrow, full, zoom };
}

export type EditSet = { size?: Edits["size"] | null; place?: Edits["place"] | null; text?: Edits["text"] | null; gone?: true | null; draw?: Draw | null };
export type ToolMessage =
  | { kind: "tool"; ask: Tool }
  | { kind: "edit"; seq: number; key?: string; target: Target; set: EditSet }
  | { kind: "mark"; seq: number; target: Target; draw: Draw }
  | { kind: "drop"; key: string }
  | { kind: "note"; key?: string; target: Target | null; x: number; y: number }
  | { kind: "step"; step: "undo" | "redo" }
  | { kind: "fault" }
  | { kind: "settled"; seq: number }
  | ({ kind: "pressed"; seq: number } & Pressed);

const CHOICE_NAME = /^[a-z][a-z0-9-]{0,39}$/;
const TOOLS: readonly string[] = ["use", "move", "hand", "text", "comment", "pen", "arrow", "box"];
const has = (v: unknown, required: string[], optional: string[] = []): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v) && required.every((k) => Object.prototype.hasOwnProperty.call(v, k)) && Object.keys(v).every((k) => required.includes(k) || optional.includes(k));
const isKey = (v: unknown): v is string => typeof v === "string" && /^chg_[0-9a-f]{16}$/.test(v);
const isSeq = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0;
const isCoord = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= 1_000_000;

function editSet(v: unknown): EditSet | null {
  if (!has(v, [], ["size", "place", "text", "gone", "draw"]) || !Object.keys(v).length) return null;
  const out: Record<string, unknown> = {};
  for (const [k, part] of Object.entries(v)) {
    if (part === null) out[k] = null;
    else {
      const r = k === "draw" ? checkDraw(part) : checkEdits({ [k]: part });
      if (!r.ok) return null;
      out[k] = k === "draw" ? r.value : (r.value as Record<string, unknown>)[k];
    }
  }
  return out as EditSet;
}

/** What the page's tools ask of the app (P1.2), or null for anything that is not exactly one of the shapes, within the caps. */
export function toolFromFrame(data: unknown): ToolMessage | null {
  if (data === null || typeof data !== "object" || Array.isArray(data) || Object.keys(data).length !== 1) return null;
  const [kind, m] = Object.entries(data)[0] as [string, unknown];
  if (kind === "step") return m === "undo" || m === "redo" ? { kind, step: m } : null;
  if (kind === "settled") return isSeq(m) ? { kind, seq: m } : null;
  if (kind === "pressed") {
    if (!has(m, ["seq", "verdict"], ["choice"]) || !isSeq(m.seq) || !VIEW_VERDICTS.includes(m.verdict as ViewVerdict)) return null;
    const verdict = m.verdict as ViewVerdict;
    if (verdict !== "needs") return "choice" in m ? null : { kind, seq: m.seq, verdict };
    return typeof m.choice === "string" && CHOICE_NAME.test(m.choice) ? { kind, seq: m.seq, verdict, choice: m.choice } : null;
  }
  if (kind === "fault") return m === "redraws" ? { kind } : null;
  if (kind === "tool") return has(m, ["ask"]) && TOOLS.includes(m.ask as string) ? { kind, ask: m.ask as Tool } : null;
  if (kind === "drop") return has(m, ["key"]) && isKey(m.key) ? { kind, key: m.key } : null;
  if (kind === "edit") {
    if (!has(m, ["seq", "target", "set"], ["key"]) || !isSeq(m.seq) || ("key" in m && !isKey(m.key))) return null;
    const target = checkTarget(m.target);
    const set = editSet(m.set);
    return target.ok && set ? { kind, seq: m.seq, ...(isKey(m.key) ? { key: m.key } : {}), target: target.value, set } : null;
  }
  if (kind === "mark") {
    if (!has(m, ["seq", "target", "draw"]) || !isSeq(m.seq)) return null;
    const target = checkTarget(m.target);
    const draw = checkDraw(m.draw);
    return target.ok && draw.ok ? { kind, seq: m.seq, target: target.value, draw: draw.value } : null;
  }
  if (kind === "note") {
    if (!has(m, ["target", "x", "y"], ["key"]) || !isCoord(m.x) || !isCoord(m.y) || ("key" in m && !isKey(m.key))) return null;
    const target = m.target === null ? null : checkTarget(m.target);
    if (target && !target.ok) return null;
    return { kind, ...(isKey(m.key) ? { key: m.key } : {}), target: target ? target.value : null, x: m.x, y: m.y };
  }
  return null;
}

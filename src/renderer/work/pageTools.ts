// The messages between the app and a page's frame about mockup boards and tools (spec 2026-12-28-visual-mockups-technical.md P1.2). Pure.
//
// As for pins (`pagePins.ts`): the frame's script runs in the PAGE's realm, so what it says is a claim a page can fake. It is accepted only from this frame's own window (`PageFrame.tsx`), only with exactly
// these keys and within these caps; anything else is dropped. A faked message can only mislead the person's own view of that page.

/** The editing tools are off: the frame draws no toolbar and no tool can be on. */
export const PAGE_TOOLS: boolean = false;

export type Tool = "use" | "move" | "hand" | "text" | "comment" | "pen" | "arrow" | "box";
/** How long a press of Full size waits for the page to say it did it. */
export const FULL_ANSWER_MS = 1500;
export const FOOT_MAX = 1000;
export const BOARDS_MAX = 1000;

/** The same value as `mantaPins.views`: `{ name, values: [value, result][] }` per control. The app sends none yet. */
export type FrameViews = Array<{ name: string; values: Array<[string, string]> }>;

// ---- app → frame ---------------------------------------------------------------------------------------------------------------------------------------------------
export type FrameDo = { seq: number; kind: "full" | "unfull" };
export type FrameToolsMessage = {
  mantaTools: {
    v: 1;
    tool: Tool;
    can: "none" | "all" | "old" | "sending";
    latest: number;
    dark: boolean;
    foot: number;
    ack: number;
    changes: never[];
    views: FrameViews;
    do?: FrameDo;
  };
};

export function toolsMessage({ latest, dark, foot, act }: { latest: number; dark: boolean; foot: number; act?: FrameDo }): FrameToolsMessage {
  return {
    mantaTools: {
      v: 1,
      tool: "use",
      can: PAGE_TOOLS ? "all" : "none",
      latest,
      dark,
      foot: Math.min(FOOT_MAX, Math.max(0, Math.ceil(foot))),
      ack: 0,
      changes: [],
      views: [],
      ...(act ? { do: act } : {}),
    },
  };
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

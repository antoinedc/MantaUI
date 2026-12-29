// Types of pageChanges.mjs (docs/superpowers/specs/2026-12-28-visual-mockups-technical.md P1.3, P1.4, P1.6).

/** As `src/renderer/work/pagePins.ts`'s anchor. */
export type PinAnchor = { id?: string; tag: string; path: string; text: string; quote: { exact: string; prefix: string; suffix: string }; ox: number; oy: number };

export type Target = {
  anchor: PinAnchor;
  name: string;
  board: string | null;
  /** Tag + sorted class names: tells one element from another on a redrawn screen. */
  shape: string;
  screen: Record<string, string> | null;
  /** The frame's size when it was made. */
  view: { w: number; h: number };
  /** How many parts of its shape its container held when it was described, itself included (P1.6, Delete). */
  alike?: number;
};
export type Ref = { path: string; id?: string };
/** A place in the page as delivered. */
export type Slot = { in: Ref; before: Ref | null };
export type Sig = { tag: string; text: string; id?: string };
export type Edits = {
  size?: { from: { w: number; h: number }; to: { w?: number; h?: number } };
  place?: { from: Slot; to: Slot; order: Sig[]; at: number; words: string; seq: number; stuck: boolean };
  text?: { from: string; to: string };
  gone?: true;
};
export type Draw = { kind: "pen" | "arrow" | "box"; pts: [number, number, number][]; dx: number; dy: number; about: string };

export type Found = {
  id: string;
  how: "id" | "quote" | "path" | "none";
  screenFailed?: string[];
  size?: { w: number; h: number };
  text?: string;
  /** `ok: null`: the container was not found. */
  place?: { ok: boolean | null; words: string };
  fewer?: boolean;
};
export type Met = { size?: boolean | null; place?: boolean | null; text?: boolean | null; gone?: boolean | null };
export type Verdict = { found: Found | null; result: "built" | "open" | "gone" | "unchecked"; met: Met };
export type Outcome = Verdict & { on: string; version: number; at: number };

export type PageChange = {
  /** "chg_" + 16 hex, made by the app; never reused. */
  id: string;
  /** Shown on the pin; given by the box. */
  n: number;
  /** The artifact id of the version it was made on. */
  on: string;
  version: number;
  /** null = the whole page. */
  target: Target | null;
  text: string;
  voices: { id: string; durationMs: number }[];
  edits: Edits | null;
  draw: Draw | null;
  state: "draft" | "sent";
  sent: { on: string; version: number; at: number } | null;
  outcome: Outcome | null;
  /** The box's; 0 before the first save. */
  rev: number;
};

export type PageChangesDoc = { v: 1; lineage: string; rev: number; changes: PageChange[]; sentLine: { text: string; version: number } | null };
export type PageChangesWritten = PageChangesDoc & { refused: { id: string; why: "sent" | "full" }[] };
export type PageChangesHint = { lineage: string; rev: number };

export const CHANGE_CAPS: Readonly<Record<
  | "unsentPerPage" | "rowsPerPage" | "changeBytes" | "penPoints" | "words" | "editText" | "sizeMin" | "sizeMax" | "name" | "board" | "about" | "placeWords" | "order" | "sigText" | "path" | "shape"
  | "anchorText" | "quote" | "refId" | "set" | "remove" | "results" | "screenChoices" | "screenName" | "screenValue" | "voiceId" | "number", number>>;

export type Checked<T> = { ok: true; value: T } | { ok: false; reason: string };
export function checkTarget(value: unknown): Checked<Target>;
export function checkEdits(value: unknown): Checked<Edits>;
export function checkDraw(value: unknown): Checked<Draw>;
export function checkChange(value: unknown): Checked<Omit<PageChange, "state" | "sent" | "outcome" | "rev">>;
export function checkFound(value: unknown): Checked<Found>;
export function outcomeOf(change: Pick<PageChange, "edits" | "draw">, found: Found | null): Verdict;
export const FEEDBACK_MAX_CHARS: number;

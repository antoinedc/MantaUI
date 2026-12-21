// The pinned notes of a page as words and rules (HTML artifacts step 4, spec §3, §4.D). Pure: the numbers, the state of a note on the version on screen, the groups of the Notes list, the marks the frame draws,
// the crop to ask for, and the one message a Send makes.

import type { FrameMark, FramePin, Placement } from "./pagePins";
import { PIN_TEXT_MAX } from "./pagePins";
import type { PageNote } from "./pageNotesStore";

/** A spot the agent marked (`data-feedback`, `data-feedback-ask`), read when the page was stored. */
export type Spot = { id: string; ask?: string };
export type NoteState = "draft" | "sent" | "resolved";
export const noteKey = (n: number): string => `note:${n}`;
export const askKey = (id: string): string => `ask:${id}`;

/** The state of a note on the version on screen: a draft, sent (nothing newer yet), or resolved (a version newer than the one it was sent about is on screen). */
export const noteState = (note: PageNote, shown: number): NoteState => (!note.sent ? "draft" : shown > note.sent.version ? "resolved" : "sent");

/** Made on a later version than the one on screen: it has no place there, and it is not "not placed" either. */
const laterThan = (note: PageNote, shown: number): boolean => note.version > shown;

/**
 * The number each marked spot shows: its place in the agent's list, unless a note already has that number (a note keeps its number for good, so a list that changed from one version to the next can't give
 * two markers the same one); a spot a note is on shows that note's number.
 */
export function askNumbers(spots: Spot[], notes: readonly PageNote[]): Map<string, number> {
  const used = new Set(notes.map((n) => n.n));
  const out = new Map<string, number>();
  for (const s of spots) {
    const own = notes.filter((n) => n.anchor.id === s.id).map((n) => n.n);
    if (own.length) {
      out.set(s.id, Math.max(...own));
      continue;
    }
    let c = out.size + 1;
    while (used.has(c) || [...out.values()].includes(c)) c++;
    out.set(s.id, c);
  }
  return out;
}

/** The number for a new note: a marked spot's own number; a free pin takes the next one after every number in use. */
export function nextNumber(spots: Spot[], notes: readonly PageNote[], spotId?: string): number {
  const asks = askNumbers(spots, notes);
  if (spotId !== undefined && asks.has(spotId)) return asks.get(spotId)!;
  return Math.max(spots.length, ...notes.map((n) => n.n), ...asks.values()) + 1;
}

export type Groups = {
  /** Notes to send, or sent with nothing newer yet, in order. */
  yours: PageNote[];
  /** Marked spots nobody has written on. */
  asks: Array<Spot & { n: number }>;
  /** Notes whose spot is not in the version on screen. */
  notPlaced: PageNote[];
  /** Sent in a bundle that a newer version has since answered. */
  earlier: PageNote[];
};

/** `placement`: where the frame found each note on the version on screen (by `noteKey`); a note it has not answered for yet counts as placed. */
export function noteGroups({ notes, spots, shown, latest, placement }: { notes: readonly PageNote[]; spots: Spot[]; shown: number; latest: number; placement: Record<string, Placement> }): Groups {
  const groups: Groups = { yours: [], asks: [], notPlaced: [], earlier: [] };
  for (const note of notes) {
    if (!laterThan(note, shown) && placement[noteKey(note.n)] === "none") groups.notPlaced.push(note);
    else if (note.sent && note.sent.version < latest) groups.earlier.push(note);
    else groups.yours.push(note);
  }
  const nums = askNumbers(spots, notes);
  groups.asks = spots.filter((s) => !notes.some((n) => n.anchor.id === s.id)).map((s) => ({ ...s, n: nums.get(s.id)! }));
  for (const list of [groups.yours, groups.notPlaced, groups.earlier]) list.sort((a, b) => a.n - b.n);
  return groups;
}

/** What the frame is told to find and draw on the version on screen: the spots still waiting, then every note that belongs on this version or an older one. */
export function marksFor({ notes, spots, shown }: { notes: readonly PageNote[]; spots: Spot[]; shown: number }): FrameMark[] {
  const nums = askNumbers(spots, notes);
  const marks: FrameMark[] = [];
  for (const s of spots) {
    if (notes.some((n) => n.anchor.id === s.id)) continue;
    const n = nums.get(s.id)!;
    marks.push({ key: askKey(s.id), n, state: "ask", fresh: true, label: `Asked for feedback ${n}: ${s.id}`, anchor: { id: s.id, path: "", ox: 0, oy: 0, quote: null } });
  }
  for (const note of notes) {
    if (laterThan(note, shown)) continue;
    const state = noteState(note, shown);
    marks.push({
      key: noteKey(note.n),
      n: note.n,
      state,
      fresh: note.version === shown,
      label: `Note ${note.n}${state === "draft" ? "" : state === "sent" ? ", sent" : ", resolved"}`,
      anchor: { id: note.anchor.id ?? "", path: note.anchor.path, ox: note.anchor.ox, oy: note.anchor.oy, quote: note.anchor.quote },
    });
  }
  return marks;
}

// ---- the crop --------------------------------------------------------------------------------------------------------------------------------------------------------------
/** The widest and tallest a crop is asked for, in the frame's own pixels: a narrow capture of the spot, never the whole page. */
export const CROP_MAX_W = 640;
export const CROP_MAX_H = 400;

/**
 * The rectangle to capture for a pin, relative to the frame's own top left: the element's box, at most `CROP_MAX_W` by `CROP_MAX_H`, centred on the click when the element is larger, and kept inside the frame's
 * visible area (`view`). Null when nothing of it is visible.
 */
export function cropRequest(pin: Pick<FramePin, "x" | "y" | "rect">, view: { w: number; h: number }): { x: number; y: number; width: number; height: number } | null {
  const fit = (from: number, size: number, at: number, max: number, limit: number): [number, number] => {
    const length = Math.min(size, max);
    let start = size > max ? at - length / 2 : from;
    start = Math.max(Math.max(0, from), Math.min(start, Math.min(limit, from + size) - length));
    const end = Math.min(start + length, limit, from + size);
    return [Math.round(start), Math.round(end)];
  };
  const [x0, x1] = fit(pin.rect.x, pin.rect.w, pin.x, CROP_MAX_W, view.w);
  const [y0, y1] = fit(pin.rect.y, pin.rect.h, pin.y, CROP_MAX_H, view.h);
  return x1 - x0 >= 1 && y1 - y0 >= 1 ? { x: x0, y: y0, width: x1 - x0, height: y1 - y0 } : null;
}

// ---- the message -----------------------------------------------------------------------------------------------------------------------------------------------------------
/** The last `n` segments of a CSS path ("main > section:nth-of-type(2) > h1"). */
export const shortPath = (path: string, n = 4): string => path.split(" > ").slice(-n).join(" > ");

const oneLine = (s: string): string => s.replace(/\s+/g, " ").trim();

/**
 * The notes as the agent reads them, one numbered entry each: its number; the marked spot (its id and the agent's own question) or "free pin"; the element (tag, short path, its visible text, at most 120 characters,
 * quoted: it is the page's text, not the person's); the words, or the transcript and the audio link; and the screenshot where there is one. `shown` is the version on screen: a note made on another is said so.
 */
export function notesBlock(notes: readonly PageNote[], o: { shown: number; spots: Spot[]; audioUrl: (voiceId: string) => string }): string {
  const lines = [`Notes pinned on the page (${notes.length}):`];
  for (const note of [...notes].sort((a, b) => a.n - b.n)) {
    const a = note.anchor;
    const ask = a.id !== undefined ? o.spots.find((s) => s.id === a.id)?.ask : undefined;
    lines.push("");
    lines.push(`${note.n}. ${a.id !== undefined ? `Marked spot "${a.id}"${ask ? `, the agent asked: "${oneLine(ask)}"` : ""}` : "Free pin"}${note.version !== o.shown ? ` (written on v${note.version})` : ""}`);
    lines.push(`   Element: <${a.tag}> ${shortPath(a.path)}${a.text ? ` — "${a.text.slice(0, PIN_TEXT_MAX)}"` : ""}`);
    const words = note.text.trim();
    if (note.voices.length) {
      lines.push(`   Voice note, transcript: ${words ? `"${oneLine(words)}"` : "(none)"}`);
      for (const v of note.voices) lines.push(`   Audio: ${o.audioUrl(v.id)}`);
    } else lines.push(`   Note: ${oneLine(words)}`);
    if (note.crop?.remotePath) lines.push(`   Screenshot of the spot: ${note.crop.remotePath}`);
  }
  return lines.join("\n");
}

/** "Send 3 notes" — the pinned notes plus the whole-page note when there is one; the plain label when nothing is pinned. */
export function sendLabel(pinned: number, hasPageNote: boolean): string {
  if (pinned === 0) return "Send feedback on this page";
  const count = pinned + (hasPageNote ? 1 : 0);
  return `Send ${count} note${count === 1 ? "" : "s"}`;
}

// The pinned notes a person has made on a page and not yet sent, and the ones that went (HTML artifacts step 4, spec §4.D). Like the whole-page note (`pageDraftStore.ts`) they belong to the PAGE, not to the panel or
// to one version of it: kept per `lineage` (the box's name for one page across its versions), in memory for the session, so the panel closing and opening again, a version switch, a new version arriving and the
// frame loading again all keep them, and another page never sees them.
//
// A note is a draft until Send; Send marks it `sent` with the version it was sent about (the latest then). Sent notes stay: when a later version arrives they show as resolved on their spot.
import type { PinAnchor } from "./pagePins";

export type NoteVoice = { id: string; durationMs: number };
/** The narrow screenshot of the spot (desktop only): the bytes, and where they are on the box once a Send has uploaded them. */
export type NoteCrop = { bytes: Uint8Array; mime: string; remotePath?: string };
export type PageNote = {
  /** The note's number: what the person sees on its marker, and what the agent reads. */
  n: number;
  /** The version it was made on (or attached to). */
  version: number;
  anchor: PinAnchor;
  /** The words (typed, or the transcript of a voice note). */
  text: string;
  voices: NoteVoice[];
  crop: NoteCrop | null;
  /** Set once sent: the version it was sent about (the latest at the time). */
  sent: { version: number } | null;
};
type Entry = { notes: PageNote[]; sentLine: { text: string; version: number } | null };

const NONE: readonly PageNote[] = Object.freeze([]);
const entries = new Map<string, Entry>();
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());
const entry = (lineage: string): Entry => {
  let e = entries.get(lineage);
  if (!e) entries.set(lineage, (e = { notes: [], sentLine: null }));
  return e;
};

export const subscribeNotes = (l: () => void): (() => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};

/** The page's notes, oldest first. The same array until something changes (it is a store snapshot). */
export const getPageNotes = (lineage: string): readonly PageNote[] => entries.get(lineage)?.notes ?? NONE;

/** Add a note, or replace the one with this number. */
export function putNote(lineage: string, note: PageNote): void {
  const e = entry(lineage);
  const at = e.notes.findIndex((n) => n.n === note.n);
  e.notes = at < 0 ? [...e.notes, note] : e.notes.map((n, i) => (i === at ? note : n));
  emit();
}

export function patchNote(lineage: string, n: number, patch: Partial<Omit<PageNote, "n">>): void {
  const e = entries.get(lineage);
  if (!e || !e.notes.some((x) => x.n === n)) return;
  e.notes = e.notes.map((x) => (x.n === n ? { ...x, ...patch } : x));
  emit();
}

/** These notes went in a bundle about `version`. */
export function markSent(lineage: string, ns: number[], version: number): void {
  const e = entries.get(lineage);
  if (!e) return;
  e.notes = e.notes.map((x) => (ns.includes(x.n) ? { ...x, sent: { version } } : x));
  emit();
}

/** The line the list opens with after a send ("Sent to @dev · task #212 …") and the version it is about: it goes once a newer version exists. */
export const getSentLine = (lineage: string): Entry["sentLine"] => entries.get(lineage)?.sentLine ?? null;
export function setSentLine(lineage: string, line: Entry["sentLine"]): void {
  entry(lineage).sentLine = line;
  emit();
}

export const resetNotesForTest = (): void => {
  entries.clear();
  emit();
};

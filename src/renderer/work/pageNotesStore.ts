// The pinned notes a person has made on a page and not yet sent, and the ones that went (HTML artifacts step 4, spec §4.D). Like the whole-page note (`pageDraftStore.ts`) they belong to the PAGE, not to the panel or
// to one version of it: kept per `lineage` (the box's name for one page across its versions), in memory for the session, so the panel closing and opening again, a version switch, a new version arriving and the
// frame loading again all keep them, and another page never sees them.
//
// A note is a draft until Send; Send marks it `sent` with the version it was sent about (the latest then). Sent notes stay: when a later version arrives they show as resolved on their spot.
import type { PinAnchor, Screen } from "./pagePins";

export type NoteVoice = { id: string; durationMs: number };
export type PageNote = {
  /** The note's number: what the person sees on its marker, and what the agent reads. */
  n: number;
  /** The version it was made on (or attached to). */
  version: number;
  /** Where on the page. Null: the whole page (no marker). */
  anchor: PinAnchor | null;
  /** The screen it was made on (a page that declares its controls), and that screen's labels. */
  screen?: Screen;
  screenNames?: string[];
  /** The words (typed, or the transcript of a voice note). */
  text: string;
  voices: NoteVoice[];
  /** Set once sent: the version it was sent about (the latest at the time). */
  sent: { version: number } | null;
};
/** `offered`: the numbers that have gone into a send (whether or not it got through). `retired`: numbers of removed notes that the agent has, or may have: never given to another note. */
type Entry = { notes: PageNote[]; sentLine: { text: string; version: number } | null; offered: Set<number>; retired: readonly number[] };

const NONE: readonly PageNote[] = Object.freeze([]);
const NO_NUMBERS: readonly number[] = Object.freeze([]);
const entries = new Map<string, Entry>();
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());
const entry = (lineage: string): Entry => {
  let e = entries.get(lineage);
  if (!e) entries.set(lineage, (e = { notes: [], sentLine: null, offered: new Set(), retired: NO_NUMBERS }));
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

/** The page's retired numbers (a store snapshot, like the notes). */
export const getRetiredNumbers = (lineage: string): readonly number[] => entries.get(lineage)?.retired ?? NO_NUMBERS;

/** These notes are going into a send. */
export function markOffered(lineage: string, bundled: readonly PageNote[]): void {
  const e = entries.get(lineage);
  if (e) for (const n of bundled) e.offered.add(n.n);
}

/** Take a note off this view. The agent keeps what it was sent, so a number that went (or was going) out is retired. */
export function removeNote(lineage: string, n: number): void {
  const e = entries.get(lineage);
  const note = e?.notes.find((x) => x.n === n);
  if (!e || !note) return;
  e.notes = e.notes.filter((x) => x !== note);
  if (note.sent || e.offered.has(n)) e.retired = [...e.retired, n];
  emit();
}

/**
 * These notes, exactly as they were when the bundle was built, went about `version`. A note is marked sent only when it is STILL that revision (the store is immutable: an edit makes a new object): one the person
 * changed while the send was in flight stays a pending draft with its new words.
 */
export function markSent(lineage: string, bundled: readonly PageNote[], version: number): void {
  const e = entries.get(lineage);
  if (!e) return;
  e.notes = e.notes.map((x) => (bundled.includes(x) ? { ...x, sent: { version } } : x));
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

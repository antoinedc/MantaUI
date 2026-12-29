// The pinned notes a person has made on a page and not yet sent, and the ones that went (HTML artifacts step 4, spec §4.D). Like the whole-page note (`pageDraftStore.ts`) they belong to the PAGE, not to the panel or
// to one version of it: kept per `lineage` (the box's name for one page across its versions), and on the box when it can keep them (`page-changes-1`), so the panel closing and opening again, a version switch, a new version arriving and the
// frame loading again all keep them, and another page never sees them.
//
// A note is a draft until Send; Send marks it `sent` with the version it was sent about (the latest then). Sent notes stay: when a later version arrives they show as resolved on their spot.
import type { PinAnchor, Screen } from "./pagePins";

import type { PageChange, PageChangesDoc, Target, Edits, Draw, Found, Outcome } from "../../shared/pageChanges.mjs";
import type { PageViews } from "../../shared/workTypes";
import { screenOfPin } from "./pageNotesView";

export type NoteVoice = { id: string; durationMs: number };
export type PageNote = {
  /** The box's name for this change across saves (`chg_…`); given to a note that has none. */
  id?: string;
  /** The artifact id of the version it was made on. */
  on?: string;
  /** The note's number: what the person sees on its marker, and what the agent reads. */
  n: number;
  /** The version it was made on (or attached to). */
  version: number;
  /** Where on the page. Null: the whole page (no marker). */
  anchor: PinAnchor | null;
  /** The element as a mockup's tools described it (absent for a plain pin). */
  target?: Target;
  edits?: Edits;
  draw?: Draw;
  /** The screen it was made on (a page that declares its controls), and that screen's labels. */
  screen?: Screen;
  screenNames?: string[];
  /** The words (typed, or the transcript of a voice note). */
  text: string;
  voices: NoteVoice[];
  /** Set once sent: the version it was sent about (the latest at the time), and that version's id once the box has said. */
  sent: { version: number; on?: string } | null;
  /** What became of it on a later version: the box's verdict. */
  outcome?: Outcome;
  /** Why the box would not keep it. It stays on screen, and is not sent, until it is changed or removed. */
  refused?: string;
};

/** Which version of the page is on screen, and whether the box keeps changes (false: memory only). */
export type NotesBox = { id: string; versions: ReadonlyArray<{ id: string; version: number }>; views?: PageViews; keeps: boolean };
export type SaveState = { saveFailed: boolean; loadFailed: boolean };
/** The waits after a failed save or load, then every 30 s; a reconnect tries at once. */
export const RETRY_MS = [2000, 5000, 10000, 30000] as const;
const SET_MAX = 100;
const REMOVE_MAX = 200;

/** A note not saved yet (null: a removal not saved yet). */
type Op = PageNote | null;
type Mark = { id: string; rev: number; sig: string; version: number };
type Entry = {
  lineage: string;
  box: NotesBox | null;
  doc: PageChangesDoc | null;
  /** Laid over the box's copy: what is waiting, then what is being written. */
  pending: Map<string, Op>;
  inflight: Map<string, Op>;
  marks: Mark[];
  refused: Map<string, string>;
  sentLine: { text: string; version: number } | null;
  lineUnsaved: boolean;
  /** After a 400: one change per write, to find the refused one. */
  oneByOne: boolean;
  offered: Set<number>;
  retired: readonly number[];
  view: PageNote[] | null;
  state: SaveState;
  running: Promise<boolean> | null;
  timer: ReturnType<typeof setTimeout> | null;
  tries: number;
};

const NONE: readonly PageNote[] = Object.freeze([]);
const NO_NUMBERS: readonly number[] = Object.freeze([]);
const SAVED: SaveState = Object.freeze({ saveFailed: false, loadFailed: false });
const entries = new Map<string, Entry>();
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());
const changed = (e: Entry) => {
  e.view = null;
  emit();
};
const entry = (lineage: string): Entry => {
  let e = entries.get(lineage);
  if (!e)
    entries.set(lineage, (e = { lineage, box: null, doc: null, pending: new Map(), inflight: new Map(), marks: [], refused: new Map(), sentLine: null, lineUnsaved: false, oneByOne: false, offered: new Set(), retired: NO_NUMBERS, view: null, state: SAVED, running: null, timer: null, tries: 0 }));
  return e;
};

export const newChangeId = (): string => `chg_${Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, "0")).join("")}`;

/** What a person owns of a note: two equal ones are the same revision. */
const sigOf = (n: PageNote): string =>
  // (key order is nothing: the box hands a change back with its fields in its own order)
  JSON.stringify([n.text, n.voices, n.anchor, n.screen ?? null, n.edits ?? null, n.draw ?? null], (_k, v: unknown) =>
    v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v,
  );

function toChange(e: Entry, note: PageNote): PageChange {
  const blank = { name: "", board: null, shape: "", view: { w: 0, h: 0 } };
  return {
    id: note.id!,
    n: note.n,
    on: note.on ?? e.box!.versions.find((v) => v.version === note.version)?.id ?? e.box!.id,
    version: note.version,
    target: note.anchor ? { ...(note.target ?? blank), anchor: note.anchor, screen: note.screen ?? null } : null,
    text: note.text,
    voices: note.voices,
    edits: note.edits ?? null,
    draw: note.draw ?? null,
    state: "draft",
    sent: null,
    outcome: null,
    rev: 0,
  };
}

function fromChange(e: Entry, c: PageChange): PageNote {
  const names = c.target?.screen ? screenOfPin(c.target.screen, e.box?.views).screenNames : undefined;
  return {
    id: c.id,
    on: c.on,
    n: c.n,
    version: e.box?.versions.find((v) => v.id === c.on)?.version ?? c.version,
    anchor: c.target?.anchor ?? null,
    ...(c.target?.name ? { target: c.target } : {}),
    ...(c.edits ? { edits: c.edits } : {}),
    ...(c.draw ? { draw: c.draw } : {}),
    ...(c.target?.screen ? { screen: c.target.screen, ...(names ? { screenNames: names } : {}) } : {}),
    text: c.text,
    voices: c.voices,
    sent: c.sent ? { version: c.sent.version, on: c.sent.on } : null,
    ...(c.outcome ? { outcome: c.outcome } : {}),
  };
}

function viewOf(e: Entry): PageNote[] {
  if (e.view) return e.view;
  const map = new Map<string, PageNote>((e.doc?.changes ?? []).map((c) => [c.id, fromChange(e, c)]));
  for (const ops of [e.inflight, e.pending])
    for (const [id, op] of ops) {
      if (!op) map.delete(id);
      // (the number is the box's once it has one)
      else map.set(id, { ...op, n: map.get(id)?.n ?? op.n });
    }
  for (const m of e.marks) {
    const note = map.get(m.id);
    if (note && sigOf(note) === m.sig) map.set(m.id, { ...note, sent: { version: m.version } });
  }
  for (const [id, why] of e.refused) {
    const note = map.get(id);
    if (note) map.set(id, { ...note, refused: why });
  }
  return (e.view = [...map.values()]);
}

export const subscribeNotes = (l: () => void): (() => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};

/** The page's notes, oldest first. The same array until something changes (it is a store snapshot). */
export const getPageNotes = (lineage: string): readonly PageNote[] => {
  const e = entries.get(lineage);
  return e ? viewOf(e) : NONE;
};
export const getSaveState = (lineage: string): SaveState => entries.get(lineage)?.state ?? SAVED;

function setState(e: Entry, patch: Partial<SaveState>) {
  const next = { ...e.state, ...patch };
  if (next.saveFailed === e.state.saveFailed && next.loadFailed === e.state.loadFailed) return;
  e.state = next;
  emit();
}

function adopt(e: Entry, doc: PageChangesDoc) {
  // an older answer (a read that was overtaken by a write) is nothing
  if (e.doc && doc.rev < e.doc.rev) return;
  e.doc = doc;
  if (!e.lineUnsaved) e.sentLine = doc.sentLine;
}

/** Still to be written. A note already sent never is: the box would keep it as a draft, and the next Send would repeat it. */
const toWrite = (e: Entry, id: string, op: Op) => !e.refused.has(id) && !op?.sent;
const unwritten = (e: Entry) => [...e.pending].some(([id, op]) => toWrite(e, id, op));
const waiting = (e: Entry) => e.lineUnsaved || e.marks.length > 0 || unwritten(e);

function retryLater(e: Entry, again: () => void) {
  if (e.timer) clearTimeout(e.timer);
  e.timer = setTimeout(() => {
    e.timer = null;
    again();
  }, RETRY_MS[Math.min(e.tries++, RETRY_MS.length - 1)]);
}

/** No answer, or a box that is down or restarting: worth asking again. Anything else is an answer. */
const passing = (status: number | undefined) => status === undefined || status === 502 || status === 503 || status === 504;

async function write(e: Entry): Promise<void> {
  const batch = new Map<string, Op>();
  const set: PageChange[] = [];
  const remove: string[] = [];
  for (const [id, op] of e.pending) {
    if (!toWrite(e, id, op)) continue;
    if (op ? set.length >= SET_MAX : remove.length >= REMOVE_MAX) continue;
    if (op) set.push(toChange(e, op));
    else remove.push(id);
    batch.set(id, op);
    if (e.oneByOne) break;
  }
  if (!batch.size) return;
  for (const id of batch.keys()) e.pending.delete(id);
  e.inflight = batch;
  const back = () => {
    // what was changed again meanwhile wins over what was being written
    const later = e.pending;
    e.pending = new Map([...batch, ...later]);
    e.inflight = new Map();
    e.view = null;
  };
  let answer;
  try {
    answer = await window.api.artifactsPageChangesWrite({ id: e.box!.id, set, remove });
  } catch (err) {
    back();
    const status = (err as { status?: number }).status;
    if (passing(status)) throw err;
    // refused: the whole write was. Alone, the change is the refused one; in company, find it.
    if (batch.size > 1) e.oneByOne = true;
    else e.refused.set([...batch.keys()][0], err instanceof Error ? err.message : String(err));
    changed(e);
    return;
  }
  e.inflight = new Map();
  adopt(e, answer);
  for (const r of answer.refused) {
    const op = batch.get(r.id);
    if (!op || e.pending.has(r.id)) continue;
    if (r.why === "full") {
      e.pending.set(r.id, op);
      e.refused.set(r.id, "This page already has 100 changes waiting. Send them or remove some.");
    } else {
      // changed after it had gone (another device sent it): the new content is a new note
      const id = newChangeId();
      e.pending.set(id, { ...op, id, n: Math.max(0, ...viewOf(e).map((x) => x.n)) + 1, sent: null });
    }
  }
  changed(e);
}

async function mark(e: Entry): Promise<void> {
  if (!e.marks.length && !e.lineUnsaved) return;
  const marks = e.marks.slice(0, SET_MAX);
  const line = e.sentLine?.text ?? "";
  try {
    const doc = await window.api.artifactsPageChangesSent({ id: e.box!.id, sent: marks.map(({ id, rev }) => ({ id, rev })), line });
    e.marks = e.marks.filter((m) => !marks.includes(m));
    e.lineUnsaved = false;
    adopt(e, doc);
  } catch (err) {
    if (passing((err as { status?: number }).status)) throw err;
    console.warn("[page-notes] the box would not mark these as sent:", err);
    e.marks = e.marks.filter((m) => !marks.includes(m));
    e.lineUnsaved = false;
  }
  changed(e);
}

/** Save what is waiting, one request at a time. True when nothing is left but what the box refused. */
export function flushNotes(lineage: string): Promise<boolean> {
  const e = entry(lineage);
  if (!e.box?.keeps) return Promise.resolve(true);
  if (e.running) return e.running;
  if (!waiting(e)) return Promise.resolve(true);
  if (e.timer) clearTimeout(e.timer);
  e.timer = null;
  const run = async (): Promise<boolean> => {
    // (lets one tick's gestures join one write, and `running` be set before anything can finish)
    await null;
    try {
      while (waiting(e)) {
        // writes first: a change edited before it is marked sent has a new revision, and stays a draft
        if (unwritten(e)) await write(e);
        else await mark(e);
      }
      e.tries = 0;
      e.oneByOne = false;
      setState(e, { saveFailed: false });
      return true;
    } catch (err) {
      console.warn("[page-notes] couldn't save; trying again:", (err as { status?: number }).status ?? "no answer");
      setState(e, { saveFailed: true });
      retryLater(e, () => void flushNotes(lineage));
      return false;
    } finally {
      e.running = null;
    }
  };
  return (e.running = run());
}

/** Read the box's copy again (the panel opened, another device changed something, the stream came back). */
export async function readNotes(lineage: string): Promise<void> {
  const e = entry(lineage);
  if (!e.box?.keeps) return;
  try {
    adopt(e, await window.api.artifactsPageChanges({ id: e.box.id }));
    setState(e, { loadFailed: false });
    changed(e);
  } catch (err) {
    console.warn("[page-notes] couldn't load:", (err as { status?: number }).status ?? "no answer");
    setState(e, { loadFailed: true });
    setTimeout(() => entries.get(lineage) === e && e.state.loadFailed && void readNotes(lineage), RETRY_MS[2]);
  }
}

/** Store what the checking frame measured on version `id`; the box decides each outcome. Throws when it could not be saved. */
export async function checkNotes(lineage: string, id: string, results: Found[]): Promise<void> {
  const doc = await window.api.artifactsPageChangesChecked({ id, results });
  const e = entry(lineage);
  adopt(e, doc);
  changed(e);
}

/** The revision this device has of a page's list. */
export const notesRev = (lineage: string): number => entries.get(lineage)?.doc?.rev ?? -1;

export function connectNotes(lineage: string, box: NotesBox): void {
  const e = entry(lineage);
  e.box = box;
  changed(e);
  void readNotes(lineage);
  void flushNotes(lineage);
}

/** Add a note, or replace the one with this number. */
export function putNote(lineage: string, note: PageNote): void {
  const e = entry(lineage);
  const had = viewOf(e).find((x) => (note.id ? x.id === note.id : x.n === note.n));
  const { refused: _refused, ...own } = note;
  const id = note.id ?? had?.id ?? newChangeId();
  e.pending.set(id, { ...own, id });
  e.refused.delete(id);
  changed(e);
  void flushNotes(lineage);
}

export function patchNote(lineage: string, n: number, patch: Partial<Omit<PageNote, "n">>): void {
  const note = getPageNotes(lineage).find((x) => x.n === n);
  // (a note moved to another version takes that version's id when it is saved)
  if (note) putNote(lineage, { ...note, ...(patch.version === undefined ? {} : { on: undefined }), ...patch });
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
  const note = e && viewOf(e).find((x) => x.n === n);
  if (!e || !note?.id) return;
  e.pending.set(note.id, null);
  e.refused.delete(note.id);
  e.marks = e.marks.filter((m) => m.id !== note.id);
  if (note.sent || e.offered.has(n)) e.retired = [...e.retired, n];
  changed(e);
  void flushNotes(lineage);
}

/**
 * These notes, exactly as they were when the bundle was built, went about `version`. A note is marked sent only when it is STILL that revision: one the person changed while the send was in flight stays a
 * pending draft with its new words. `revs`: the box's revision of each, taken before the message went.
 */
export function markSent(lineage: string, bundled: readonly PageNote[], version: number, revs: ReadonlyMap<string, number> = new Map()): void {
  const e = entries.get(lineage);
  if (!e) return;
  for (const was of bundled) {
    const now = viewOf(e).find((x) => x.id === was.id);
    if (!now?.id || sigOf(now) !== sigOf(was)) continue;
    const rev = revs.get(now.id);
    if (e.box?.keeps && rev !== undefined) e.marks.push({ id: now.id, rev, sig: sigOf(now), version });
    else e.pending.set(now.id, { ...now, sent: { version } });
    e.view = null;
  }
  emit();
  void flushNotes(lineage);
}

/** The box's revision of each saved note. */
export const savedRevs = (lineage: string): Map<string, number> => new Map((entries.get(lineage)?.doc?.changes ?? []).map((c) => [c.id, c.rev]));

/** The line the list opens with after a send ("Sent to @dev · task #212 …") and the version it is about: it goes once a newer version exists. */
export const getSentLine = (lineage: string): Entry["sentLine"] => entries.get(lineage)?.sentLine ?? null;
export function setSentLine(lineage: string, line: Entry["sentLine"]): void {
  const e = entry(lineage);
  e.sentLine = line;
  e.lineUnsaved = e.box?.keeps === true;
  emit();
  void flushNotes(lineage);
}

export const resetNotesForTest = (): void => {
  for (const e of entries.values()) if (e.timer) clearTimeout(e.timer);
  entries.clear();
  emit();
};

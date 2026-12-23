// Pinned feedback on a page, wired (HTML artifacts step 4, spec §4.D): adding a note, the person's notes being open, the marks the frame draws, the note being written, and the list of notes. The page panel (`PagePanel.tsx`) draws it; this
// holds the state and the talk with the frame (`pagePins.ts` says what may be said, `pageNotesStore.ts` keeps the notes per page, `pageNotesView.ts` decides the numbers, states and groups).
//
//   - adding and the open list are local to the panel, and never both. The frame is told them and the marks whenever any changes and whenever the page has loaded; it answers with where it found each mark
//     (`placement`). The markers are drawn while the list is open, while adding and while a note is open; the page's own clicks are off only while adding.
//   - a pin (a real click while adding) opens the note being written at the spot. A click on a marked spot that already has a draft opens that draft. "Attach to a spot" turns the next pin into the new place of a note that was not placed.
//   - a jump from the Notes list asks the frame to scroll to the mark; the frame says where it is, and the note opens there. A note opened while the list was open goes back to the list when it is closed (not when
//     a click elsewhere dismissed it).

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import type { ArtifactPage } from "../../shared/workTypes";
import { errText } from "../agents/agentsView";
import { getMantaPreload } from "../preloadAccess";
import { useStore } from "../store";
import type { PageFrameHandle } from "./PageFrame";
import { getPageNotes, getRetiredNumbers, getSentLine, patchNote, putNote, removeNote, subscribeNotes, type NoteVoice, type PageNote } from "./pageNotesStore";
import { askKey, marksFor, nextNumber, noteGroups, noteKey, type Groups, type Spot } from "./pageNotesView";
import type { FrameMessage, PinAnchor, Placement } from "./pagePins";

const NO_SPOTS: Spot[] = [];
let editSeq = 0;
const made = (e: Omit<Edit, "seq">): Edit => ({ ...e, seq: ++editSeq });
/** How long a page that has loaded may stay silent before the panel says it can't take pins. */
export const SILENCE_MS = 1500;

/** The note being written (or, read-only, read) in the popover at a spot. */
export type Edit = {
  /** Which opening of the popover this is: a new pin while one is open is another editor, with its own box. */
  seq: number;
  /** The note already made (a draft to change, or one that was sent: read-only); null for a new one. */
  note: PageNote | null;
  anchor: PinAnchor;
  /** Where the spot is, in the frame's own pixels. */
  x: number;
  y: number;
  /** It was opened while the list was open: closing it goes back there. */
  fromList: boolean;
};

/** Where to go after a note was closed by the person: back to the list it came from, else to the bar's button. */
export type Back = { to: "list" | "button" };

/** Say to the main process that a note is being added or not (its name for it is Comment mode) (the desktop only: the web client has no main process and no link gate to tell). */
function tellMainCommentMode(on: boolean): void {
  const preload = getMantaPreload();
  if (!preload || typeof preload.setPageCommentMode !== "function") return;
  preload.setPageCommentMode(on).catch((e: unknown) => useStore.getState().pushAppToast({ tone: "error", message: `Couldn’t turn the page’s links ${on ? "off" : "back on"} — ${errText(e)}` }));
}

export function usePagePins({ page, frameRef, loaded }: { page: ArtifactPage | undefined; frameRef: RefObject<PageFrameHandle>; /** the page's document has loaded (the frame can be talked to) */ loaded: boolean }) {
  const lineage = page?.lineage ?? "";
  const shown = page?.version ?? 0;
  const latest = page?.versions[0]?.version ?? shown;
  const spots = page?.feedback ?? NO_SPOTS;
  const notes = useSyncExternalStore(subscribeNotes, () => getPageNotes(lineage));
  const sentLine = useSyncExternalStore(subscribeNotes, () => getSentLine(lineage));
  const retired = useSyncExternalStore(subscribeNotes, () => getRetiredNumbers(lineage));

  const [adding, setAdding] = useState(false);
  const [listOpen, setListOpen] = useState(false);
  const [back, setBack] = useState<Back | null>(null);
  const [placement, setPlacement] = useState<Record<string, Placement>>({});
  const [answered, setAnswered] = useState(false);
  const [silent, setSilent] = useState(false);
  const [edit, setEdit] = useState<Edit | null>(null);
  const [attaching, setAttaching] = useState<number | null>(null);
  const [reveal, setReveal] = useState<{ key: string; seq: number } | null>(null);
  const revealSeq = useRef(0);

  // another version is another document: what the last one said about the marks is gone
  const src = page?.url ?? null;
  useEffect(() => {
    setPlacement({});
    setAnswered(false);
    setSilent(false);
  }, [src, shown]);
  // a page that has loaded and never answers can't take pins: the panel says so
  useEffect(() => {
    if (!loaded || answered) return;
    const t = setTimeout(() => setSilent(true), SILENCE_MS);
    return () => clearTimeout(t);
  }, [loaded, answered, src]);

  // Adding is told to the main process FIRST (before the frame hears of it): while it is on, the main process's link gate refuses every link a page asks to open, whatever the page's script does. It goes off
  // with the mode, and when the panel closes. A main process that doesn't take it is said (a toast), never ignored.
  const toldOn = useRef(false);
  useEffect(() => {
    if (adding === toldOn.current) return;
    toldOn.current = adding;
    tellMainCommentMode(adding);
  }, [adding]);
  useEffect(
    () => () => {
      if (toldOn.current) tellMainCommentMode(false);
      toldOn.current = false;
    },
    [],
  );

  const marks = useMemo(() => marksFor({ notes, spots, shown, retired }), [notes, spots, shown, retired]);
  const marksJson = JSON.stringify(marks);
  const marksRef = useRef(marks);
  marksRef.current = marks;
  const show = adding || listOpen || edit !== null;
  // the frame is told the mode, whether to draw and the marks whenever any changes, and once the page has loaded
  useEffect(() => {
    if (!loaded) return;
    frameRef.current?.post({ mantaPins: { mode: adding, show, marks: marksRef.current, ...(reveal ? { reveal } : {}) } });
    if (reveal) setReveal(null);
  }, [frameRef, loaded, adding, show, marksJson, reveal]);

  const live = useRef({ notes, spots, shown, attaching, adding, listOpen, edit, lineage, retired });
  live.current = { notes, spots, shown, attaching, adding, listOpen, edit, lineage, retired };

  const open = useCallback((e: Omit<Edit, "seq" | "fromList">) => {
    const now = live.current;
    setEdit(made({ ...e, fromList: now.listOpen || now.edit?.fromList === true }));
  }, []);

  const onFrame = useCallback(
    (m: FrameMessage) => {
      const now = live.current;
      if (m.kind === "placed") {
        setAnswered(true);
        const next: Record<string, Placement> = {};
        for (const r of m.results) next[r.key] = r.how;
        setPlacement((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
        return;
      }
      if (m.kind === "spot") {
        const note = now.notes.find((n) => noteKey(n.n) === m.key);
        if (note) open({ note, anchor: note.anchor, x: m.x, y: m.y });
        return;
      }
      if (m.kind !== "pin") return;
      const pin = m.pin;
      // a pin: a click while adding, or a spot still waiting for its note asked for while the notes are open (its hollow marker, or its row). Any other is not acted on.
      if (!now.adding) {
        const waiting = pin.anchor.id !== undefined && now.spots.some((s) => s.id === pin.anchor.id) && !now.notes.some((n) => n.anchor.id === pin.anchor.id);
        if (waiting && (now.listOpen || now.edit)) open({ note: null, anchor: pin.anchor, x: pin.x, y: pin.y });
        return;
      }
      if (now.attaching !== null) {
        patchNote(now.lineage, now.attaching, { anchor: pin.anchor, version: now.shown });
        setAttaching(null);
        return;
      }
      const draft = pin.anchor.id !== undefined ? now.notes.find((n) => n.anchor.id === pin.anchor.id && !n.sent) : undefined;
      if (draft) {
        open({ note: draft, anchor: draft.anchor, x: pin.x, y: pin.y });
        return;
      }
      open({ note: null, anchor: pin.anchor, x: pin.x, y: pin.y });
    },
    [open],
  );

  const startAdding = useCallback(() => {
    setAdding(true);
    setAttaching(null);
    setEdit(null);
  }, []);
  const stopAdding = useCallback(() => {
    setAdding(false);
    setAttaching(null);
  }, []);

  /** A note's place in the list was pressed: show the spot (the frame scrolls to it and the note opens there). */
  const jump = useCallback((key: string) => setReveal({ key, seq: ++revealSeq.current }), []);
  const jumpToNote = useCallback((n: number) => jump(noteKey(n)), [jump]);
  const jumpToAsk = useCallback((id: string) => jump(askKey(id)), [jump]);
  const attach = useCallback((n: number) => {
    setAdding(true);
    setEdit(null);
    setAttaching(n);
  }, []);

  /** A click elsewhere dismissed the note: nothing follows. */
  const dismissEdit = useCallback(() => setEdit(null), []);
  /** The person closed the note (Esc, ×, Add note, Remove): back to where it came from. */
  const closeEdit = useCallback(() => {
    const was = live.current.edit;
    if (!was) return;
    setEdit(null);
    setBack({ to: was.fromList ? "list" : "button" });
  }, []);
  const wentBack = useCallback(() => setBack(null), []);
  /**
   * Add the note (or change the draft): it is kept until Send. A number is reused only to change a draft that is STILL a draft: a new note (a pin on a spot that already has a sent or a resolved note, or a draft that
   * was sent while its popover was open) gets a fresh number, and what was sent is kept as it was.
   */
  const saveEdit = useCallback(
    (text: string, voices: NoteVoice[]) => {
      if (!edit) return;
      const current = edit.note ? live.current.notes.find((n) => n.n === edit.note!.n) : undefined;
      const draft = current && !current.sent ? current : undefined;
      const n = draft?.n ?? nextNumber(live.current.spots, live.current.notes, edit.anchor.id, live.current.retired);
      putNote(live.current.lineage, { n, version: draft?.version ?? live.current.shown, anchor: edit.anchor, text, voices, sent: null });
      closeEdit();
    },
    [edit, closeEdit],
  );

  /** Take a note off the page and the list: its marker, its row and the counts follow from the store. */
  const remove = useCallback((n: number) => {
    removeNote(live.current.lineage, n);
    if (live.current.edit?.note?.n === n) closeEdit();
    setAttaching((a) => (a === n ? null : a));
  }, [closeEdit]);

  const groups: Groups = useMemo(() => noteGroups({ notes, spots, shown, latest, placement, retired }), [notes, spots, shown, latest, placement, retired]);
  const drafts = useMemo(() => notes.filter((n) => !n.sent), [notes]);

  return { lineage, shown, latest, spots, notes, retired, remove, adding, startAdding, stopAdding, listOpen, setListOpen, groups, drafts, sentLine, edit, dismissEdit, closeEdit, back, wentBack, saveEdit, onFrame, jumpToNote, jumpToAsk, attach, attaching, silent: silent && !answered };
}

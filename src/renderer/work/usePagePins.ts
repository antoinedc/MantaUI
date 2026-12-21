// Pinned feedback on a page, wired (HTML artifacts step 4, spec §4.D): Comment mode, the marks the frame draws, the note being written, and the list of notes. The page panel (`PagePanel.tsx`) draws it; this
// holds the state and the talk with the frame (`pagePins.ts` says what may be said, `pageNotesStore.ts` keeps the notes per page, `pageNotesView.ts` decides the numbers, states and groups).
//
//   - Comment mode is local to the panel. The frame is told the mode and the marks whenever either changes and whenever the page has loaded; it answers with where it found each mark (`placement`).
//   - a pin (a real click in Comment mode) opens the note being written at the spot; on desktop its picture is taken FIRST, before the popover can cover the spot. A click on a marked spot that already has a draft opens
//     that draft. "Attach to a spot" turns the next pin into the new place of a note that was not placed.
//   - a jump from the Notes list turns Comment mode on (the markers are only drawn in it) and asks the frame to scroll to the mark; the frame says where it is, and the note opens there.

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import type { ArtifactPage } from "../../shared/workTypes";
import { errText } from "../agents/agentsView";
import { getMantaPreload } from "../preloadAccess";
import type { PageFrameHandle } from "./PageFrame";
import { getPageNotes, getSentLine, patchNote, putNote, subscribeNotes, type NoteCrop, type NoteVoice, type PageNote } from "./pageNotesStore";
import { askKey, cropRequest, marksFor, nextNumber, noteGroups, noteKey, type Groups, type Spot } from "./pageNotesView";
import type { FrameMessage, FramePin, PinAnchor, Placement } from "./pagePins";

const NO_SPOTS: Spot[] = [];
let editSeq = 0;
const made = (e: Omit<Edit, "seq">): Edit => ({ ...e, seq: ++editSeq });
/** How long a page that has loaded may stay silent before Comment mode says it can't take pins. */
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
  crop: NoteCrop | null;
  /** Why no picture of the spot was taken, when it should have been. */
  cropError: string | null;
};

/** A sentence for an IPC rejection ("Error invoking remote method '…': Error: <reason>"). */
const reasonOf = (e: unknown): string => errText(e).replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "");

/** The narrow picture of the spot (desktop only; the web client has no bridge). `error` says why none was taken when the desktop could have. */
async function takePicture(pin: FramePin, frame: PageFrameHandle | null): Promise<{ crop: NoteCrop | null; error: string | null }> {
  const preload = getMantaPreload();
  if (!preload || typeof preload.capturePageCrop !== "function") return { crop: null, error: null };
  const view = frame?.rect();
  const area = view ? cropRequest(pin, { w: view.width, h: view.height }) : null;
  if (!area) return { crop: null, error: null };
  try {
    const { jpeg } = await preload.capturePageCrop(area);
    return { crop: { bytes: jpeg, mime: "image/jpeg" }, error: null };
  } catch (e) {
    return { crop: null, error: reasonOf(e) };
  }
}

export function usePagePins({ page, frameRef, loaded }: { page: ArtifactPage | undefined; frameRef: RefObject<PageFrameHandle>; /** the page's document has loaded (the frame can be talked to) */ loaded: boolean }) {
  const lineage = page?.lineage ?? "";
  const shown = page?.version ?? 0;
  const latest = page?.versions[0]?.version ?? shown;
  const spots = page?.feedback ?? NO_SPOTS;
  const notes = useSyncExternalStore(subscribeNotes, () => getPageNotes(lineage));
  const sentLine = useSyncExternalStore(subscribeNotes, () => getSentLine(lineage));

  const [mode, setMode] = useState(false);
  const [placement, setPlacement] = useState<Record<string, Placement>>({});
  const [answered, setAnswered] = useState(false);
  const [silent, setSilent] = useState(false);
  const [edit, setEdit] = useState<Edit | null>(null);
  const [attaching, setAttaching] = useState<number | null>(null);
  const [reveal, setReveal] = useState<{ key: string; seq: number } | null>(null);
  const revealSeq = useRef(0);
  const pinSeq = useRef(0);

  // another version is another document: what the last one said about the marks is gone
  const src = page?.url ?? null;
  useEffect(() => {
    setPlacement({});
    setAnswered(false);
    setSilent(false);
  }, [src, shown]);
  // a page that has loaded and never answers can't take pins: Comment mode says so
  useEffect(() => {
    if (!loaded || answered) return;
    const t = setTimeout(() => setSilent(true), SILENCE_MS);
    return () => clearTimeout(t);
  }, [loaded, answered, src]);

  const marks = useMemo(() => marksFor({ notes, spots, shown }), [notes, spots, shown]);
  const marksJson = JSON.stringify(marks);
  const marksRef = useRef(marks);
  marksRef.current = marks;
  // the frame is told the mode and the marks whenever either changes, and once the page has loaded
  useEffect(() => {
    if (!loaded) return;
    frameRef.current?.post({ mantaPins: { mode, marks: marksRef.current, ...(reveal ? { reveal } : {}) } });
    if (reveal) setReveal(null);
  }, [frameRef, loaded, mode, marksJson, reveal]);

  const live = useRef({ notes, spots, shown, attaching, mode, lineage });
  live.current = { notes, spots, shown, attaching, mode, lineage };

  const open = useCallback((e: Omit<Edit, "seq">) => {
    pinSeq.current++;
    setEdit(made(e));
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
        if (note) open({ note, anchor: note.anchor, x: m.x, y: m.y, crop: note.crop, cropError: null });
        return;
      }
      // a pin: only in Comment mode (the frame sends none otherwise; one that comes anyway is not acted on)
      if (!now.mode) return;
      const pin = m.pin;
      if (now.attaching !== null) {
        patchNote(now.lineage, now.attaching, { anchor: pin.anchor, version: now.shown });
        setAttaching(null);
        return;
      }
      const draft = pin.anchor.id !== undefined ? now.notes.find((n) => n.anchor.id === pin.anchor.id && !n.sent) : undefined;
      if (draft) {
        open({ note: draft, anchor: draft.anchor, x: pin.x, y: pin.y, crop: draft.crop, cropError: null });
        return;
      }
      // the picture is taken before the popover opens, so the popover can't be in it
      const seq = ++pinSeq.current;
      void takePicture(pin, frameRef.current).then(({ crop, error }) => {
        if (seq !== pinSeq.current) return;
        setEdit(made({ note: null, anchor: pin.anchor, x: pin.x, y: pin.y, crop, cropError: error }));
      });
    },
    [frameRef, open],
  );

  const toggle = useCallback(() => {
    setMode((on) => !on);
    setAttaching(null);
    pinSeq.current++;
    setEdit(null);
  }, []);

  /** A note's place in the list was pressed: show the spot (Comment mode on, the frame scrolls to it and the note opens there). */
  const jump = useCallback((key: string) => {
    setMode(true);
    setReveal({ key, seq: ++revealSeq.current });
  }, []);
  const jumpToNote = useCallback((n: number) => jump(noteKey(n)), [jump]);
  const jumpToAsk = useCallback((id: string) => jump(askKey(id)), [jump]);
  const attach = useCallback((n: number) => {
    setMode(true);
    pinSeq.current++;
    setEdit(null);
    setAttaching(n);
  }, []);

  const closeEdit = useCallback(() => {
    pinSeq.current++;
    setEdit(null);
  }, []);
  /** Add the note (or change the draft): it is kept until Send. */
  const saveEdit = useCallback(
    (text: string, voices: NoteVoice[]) => {
      if (!edit) return;
      const n = edit.note?.n ?? nextNumber(live.current.spots, live.current.notes, edit.anchor.id);
      putNote(live.current.lineage, { n, version: edit.note?.version ?? live.current.shown, anchor: edit.anchor, text, voices, crop: edit.crop, sent: null });
      pinSeq.current++;
      setEdit(null);
    },
    [edit],
  );

  const groups: Groups = useMemo(() => noteGroups({ notes, spots, shown, latest, placement }), [notes, spots, shown, latest, placement]);
  const drafts = useMemo(() => notes.filter((n) => !n.sent), [notes]);

  return { lineage, shown, latest, spots, notes, mode, toggle, groups, drafts, sentLine, edit, closeEdit, saveEdit, onFrame, jumpToNote, jumpToAsk, attach, attaching, silent: silent && !answered };
}

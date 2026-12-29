// Pinned feedback on a page, wired (HTML artifacts step 4, spec §4.D): adding a note, the person's notes being open, the marks the frame draws, the note being written, and the list of notes. The page panel (`PagePanel.tsx`) draws it; this
// holds the state and the talk with the frame (`pagePins.ts` says what may be said, `pageNotesStore.ts` keeps the notes per page, `pageNotesView.ts` decides the numbers, states and groups).
//
//   - adding and the open list are local to the panel, and never both. The frame is told them and the marks whenever any changes and whenever the page has loaded; it answers with where it found each mark
//     (`placement`). The markers are drawn while the list is open, while adding and while a note is open; the page's own clicks are off only while adding.
//   - a pin (a real click while adding) opens the note being written at the spot. A click on a marked spot that already has a draft made on the screen showing opens that draft. "Attach to a spot" turns the next pin into the new place of a note that was not placed.
//   - a note on the whole page (left by voice) has no marker: it opens at the page's top. During a voice call `usePageVoice` lets the box show, leave and send notes through the same functions.
//   - a jump from the Notes list asks the frame to scroll to the mark; the frame says where it is, and the note opens there. A note opened while the list was open goes back to the list when it is closed (not when
//     a click elsewhere dismissed it).

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import type { ArtifactPage, ArtifactRow } from "../../shared/workTypes";
import { voiceText } from "../voiceCall/availability";
import { notePageNotes, screenNotes, setPageHost, type DidResult, type PageHost } from "../voiceCall/windowCommands";
import { getSend } from "./pageDraftStore";
import type { PageFrameHandle } from "./PageFrame";
import { getPageNotes, getRetiredNumbers, getSentLine, newChangeId, patchNote, putNote, removeNote, subscribeNotes, type NoteVoice, type PageNote } from "./pageNotesStore";
import type { Target } from "../../shared/pageChanges.mjs";
import { pageToolsOn, type FramePressMessage, type Pressed, type Tool } from "./pageTools";
import { draftFor, noteOn, tellMainCommentMode, withUndo } from "./usePageTools";
import { askedSpots, askKey, frameActions, frameViews, marksFor, nextNumber, noteGroups, verdictsFor, noteKey, sameScreen, screenOfPin, screenWords, valueLabel, type Groups, type Spot } from "./pageNotesView";
import type { FrameMessage, PinAnchor, Placement, Screen } from "./pagePins";
import { sendPageNotes } from "./sendPageNotes";

const NO_SPOTS: Spot[] = [];
/** Under the box's 5 s, so that a note that doesn't open is reported as a failure and not as nothing. */
const OPEN_WAIT_MS = 3000;
let editSeq = 0;
const made = (e: Omit<Edit, "seq">): Edit => ({ ...e, seq: ++editSeq });
/** How long a page that has loaded may stay silent before the panel says it can't take pins. */
export const SILENCE_MS = 1500;

/** What the editing tools say to the notes (`usePageTools.ts`); with them off, `toolbar` is false and nothing changes. */
export type PinTools = { toolbar: boolean; mockup: boolean; tool: Tool; choose: (tool: Tool) => void };

/** The note being written (or, read-only, read) in the popover at a spot. */
export type Edit = {
  /** A mockup's comment: the element it is on, and its change. */
  target?: Target | null;
  comment?: true;
  /** Which opening of the popover this is: a new pin while one is open is another editor, with its own box. */
  seq: number;
  /** The note already made (a draft to change, or one that was sent: read-only); null for a new one. */
  note: PageNote | null;
  anchor: PinAnchor | null;
  /** The screen the note was (or is being) made on. */
  screen?: Screen;
  screenNames?: string[];
  /** What of that screen could not be switched back to, said in the popover. */
  lost?: string;
  /** Where the spot is, in the frame's own pixels. */
  x: number;
  y: number;
  /** It was opened while the list was open: closing it goes back there. */
  fromList: boolean;
};

/** Where to go after a note was closed by the person: back to the list it came from, else to the bar's button. */
export type Back = { to: "list" | "button" };

export function usePagePins({ page, frameRef, loaded, shownId, tools }: { page: ArtifactPage | undefined; frameRef: RefObject<PageFrameHandle>; /** the page's document has loaded (the frame can be talked to) */ loaded: boolean; shownId: string; tools: PinTools }) {
  const { toolbar, mockup, tool } = tools;
  const lineage = page?.lineage ?? "";
  const shown = page?.version ?? 0;
  const latest = page?.versions[0]?.version ?? shown;
  const spots = useMemo(() => askedSpots(page?.feedback ?? NO_SPOTS), [page?.feedback]);
  const notes = useSyncExternalStore(subscribeNotes, () => getPageNotes(lineage));
  const sentLine = useSyncExternalStore(subscribeNotes, () => getSentLine(lineage));
  const retired = useSyncExternalStore(subscribeNotes, () => getRetiredNumbers(lineage));

  const [picking, setAdding] = useState(false);
  // with the toolbar, Comment is the way in and out; on a mockup the tools stop the clicks themselves
  const adding = toolbar ? !mockup && tool === "comment" : picking;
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

  const on = pageToolsOn();
  const latestId = page?.latestId ?? "";
  const answers = page?.answers;
  // what each sent change became on a newer version (empty with the editing tools off)
  const verdicts = useMemo(() => (on ? verdictsFor({ notes, latest, latestId, shownId, mockup, answers }) : new Map<number, never>()), [on, notes, latest, latestId, shownId, mockup, answers]);
  const marks = useMemo(() => marksFor({ notes, spots, shown, retired, verdicts, ...(on ? { findOn: shownId } : {}) }), [notes, spots, shown, retired, verdicts, on, shownId]);
  const marksJson = JSON.stringify(marks);
  const marksRef = useRef(marks);
  marksRef.current = marks;
  const viewsJson = JSON.stringify(frameViews(page?.views));
  const viewsRef = useRef(frameViews(page?.views));
  viewsRef.current = frameViews(page?.views);
  const notesOpen = adding || listOpen || edit !== null;
  const show = mockup || notesOpen;
  // (on a mockup the marks are always drawn, so whether something is open is said by itself)
  const openSaid = mockup ? notesOpen : undefined;
  // the frame is told the mode, whether to draw and the marks whenever any changes, and once the page has loaded
  useEffect(() => {
    if (!loaded) return;
    frameRef.current?.post({ mantaPins: { mode: adding, show, marks: marksRef.current, ...(openSaid === undefined ? {} : { open: openSaid }), ...(viewsRef.current ? { views: viewsRef.current } : {}), ...(reveal ? { reveal } : {}) } });
    if (reveal) setReveal(null);
  }, [frameRef, loaded, adding, show, openSaid, marksJson, viewsJson, reveal]);

  const live = useRef({ notes, spots, shown, attaching, adding, listOpen, edit, lineage, retired, placement, views: page?.views });
  live.current = { notes, spots, shown, attaching, adding, listOpen, edit, lineage, retired, placement, views: page?.views };
  /** The open note has words or a recording that are not added yet (the editor says). */
  const unsaved = useRef(false);

  const open = useCallback((e: Omit<Edit, "seq" | "fromList">) => {
    const now = live.current;
    // a note that exists has its own screen, wherever it is opened from
    const screen = e.note ? { screen: e.note.screen, screenNames: e.note.screenNames } : {};
    setEdit(made({ ...e, ...screen, fromList: now.listOpen || now.edit?.fromList === true }));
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
        // only the choices this note's screen has: a page's other names are nothing
        const lost = (m.failed ?? []).filter((name) => note?.screen?.[name] !== undefined).map((name) => valueLabel(now.views, name, note!.screen![name]));
        if (note) open({ note, anchor: note.anchor, x: m.x, y: m.y, ...(lost.length ? { lost: screenWords(lost) } : {}) });
        return;
      }
      if (m.kind !== "pin") return;
      const pin = m.pin;
      const seen = screenOfPin(pin.screen, now.views);
      // a pin: a click while adding, or a spot still waiting for its note asked for while the notes are open (its hollow marker, or its row). Any other is not acted on.
      if (!now.adding) {
        const waiting = pin.anchor.id !== undefined && now.spots.some((s) => s.id === pin.anchor.id) && !now.notes.some((n) => n.anchor?.id === pin.anchor.id);
        if (waiting && (now.listOpen || now.edit)) open({ note: null, anchor: pin.anchor, x: pin.x, y: pin.y, ...seen });
        return;
      }
      if (now.attaching !== null) {
        patchNote(now.lineage, now.attaching, { anchor: pin.anchor, version: now.shown, screen: seen.screen, screenNames: seen.screenNames });
        setAttaching(null);
        return;
      }
      // an unsent note reopens only on its own screen: elsewhere the same spot gets its own note, so words never go under another screen's name
      const draft = pin.anchor.id !== undefined ? now.notes.find((n) => n.anchor?.id === pin.anchor.id && !n.sent && sameScreen(n.screen, seen.screen)) : undefined;
      if (draft) {
        open({ note: draft, anchor: draft.anchor, x: pin.x, y: pin.y });
        return;
      }
      open({ note: null, anchor: pin.anchor, x: pin.x, y: pin.y, ...seen });
    },
    [open],
  );

  /** Set by an open mockup comment that holds words not added yet. */
  const keepOpen = useRef<(() => void) | null>(null);
  const toolsRef = useRef(tools);
  toolsRef.current = tools;
  /** Comment on a mockup: today's popover at the place the frame says, on the element's change (or a new one), or on the whole mockup. */
  const onComment = useCallback(
    (m: { key?: string; target: Target | null; x: number; y: number }) => {
      const now = live.current;
      const t = toolsRef.current;
      if (!t.mockup || t.tool === "use" || !page) return;
      if (now.attaching !== null && m.target) {
        const seen = screenOfPin(m.target.screen ?? undefined, page.views);
        patchNote(now.lineage, now.attaching, { anchor: m.target.anchor, target: m.target, on: shownId, version: now.shown, screen: seen.screen, screenNames: seen.screenNames });
        setAttaching(null);
        return;
      }
      // another comment is being opened: the words in the open one are kept first
      keepOpen.current?.();
      const stored = getPageNotes(now.lineage);
      const keyed = m.key ? stored.find((n) => n.id === m.key) : undefined;
      if (m.key && !keyed) return;
      const had = keyed ?? (m.target ? draftFor(stored, shownId, m.target) : stored.find((n) => !n.sent && !n.anchor && n.on === shownId));
      const fresh = had ? null : noteOn(now.lineage, page, shownId, m.target);
      const { screen, screenNames } = had ?? fresh!;
      setEdit(made({ note: had ?? null, anchor: had ? had.anchor : fresh!.anchor, target: m.target, comment: true, screen, screenNames, x: m.x, y: m.y, fromList: false }));
    },
    [page, shownId],
  );

  const startAdding = useCallback(() => {
    if (toolsRef.current.toolbar) toolsRef.current.choose("comment");
    setAdding(true);
    setAttaching(null);
    setEdit(null);
  }, []);
  const stopAdding = useCallback(() => {
    if (toolsRef.current.toolbar && toolsRef.current.tool === "comment") toolsRef.current.choose("use");
    setAdding(false);
    setAttaching(null);
  }, []);

  /** A note's place in the list was pressed: show the spot (the frame scrolls to it and the note opens there). */
  const jump = useCallback((key: string) => setReveal({ key, seq: ++revealSeq.current }), []);
  /** A note with no marker to scroll to (the whole page, or not found in this version) opens at the page's top. */
  const openAtTop = useCallback((note: PageNote) => open({ note, anchor: note.anchor, x: 0, y: 14 }), [open]);
  const jumpToNote = useCallback(
    (n: number) => {
      const note = live.current.notes.find((x) => x.n === n);
      if (note && !note.anchor) openAtTop(note);
      else jump(noteKey(n));
    },
    [jump, openAtTop],
  );
  const jumpToAsk = useCallback((id: string) => jump(askKey(id)), [jump]);
  const attach = useCallback((n: number) => {
    if (toolsRef.current.toolbar) toolsRef.current.choose("comment");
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
    (text: string, voices: NoteVoice[], /** the box went away by itself (a click outside): keep the words, move nothing */ dismissed?: boolean) => {
      if (!edit) return;
      const current = edit.note ? live.current.notes.find((n) => (edit.note!.id ? n.id === edit.note!.id : n.n === edit.note!.n)) : undefined;
      const draft = current && !current.sent ? current : undefined;
      const n = draft?.n ?? nextNumber(live.current.spots, live.current.notes, edit.anchor?.id, live.current.retired);
      const { screen, screenNames } = draft ?? edit;
      const line = live.current.lineage;
      const id = draft?.id ?? newChangeId();
      const target = draft?.target ?? edit.target ?? undefined;
      const next: PageNote = {
        id, n, on: draft?.on ?? shownId, version: draft?.version ?? live.current.shown, anchor: draft ? draft.anchor : edit.anchor,
        ...(target ? { target } : {}), ...(draft?.edits ? { edits: draft.edits } : {}), ...(draft?.draw ? { draw: draft.draw } : {}),
        ...(screen ? { screen, screenNames } : {}), text, voices, sent: null,
      };
      withUndo(line, id, () => {
        // a comment left empty is not kept (its edits are)
        if (text || voices.length || next.edits || next.draw) putNote(line, next);
        else if (draft) removeNote(line, draft.n);
      });
      // (only the box these words were in: a newer one may be open already)
      if (dismissed) setEdit((now) => (now?.seq === edit.seq ? null : now));
      else closeEdit();
    },
    [edit, closeEdit, shownId],
  );

  /** Take a note off the page and the list: its marker, its row and the counts follow from the store. */
  const remove = useCallback((n: number) => {
    const note = live.current.notes.find((x) => x.n === n);
    if (note?.id) withUndo(live.current.lineage, note.id, () => removeNote(live.current.lineage, n));
    if (live.current.edit?.note?.n === n) closeEdit();
    setAttaching((a) => (a === n ? null : a));
  }, [closeEdit]);

  /** "Remove" in a mockup's comment takes the words; the element's edits stay (they are removed in the list, or undone). A drawing goes whole. */
  const removeComment = useCallback(
    (n: number) => {
      const note = live.current.notes.find((x) => x.n === n);
      if (!note?.id || !note.edits) return remove(n);
      withUndo(live.current.lineage, note.id, () => putNote(live.current.lineage, { ...note, text: "", voices: [] }));
      closeEdit();
    },
    [remove, closeEdit],
  );

  // the note a voice command asked for is open
  const waiting = useRef<{ n: number; done: (ok: boolean) => void } | null>(null);
  useEffect(() => {
    if (waiting.current && edit?.note?.n === waiting.current.n) waiting.current.done(true);
  }, [edit]);
  /** Opens a note as a click would; false when it didn't open. */
  const openNote = useCallback(
    (n: number): Promise<boolean> => {
      const now = live.current;
      const note = now.notes.find((x) => x.n === n);
      if (!note) return Promise.resolve(false);
      if (now.edit?.note?.n === n) return Promise.resolve(true);
      return new Promise((resolve) => {
        const timer = setTimeout(() => done(false), OPEN_WAIT_MS);
        const done = (ok: boolean) => {
          clearTimeout(timer);
          waiting.current = null;
          resolve(ok);
        };
        waiting.current = { n, done };
        const marked = note.anchor && note.version <= now.shown && (now.placement[noteKey(n)] ?? "none") !== "none";
        if (marked) jump(noteKey(n));
        else openAtTop(note);
      });
    },
    [jump, openAtTop],
  );

  /** A new draft on the open note's (or marked spot's) place, else on the whole page. An open editor is left as it is. */
  const leaveNote = useCallback((text: string): number => {
    const now = live.current;
    const stored = getPageNotes(now.lineage);
    const at = now.edit && (stored.find((x) => x.n === now.edit?.note?.n) ?? now.edit);
    const anchor = at ? at.anchor : null;
    const n = nextNumber(now.spots, stored, anchor?.id, getRetiredNumbers(now.lineage));
    // a note on that place was made on that place's screen
    const screen = at?.screen ? { screen: at.screen, screenNames: at.screenNames } : {};
    putNote(now.lineage, { n, version: now.shown, anchor, ...screen, text, voices: [], sent: null });
    return n;
  }, []);

  const groups: Groups = useMemo(() => {
    const all = noteGroups({ notes, spots, shown, latest, placement, retired, verdicts });
    if (!mockup) return all;
    const older = (n: PageNote) => !n.sent && n.version < shown;
    return { ...all, yours: all.yours.filter((n) => !older(n)), notPlaced: all.notPlaced.filter((n) => !older(n)), madeOn: [...all.yours, ...all.notPlaced].filter(older).sort((a, b) => a.n - b.n) };
  }, [notes, spots, shown, latest, placement, retired, mockup, verdicts]);
  const drafts = useMemo(() => notes.filter((n) => !n.sent && !n.refused), [notes]);

  return { verdicts, lineage, shown, latest, spots, notes, retired, remove, adding, startAdding, stopAdding, listOpen, setListOpen, groups, drafts, sentLine, edit, dismissEdit, closeEdit, back, wentBack, saveEdit, onFrame, jumpToNote, jumpToAsk, attach, attaching, silent: silent && !answered, unsaved, openNote, leaveNote, onComment, removeComment, keepOpen };
}

/**
 * The page for a voice call: registers what the box's page commands do (`windowCommands.ts`) and tells it the notes on screen and which version is shown.
 * `ready`: the page is on screen and can hold notes. `onSent`: what the composer's Send does after a send. `onScreen`: the version on screen, and whether its
 * document has loaded. `press`: ask the page to press one of its controls (`usePageCanvas.ts`).
 */
export function usePageVoice(pins: ReturnType<typeof usePagePins>, o: { row: ArtifactRow | undefined; page: ArtifactPage | undefined; ready: boolean; audioBase: string | null; onSent: () => void; mockup?: boolean; onScreen: { id: string; loaded: boolean }; press: (ask: Omit<FramePressMessage["mantaPress"], "v" | "seq">) => Promise<Pressed | null>; /** takes in what is being typed on a mockup before a send */ settle?: (() => Promise<unknown>) | null }) {
  const latest = useRef({ pins, ...o });
  latest.current = { pins, ...o };

  useEffect(() => {
    if (!o.ready) return;
    const fail = (code: "not_found" | "nothing_there" | "ambiguous" | "failed", message: string): DidResult => ({ ok: false, code, message });
    const host: PageHost = {
      async press(id, press, ageMs) {
        const { pins, page, onScreen } = latest.current;
        const refused = (verdict: Pressed["verdict"]): DidResult => ({ ok: true, data: { verdict } });
        if (onScreen.id !== id) return refused("stale");
        if (pins.unsaved.current) return refused("typing");
        if (!page || !onScreen.loaded) return fail("failed", voiceText().mockupNotReady);
        const answer = await latest.current.press({ ageMs, views: frameViews(page.views) ?? [], actions: frameActions(page.views), press });
        return answer ? { ok: true, data: answer } : fail("failed", voiceText().mockupDidNotAnswer);
      },
      async show(which) {
        const { pins } = latest.current;
        const all = [...getPageNotes(pins.lineage)].sort((a, b) => a.n - b.n);
        if (!all.length) return fail("nothing_there", voiceText().noNotes);
        const current = pins.edit?.note?.n;
        const target =
          which === "first"
            ? all[0]
            : which === "last"
              ? all[all.length - 1]
              : which === "next"
                ? all.find((x) => current === undefined || x.n > current)
                : which === "previous"
                  ? all.filter((x) => current === undefined || x.n < current).pop()
                  : all.find((x) => String(x.n) === which);
        if (!target) return fail("not_found", voiceText().noSuchNote);
        if (target.n !== current && pins.unsaved.current) return fail("ambiguous", voiceText().noteUnsaved);
        if (!(await pins.openNote(target.n))) return fail("failed", voiceText().noteDidNotOpen);
        return { ok: true, data: { n: target.n, text: target.text } };
      },
      async leave(text) {
        return { ok: true, data: { n: latest.current.pins.leaveNote(text) } };
      },
      async send(which) {
        const { row, page, audioBase } = latest.current;
        if (!row || !page) return fail("failed", voiceText().pageNotReady);
        const newest = { id: page.latestId, version: page.versions[0]?.version ?? page.version };
        await latest.current.settle?.();
        let target;
        try {
          target = await window.api.artifactsFeedbackTarget({ id: newest.id });
        } catch (e) {
          console.warn("[voice] couldn't tell where a note goes:", e);
          return fail("failed", voiceText().failed(e));
        }
        // the notes are picked only now, with nothing awaited before the send starts: another send may have gone while the box was asked
        const { pins } = latest.current;
        const all = getPageNotes(pins.lineage);
        const named = which === "all" ? all.filter((x) => !x.sent) : which.map((n) => all.find((x) => x.n === n));
        const chosen = named.filter((x): x is PageNote => x !== undefined);
        if (chosen.length < named.length) return fail("not_found", voiceText().noSuchNote);
        if (chosen.some((x) => x.sent)) return fail("nothing_there", voiceText().alreadySent);
        if (!chosen.length) return fail("nothing_there", voiceText().noNotes);
        // a new note being written has no number yet, so "this note" can't have meant any other
        if (pins.unsaved.current && (!pins.edit?.note || chosen.some((x) => x.n === pins.edit?.note?.n))) return fail("ambiguous", voiceText().noteUnsaved);
        if (getSend(pins.lineage).pending) return fail("failed", voiceText().sendBusy);
        const out = await sendPageNotes({ row, shown: page.version, latest: newest, lineage: pins.lineage, target, spots: pins.spots, audioBase, mockup: latest.current.mockup }, chosen, "");
        if (!out) return fail("failed", voiceText().sendBusy);
        if (!out.ok) return fail("failed", voiceText().sendFailed(out.message));
        latest.current.onSent();
        return { ok: true, data: { count: out.count } };
      },
    };
    setPageHost(host);
    return () => setPageHost(null);
  }, [o.ready]);

  const shownId = o.ready && o.onScreen.loaded ? o.onScreen.id : null;
  const controls = Boolean(o.page?.views?.choices.length || o.page?.views?.actions.length);
  useEffect(() => {
    notePageNotes(o.ready ? { current: pins.edit?.note?.n ?? null, notes: screenNotes(pins.notes), ...(shownId ? { shown: { id: shownId, controls } } : {}) } : null);
  }, [o.ready, pins.edit, pins.notes, shownId, controls]);
  useEffect(() => () => notePageNotes(null), []);
}

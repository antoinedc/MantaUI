// The app's half of the editing tools on a page (visual mockups, spec 2026-12-28-visual-mockups-technical.md P1.2, P1.5): which tool is on, undo and redo, applying what the frame proposes, and saving
// (`pageNotesStore.ts`). The frame proposes; this accepts and sends the list back, and the frame draws from that list. With the switch off (`pageToolsOn`) the frame is told `can: "none"` and nothing here acts.

import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import { CHANGE_CAPS, type Target } from "../../shared/pageChanges.mjs";
import type { ArtifactPage } from "../../shared/workTypes";
import { useBoxCapability } from "../hooks/useBoxCapabilities";
import { getMantaPreload } from "../preloadAccess";
import { useStore } from "../store";
import { errText } from "../agents/agentsView";
import { getSend, subscribeDrafts } from "./pageDraftStore";
import type { PageFrameHandle } from "./PageFrame";
import { connectNotes, flushNotes, getPageNotes, getRetiredNumbers, getSaveState, newChangeId, notesRev, putNote, readNotes, removeNote, subscribeNotes, type PageNote } from "./pageNotesStore";
import { askedSpots, nextNumber, sameScreen, screenOfPin } from "./pageNotesView";
import { pageToolsOn, type FrameChange, type Tool, type ToolMessage, type ToolState } from "./pageTools";
import { usePageCanvas } from "./usePageCanvas";

export const UNDO_MAX = 100;
/** A refusal of typed words this recent is the one a Send or a close has just caused. */
const JUST_REFUSED_MS = 1500;
/** As `usePagePins`: how long a loaded page may stay silent before it is taken for an old box's. */
const SILENCE_MS = 1500;

// ---- undo: only the changes a gesture touched, so it never removes what another device added -------------------------------------------------------------------------
type Step = Array<{ id: string; before: PageNote | null; after: PageNote | null }>;
type History = { undo: Step[]; redo: Step[] };
const histories = new Map<string, History>();
const heard = new Set<() => void>();
const historyOf = (lineage: string): History => histories.get(lineage) ?? { undo: [], redo: [] };
const setHistory = (lineage: string, h: History) => {
  histories.set(lineage, h);
  heard.forEach((l) => l());
};
const subscribeHistory = (l: () => void) => {
  heard.add(l);
  return () => void heard.delete(l);
};
const NO_HISTORY: History = { undo: [], redo: [] };

/** Do something to one note and remember how it was, as one undo step. */
export function withUndo(lineage: string, id: string, act: () => void): void {
  const find = () => getPageNotes(lineage).find((n) => n.id === id) ?? null;
  const before = find();
  act();
  const after = find();
  if (before === after) return;
  setHistory(lineage, { undo: [...historyOf(lineage).undo, [{ id, before, after }]].slice(-UNDO_MAX), redo: [] });
}

export function travel(lineage: string, way: "undo" | "redo"): void {
  const h = historyOf(lineage);
  const step = h[way].at(-1);
  if (!step) return;
  for (const t of step) {
    const now = getPageNotes(lineage).find((n) => n.id === t.id);
    const to = way === "undo" ? t.before : t.after;
    // a change sent meanwhile is the agent's now
    if (now?.sent) continue;
    if (to) putNote(lineage, to);
    else if (now) removeNote(lineage, now.n);
  }
  const other = way === "undo" ? "redo" : "undo";
  setHistory(lineage, { ...h, [way]: h[way].slice(0, -1), [other]: [...h[other], step] });
}

/** Undo ends at Send. */
export const endHistory = (lineage: string): void => setHistory(lineage, NO_HISTORY);
export const resetHistoryForTest = (): void => histories.clear();

/** The draft that already holds this element on this version and screen: at most one change per element (a drawing is its own). */
export const draftFor = (notes: readonly PageNote[], on: string, target: Target): PageNote | undefined =>
  notes.find(
    (n) =>
      !n.sent &&
      !n.draw &&
      n.on === on &&
      n.anchor !== null &&
      sameScreen(n.screen, target.screen ?? undefined) &&
      (target.anchor.id !== undefined ? n.anchor.id === target.anchor.id : n.anchor.id === undefined && n.anchor.path === target.anchor.path),
  );

/** A new, empty note on an element (or, with no target, the whole mockup). */
export function noteOn(lineage: string, page: ArtifactPage, on: string, target: Target | null): PageNote {
  const spots = askedSpots(page.feedback ?? []);
  const seen = screenOfPin(target?.screen ?? undefined, page.views);
  return {
    id: newChangeId(),
    on,
    n: nextNumber(spots, getPageNotes(lineage), target?.anchor.id, getRetiredNumbers(lineage)),
    version: page.version,
    anchor: target?.anchor ?? null,
    ...(target ? { target } : {}),
    ...(seen.screen ? { screen: seen.screen, screenNames: seen.screenNames } : {}),
    text: "",
    voices: [],
    sent: null,
  };
}

const empty = (n: PageNote): boolean => !n.text.trim() && !n.voices.length && !n.edits && !n.draw;

/** Is this gesture one the tool that is on makes? */
const allowed = (tool: Tool, m: Extract<ToolMessage, { kind: "edit" | "mark" | "drop" }>): boolean => {
  if (m.kind === "mark") return tool === m.draw.kind;
  if (m.kind === "drop") return tool === "move";
  return tool === "move" || (tool === "text" && Object.keys(m.set).every((k) => k === "text"));
};

/** Say to the main process that the page's links are off or on (its name for it is Comment mode): the desktop only, the web client has no main process and no link gate to tell. */
export function tellMainCommentMode(on: boolean): void {
  const preload = getMantaPreload();
  if (!preload || typeof preload.setPageCommentMode !== "function") return;
  preload.setPageCommentMode(on).catch((e: unknown) => useStore.getState().pushAppToast({ tone: "error", message: `Couldn’t turn the page’s links ${on ? "off" : "back on"} — ${errText(e)}` }));
}

export function usePageTools({ frameRef, loaded, src, page, shownId, foot }: { frameRef: RefObject<PageFrameHandle>; loaded: boolean; src: string | null; page: ArtifactPage | undefined; /** the artifact id on screen */ shownId: string; foot: number }) {
  const lineage = page?.lineage ?? "";
  const latest = page?.versions[0]?.version ?? page?.version ?? null;
  const old = page !== undefined && page.version !== latest;
  const keeps = useBoxCapability("page-changes-1") === true;
  const notes = useSyncExternalStore(subscribeNotes, () => getPageNotes(lineage));
  const save = useSyncExternalStore(subscribeNotes, () => getSaveState(lineage));
  const sending = useSyncExternalStore(subscribeDrafts, () => getSend(lineage).pending);
  const history = useSyncExternalStore(subscribeHistory, () => histories.get(lineage) ?? NO_HISTORY);

  // the box's copy: read when the panel opens, when another device changed it, and when the stream comes back
  const versions = JSON.stringify(page?.versions.map((v) => [v.id, v.version]) ?? []);
  const connected = useStore((s) => s.connectionState.state === "connected" || s.connectionState.state === "idle");
  useEffect(() => {
    if (!page || !connected) return;
    connectNotes(page.lineage, { id: shownId, versions: page.versions, views: page.views, keeps });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lineage, shownId, versions, keeps, connected]);
  useEffect(() => {
    if (!keeps || !lineage) return;
    return window.api.onPageChanges((hint) => {
      if (hint.lineage === lineage && hint.rev > notesRev(lineage)) void readNotes(lineage);
    });
  }, [keeps, lineage]);
  // closing the panel doesn't stop the queue; opening it again asks at once
  useEffect(() => void (lineage && flushNotes(lineage)), [lineage]);

  // every page load starts with Use on
  const [tool, setTool] = useState<Tool>("use");
  const [ack, setAck] = useState(0);
  const [fault, setFault] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  const [waited, setWaited] = useState(false);
  useEffect(() => {
    setTool("use");
    setAck(0);
    setFault(false);
    setRefusal(null);
    setWaited(false);
  }, [src]);
  useEffect(() => {
    if (!loaded) return;
    const t = setTimeout(() => setWaited(true), SILENCE_MS);
    return () => clearTimeout(t);
  }, [loaded, src]);

  const on = pageToolsOn();
  const changes: FrameChange[] = on
    ? notes
        .filter((n) => !n.sent && !n.refused && n.on === shownId && n.target && (n.edits || n.draw))
        .slice(0, CHANGE_CAPS.unsentPerPage)
        .map((n) => ({ key: n.id!, n: n.n, target: n.target!, edits: n.edits ?? null, draw: n.draw ?? null }))
    : [];
  const state: ToolState = { tool, can: !on ? "none" : sending ? "sending" : old ? "old" : "all", ack, changes };
  const boards = usePageCanvas({ frameRef, loaded, src, latest, foot, state });
  const toolbar = on && boards.canvas !== null;
  const mockup = toolbar && boards.canvas!.boards > 0;

  // the main process is told FIRST (before the frame hears of the tool): while one is on it refuses every link the page asks to open
  const toldOn = useRef(false);
  const choose = useCallback((next: Tool) => {
    const off = next !== "use";
    if (off !== toldOn.current) tellMainCommentMode(off);
    toldOn.current = off;
    setTool(next);
  }, []);
  useEffect(() => {
    if (tool === "use" && toldOn.current) {
      toldOn.current = false;
      tellMainCommentMode(false);
    }
  }, [tool]);
  useEffect(
    () => () => {
      if (toldOn.current) tellMainCommentMode(false);
      toldOn.current = false;
    },
    [],
  );

  const live = useRef({ tool, old, sending, page, shownId, toolbar });
  live.current = { tool, old, sending, page, shownId, toolbar };
  const { settled, pressed } = boards;
  const unkept = useRef(-Infinity);

  const onTool = useCallback(
    (m: Exclude<ToolMessage, { kind: "note" }>) => {
      // a voice press's verdict: whatever the tools' state
      if (m.kind === "pressed") return pressed(m.seq, { verdict: m.verdict, ...(m.choice ? { choice: m.choice } : {}) });
      const now = live.current;
      if (!pageToolsOn() || !now.page) return;
      const line = now.page.lineage;
      if (m.kind === "fault") return setFault(true);
      if (m.kind === "settled") return settled(m.seq);
      if (m.kind === "tool") return choose(now.old && !["use", "hand", "comment"].includes(m.ask) ? "use" : m.ask);
      const editable = !now.old && !now.sending;
      if (m.kind === "step") return editable ? travel(line, m.step) : undefined;
      // accepted or not, it has been dealt with: the frame then draws from the list
      if (m.kind !== "drop") setAck((a) => Math.max(a, m.seq));
      // words typed are never dropped: a newer version or a send that began meanwhile leaves them waiting
      const typed = m.kind === "edit" && Object.keys(m.set).join() === "text";
      if ((!editable && !typed) || !allowed(now.tool, m)) return;
      setRefusal(null);
      const all = getPageNotes(line);
      if (m.kind === "drop") {
        const note = all.find((n) => n.id === m.key && !n.sent && n.draw);
        if (note) withUndo(line, m.key, () => removeNote(line, note.n));
        return;
      }
      const keyed = m.kind === "edit" && m.key ? all.find((n) => n.id === m.key && !n.sent && n.on === now.shownId) : undefined;
      const had = keyed ?? (m.kind === "edit" && !m.set.draw ? draftFor(all, now.shownId, m.target) : undefined);
      if (!had && all.filter((n) => !n.sent).length >= CHANGE_CAPS.unsentPerPage) {
        if (typed) unkept.current = performance.now();
        return setRefusal(`This page already has ${CHANGE_CAPS.unsentPerPage} changes waiting. Send them or remove some.`);
      }
      let next: PageNote = had ?? noteOn(line, now.page, now.shownId, m.target);
      if (m.kind === "mark") next = { ...next, draw: m.draw };
      else {
        const { draw, ...parts } = m.set;
        const edits: Record<string, unknown> = { ...next.edits };
        for (const [k, v] of Object.entries(parts)) {
          if (v === null) delete edits[k];
          else edits[k] = v;
        }
        const { edits: _e, draw: d, ...rest } = next;
        const drawn = draw === undefined ? d : (draw ?? undefined);
        next = { ...rest, target: rest.target ?? m.target, ...(Object.keys(edits).length ? { edits } : {}), ...(drawn ? { draw: drawn } : {}) };
      }
      withUndo(line, next.id!, () => {
        if (!empty(next)) putNote(line, next);
        else if (had) removeNote(line, had.n);
      });
    },
    [choose, settled, pressed],
  );

  // null: nothing can be being typed, so there is nothing to wait for. False: the words could not be kept, and the panel says why.
  const settle =
    mockup && (tool === "move" || tool === "text") // (only these two type in place)
      ? async (): Promise<boolean> => {
          await boards.settle();
          const lost = performance.now() - unkept.current < JUST_REFUSED_MS;
          unkept.current = -Infinity;
          return !lost;
        }
      : null;

  return {
    ...boards,
    settle,
    toolbar,
    mockup,
    /** An old box never answers: today's "Add a note" then. */
    oldBox: on && waited && boards.canvas === null,
    tool,
    choose,
    onTool,
    save,
    fault,
    refusal,
    canUndo: history.undo.length > 0,
    canRedo: history.redo.length > 0,
    undo: () => travel(lineage, "undo"),
    redo: () => travel(lineage, "redo"),
  };
}

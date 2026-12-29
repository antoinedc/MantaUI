// The check of a new version (visual mockups T7b, spec 2026-12-28-visual-mockups-technical.md P1.6): the latest version is loaded once more in a hidden frame, the sent changes are measured there
// (`mantaCheck`), and the box decides what became of each (`artifacts:page-changes-checked`). Nothing is claimed for a page that doesn't answer.

import { createElement, useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { CHANGE_CAPS } from "../../shared/pageChanges.mjs";
import type { ArtifactPage } from "../../shared/workTypes";
import { PageFrame, type PageFrameHandle } from "./PageFrame";
import { checkNotes, getPageNotes, subscribeNotes, type PageNote } from "./pageNotesStore";
import { frameViews } from "./pageNotesView";
import { CHECK_WAIT_MS, checkedFromFrame, pageToolsOn, type CheckJob } from "./pageTools";

export type CheckFailure = "unanswered" | "unsaved";
/** One hidden frame: jobs of one view size. */
type Run = { src: string; seq: number; view: { w: number; h: number }; jobs: CheckJob[]; answered: boolean };
let lastSeq = 0;

/** A sent change made for an older version, not yet looked at on this one: never checked, or still open or not placed on an earlier one. */
export const toCheck = (note: PageNote, latestId: string): boolean =>
  Boolean(note.id && note.target && note.anchor && note.edits && !note.draw && note.sent?.on && note.sent.on !== latestId) &&
  (!note.outcome || (note.outcome.on !== latestId && (note.outcome.result === "open" || note.outcome.result === "gone")));

/** The first hidden frame's worth of jobs: one view size, at most as many as one answer may hold. */
function batch(notes: readonly PageNote[]): { view: Run["view"]; jobs: CheckJob[] } {
  const view = notes[0].target!.view;
  const jobs = notes
    .filter((n) => n.target!.view.w === view.w && n.target!.view.h === view.h)
    .slice(0, CHANGE_CAPS.results)
    .map((n) => ({ id: n.id!, target: { ...n.target!, anchor: n.anchor!, screen: n.screen ?? null }, edits: n.edits! }));
  return { view, jobs };
}

export function usePageCheck({ page, src, shownId, loaded, title }: { page: ArtifactPage | undefined; src: string | null; /** the artifact id on screen */ shownId: string; loaded: boolean; title: string }): { frame: ReactNode; failure: CheckFailure | null } {
  const lineage = page?.lineage ?? "";
  const notes = useSyncExternalStore(subscribeNotes, () => getPageNotes(lineage));
  // only the latest version is measured, and only while it is the one on screen
  const measuring = pageToolsOn() && loaded && src !== null && page !== undefined && shownId === page.latestId;
  const [run, setRun] = useState<Run | null>(null);
  const [failed, setFailed] = useState<{ src: string; why: CheckFailure } | null>(null);
  // each change is asked about once per opening of a version
  const asked = useRef<{ src: string | null; ids: Set<string> }>({ src: null, ids: new Set() });
  const handle = useRef<PageFrameHandle>(null);
  // `inert` doesn't stop the checking page's own script from taking the keys: they are handed back to where they were
  const keys = useRef<HTMLElement | null>(null);
  const giveBack = useCallback(() => {
    const now = document.activeElement as HTMLElement | null;
    if (!now?.classList.contains("wm-pcheck-frame")) return void (keys.current = now);
    now.blur();
    keys.current?.focus({ preventScroll: true });
  }, []);
  const current = run && measuring && run.src === src ? run : null;
  const failure = failed && failed.src === src ? failed.why : null;

  // another version, or a newer one arriving: what was being asked is over, and coming back is a new opening
  useEffect(() => {
    if (measuring) return;
    setRun(null);
    setFailed(null);
    asked.current = { src: null, ids: new Set() };
  }, [measuring]);
  useEffect(() => {
    if (!measuring || current || failure) return;
    if (asked.current.src !== src) asked.current = { src, ids: new Set() };
    const due = notes.filter((n) => toCheck(n, page.latestId) && !asked.current.ids.has(n.id!));
    if (!due.length) return;
    const next = batch(due);
    for (const j of next.jobs) asked.current.ids.add(j.id);
    setRun({ src: src!, seq: ++lastSeq, answered: false, ...next });
  }, [measuring, current, failure, notes, src, page]);

  const waiting = current && !current.answered ? current.seq : null;
  useEffect(() => {
    if (waiting === null) return;
    giveBack();
    // Taken from the app itself (a box being typed in), the window says so and they go straight back. No event says that a frame took them from another frame, so it is also looked at while the check runs.
    const taken = () => setTimeout(giveBack, 0);
    window.addEventListener("blur", taken);
    const watch = setInterval(giveBack, 50);
    const timer = setTimeout(() => {
      giveBack();
      setFailed({ src: src!, why: "unanswered" });
      setRun(null);
    }, CHECK_WAIT_MS);
    return () => {
      window.removeEventListener("blur", taken);
      clearInterval(watch);
      clearTimeout(timer);
    };
  }, [waiting, src, giveBack]);

  if (!current || current.answered) return { frame: null, failure };

  let heard = false;
  const onChecked = (data: unknown) => {
    const results = checkedFromFrame(data, current.seq, current.jobs);
    if (!results || heard) return;
    heard = true;
    giveBack();
    // the frame goes at once; the next one waits for the box to have this answer
    setRun({ ...current, answered: true });
    const gaveUp = (why: CheckFailure) => {
      setFailed({ src: current.src, why });
      setRun(null);
    };
    // (an answer about none of the changes is no answer)
    if (!results.length) return gaveUp("unanswered");
    checkNotes(lineage, shownId, results).then(
      () => setRun((r) => (r?.seq === current.seq ? null : r)),
      (e: unknown) => {
        console.warn("[page-check] the box would not keep what was measured:", (e as { status?: number }).status ?? "no answer");
        gaveUp("unsaved");
      },
    );
  };

  const frame = createElement(
    "div",
    { className: "wm-pcheck", "aria-hidden": true, key: current.seq },
    createElement(PageFrame, {
      ref: handle,
      src: current.src,
      title,
      check: { w: Math.max(1, current.view.w), h: Math.max(1, current.view.h), onChecked },
      onLoad: () => handle.current?.post({ mantaCheck: { v: 1, seq: current.seq, views: frameViews(page!.views) ?? [], jobs: current.jobs } }),
    }),
  );
  return { frame, failure };
}

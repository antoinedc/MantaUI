// The check of a new version (visual mockups T7b, spec 2026-12-28-visual-mockups-technical.md P1.6): the latest version is loaded once more in a hidden frame, the sent changes are measured there
// (`mantaCheck`), and the box decides what became of each (`artifacts:page-changes-checked`). Nothing is claimed for a page that doesn't answer.

import { createElement, useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { CHANGE_CAPS } from "../../shared/pageChanges.mjs";
import type { Found } from "../../shared/pageChanges.mjs";
import type { ArtifactPage, PageViews } from "../../shared/workTypes";
import { PageFrame, type PageFrameHandle } from "./PageFrame";
import { checkNotes, getPageNotes, subscribeNotes, type PageNote } from "./pageNotesStore";
import { frameViews } from "./pageNotesView";
import { CHECK_WAIT_MS, checkedFromFrame, pageToolsOn, type CheckJob } from "./pageTools";

export type CheckFailure = "unanswered" | "unsaved";
/** Deletes claimed on the latest version, to be asked of the version they were made on. */
type Claim = { on: string | undefined; jobs: CheckJob[] };
/**
 * One hidden frame: jobs of one view size. `of` is the latest version's address, which the run belongs to; `src` the address the frame loads: the same one, or with `proof` that of the version
 * the first claim was made on (`proof.results` is what the latest version said).
 */
type Run = { of: string; src: string; views: PageViews | undefined; seq: number; view: { w: number; h: number }; jobs: CheckJob[]; answered: boolean; proof?: { results: Found[]; claims: Claim[] } };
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

/** A delete whose claim the version it was made on did not bear out is left undecided ("Not placed"). */
const unclaimed = (results: Found[], jobs: readonly CheckJob[]): Found[] =>
  results.map((r) => {
    if (!jobs.some((j) => j.id === r.id)) return r;
    const { fewer: _fewer, ...rest } = r;
    return rest;
  });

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
  const current = run && measuring && run.of === src ? run : null;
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
    setRun({ of: src!, src: src!, views: page.views, seq: ++lastSeq, answered: false, ...next });
  }, [measuring, current, failure, notes, src, page]);

  const gaveUp = (of: string, why: CheckFailure) => {
    setFailed({ src: of, why });
    setRun(null);
  };
  /**
   * A part that only shows after a press the page didn't declare is not there on a fresh load of any version, so "it is gone" is claimed only when the version the change was made on, loaded
   * the same way, does not say so too. One claim's version at a time; then the box gets the answer.
   */
  const settle = (done: Run, results: Found[], claims: Claim[]) => {
    const [claim, ...rest] = claims;
    if (!claim) {
      checkNotes(lineage, shownId, results).then(
        () => setRun((r) => (r?.seq === done.seq ? null : r)),
        (e: unknown) => {
          console.warn("[page-check] the box would not keep what was measured:", (e as { status?: number }).status ?? "no answer");
          gaveUp(done.of, "unsaved");
        },
      );
      return;
    }
    const unproven = () => {
      console.warn("[page-check] the version a delete was made on could not be loaded: it is not claimed");
      settle(done, unclaimed(results, claim.jobs), rest);
    };
    if (!claim.on) return unproven();
    window.api.artifactsGet({ id: claim.on }).then((old) => {
      const url = old.availability === "available" ? old.page?.url : null;
      if (!url) return unproven();
      const seq = ++lastSeq;
      // (a run that was dropped meanwhile stays dropped)
      setRun((r) => (r?.seq === done.seq ? { ...done, seq, src: url, views: old.page!.views, jobs: claim.jobs, answered: false, proof: { results, claims } } : r));
    }, unproven);
  };
  /** What a hidden frame answered; null when it didn't in time. */
  const hear = (from: Run, answer: Found[] | null) => {
    giveBack();
    // the frame goes at once; the next one waits for this to be dealt with
    const done = { ...from, answered: true };
    setRun(done);
    if (from.proof) {
      const [claim, ...rest] = from.proof.claims;
      const borneOut = (j: CheckJob) => {
        const found = answer?.find((f) => f.id === j.id);
        return found !== undefined && !found.screenFailed?.length && found.fewer !== true;
      };
      return settle(done, unclaimed(from.proof.results, claim.jobs.filter((j) => !borneOut(j))), rest);
    }
    // (an answer about none of the changes is no answer)
    if (!answer?.length) return gaveUp(from.of, "unanswered");
    const claims = new Map<string | undefined, CheckJob[]>();
    for (const job of from.jobs) {
      if (!job.edits.gone || answer.find((f) => f.id === job.id)?.fewer !== true) continue;
      const on = notes.find((n) => n.id === job.id)?.on;
      claims.set(on, [...(claims.get(on) ?? []), job]);
    }
    settle(done, answer, [...claims].map(([on, jobs]) => ({ on, jobs })));
  };
  const late = useRef(() => {});
  late.current = () => current && hear(current, null);

  const waiting = current && !current.answered ? current.seq : null;
  useEffect(() => {
    if (waiting === null) return;
    giveBack();
    // (no event says that a frame took the keys from another frame, so it is looked at while the check runs)
    const watch = setInterval(giveBack, 50);
    const timer = setTimeout(() => late.current(), CHECK_WAIT_MS);
    return () => {
      clearInterval(watch);
      clearTimeout(timer);
    };
  }, [waiting, giveBack]);

  if (!current || current.answered) return { frame: null, failure };

  let heard = false;
  const onChecked = (data: unknown) => {
    const results = checkedFromFrame(data, current.seq, current.jobs);
    if (!results || heard) return;
    heard = true;
    hear(current, results);
  };

  const frame = createElement(
    "div",
    { className: "wm-pcheck", "aria-hidden": true, key: current.seq },
    createElement(PageFrame, {
      ref: handle,
      src: current.src,
      title,
      check: { w: Math.max(1, current.view.w), h: Math.max(1, current.view.h), onChecked },
      onLoad: () => handle.current?.post({ mantaCheck: { v: 1, seq: current.seq, views: frameViews(current.views) ?? [], jobs: current.jobs } }),
    }),
  );
  return { frame, failure };
}

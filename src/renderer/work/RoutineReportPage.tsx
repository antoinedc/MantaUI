// A routine run's report, as a page (work modes; mockup C `proposal-c-report-page.html`, with the user's changes): the Schedules page with one run selected. The report gets the whole reading column, rendered
// as markdown by the app's own renderer (which sanitises: no raw HTML), with the composer docked under it. There is no list of runs here (Previous / next in the top bar move between them; the schedule's own
// page lists them) and no About (it belongs to the schedule's settings).
//
//   top bar       ← where you came from · Schedules / <schedule> / Run #n · Previous, Next · See transcript (Watch transcript while it runs, Answer when it needs you)
//   header        the schedule's name and line, and its three controls (Active, Change it…, Run now: `ScheduleControls`, the same as the schedule's page)
//   the card      state, title, run line (trigger · start · duration · tokens · told or filed quietly), "Replaces #n you hadn't read", "Folded into #n", summary, the report, the problems, "Sent to the … chat",
//                 "Memory updated · +N lines"
//   the dock      the old composer (`RoutineComposer`: voice and attachments with it): the report and your words go to the project's chat
//
// The read is `routines:run-get`, which also marks a finished run read (the box does it as it answers), asked again on the box's `routines.updated` hint (no polling). A control without its action is not drawn:
// See transcript needs a session and a project to open it in; Answer needs the run's task. Every press ends visibly: a page opens, or a toast says why not.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Routine, RoutineRun, RoutineRunGet, RunPage } from "../../shared/routines";
import { MarkdownBody, MarkdownTablesFocusable } from "../MarkdownBody";
import { nowMs } from "../clock";
import { RoutineComposer } from "../RoutineComposer";
import { sentLine } from "../routineSentLine";
import { useModelCatalog } from "../modelCatalog";
import { errMessage, useAlive, useRoutinesRefetch } from "../routinesData";
import { clockHM, projectLabel } from "../routinesView";
import { WmNavButton } from "../shell/WmNarrow";
import { openFailure } from "../shell/openProject";
import { useStore } from "../store";
import { InlineHtml } from "./InlineHtml";
import { catalogueOf, modelText, type PillTone } from "./projectView";
import { ReadState } from "./ReadState";
import { ScheduleControls } from "./ScheduleControls";
import { Pill } from "./StatusPill";
import { StatusLogo } from "./StatusLogo";
import { openNeedAction } from "./openNeed";
import { ITEM_WORD, itemCounts, memoryLine, noReportLine, replacesRefs, reportState, runLine, runWhen, sortedItems, type ReportState } from "./routineReportView";
import { hasProject, projectSlugOf } from "./routineProject";
import { cadenceWords, lastRunKind, logoOf, runLabel, runState, tellsYou } from "./schedulesView";
import { useRecoveryOn } from "./workModes";

type Loaded = RoutineRunGet;

const PILL_TONE: Record<ReturnType<typeof lastRunKind>, PillTone> = { rep: "you", ok: "idle", fail: "bad", run: "you", queued: "idle", you: "wait", stopped: "idle", none: "idle" };

const ChatGlyph = () => (
  <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
    <path d="M2.5 3.5h11v7h-6l-3 2.5v-2.5h-2z" />
  </svg>
);
export const BackGlyph = () => (
  <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
    <path d="m10 3-5 5 5 5" />
  </svg>
);

/** What opens a run's session: the report page hands over the run, and says where back leads. */
export type OpenRunSession = { slug: string; key: string; sessionId: string; title: string };

export function RoutineReportPage({ runId, backLabel, onBackTo, onOpenSchedules, onOpenSchedule, onOpenSettings, onOpenRun, onOpenSession, onShowWhere, onChanged, onOpenMenu, menuOpen = false }: {
  runId: string;
  /** Where the person came from ("Home", "Ronda"): the back link says it and `onBackTo` goes there. Absent: no back link (the crumbs lead to Schedules). */
  backLabel?: string;
  onBackTo: () => void;
  onOpenSchedules: () => void;
  /** The schedule's own page (its runs). */
  onOpenSchedule: (routineId: string) => void;
  /** Change it…: this routine's settings page. */
  onOpenSettings: () => void;
  /** Another run of this schedule: Previous, Next, a "Replaces #n" or "Folded into #n" link. */
  onOpenRun: (runId: string) => void;
  /** See transcript: the run's session, read-only, in its project's Sessions. */
  onOpenSession: (target: OpenRunSession, run: RoutineRun, routine: Routine) => void;
  /** The "Sent to the … chat" line: the project's conversation at the message. Throws the sentence that says why not. */
  onShowWhere?: (project: string, from: { sessionId: string; messageId: string }) => Promise<void>;
  /** Something the Schedules list and the sidebar's count should pick up. */
  onChanged: () => void;
  onOpenMenu?: () => void;
  menuOpen?: boolean;
}) {
  const alive = useAlive();
  const pushAppToast = useStore((s) => s.pushAppToast);
  const { models } = useModelCatalog();
  const recovery = useRecoveryOn();
  const catalogue = useMemo(() => catalogueOf(models), [models]);
  const [data, setData] = useState<Loaded | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);
  const title = useRef<HTMLHeadingElement>(null);
  const focused = useRef<string | null>(null);
  const changed = useRef(onChanged);
  changed.current = onChanged;

  const load = useCallback(async () => {
    try {
      const r = await window.api.routinesRunGet(runId);
      if (!alive.current || !r) return;
      setData(r);
      setError(null);
    } catch (e) {
      if (alive.current) setError(errMessage(e));
    }
  }, [runId, alive]);
  // another run is another page: its own loading state, and the box's list of unread runs is read again (opening a run marks it read)
  useEffect(() => {
    setData(null);
    setError(null);
    void load().then(() => alive.current && changed.current());
  }, [load, alive]);
  useRoutinesRefetch(() => void load(), null);

  // a page you arrive on starts at its heading (a navigation, not a re-read)
  const shown = data?.run.id ?? null;
  useEffect(() => {
    if (shown != null && focused.current !== shown) {
      focused.current = shown;
      title.current?.focus({ preventScroll: true });
    }
  }, [shown]);

  const top = (extra?: React.ReactNode) => (
    <div className="wm-top wm-top-rr">
      <WmNavButton onOpenMenu={onOpenMenu} menuOpen={menuOpen} />
      {backLabel != null && (
        <>
          <button type="button" className="wm-back" onClick={onBackTo}>
            <BackGlyph />
            {backLabel}
          </button>
          <span className="wm-top-bar" aria-hidden="true">
            |
          </span>
        </>
      )}
      {extra}
    </div>
  );

  if (!data) {
    return (
      <div className="wm-screen wm-rr" data-screen="wm-routine-report">
        {top(
          <nav aria-label="Breadcrumbs" className="wm-crumbs" data-testid="wm-report-crumbs">
            <button type="button" className="wm-link wm-crumb" onClick={onOpenSchedules}>
              Routines
            </button>
          </nav>,
        )}
        <div className="wm-scroll">
          <div className="wm-rr-col">
            <ReadState loading={error == null} error={error} subject="this run’s report" onRetry={() => void load()} />
          </div>
        </div>
      </div>
    );
  }

  const { run, routine, prevRunId, nextRunId, pages = [], pagesError } = data;
  const state = reportState(run);
  const { kind, label: recoveryLabel } = runState(run, recovery);
  const label = recoveryLabel ?? runLabel(run);
  const now = nowMs();
  const inChat = routine.destination.type === "session";
  const canSeeSession = run.sessionID != null && hasProject(run, routine) && state !== "waiting" && typeof window.api.agentsTasks === "function" && typeof window.api.agentsOpenProjectChat === "function";
  const canAnswer = run.jobId != null && typeof window.api.delegateOpenSession === "function";
  // the one button for a run's session: its words say what you will do there
  const transcript: { label: string; primary: boolean; go: () => Promise<void> } | null =
    state === "needs" ? (canAnswer ? { label: "Answer", primary: true, go: () => answer(run) } : null) : canSeeSession ? { label: state === "running" ? "Watch transcript" : "See transcript", primary: false, go: () => seeTranscript(run, routine) } : null;

  async function seeTranscript(r: RoutineRun, rt: Routine): Promise<void> {
    const slug = await projectSlugOf(r, rt);
    onOpenSession({ slug, key: r.jobId ?? r.id, sessionId: r.sessionID as string, title: `${rt.name} · Run #${r.seq}` }, r, rt);
  }
  // the question is answered where the task's own session is (the Needs-you row of a task does the same), not in a read-only view
  async function answer(r: RoutineRun): Promise<void> {
    await openNeedAction({ kind: "job", jobId: r.jobId as string }, () => {});
  }
  const press = async (what: string, go: () => Promise<void>) => {
    if (opening) return;
    setOpening(true);
    try {
      await go();
    } catch (e) {
      pushAppToast({ tone: "error", message: openFailure(what, e) });
    } finally {
      if (alive.current) setOpening(false);
    }
  };
  const transcriptButton = transcript && (
    <button type="button" className={`wm-btn${transcript.primary ? " wm-btn-p" : ""}`} disabled={opening} onClick={() => void press(transcript.label === "Answer" ? "the run’s session" : "the transcript", transcript.go)}>
      {!transcript.primary && <ChatGlyph />}
      {transcript.label}
    </button>
  );

  const sent = sentLine(run);
  const openSentChat = async () => {
    if (!sent?.target || !onShowWhere) return;
    const slug = await projectSlugOf(run, routine);
    await onShowWhere(slug, sent.target);
  };
  const memory = memoryLine(run);
  const replaces = replacesRefs(run);
  const report = run.report;
  const meta = runLine(run, now, modelText(run.model, run.modelAuto, catalogue));
  const items = sortedItems(report?.items);
  // the pages the run delivered, in the card after the summary: the same inline HTML component as a chat snippet (cap, Show all, ⤢), its header saying when the run made it ("numbers as of 09:02")
  const runPages = (
    <>
      {pages.map((p: RunPage) =>
        p.url ? (
          <InlineHtml key={p.id} src={p.url} title={p.title} meta={`numbers as of ${clockHM(p.createdAt)}`} variant="report" without="report" />
        ) : (
          <p key={p.id} className="wm-rpage-fail" role="alert">
            “{p.title}” didn’t load: this box has no address to show pages from. The report is complete without it.
          </p>
        ),
      )}
      {pagesError && (
        <p className="wm-rpage-fail" role="alert">
          {pagesError} The report is complete without them.
        </p>
      )}
    </>
  );

  const heading = (text: string) => (
    <h1 className="wm-rtitle" tabIndex={-1} ref={title} id="wm-rtitle">
      {text}
    </h1>
  );
  const metaEl = (
    <div className="wm-rmeta">
      {meta.map((m, i) => (
        <span key={i}>
          {m}
          {i < meta.length - 1 && (
            <span className="wm-dot" aria-hidden="true">
              {" · "}
            </span>
          )}
        </span>
      ))}
    </div>
  );
  const folded = run.foldedInto && (
    <p className="wm-callout">
      Folded into run #{run.foldedInto.seq}: read that one for the current picture.{" "}
      <button type="button" className="wm-linkb" onClick={() => onOpenRun(run.foldedInto!.id)}>
        Open #{run.foldedInto.seq}
      </button>
    </p>
  );

  function reportBody(s: ReportState): React.ReactNode {
    if (s === "running") {
      return (
        <>
          {heading(`Run #${run.seq} is running`)}
          {metaEl}
          <p className="wm-rstate">
            <StatusLogo state="run" />
            Its report appears here when it files one. {transcriptButton}
          </p>
        </>
      );
    }
    if (s === "needs") {
      return (
        <>
          {heading(run.question ?? "This run is waiting for your answer.")}
          {metaEl}
          <p className="wm-rstate">The run is waiting for your answer in its session. {transcriptButton}</p>
        </>
      );
    }
    if (s === "failed") {
      return (
        <>
          {heading(run.recovery ? label : "The run didn’t finish")}
          {metaEl}
          <p className={recovery ? "wm-rsum" : "wm-rsum wm-bad"}>{noReportLine(run)}</p>
          {folded}
          {transcriptButton && <p className="wm-rstate">{transcriptButton}</p>}
        </>
      );
    }
    if (!report) {
      // waiting in line, stopped, skipped (or a finished run the box has no report for): what the run is, and why it has none
      return (
        <>
          {heading(runLabel(run))}
          {metaEl}
          <p className="wm-rsum">{noReportLine(run) || "This run has no report."}</p>
          {folded}
        </>
      );
    }
    const summary = report.summary.trim();
    const body = report.body.trim();
    return (
      <>
        {heading(report.title)}
        {metaEl}
        {replaces.shown.length > 0 && (
          <p className="wm-callout">
            Replaces{" "}
            {replaces.shown.map((f, i) => (
              <span key={f.id}>
                {i > 0 && ", "}
                <button type="button" className="wm-linkb" onClick={() => onOpenRun(f.id)}>
                  #{f.seq}
                </button>
              </span>
            ))}
            {replaces.more > 0 && ` and ${replaces.more} more`} you hadn’t read.
          </p>
        )}
        {folded}
        {summary !== "" && summary !== body && <p className="wm-rsum">{summary}</p>}
        {runPages}
        {body !== "" && (
          <div className="wm-rmd">
            <MarkdownTablesFocusable.Provider value={true}>
              <MarkdownBody text={report.body} />
            </MarkdownTablesFocusable.Provider>
          </div>
        )}
        {items.length > 0 && (
          <div className="wm-problems" data-testid="wm-report-problems">
            <div className="wm-problems-h">
              <h2>Problems</h2>
              {itemCounts(report.items).map((c) => (
                <span key={c}>{c}</span>
              ))}
            </div>
            <ul className="wm-chips">
              {items.map((i) => (
                <li key={i.key} className={`wm-tone-chip wm-ichip wm-ichip-${i.status}`} data-tone={i.status === "resolved" ? "ok" : i.status === "still-open" ? "wait" : undefined} title={i.detail || i.title}>
                  <span className="wm-ichip-st">{ITEM_WORD[i.status]}</span>
                  <span className="wm-ichip-tt">{i.title}</span>
                </li>
              ))}
            </ul>
          </div>
        )}
        {sent && (
          <div>
            {sent.target && onShowWhere ? (
              <button type="button" className={`wm-sent${sent.failed ? " wm-bad" : ""}`} title="Open that chat at the message" onClick={() => void press("the chat", openSentChat)}>
                <ChatGlyph />
                <span role="status">{sent.text}</span>
              </button>
            ) : (
              <p className={`wm-sent${sent.failed ? " wm-bad" : ""}`}>
                <span role="status">{sent.text}</span>
              </p>
            )}
          </div>
        )}
        {memory && (
          <details className="wm-mem">
            <summary>{memory.text}</summary>
            <pre>
              {memory.added.map((l, i) => (
                <span key={i}>
                  <mark>{l}</mark>
                  {i < memory.added.length - 1 ? "\n" : ""}
                </span>
              ))}
            </pre>
          </details>
        )}
      </>
    );
  }

  return (
    <div className="wm-screen wm-rr" data-screen="wm-routine-report">
      {top(
        <>
          <nav aria-label="Breadcrumbs" className="wm-crumbs" data-testid="wm-report-crumbs">
            <button type="button" className="wm-link wm-crumb" onClick={onOpenSchedules}>
              Routines
            </button>
            <span aria-hidden="true">/</span>
            <button type="button" className="wm-link wm-crumb" onClick={() => onOpenSchedule(routine.id)}>
              {routine.name}
            </button>
            <span aria-hidden="true">/</span>
            <b aria-current="page">Run #{run.seq}</b>
          </nav>
          <div className="wm-top-acts">
            <button type="button" className="wm-btn wm-btn-ghost" disabled={prevRunId == null} onClick={() => prevRunId && onOpenRun(prevRunId)}>
              ‹ Previous
            </button>
            <button type="button" className="wm-btn wm-btn-ghost" disabled={nextRunId == null} onClick={() => nextRunId && onOpenRun(nextRunId)}>
              Next ›
            </button>
            {transcriptButton}
          </div>
        </>,
      )}
      <div className="wm-scroll">
        <div className="wm-rr-head">
          <div>
            <div className="wm-rr-name">{routine.name}</div>
            <div className="wm-rr-sub">
              {inChat ? "Runs inside a chat" : cadenceWords(routine.cron)} · {projectLabel(routine)} · {tellsYou(routine.notify)}
            </div>
          </div>
          <div className="wm-btns wm-rr-btns">
            <ScheduleControls routine={routine} reload={load} onChanged={onChanged} onOpenSettings={onOpenSettings} />
          </div>
        </div>
        <div className="wm-rr-col">
          <article className="wm-card wm-rr-card" aria-labelledby="wm-rtitle" data-testid="wm-report" data-state={state}>
            <div className="wm-rhd">
              <StatusLogo state={logoOf(kind)} />
              <span className="wm-rwhen">
                Run #{run.seq} · {runWhen(run, now)}
              </span>
              <Pill tone={PILL_TONE[kind]} label={label} />
            </div>
            {reportBody(state)}
          </article>
        </div>
        {run.report && <RoutineComposerDock run={run} routine={routine} onSent={() => void load().then(() => alive.current && changed.current())} />}
      </div>
    </div>
  );
}

/** The composer under the report: the old one, docked (it sits outside the report's scroll, as the last item of the page). */
function RoutineComposerDock({ run, routine, onSent }: { run: RoutineRun; routine: Routine; onSent: () => void }) {
  return (
    <div className="wm-rr-dock">
      <RoutineComposer run={run} routine={routine} onSent={onSent} />
    </div>
  );
}

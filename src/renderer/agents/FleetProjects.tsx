// ===== Fleet → Projects overview (docs/superpowers/specs/2026-11-29-fleet-projects-overview.md, mockup projects-overview.html "First version") =====
//
// The decisions card first (docs/superpowers/specs/2026-12-05-fleet-layout-and-chat-cleanup.md §3.1), then each project ONCE as a block of two
// columns (one when the page column is narrow): LEFT the summary — one status (words, from facts), what the box wrote (a TITLE, a SHORT
// SUMMARY, at most one plain outcome sentence from a request, and behind a native "More details" disclosure 3–5 bullets; or, for a summary with
// no title, its one line of text; or a factual line with a state note) — RIGHT the decision card, the open-question line, and "Working now",
// the only place a running task appears: each agent's NAME once, then one line per task (its phrase, how long it has run, Open session).
// Idle projects are one line under "Quiet". No block's size depends on how many requests exist. The page is only about what is current: no
// ended or paused rows are listed here (round 3), so there is no Ended today and no Resume.
//
// The decisions (status, order, lines, counts) are the shared pure builder's (`buildProjectsOverview`); this file only draws them.
// Every class is written out in full: Tailwind only generates what it can read. Layout comes from the list's own width (container
// queries on the page column), never from the window.

import { useEffect, useRef, useState } from "react";
import { AlertCircle, ChevronRight, ExternalLink, RefreshCw } from "lucide-react";
import type { AgentInfo, FleetBudgetPause, FleetProjectWork, FleetTask, ProjectSummaryRefreshResult } from "../../shared/types";
import { AgentBadge } from "../AgentBadge";
import { IconButton } from "../IconButton";
import { SessionDot } from "../SessionRow";
import { relativeAgo } from "../jobProgress";
import { fallbackAgentName, projectFactualLine, runningFor, UNREACHABLE_TITLE, updatedLabel, type DecisionsCard as DecisionsCardView, type ProjectsOverviewView } from "./fleetView";
import { FleetOutcome } from "./FleetOutcome";
import { usableSummary, type Outcome } from "./fleetOutcomes";
import { ChangeBudgetLink } from "../BackgroundStatusLine";
import { budgetLine, idleBecausePaused, noOpenWorkItems, workItemParts, workItemRows, workPartsText, type WorkContext } from "./trackerView";

type Section = ProjectsOverviewView["sections"][number];
type WorkingAgent = Section["working"][number];
type Decision = NonNullable<Section["decision"]>;

export type ProjectsViewProps = {
  overview: ProjectsOverviewView;
  now: number;
  offline: boolean;
  infoOf: (slug: string) => AgentInfo | undefined;
  canOpen: (row: FleetTask) => boolean;
  busyId: string | null;
  onDetails: (key: string) => void;
  onOpen: (row: FleetTask) => void;
  onOpenNeeds: () => void;
  /** The decisions card (null: none waits). Built by the page from the Needs you read alone. */
  decisions: DecisionsCardView | null;
  /** At most one request outcome per project with a block (selectProjectOutcomes); a project not in the map shows none. */
  outcomes: ReadonlyMap<string, Outcome>;
  /**
   * Rewrite one project's summary now (the refresh icon). Resolves when the box has settled it; never throws. Absent: the box (or this client)
   * can't do it, so no icon is drawn.
   */
  onRefreshSummary?: (slug: string) => Promise<ProjectSummaryRefreshResult>;
  /** The background budget's pause, said once at the top (null / absent: nothing is paused, or this box doesn't say). */
  budget?: FleetBudgetPause | null;
  /** The box's running-task cap, and whether every slot is taken (the waiting work items then wait for a free one). */
  full?: boolean;
  cap?: number;
  /** The work items couldn't be read just now: their counts are left out and one line says so. */
  workItemsUnreadable?: boolean;
};

/** One project's status: always words, never colour alone. A decision is the solid red label; "In progress" only while a task runs; open work with nothing running is "Waiting to start". */
function Status({ status }: { status: Section["status"] }) {
  if (status === "waiting") {
    return (
      <span data-testid="fleet-project-status" className="inline-flex min-h-6 items-center gap-[6px] whitespace-nowrap rounded-xs bg-danger px-2 py-[2px] text-meta font-semibold text-on-accent">
        <AlertCircle size={13} aria-hidden="true" className="shrink-0" />
        Waiting on you
      </span>
    );
  }
  const running = status === "in-progress";
  return (
    <span data-testid="fleet-project-status" title={running ? undefined : "Open work items are waiting; no task is running"} className="inline-flex min-h-6 items-center gap-[6px] whitespace-nowrap text-label font-medium text-text">
      <SessionDot status={running ? "run" : "halted"} />
      {running ? "In progress" : "Waiting to start"}
    </span>
  );
}

/** The line at the top while background work is paused: said once for the whole box, with the Settings wording and the link to its card. */
function BudgetLine({ budget, now }: { budget: FleetBudgetPause; now: number }) {
  const line = budgetLine(budget, now);
  if (!line) return null;
  return (
    <div role="status" data-testid="fleet-budget-line" className="mb-5 flex flex-wrap items-baseline gap-x-3 gap-y-1 rounded-md bg-warn-bg px-[14px] py-[10px] text-label leading-[1.45] text-text">
      <span className="flex self-center"><SessionDot status="halted" /></span>
      <span className="min-w-0 flex-[1_1_30ch]">
        <span className="font-semibold">{line.lead}</span> {line.text}
      </span>
      <ChangeBudgetLink />
    </div>
  );
}

/**
 * "Work items" of a project: ONE line of what is true now (zero parts left out), which opens (a native <details>) to one sentence per state:
 * why it waits, until when, who acts. A project that has had work items and has none open says so. The words are trackerView's.
 */
function WorkItems({ slug, work, ctx, nothingRunning }: { slug: string; work: FleetProjectWork | undefined; ctx: WorkContext; nothingRunning: boolean }) {
  const id = `fleet-work-${slug}`;
  if (noOpenWorkItems(work)) {
    return (
      <div data-testid="fleet-work-items" className="mt-4">
        <h3 id={id} className="m-0 mb-1 text-meta font-medium text-text-muted">
          Work items
        </h3>
        <p data-testid="fleet-work-none" className="m-0 flex items-center gap-2 text-label text-text-muted">
          <SessionDot status="ok" />
          No open work items.
        </p>
      </div>
    );
  }
  const parts = workItemParts(work, { nothingRunning });
  if (parts.length === 0) return null;
  return (
    <div data-testid="fleet-work-items" className="mt-4">
      <h3 id={id} className="m-0 mb-1 text-meta font-medium text-text-muted">
        Work items
      </h3>
      <details data-testid="fleet-work-details" className="group">
        <summary
          aria-describedby={id}
          className="-mx-[6px] flex min-h-7 cursor-pointer list-none flex-wrap items-center gap-x-3 gap-y-1 rounded-sm px-[6px] py-[2px] text-label leading-[1.4] text-text hover:bg-fill-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent [&::-webkit-details-marker]:hidden"
        >
          <span className="sr-only">{workPartsText(parts)}. Show what each means.</span>
          <span aria-hidden="true" data-testid="fleet-work-line" className="contents">
            {parts.map((p) => (
              <span key={`${p.dot}:${p.word}`} className="inline-flex items-center gap-[6px] whitespace-nowrap">
                <SessionDot status={p.dot} />
                {p.n != null && (
                  <>
                    <b className="font-semibold tabular-nums text-text">{p.n}</b>{" "}
                  </>
                )}
                {p.word}
              </span>
            ))}
          </span>
          <ChevronRight size={10} aria-hidden="true" className="-ml-1 shrink-0 text-text-muted transition-transform group-open:rotate-90 motion-reduce:transition-none" />
        </summary>
        <div role="list" className="mt-[6px] rounded-md bg-fill px-[14px] py-1">
          {workItemRows(work, ctx).map((r) => (
            <div key={r.title} role="listitem" data-testid="fleet-work-row" className="grid grid-cols-[12px_minmax(0,1fr)] items-start gap-x-[10px] gap-y-[2px] py-[9px] text-label leading-[1.45] [&+&]:border-t [&+&]:border-border-subtle">
              <span className="mt-[6px] flex">
                <SessionDot status={r.dot} />
              </span>
              <span className="whitespace-nowrap font-semibold text-text">
                {r.title} · <span className="tabular-nums">{r.n}</span>
              </span>
              <span className="col-start-2 text-text-muted [text-wrap:pretty]">
                {r.text}
                {r.ids && <span className="mt-[2px] block text-meta tabular-nums text-text-faint">{r.ids}</span>}
              </span>
            </div>
          ))}
        </div>
      </details>
    </div>
  );
}

/** A Quiet row's second line: "Work items: 3 to do · 2 waiting" (nothing at all with none). */
function QuietWork({ work }: { work: FleetProjectWork | undefined }) {
  const parts = workItemParts(work, { nothingRunning: false });
  if (parts.length === 0) return null;
  return (
    <p data-testid="fleet-quiet-work" className="m-0 mt-[2px] text-meta leading-[1.45] text-text-muted">
      Work items:{" "}
      {parts.map((p, i) => (
        <span key={`${p.dot}:${p.word}`}>
          {i > 0 && " · "}
          <span className="font-medium tabular-nums text-text">{p.n}</span> {p.word}
        </span>
      ))}
    </p>
  );
}

function DecisionCard({ decision, now, onOpenNeeds }: { decision: Decision; now: number; onOpenNeeds: () => void }) {
  // a tracked item asks for the user's OK; everything else is a decision (the card is the same)
  const sub = `${decision.who} is waiting for your ${decision.ask === "ok" ? "OK" : "decision"} · ${relativeAgo(now - decision.at)}${decision.more > 0 ? ` · and ${decision.more} more` : ""}`;
  return (
    <button
      type="button"
      data-testid="fleet-decision"
      onClick={onOpenNeeds}
      className="mt-[14px] flex w-full flex-wrap items-center gap-x-4 gap-y-2 rounded-md border border-border bg-bg-soft px-[14px] py-[10px] text-left text-text shadow-sm [border-left:var(--need-edge-w)_solid_var(--danger)] hover:border-border-strong hover:[border-left-color:var(--danger)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
    >
      <span className="min-w-[15rem] flex-1">
        <span className="block break-words text-body font-semibold leading-snug">{decision.title}</span>
        <span className="mt-[2px] block break-words text-label text-text-muted">{sub}</span>
      </span>
      <span className="whitespace-nowrap text-label font-medium text-accent-tx">Review →</span>
    </button>
  );
}

/** The first block of Projects: every decision that waits (up to the card's limit), each with its own Review → into Needs you. */
function DecisionsCard({ card, onOpenNeeds }: { card: DecisionsCardView; onOpenNeeds: () => void }) {
  const review = "m-0 inline-flex min-h-7 items-center whitespace-nowrap rounded-xs border-0 bg-transparent p-0 text-label font-medium text-accent-tx hover:underline hover:underline-offset-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent";
  return (
    <section data-testid="fleet-decisions" aria-labelledby="fleet-decisions-h" className="mb-8 rounded-md border border-border bg-bg-soft px-4 pb-1 pt-3 shadow-sm [border-left:var(--need-edge-w)_solid_var(--danger)]">
      <h2 id="fleet-decisions-h" className="m-0 mb-1 text-prose font-semibold leading-snug text-text">
        {card.heading}
      </h2>
      <ul className="m-0 list-none p-0">
        {card.items.map((d) => (
          <li key={d.id} className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1 border-t border-border-subtle py-3 first:border-t-0">
            <span className="min-w-[15rem] flex-1">
              <span className="block break-words text-body font-medium leading-snug text-text">{d.title}</span>
              <span className="mt-[2px] block break-words text-meta text-text-muted">{d.meta}</span>
            </span>
            <button type="button" onClick={onOpenNeeds} aria-label={`Review: ${d.title}`} className={review}>
              Review →
            </button>
          </li>
        ))}
      </ul>
      {card.more > 0 && (
        <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1 border-t border-border-subtle py-3">
          <span className="text-label text-text-muted">and {card.more} more</span>
          <button type="button" onClick={onOpenNeeds} className={review}>
            Review all →
          </button>
        </div>
      )}
    </section>
  );
}

function Working({ working, emptyText, now, offline, infoOf, canOpen, busyId, onDetails, onOpen }: { working: WorkingAgent[]; emptyText: string } & Pick<ProjectsViewProps, "now" | "offline" | "infoOf" | "canOpen" | "busyId" | "onDetails" | "onOpen">) {
  const off = offline ? UNREACHABLE_TITLE : undefined;
  return (
    <div data-testid="fleet-working" className="mt-3">
      <h3 className="m-0 mb-1 text-meta font-medium text-text-muted">Working now</h3>
      {working.length === 0 ? (
        <p data-testid="fleet-working-none" className="m-0 text-label leading-[1.45] text-text-muted">
          {emptyText}
        </p>
      ) : (
        <ul className="m-0 list-none p-0">
          {working.map((a) => {
            const info = infoOf(a.agentSlug);
            const name = info?.name || a.name || fallbackAgentName(a.agentSlug);
            return (
              <li key={a.agentSlug} data-testid="fleet-working-agent" className="flex items-start gap-[10px] py-[10px] [&+&]:border-t [&+&]:border-border-subtle">
                <span className="mt-px">
                  <AgentBadge size="md" agent={{ name, slug: a.agentSlug, color: info?.color ?? null }} />
                </span>
                <div className="min-w-0 flex-1">
                  <div data-testid="fleet-working-name" className="text-label font-semibold leading-6 text-text">
                    {name}
                  </div>
                  <ul className="m-0 list-none p-0">
                    {a.lines.map((l) => {
                      const key = l.key;
                      // several tasks by one agent: a small dot before each line and the text indented 12 px (the mockup's `.jobs.multi`)
                      const several = a.lines.length > 1;
                      const timer = runningFor(l.startedAt, now);
                      return (
                        <li
                          key={key}
                          data-testid="fleet-working-line"
                          data-row={key}
                          data-marker={several ? "dot" : undefined}
                          className={`mt-[6px] flex flex-wrap items-center gap-x-4 gap-y-[2px] first:mt-0 [@container(min-width:560px)]:flex-nowrap${several ? " relative pl-3 before:absolute before:left-0 before:top-[14px] before:h-[5px] before:w-[5px] before:-translate-y-1/2 before:rounded-full before:bg-text-faint before:content-['']" : ""}`}
                        >
                          <button
                            type="button"
                            onClick={() => onDetails(key)}
                            aria-label={`Details: ${l.text}`}
                            className="m-0 flex min-h-7 min-w-0 max-w-full flex-1 items-start rounded-xs border-0 bg-transparent px-0 py-[5px] text-left text-label leading-snug text-text [overflow-wrap:anywhere] hover:underline hover:decoration-border-strong hover:underline-offset-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
                          >
                            {l.text}
                          </button>
                          <span className="inline-flex items-center gap-2 text-meta tabular-nums text-text-muted">
                            {timer && <span data-testid="fleet-working-timer">{timer}</span>}
                            {canOpen(l.task) && (
                              <IconButton
                                size="sm"
                                label={`Open session: ${l.text}`}
                                title={off ?? (busyId === key ? "Opening…" : "Open session")}
                                icon={<ExternalLink />}
                                disabled={offline || busyId === key}
                                onClick={() => onOpen(l.task)}
                              />
                            )}
                          </span>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

/** "Updated 9 minutes ago" for a project whose stored summary is shown (titled or not); null with nothing stored — the heading row draws it. */
function summaryUpdated(section: Section, now: number): string | null {
  const summary = usableSummary(section.summary);
  return summary?.writtenAt != null && (summary.title || summary.text) ? updatedLabel(summary.writtenAt, now) : null;
}

/**
 * The text Manta wrote for a project. A stored entry with a title (spec §13): the title (a styled paragraph — the project's name stays the
 * section's heading), the short summary, then More details (a native <details>, collapsed unless the user opened it; left out with no
 * bullets). A stored entry with no title (an older box, or written by version 1): its `text`, as v1 drew it. Nothing stored: the factual
 * line with the state note. "Updated …" is not here: it sits at the right end of the project's heading row (round 9).
 */
function SummaryBlock({ section, now, outcome, moreOpen, onMoreToggle }: { section: Section; now: number; outcome: Outcome | null; moreOpen: boolean; onMoreToggle: (open: boolean) => void }) {
  const summary = usableSummary(section.summary);
  const second = outcome ? <FleetOutcome outcome={outcome} now={now} /> : null;
  const agents = new Set(section.running.map((t) => t.agentSlug)).size;
  const fallback = projectFactualLine({ agents, waiting: section.status === "waiting", doneToday: section.finishedToday });
  const stored = summaryUpdated(section, now) != null;
  if (summary?.title && stored) {
    const short = summary.short ?? summary.text ?? "";
    const bullets = (summary.details ?? []).filter((b) => b.trim() !== "");
    return (
      <div data-testid="fleet-summary">
        <p data-testid="fleet-title" className="m-0 mt-3 max-w-[60ch] text-prose font-medium leading-[1.4] text-text [overflow-wrap:anywhere] [text-wrap:balance]">
          {summary.title}
        </p>
        {short && (
          <p data-testid="fleet-short" className="m-0 mt-1 max-w-[72ch] text-body leading-[1.55] text-text-muted [text-wrap:pretty]">
            {short}
          </p>
        )}
        {second}
        {bullets.length > 0 && (
          <details data-testid="fleet-more" open={moreOpen} onToggle={(e) => onMoreToggle(e.currentTarget.open)} className="group mt-1">
            <summary className="inline-flex min-h-6 cursor-pointer list-none items-center gap-1 rounded-xs text-meta font-medium text-accent-tx hover:underline hover:underline-offset-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent [&::-webkit-details-marker]:hidden">
              <ChevronRight size={10} aria-hidden="true" className="shrink-0 transition-transform group-open:rotate-90 motion-reduce:transition-none" />
              More details
            </summary>
            <div className="mb-px mt-[6px] max-w-[72ch] rounded-md bg-fill px-4 py-3">
              <ul className="m-0 list-disc pl-[18px] marker:text-text-faint">
                {bullets.map((b, i) => (
                  <li key={i} className="py-px text-body leading-[1.5] text-text">
                    {b}
                  </li>
                ))}
              </ul>
            </div>
          </details>
        )}
      </div>
    );
  }
  if (summary?.text && stored) {
    return (
      <div data-testid="fleet-summary">
        <p className="m-0 mt-3 max-w-[72ch] text-prose leading-[1.55] text-text [text-wrap:pretty]">{summary.text}</p>
        {second}
      </div>
    );
  }
  const note = summary?.state === "writing" ? "Writing a fresh summary…" : summary?.state === "failed" ? "Couldn’t write a summary just now. Manta tries again in a few minutes." : null;
  return (
    <div data-testid="fleet-summary">
      <p className="m-0 mt-3 max-w-[72ch] text-prose leading-[1.55] text-text-muted [text-wrap:pretty]">
        {fallback}
        {note && <span className="mt-1 block text-meta text-text-muted">{note}</span>}
      </p>
      {second}
    </div>
  );
}

/**
 * The refresh icon after "Updated …": small, muted, as big as that 12px text. While a write runs (this press, or one the box started itself)
 * the icon turns and the button is disabled; under reduced motion it does not turn and the "Writing…" word beside it says so instead.
 */
function RefreshSummary({ busy, offline, withUpdated, onPress }: { busy: boolean; offline: boolean; /** "Updated …" is shown just before: the word follows it after a dot */ withUpdated: boolean; onPress: () => void }) {
  return (
    <span className="inline-flex items-center gap-1">
      {busy && (
        <span data-testid="fleet-summary-writing" className="hidden whitespace-nowrap text-meta text-text-muted motion-reduce:inline">
          {withUpdated ? "· Writing…" : "Writing…"}
        </span>
      )}
      <IconButton
        size="sm"
        label="Refresh summary"
        title={offline ? UNREACHABLE_TITLE : busy ? "Writing a fresh summary…" : "Refresh summary"}
        icon={<RefreshCw className={busy ? "motion-safe:animate-spin" : undefined} />}
        disabled={busy || offline}
        onClick={onPress}
      />
    </span>
  );
}

const sectionWrap = "min-w-0";
/** Round 9: the rule sits above each project, so its name, headline and summary read as one block. */
const ruleAbove = "border-t border-border-subtle pt-5";
/** The first section has no rule when nothing sits above it (right under the page header); anything above it brings it back. */
const bare = "pt-5";
const heading = "m-0 break-words text-title font-semibold tracking-[-0.015em] text-text [overflow-wrap:anywhere]";

export function ProjectsView(props: ProjectsViewProps) {
  const { overview, now, onOpenNeeds } = props;
  // which projects have More details open: kept while the page is open (re-reads don't reset it), never saved
  const [openMore, setOpenMore] = useState<ReadonlySet<string>>(() => new Set());
  const setMore = (slug: string, open: boolean) =>
    setOpenMore((prev) => {
      if (prev.has(slug) === open) return prev;
      const next = new Set(prev);
      if (open) next.add(slug);
      else next.delete(slug);
      return next;
    });
  // the refresh icon: which projects are being rewritten because of a press here, and the reason of the last refusal (until the next press)
  const { onRefreshSummary } = props;
  const [pending, setPending] = useState<ReadonlySet<string>>(() => new Set());
  // `at`: the project's stored summary time when the reason was shown — a newer one (the box wrote it itself) means the reason is out of date
  const [refreshErrors, setRefreshErrors] = useState<Readonly<Record<string, { text: string; at: number }>>>({});
  const writtenAt = useRef<Record<string, number>>({});
  writtenAt.current = Object.fromEntries(overview.sections.map((s) => [s.slug, s.summary?.writtenAt ?? 0]));
  const inFlight = useRef(new Set<string>());
  const refocus = useRef<string | null>(null);
  const pressRefresh = async (slug: string) => {
    if (!onRefreshSummary || inFlight.current.has(slug)) return;
    inFlight.current.add(slug);
    setPending((p) => new Set(p).add(slug));
    setRefreshErrors(({ [slug]: _gone, ...rest }) => rest);
    let res: ProjectSummaryRefreshResult;
    try {
      res = await onRefreshSummary(slug);
    } catch (e) {
      res = { ok: false, error: `Couldn’t refresh the summary: ${e instanceof Error ? e.message : String(e)}` };
    }
    inFlight.current.delete(slug);
    refocus.current = slug;
    setPending((p) => {
      const next = new Set(p);
      next.delete(slug);
      return next;
    });
    if (!res.ok) setRefreshErrors((m) => ({ ...m, [slug]: { text: res.error, at: writtenAt.current[slug] ?? 0 } }));
  };
  // a disabled button drops the keyboard focus: give it back to the icon that was pressed once it can be pressed again
  useEffect(() => {
    const slug = refocus.current;
    if (!slug || pending.has(slug)) return;
    refocus.current = null;
    if (document.activeElement && document.activeElement !== document.body) return;
    const section = [...document.querySelectorAll<HTMLElement>('[data-testid="fleet-project"]')].find((el) => el.dataset.project === slug);
    section?.querySelector<HTMLElement>('button[aria-label="Refresh summary"]:not(:disabled)')?.focus();
  }, [pending]);
  const workCtx: WorkContext = { budget: props.budget ?? null, full: props.full === true, cap: props.cap ?? 0, now };
  // the reason a project has nobody working comes first: the box-wide pause of background work, else the decision it waits on
  const idleEmptyText = (s: Section) => {
    const why = idleBecausePaused(s.project?.items?.work, workCtx);
    if (why) return `Nobody is working on ${s.name} right now — ${why}`;
    return s.status === "waiting" ? `Nobody is working on ${s.name} right now — it’s waiting on your decision.` : `Nobody is working on ${s.name} right now.`;
  };
  const working = { now, offline: props.offline, infoOf: props.infoOf, canOpen: props.canOpen, busyId: props.busyId, onDetails: props.onDetails, onOpen: props.onOpen };
  return (
    <>
      {props.budget && <BudgetLine budget={props.budget} now={now} />}
      {props.workItemsUnreadable && (
        <div role="status" data-testid="fleet-work-unreadable" className="mb-5 flex items-baseline gap-x-3 rounded-md bg-fill px-[14px] py-[10px] text-label leading-[1.45] text-text">
          <span className="flex self-center">
            <SessionDot status="default" />
          </span>
          <span>Couldn’t read work items just now, so their counts are left out until the next refresh.</span>
        </div>
      )}
      {props.decisions && <DecisionsCard card={props.decisions} onOpenNeeds={onOpenNeeds} />}

      {overview.empty ? (
        <div data-testid="fleet-empty" className="max-w-[540px] pb-2 pt-4">
          <h2 className="m-0 mb-1 text-body font-semibold tracking-[-0.01em] text-text">No project is active</h2>
          <p className="m-0 text-body leading-normal text-text-muted">Nothing is running and nothing is waiting for you. Ask Manta for something in a chat, or mention an agent with @. Projects show up here while work is going on.</p>
        </div>
      ) : (
        <div className="flex flex-col gap-4">
          {overview.sections.map((s, i) => {
            const id = `fleet-p-${s.slug}`;
            const updated = summaryUpdated(s, now);
            return (
              <section key={s.slug} data-testid="fleet-project" data-project={s.slug} aria-labelledby={id} className={`${sectionWrap} ${i === 0 ? bare : ruleAbove}`}>
                <div className="flex flex-wrap items-center gap-x-3 gap-y-[6px]">
                  <h2 id={id} className={heading}>
                    {s.name}
                  </h2>
                  <Status status={s.status} />
                  {(updated || onRefreshSummary) && (
                    <span className="ml-auto inline-flex items-center gap-1">
                      {updated && (
                        <span data-testid="fleet-summary-by" className="whitespace-nowrap text-meta tabular-nums text-text-muted">
                          {updated}
                        </span>
                      )}
                      {onRefreshSummary && <RefreshSummary busy={pending.has(s.slug) || s.summary?.state === "writing"} offline={props.offline} withUpdated={updated != null} onPress={() => void pressRefresh(s.slug)} />}
                    </span>
                  )}
                </div>
                {refreshErrors[s.slug] && (s.summary?.writtenAt ?? 0) <= refreshErrors[s.slug].at && (
                  <p role="alert" data-testid="fleet-summary-refresh-error" className="m-0 mt-2 break-words text-meta text-danger">
                    {refreshErrors[s.slug].text}
                  </p>
                )}
                <div data-testid="fleet-body" className="grid grid-cols-1 gap-x-12 gap-y-3 [@container(min-width:720px)]:grid-cols-2">
                  <div className="min-w-0">
                    <SummaryBlock section={s} now={now} outcome={props.outcomes.get(s.slug) ?? null} moreOpen={openMore.has(s.slug)} onMoreToggle={(open) => setMore(s.slug, open)} />
                    <WorkItems slug={s.slug} work={s.project?.items?.work} ctx={workCtx} nothingRunning={!props.budget} />
                  </div>
                  <div data-testid="fleet-side" className="min-w-0 [container-type:inline-size]">
                    {s.decision && <DecisionCard decision={s.decision} now={now} onOpenNeeds={onOpenNeeds} />}
                    {s.question && (
                      <p data-testid="fleet-question" className="m-0 mt-4 flex items-start gap-2 text-label leading-[1.45] text-text-muted">
                        <span aria-hidden="true" className="mt-[6px] h-2 w-2 shrink-0 rounded-full bg-accent" />
                        <span>
                          Open question, work carries on: {s.question.text}{" "}
                          <button type="button" onClick={onOpenNeeds} className="m-0 inline-flex min-h-7 items-center whitespace-nowrap rounded-xs border-0 bg-transparent p-0 text-label font-medium text-accent-tx hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent">
                            Answer →
                          </button>
                        </span>
                      </p>
                    )}
                    <Working
                      working={s.working}
                      emptyText={idleEmptyText(s)}
                      {...working}
                    />
                  </div>
                </div>
              </section>
            );
          })}
          {overview.unassigned && (
            <section data-testid="fleet-project-none" aria-labelledby="fleet-p-none" className={`${sectionWrap} ${overview.sections.length === 0 ? bare : ruleAbove}`}>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-[6px]">
                <h2 id="fleet-p-none" className={heading}>
                  Not in a project
                </h2>
              </div>
              <p data-testid="fleet-factual" className="m-0 mt-3 max-w-[72ch] text-prose leading-[1.55] text-text-muted">
                {projectFactualLine({ agents: new Set(overview.unassigned.running.map((t) => t.agentSlug)).size, waiting: false, doneToday: 0 })}
              </p>
              <Working working={overview.unassigned.working} emptyText="" {...working} />
            </section>
          )}
        </div>
      )}

      {overview.quiet.length > 0 && (
        <section data-testid="fleet-quiet" aria-labelledby="fleet-quiet-h" className="mt-10">
          <div className="mb-2 flex flex-wrap items-baseline gap-x-[10px]">
            <h2 id="fleet-quiet-h" className="m-0 text-body font-semibold tracking-[-0.01em] text-text">
              Quiet
            </h2>
          </div>
          <ul className="m-0 list-none border-t border-border-subtle p-0">
            {overview.quiet.map((r) => (
              <li key={r.slug} data-testid="fleet-quiet-row" data-project={r.slug} className="grid gap-x-4 gap-y-[2px] border-b border-border-subtle py-[10px] [grid-template-columns:minmax(0,1fr)] [@container(min-width:560px)]:items-baseline [@container(min-width:560px)]:[grid-template-columns:180px_minmax(0,1fr)_auto]">
                <span className="break-words text-body font-semibold text-text">{r.name}</span>
                <span className="min-w-0">
                  <span className="text-label leading-[1.45] text-text-muted">{r.text}</span>
                  <QuietWork work={r.items?.work} />
                </span>
                {r.at != null && <span className="whitespace-nowrap text-meta text-text-muted">{relativeAgo(now - r.at)}</span>}
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}

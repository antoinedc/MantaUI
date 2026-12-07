// ===== Fleet rows (docs/superpowers/specs/2026-11-28-fleet-redesign.md §3, mockup v10) =====
//
// A running row is `title | agent (Projects view) or project (Agents view) | status | Open session`; an Ended today row is
// `title + agent · project · when + one sentence | outcome badge | Open session`, with the badge in the SAME column as the running
// rows' status so the two sections line up. The columns come from the list's own width (container queries on the page column:
// stacked under 560 px, three columns from 560, four from 850), never from the window.
//
// Every class below is written out in full: Tailwind only generates what it can read.

import { ChevronRight } from "lucide-react";
import type { ReactNode } from "react";
import type { AgentInfo, FleetEnded, FleetTask } from "../../shared/types";
import { AgentBadge } from "../AgentBadge";
import { Spinner } from "../BackgroundCards";
import { relativeAgo } from "../jobProgress";
import { itemLineOf } from "./trackerView";
import { endedBadge, fallbackAgentName, groupSummary, isTaskRow, rowKey, statusView, UNREACHABLE_TITLE, type BadgeTone, type FleetBy, type TaskGroup } from "./fleetView";

/** "For #14 · Second confirmation email" under a running row's line (docs/screens/tracker/design.md §2); nothing for a task that isn't for an item. */
function ItemLine({ task }: { task: FleetTask }) {
  const line = itemLineOf(task);
  if (!line) return null;
  return (
    <p data-testid="fleet-task-item" className="m-0 mt-1 flex min-w-0 gap-1 text-meta leading-[1.45] text-text-muted">
      <span className="shrink-0">
        For <span className="font-medium tabular-nums text-text">#{line.number}</span>
      </span>
      {line.title && (
        <>
          <span aria-hidden="true" className="shrink-0">·</span>
          <span className="truncate" title={line.title}>{line.title}</span>
        </>
      )}
    </p>
  );
}

/** A running row: three areas in a stack, three columns from 560 px, four from 850 px. */
const TASK_ROW =
  "grid items-center gap-x-3 gap-y-1 border-b border-border-subtle py-3 " +
  "[grid-template-columns:minmax(0,1fr)_auto] [grid-template-areas:'tt_tt'_'who_who'_'stat_acts'] " +
  "[@container(min-width:560px)]:items-start [@container(min-width:560px)]:gap-x-4 " +
  "[@container(min-width:560px)]:[grid-template-columns:minmax(0,1fr)_184px] [@container(min-width:560px)]:[grid-template-areas:'tt_stat'_'who_acts'] " +
  "[@container(min-width:850px)]:gap-x-5 " +
  "[@container(min-width:850px)]:[grid-template-columns:minmax(0,1fr)_160px_230px_200px] [@container(min-width:850px)]:[grid-template-areas:'tt_who_stat_acts']";

/** An Ended today row: its badge sits where the running rows' status sits. */
const ENDED_ROW =
  "grid items-center gap-x-3 gap-y-1 border-b border-border-subtle py-3 " +
  "[grid-template-columns:minmax(0,1fr)_auto] [grid-template-areas:'body_body'_'badge_acts'] " +
  "[@container(min-width:560px)]:items-start [@container(min-width:560px)]:gap-x-4 " +
  "[@container(min-width:560px)]:[grid-template-columns:minmax(0,1fr)_184px] [@container(min-width:560px)]:[grid-template-areas:'body_badge'_'body_acts'] " +
  "[@container(min-width:850px)]:gap-x-5 " +
  "[@container(min-width:850px)]:[grid-template-columns:minmax(0,1fr)_160px_230px_200px] [@container(min-width:850px)]:[grid-template-areas:'body_body_badge_acts']";

/** The row whose Details are open: the active fill, running 12px past the row on each side (the text does not move). */
const SELECTED = "bg-fill-active shadow-[-12px_0_0_var(--fill-active),12px_0_0_var(--fill-active)]";

/** The actions: right-aligned, except in the 560–849 px band where they sit under the status, lined up with its text. */
const ACTS = "flex flex-nowrap items-center justify-end [@container(min-width:560px)_and_(max-width:849px)]:justify-start [@container(min-width:560px)_and_(max-width:849px)]:-ml-2";

/** The bordered secondary button of a row (Resume). */
export const SECONDARY_BTN =
  "inline-flex h-[30px] items-center rounded-sm border border-border bg-bg-soft px-3 text-label font-medium text-text shadow-sm hover:bg-fill-hover focus-visible:outline-2 focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-50";

const TITLE_BTN =
  "m-0 flex min-h-6 max-w-full items-center rounded-xs border-0 bg-transparent p-0 text-left text-body font-medium text-text hover:underline hover:decoration-border-strong hover:underline-offset-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent";

/** A group heading ("Ended today", a project, an agent): a small section label, a step below the row titles under it. */
const SECTION_LABEL = "m-0 flex items-center gap-2 break-words text-meta font-semibold uppercase tracking-wider text-text-muted [overflow-wrap:anywhere]";

/** The dot of a status, or — while something is in progress — the app's own running spinner. `centered`: the caller centres it on its line. */
export const StatusLead = ({ tone, centered = false }: { tone: "ok" | "idle" | "bad"; centered?: boolean }) =>
  tone === "ok" ? (
    <span aria-hidden="true" className={`${centered ? "" : "mt-[4px]"} inline-flex shrink-0`}>
      <Spinner />
    </span>
  ) : (
    <span aria-hidden="true" className={`${centered ? "" : "mt-[5px]"} mx-px h-2 w-2 shrink-0 rounded-full ${tone === "bad" ? "bg-danger" : "bg-text-faint"}`} />
  );

const BADGE_TONE: Record<BadgeTone, string> = {
  ok: "bg-ok-bg text-ok shadow-[inset_0_0_0_1px_var(--ok)]",
  bad: "bg-danger-bg text-danger shadow-[inset_0_0_0_1px_var(--danger)]",
  cut: "bg-warn-bg text-warn shadow-[inset_0_0_0_1px_var(--warn)]",
  neutral: "bg-fill-active text-text-muted shadow-[inset_0_0_0_1px_var(--border-strong)]",
};

/** The agent's name beside its badge (the Projects view's second column). */
export const AgentWho = ({ info, slug }: { info: AgentInfo | undefined; slug: string }) => (
  <span className="flex min-w-0 items-center gap-2">
    <AgentBadge size="sm" agent={{ name: info?.name || fallbackAgentName(slug), slug, color: info?.color ?? null }} />
    <span className="truncate">{info?.name || fallbackAgentName(slug)}</span>
  </span>
);

const ActionButton = ({ onClick, disabled, title, label, children, accent = true }: { onClick: () => void; disabled?: boolean; title?: string; label: string; children: ReactNode; accent?: boolean }) => (
  <button
    type="button"
    onClick={onClick}
    disabled={disabled}
    title={title}
    aria-label={label}
    className={`inline-flex min-h-7 items-center whitespace-nowrap rounded-sm border-0 bg-transparent px-2 text-label font-medium hover:bg-fill-hover focus-visible:outline-2 focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-50 ${accent ? "text-accent-tx" : "text-text-muted hover:text-text"}`}
  >
    {children}
  </button>
);

export function TaskRow({
  task,
  by,
  info,
  now,
  selected,
  offline,
  resumeBlocked,
  openBusy,
  canOpen,
  actionBusy,
  error,
  onDetails,
  onOpen,
  onResume,
  onRetryStop,
}: {
  task: FleetTask;
  by: FleetBy;
  info: AgentInfo | undefined;
  now: number;
  /** Its Details are open. */
  selected: boolean;
  offline: boolean;
  resumeBlocked: string | null;
  openBusy: boolean;
  canOpen: boolean;
  actionBusy: boolean;
  error: { kind: "stop" | "resume"; text: string } | null;
  onDetails: (key: string) => void;
  onOpen: (task: FleetTask) => void;
  onResume: (task: FleetTask) => void;
  onRetryStop: (task: FleetTask) => void;
}) {
  const status = statusView(task, now);
  const off = offline ? UNREACHABLE_TITLE : undefined;
  const key = rowKey(task);
  // a row that is a job is resumed itself; a chat row's paused jobs carry their own Resume in Details
  const paused = task.status === "paused-by-you" && isTaskRow(task);
  return (
    <li data-testid="fleet-task-row" data-row={key} data-job={task.jobId} data-status={task.status} data-selected={selected ? "" : undefined} className={`${TASK_ROW} ${selected ? SELECTED : ""}`}>
      {/* the whole text block opens Details (the line under the title is what a user reads and presses); the title button stays the keyboard / screen-reader control */}
      <div className="min-w-0 cursor-pointer [grid-area:tt]" onClick={() => onDetails(key)}>
        <button type="button" title={task.title} aria-label={`Details: ${task.title}`} aria-current={selected ? "true" : undefined} className={TITLE_BTN}>
          <span className="line-clamp-2 overflow-hidden break-words">{task.title}</span>
        </button>
        {task.oneLiner ? (
          <p data-testid="fleet-task-line" className="m-0 mt-[2px] line-clamp-2 break-words text-label leading-snug text-text-muted">
            {task.oneLiner}
          </p>
        ) : null}
        <ItemLine task={task} />
      </div>
      <div className="flex min-w-0 items-center gap-2 text-label text-text-muted [grid-area:who] [@container(min-width:850px)]:pt-[3px]" data-testid="fleet-task-who">
        {by === "projects" ? <AgentWho info={info} slug={task.agentSlug} /> : <span className="truncate">{task.projectName ?? "No project"}</span>}
      </div>
      <div className="mt-1 flex min-w-0 items-start gap-2 text-label [grid-area:stat] [@container(min-width:560px)]:mt-[2px]" data-testid="fleet-task-status">
        <StatusLead tone={status.tone} />
        <span className="min-w-0">
          <span className="block text-text">{status.label}</span>
          {status.sub && <span className="block text-meta text-text-muted">{status.sub}</span>}
        </span>
      </div>
      <div data-testid="fleet-task-acts" className={`${ACTS} gap-[2px] [grid-area:acts]`}>
        {paused && (
          <button
            type="button"
            onClick={() => onResume(task)}
            disabled={offline || actionBusy || resumeBlocked != null}
            title={off ?? resumeBlocked ?? undefined}
            aria-label={`Resume: ${task.title}`}
            className={SECONDARY_BTN}
          >
            {actionBusy ? "Resuming…" : "Resume"}
          </button>
        )}
        {canOpen && (
          <ActionButton label={`Open session: ${task.title}`} onClick={() => onOpen(task)} disabled={offline || openBusy} title={off}>
            {openBusy ? "Opening…" : "Open session"}
          </ActionButton>
        )}
      </div>
      {error && (
        <div role="alert" data-testid="fleet-task-error" className="mt-1 flex flex-wrap items-start gap-2 rounded-sm bg-danger-bg px-2 py-1 text-meta text-text [grid-column:1/-1]">
          <span className="min-w-[10rem] flex-1 break-words">
            <b className="font-semibold text-danger">{error.kind === "stop" ? "Couldn’t stop it." : "Couldn’t resume it."}</b> {error.text}
          </span>
          {error.kind === "stop" && (
            <ActionButton label={`Try stopping again: ${task.title}`} onClick={() => onRetryStop(task)} disabled={offline} title={off}>
              Try again
            </ActionButton>
          )}
        </div>
      )}
    </li>
  );
}

export function EndedRow({
  task,
  info,
  now,
  selected,
  offline,
  openBusy,
  canOpen,
  onDetails,
  onOpen,
}: {
  task: FleetEnded;
  info: AgentInfo | undefined;
  now: number;
  /** Its Details are open. */
  selected: boolean;
  offline: boolean;
  openBusy: boolean;
  canOpen: boolean;
  onDetails: (key: string) => void;
  onOpen: (task: FleetEnded) => void;
}) {
  const badge = endedBadge(task.outcome);
  const off = offline ? UNREACHABLE_TITLE : undefined;
  return (
    <li data-testid="fleet-ended-row" data-row={rowKey(task)} data-job={task.jobId} data-outcome={task.outcome} data-selected={selected ? "" : undefined} className={`${ENDED_ROW} ${selected ? SELECTED : ""}`}>
      <div data-testid="fleet-ended-body" className="min-w-0 [grid-area:body]">
        <button type="button" onClick={() => onDetails(rowKey(task))} title={task.title} aria-label={`Details: ${task.title}`} aria-current={selected ? "true" : undefined} className={TITLE_BTN}>
          <span className="line-clamp-2 overflow-hidden break-words">{task.title}</span>
        </button>
        <div className="m-0 mt-[2px] text-label leading-snug text-text-muted">{task.sentence}</div>
        {task.stillRunning && (
          <div data-testid="fleet-ended-still-running" className="m-0 mt-[2px] break-words text-label leading-snug text-text-muted">
            {task.stillRunning}
          </div>
        )}
        <div className="mt-1 break-words text-meta leading-[1.6] text-text-muted">
          <span className="inline-flex items-center gap-2 align-middle font-normal">
            <AgentBadge size="sm" agent={{ name: info?.name || fallbackAgentName(task.agentSlug), slug: task.agentSlug, color: info?.color ?? null }} />
            {info?.name || fallbackAgentName(task.agentSlug)}
          </span>
          <span>
            {" "}
            · {task.projectName ?? "No project"} · {relativeAgo(now - task.endedAt)}
          </span>
        </div>
      </div>
      <div className="[grid-area:badge]">
        <span data-testid="fleet-ended-badge" className={`inline-flex min-h-[22px] items-center whitespace-nowrap rounded-full px-2 py-px text-meta font-semibold ${BADGE_TONE[badge.tone]}`}>
          {badge.label}
        </span>
      </div>
      <div data-testid="fleet-ended-acts" className={`${ACTS} [grid-area:acts]`}>
        {canOpen && (
          <ActionButton label={`Open session: ${task.title}`} onClick={() => onOpen(task)} disabled={offline || openBusy} title={off}>
            {openBusy ? "Opening…" : "Open session"}
          </ActionButton>
        )}
      </div>
    </li>
  );
}

/** One project's (or agent's) running rows under their heading and summary. */
export function TaskGroupView({ group, id, heading, children }: { group: TaskGroup; id: string; heading: ReactNode; children: ReactNode }) {
  return (
    <section aria-labelledby={id} data-testid="fleet-group" data-group={group.key} className="[&+&]:mt-10">
      <div className="mb-3 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-[2px]">
        <h2 id={id} className={SECTION_LABEL}>
          {heading}
        </h2>
        <span className="text-meta text-text-muted">{groupSummary(group.tasks)}</span>
      </div>
      <ul className="m-0 list-none border-t border-border-subtle p-0">{children}</ul>
    </section>
  );
}

/** Ended today: the first few rows, the rest behind a native <details> ("Show N more"). */
export function EndedSection({ ended, shown = 4, renderRow }: { ended: ReadonlyArray<FleetEnded>; shown?: number; renderRow: (e: FleetEnded) => ReactNode }) {
  if (ended.length === 0) return null;
  const first = ended.slice(0, shown);
  const rest = ended.slice(shown);
  return (
    <section aria-labelledby="fleet-ended-h" data-testid="fleet-ended" className="mt-12">
      <div className="mb-3 flex flex-wrap items-center gap-x-3">
        <h2 id="fleet-ended-h" className={SECTION_LABEL}>
          Ended today
        </h2>
        <span className="text-meta text-text-muted">
          {ended.length} {ended.length === 1 ? "task" : "tasks"}
        </span>
      </div>
      <ul className="m-0 list-none border-t border-border-subtle p-0">{first.map(renderRow)}</ul>
      {rest.length > 0 && (
        <details className="group" data-testid="fleet-ended-more">
          <summary className="flex min-h-7 cursor-pointer list-none items-center gap-[6px] py-[6px] text-label font-medium text-text-muted [&::-webkit-details-marker]:hidden">
            <ChevronRight size={12} aria-hidden="true" className="shrink-0 transition-transform group-open:rotate-90 motion-reduce:transition-none" />
            Show {rest.length} more
          </summary>
          <ul className="m-0 list-none p-0">{rest.map(renderRow)}</ul>
        </details>
      )}
    </section>
  );
}

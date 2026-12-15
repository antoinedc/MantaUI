// ===== Fleet's Details (the task side panel, trimmed — mockup v10) =====
//
// One task, one click from its row, kept short: its status with what it is doing now (live: it comes from the chat store's job,
// which the box's updates keep current; an in-progress task spins), a running task's checklist, who and where (agent, project, who asked, the model), the jobs
// beneath it, and the actions that belong to the task: Open session, and Stop (behind a confirmation) or Resume. An ended task shows
// its outcome, its one sentence and the facts the sentence leaves out. What the row already says (when it started or ended) and the
// branch are not repeated. Esc closes it; below 720 px of page body it takes the list's place. It sits in a SlidePanel.

import { X } from "lucide-react";
import type { ReactNode } from "react";
import type { AgentInfo, DelegateJob, FleetEnded, FleetSub, FleetTask } from "../../shared/types";
import { AgentBadge } from "../AgentBadge";
import { Button } from "../Button";
import { IconButton } from "../IconButton";
import { Spinner } from "../BackgroundCards";
import { useTaskModelLabel } from "../taskModel";
import { SECONDARY_BTN, StatusLead } from "./FleetRows";
import { askedByWho, endedBadge, factsWithoutBranch, fallbackAgentName, isTaskRow, statusView, subStatusLabel, UNREACHABLE_TITLE } from "./fleetView";

const DL = "m-0 grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-5 gap-y-3 text-label";
const H3 = "m-0 mb-3 text-meta font-semibold text-text-muted";
/** The panel's body: sections a clear step apart, with room at the edges. */
const BODY = "flex flex-col gap-6 px-5 pb-8 pt-2 text-label leading-normal";

function Row({ k, children }: { k: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-text-muted">{k}</dt>
      <dd className="m-0 break-words [overflow-wrap:anywhere]">{children}</dd>
    </>
  );
}

export type DetailsItem = { kind: "running"; task: FleetTask } | { kind: "ended"; task: FleetEnded };

type ActionErrors = Record<string, { kind: "stop" | "resume"; text: string }>;

/**
 * What runs beneath a session row (spec §5b): each subagent / helper job as title + status (and its agent). A paused job has its own
 * Resume; nothing here is a row of the Fleet list.
 */
function Subs({ subs, agentName, offline, resumeBlocked, busyJob, errors, onResume }: { subs: ReadonlyArray<FleetSub>; agentName: (slug: string) => string; offline: boolean; resumeBlocked: string | null; busyJob: string | null; errors: ActionErrors; onResume: (job: { jobId: string; title: string }) => void }) {
  if (subs.length === 0) return null;
  const off = offline ? UNREACHABLE_TITLE : undefined;
  return (
    <section>
      <h3 className={H3}>Subagents and jobs · {subs.length}</h3>
      <ul className="m-0 flex list-none flex-col gap-4 p-0" data-testid="fleet-details-subs">
        {subs.map((s) => {
          const st = subStatusLabel(s.status);
          const err = s.jobId ? errors[s.jobId] : undefined;
          return (
            <li key={s.key} data-testid="fleet-details-sub" data-status={s.status} className="flex flex-wrap items-start gap-x-3 gap-y-1">
              <StatusLead tone={st.tone} />
              <span className="min-w-0 flex-1 break-words [overflow-wrap:anywhere]">
                <span className="block text-text">{s.title}</span>
                <span className="block text-meta text-text-muted">
                  {st.label}
                  {s.agentSlug ? ` · ${agentName(s.agentSlug)}` : ""}
                </span>
                {err && (
                  <span role="alert" className="mt-1 block break-words text-meta">
                    <b className="font-semibold text-danger">Couldn’t resume it.</b> {err.text}
                  </span>
                )}
              </span>
              {s.status === "paused-by-you" && s.jobId && (
                <button type="button" onClick={() => onResume({ jobId: s.jobId as string, title: s.title })} disabled={offline || busyJob != null || resumeBlocked != null} title={off ?? resumeBlocked ?? undefined} aria-label={`Resume: ${s.title}`} className={SECONDARY_BTN}>
                  {busyJob === s.jobId ? "Resuming…" : "Resume"}
                </button>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

export function FleetDetails({
  item,
  info,
  storeJob,
  now,
  chatName,
  offline,
  resumeBlocked,
  openBusy,
  canOpen,
  actionBusy,
  busyJobId,
  error,
  errors,
  agentName: nameOf,
  onClose,
  onOpen,
  onStop,
  onResume,
}: {
  item: DetailsItem;
  info: AgentInfo | undefined;
  /** The chat store's record of the same task: its live "now" line. */
  storeJob: DelegateJob | undefined;
  now: number;
  chatName: string | null;
  offline: boolean;
  resumeBlocked: string | null;
  openBusy: boolean;
  canOpen: boolean;
  actionBusy: boolean;
  /** The job whose Resume / Stop is in flight (any job: one at a time). */
  busyJobId: string | null;
  error: { kind: "stop" | "resume"; text: string } | null;
  /** Every failed Resume by job id (the jobs beneath a row have their own). */
  errors: ActionErrors;
  agentName: (slug: string) => string;
  onClose: () => void;
  onOpen: (task: FleetTask | FleetEnded) => void;
  onStop: (task: FleetTask) => void;
  onResume: (job: { jobId: string; title: string }) => void;
}) {
  const task = item.task;
  const agentName = info?.name || fallbackAgentName(task.agentSlug);
  const off = offline ? UNREACHABLE_TITLE : undefined;
  const view = storeJob?.view;
  const modelLabel = useTaskModelLabel(task.model ?? storeJob?.modelUsed);
  const steps = view?.steps ?? null;

  const header = (
    <div className="flex items-start gap-3 px-5 pb-3 pt-5">
      <h2 id="fleet-details-title" className="m-0 min-w-0 flex-1 break-words text-prose font-semibold leading-snug [overflow-wrap:anywhere]">
        {task.title}
      </h2>
      <IconButton label="Close details" icon={<X />} onClick={onClose} />
    </div>
  );

  const who = (
    <dl className={DL}>
      <Row k="Agent">
        <span className="inline-flex items-center gap-2">
          <AgentBadge size="sm" agent={{ name: agentName, slug: task.agentSlug, color: info?.color ?? null }} />
          {agentName}
        </span>
      </Row>
      <Row k="Project">{task.projectName ?? "No project"}</Row>
      <Row k="Asked by">{askedByWho(task.askedBy, chatName, agentName)}</Row>
      {modelLabel && (
        <Row k="Model">
          <span data-testid="fleet-details-model">{modelLabel}</span>
        </Row>
      )}
    </dl>
  );

  if (item.kind === "ended") {
    const e = item.task;
    const badge = endedBadge(e.outcome);
    const facts = factsWithoutBranch(e.facts);
    return (
      <aside aria-labelledby="fleet-details-title" data-testid="fleet-details" data-kind="ended" className="flex min-h-full min-w-0 flex-col border-l border-border bg-bg-elev">
        {header}
        <div className={BODY}>
          <section>
            <p className="m-0 text-body text-text">
              <b className="font-semibold">{badge.label}.</b> {e.sentence}
            </p>
            {e.stillRunning && (
              <p data-testid="fleet-details-still-running" className="m-0 mt-2 break-words text-text-muted">
                {e.stillRunning}
              </p>
            )}
            {facts && (
              <p data-testid="fleet-details-facts" className="m-0 mt-2 break-words text-text-muted">
                {facts}
              </p>
            )}
          </section>
          {who}
          <Subs subs={e.subs ?? []} agentName={nameOf} offline={offline} resumeBlocked={resumeBlocked} busyJob={null} errors={errors} onResume={onResume} />
          {canOpen && (
            <div className="flex flex-wrap gap-2">
              <Button tone="primary" onClick={() => onOpen(e)} disabled={offline || openBusy} title={off}>
                {openBusy ? "Opening…" : "Open session"}
              </Button>
            </div>
          )}
        </div>
      </aside>
    );
  }

  const t = item.task;
  const status = statusView(t, now);
  const isTask = isTaskRow(t);
  const paused = t.status === "paused-by-you" && isTask;
  // the box's own line, unless the live job record has a fresher one
  const nowLine = t.status === "paused-by-you" ? "" : (isTask ? view?.headline : null) || t.oneLiner || (isTask ? "" : (view?.headline ?? ""));
  return (
    <aside aria-labelledby="fleet-details-title" data-testid="fleet-details" data-kind="running" className="flex min-h-full min-w-0 flex-col border-l border-border bg-bg-elev">
      {header}
      <div className={BODY}>
        <section data-testid="fleet-details-status">
          <div className="flex items-center gap-2 text-body font-medium text-text">
            <StatusLead tone={status.tone} centered />
            <span>
              {status.label}
              {status.sub && <span className="font-normal text-text-muted"> · {status.sub}</span>}
            </span>
          </div>
          {nowLine && (
            <p data-testid="fleet-details-now" className="m-0 mt-2 break-words pl-[18px] text-text-muted">
              {nowLine}
            </p>
          )}
        </section>
        {isTask && steps && steps.items.length > 0 && (
          <section>
            <h3 className={H3}>Checklist{steps.total > 0 ? ` · ${steps.done} of ${steps.total} done` : ""}</h3>
            <ol className="m-0 flex list-none flex-col gap-2 p-0" data-testid="fleet-details-checklist">
              {steps.items.map((s, i) => {
                const current = s.status === "current" && !paused;
                return (
                  <li key={i} className="flex items-start gap-3">
                    {current ? (
                      <span aria-hidden="true" className="mt-[3px] inline-grid h-4 w-4 shrink-0 place-items-center">
                        <Spinner />
                      </span>
                    ) : (
                      <span
                        aria-hidden="true"
                        className={`mt-[3px] inline-grid h-4 w-4 shrink-0 place-items-center rounded-full text-[10px] ${s.status === "done" ? "bg-accent-solid text-on-accent" : "shadow-[inset_0_0_0_1px_var(--border-strong)]"}`}
                      >
                        {s.status === "done" ? "✓" : ""}
                      </span>
                    )}
                    <span className={`min-w-0 flex-1 break-words [overflow-wrap:anywhere] ${current ? "font-semibold" : ""}`}>
                      {s.text}
                      <span className="sr-only">{s.status === "done" ? " (done)" : current ? " (current step)" : " (to do)"}</span>
                    </span>
                  </li>
                );
              })}
            </ol>
          </section>
        )}
        {who}
        <Subs subs={t.subs ?? []} agentName={nameOf} offline={offline} resumeBlocked={resumeBlocked} busyJob={busyJobId} errors={errors} onResume={onResume} />
        {error && (
          <p role="alert" data-testid="fleet-details-error" className="m-0 break-words rounded-sm bg-danger-bg px-3 py-2">
            <b className="font-semibold text-danger">{error.kind === "stop" ? "Couldn’t stop it." : "Couldn’t resume it."}</b> {error.text}
          </p>
        )}
        <div className="flex flex-wrap gap-2">
          {canOpen && (
            <Button tone="primary" onClick={() => onOpen(t)} disabled={offline || openBusy} title={off}>
              {openBusy ? "Opening…" : "Open session"}
            </Button>
          )}
          {isTask &&
            (paused ? (
              <Button tone="default" onClick={() => onResume(t)} disabled={offline || actionBusy || resumeBlocked != null} title={off ?? resumeBlocked ?? undefined}>
                {actionBusy ? "Resuming…" : "Resume"}
              </Button>
            ) : (
              <Button tone="danger" onClick={() => onStop(t)} disabled={offline || actionBusy} title={off}>
                {error?.kind === "stop" ? "Try stopping again" : "Stop task"}
              </Button>
            ))}
        </div>
      </div>
    </aside>
  );
}

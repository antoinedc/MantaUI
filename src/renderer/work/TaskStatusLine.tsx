// Status lines (UI build plan row 15, mockup r9 `.st`): a task Manta started is ONE thin pill in the conversation, led by the state's logo. Pressing it opens a side panel (not an inline fold):
// the task's own panel (`TaskPanel`, focused on this run) when the box says which task it is, else the job's (`JobPanel`). Everything the old expanded body said is in the panel: which task it is
// (the heading), the agent and the model (the facts), the report, the autonomy lines (told / blocked / exceeded) and a start failure's reason (the Result block, `runDetail.tsx`), and
// "Open session". The Architect's proposals stay outside, under the pill, because they are waiting for a click.

import { memo, useContext } from "react";
import { ArchitectChanges } from "../ArchitectChanges";
import { HideTasksContext, isTaskHidden } from "./StepsLine";
import { OpenQuestionsByJobContext } from "./openSession";
import { usePackageAgents } from "../packageAgents";
import { ARCHITECT_AGENT_KEY, PACKAGE_AGENT_PREFIX, rootJobOf } from "../agentDispatch";
import { findJobById } from "../jobProgress";
import { useStore } from "../store";
import { formatClockTime } from "../chatUtils";
import { cleanResultText } from "../chatTask";
import {
  describeBlockedActions,
  describeExceededActions,
  describeToldActions,
  type BackgroundCard,
  type BackgroundResultPart,
} from "../backgroundRun";
import { StatusLogo } from "./StatusLogo";
import { RUN_RECOVERY, useRunRecovery } from "./recoveryState";
import { TaskProjectContext } from "./chatRefs";
import { openJobPanel } from "./jobPanelStore";
import { jobAuto } from "./jobPanelView";
import type { RunDetail } from "./runDetail";
import { openWorkItem } from "./taskPanelStore";
import { agentSlug, type TaskQuery } from "./taskIndex";
import { lineSentence, lineWords, type LineState } from "./taskLines";
import { useTaskFacts } from "./WorkChatProvider";

/** The agent list's name for an opencode agent key (`agent-dev`); null while the list isn't read or doesn't have it, so a fuller name (the box's feed) can still be used before the bare slug. */
const listedName = (agents: ReadonlyArray<{ slug: string; name: string }> | null, key: string | null | undefined): string | null =>
  key?.startsWith(PACKAGE_AGENT_PREFIX) ? (agents?.find((a) => a.slug === key.slice(PACKAGE_AGENT_PREFIX.length))?.name ?? null) : null;

/** What the pill and its body are drawn from. */
type LineModel = {
  state: LineState;
  title: string;
  at: number | null;
  /** The box's name for the agent, when the call or the job carries one. */
  agent: string | null;
  agentName: string | null;
  /** "provider/model" as recorded. */
  model: string | null;
  /** Auto chose that model. */
  auto: boolean;
  jobId: string | null;
  query: Pick<TaskQuery, "kind">;
  /** What the panel says under the facts: the failure's reason, the report, the autonomy lines. */
  report?: string | null;
  notes?: string[];
  error?: string | null;
  /** The job's session can be opened from the panel (not while starting, not when it never started). */
  canOpen: boolean;
};

function Pill({ tone, label, sentence, at, onOpen }: { tone: Parameters<typeof StatusLogo>[0]["state"]; label?: string; sentence: string; at: number | null; onOpen: () => void }) {
  const time = formatClockTime(at);
  return (
    <div className="wm-stline">
      <button type="button" className="wm-st wm-tone-chip" aria-haspopup="dialog" onClick={onOpen} title={sentence}>
        <StatusLogo state={tone} label={label} />
        <span className="wm-st-text">{sentence}</span>
        {time && <span className="wm-st-tm">{time}</span>}
      </button>
    </div>
  );
}

function TaskLine({ m }: { m: LineModel }) {
  const project = useContext(TaskProjectContext);
  const facts = useTaskFacts({ kind: m.query.kind, jobId: m.jobId, at: m.at, agent: m.agent, title: m.title });
  const recovery = useRunRecovery(m.jobId);
  const words = lineWords(m.state, recovery);
  const model = m.model ?? facts?.model ?? null;
  const agentName = m.agentName ?? facts?.agentName ?? m.agent;
  // the run's own model (not the task's newest run's): only what this chip carries
  const run: RunDetail = { jobId: m.jobId, canOpen: m.canOpen, agentName, report: m.report ?? null, notes: m.notes ?? [], error: m.error ?? null, model: m.model, auto: m.model != null && m.auto };
  // the task's own panel when the box says which task this run is; else the job's
  const open = () => (facts ? openWorkItem({ item: facts.itemId, number: facts.number, title: facts.title, project: project ?? undefined, run }) : openJobPanel({ title: m.title, state: m.state, at: m.at, model, run }));
  return <Pill tone={words.tone} label={recovery && RUN_RECOVERY[recovery].label} sentence={lineSentence(m.title, words)} at={m.at} onOpen={open} />;
}

// ---- a task from the job store: starting, running, or one that did not start ----

const RunLine = memo(function RunLine({ card }: { card: BackgroundCard }) {
  const job = useStore((s) => findJobById(s.jobs, card.jobId));
  const questionsByJob = useContext(OpenQuestionsByJobContext);
  const { agents } = usePackageAgents();
  const questions = job ? (questionsByJob?.get(rootJobOf(job)) ?? 0) : 0;
  const title = job?.title?.trim() || card.request || card.name;
  const agentName = card.agentName ?? listedName(agents, job?.agent);
  const phase: LineState["phase"] =
    card.kind === "running" ? (card.paused ? "paused" : "running") : card.kind === "failed" ? "not-started" : card.kind;
  return (
    <TaskLine
      m={{
        state: { phase, questions },
        title,
        at: card.createdAt,
        agent: agentSlug(job?.agent),
        agentName,
        model: job?.modelUsed ?? job?.model ?? null,
        auto: jobAuto(job),
        jobId: card.jobId,
        query: { kind: "start" },
        canOpen: card.kind !== "starting" && card.kind !== "failed",
        error: card.kind === "failed" ? card.error : null,
      }}
    />
  );
});

/** The running / uncertain / failed-to-start / wrapping-up cards of the job store, as status lines (replaces `BackgroundRunCards`). */
export const RunStatusLines = memo(function RunStatusLines({ cards }: { cards: ReadonlyArray<BackgroundCard> }) {
  return (
    <div className="wm-stlines" data-testid="wm-status-lines">
      {cards.map((c) => (
        <RunLine key={c.key} card={c} />
      ))}
    </div>
  );
});

// ---- a finished task: the `background-result` part ----

/** The finished job card, as a status line (replaces `BackgroundResultCard`). `at`: when the message that holds it was written. */
export const ResultStatusLine = memo(function ResultStatusLine({ part, at }: { part: BackgroundResultPart; at: number | null }) {
  const jobId = useStore((s) => part.jobId || s.jobs[part.childSessionId]?.id || null);
  const job = useStore((s) => (jobId ? findJobById(s.jobs, jobId) : undefined));
  const { agents } = usePackageAgents();
  const hideTasks = useContext(HideTasksContext);
  const agentName = listedName(agents, part.agent);
  const title = job?.title?.trim() || part.name || agentName || agentSlug(part.agent) || "Background task";
  const text = cleanResultText(part.text).trim();
  const notes = [describeExceededActions(part.exceededActions), describeToldActions(part.toldActions), describeBlockedActions(part.blockedActions)].filter((l): l is string => !!l);
  // what an Architect task proposed waits for a click: it stays in view, outside the fold
  const proposals = jobId && part.agent === ARCHITECT_AGENT_KEY ? <ArchitectChanges jobId={jobId} /> : null;
  // (the height is so that a row whose proposals are still being read, or are none, never measures as nothing)
  if (isTaskHidden(hideTasks, part.jobId || jobId, part.childSessionId)) return <div className="min-h-px">{proposals}</div>;
  return (
    <>
      <TaskLine
        m={{
          state: { phase: "ended", state: part.state, endedBlocked: part.endedBlocked === true },
          title,
          at,
          agent: agentSlug(part.agent),
          agentName,
          model: part.model ?? job?.modelUsed ?? job?.model ?? null,
          auto: jobAuto(job),
          jobId,
          query: { kind: "end" },
          canOpen: jobId != null,
          report: text || null,
          notes,
        }}
      />
      {proposals}
    </>
  );
});

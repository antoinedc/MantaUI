// Status lines (UI build plan row 15, mockup r9 `.st.exp`): a task Manta started is ONE thin pill in the conversation, led by the state's logo, that expands on its own to say which task it is
// (its number opens the task panel), which agent ran it on which model, and, once it ended, what it reported. They replace the run cards (`BackgroundRunCards`) and the finished job cards
// (`BackgroundResultCard`) when the switch is on; off, those are drawn as they always were.
//
// A disclosure button with `aria-expanded`, not <details>: the open state lives in the shared group-expansion store, so it survives Virtuoso unmounting an off-screen row (as the steps line's
// does). Nothing that was on a card is lost: the model-written result, the autonomy lines (told / blocked / exceeded), a failure's reason, the Architect's proposals and "Open session" are
// in the body (the Architect's proposals stay outside the fold, because they are waiting for a click).

import { memo, useContext, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { CardMount } from "../components/CardMount";
import { ClampedMarkdown } from "../ClampedMarkdown";
import { ArchitectChanges } from "../ArchitectChanges";
import { OpenQuestionsByJobContext, useOpenSession } from "../BackgroundCards";
import { usePackageAgents } from "../packageAgents";
import { ARCHITECT_AGENT_KEY, PACKAGE_AGENT_PREFIX, rootJobOf } from "../agentDispatch";
import { findJobById } from "../jobProgress";
import { useStore } from "../store";
import { useTaskModelLabel } from "../taskModel";
import { formatClockTime } from "../chatUtils";
import { useGroupExpanded } from "../toolGroupExpansion";
import { cleanResultText } from "../chatTask";
import {
  describeBlockedActions,
  describeExceededActions,
  describeToldActions,
  type BackgroundCard,
  type BackgroundResultPart,
} from "../backgroundRun";
import { StatusLogo } from "./StatusLogo";
import { TaskProjectContext } from "./chatRefs";
import { openWorkItem } from "./taskPanelStore";
import { agentSlug, type TaskFacts, type TaskQuery } from "./taskIndex";
import { lineSentence, lineWords, whoRanIt, type LineState } from "./taskLines";
import { useTaskFacts } from "./WorkChatProvider";

/** The agent list's name for an opencode agent key (`agent-dev`); null while the list isn't read or doesn't have it, so a fuller name (the box's feed) can still be used before the bare slug. */
const listedName = (agents: ReadonlyArray<{ slug: string; name: string }> | null, key: string | null | undefined): string | null =>
  key?.startsWith(PACKAGE_AGENT_PREFIX) ? (agents?.find((a) => a.slug === key.slice(PACKAGE_AGENT_PREFIX.length))?.name ?? null) : null;

/** What the pill and its body are drawn from. */
type LineModel = {
  /** Keys the open state. */
  key: string;
  state: LineState;
  title: string;
  at: number | null;
  /** The box's name for the agent, when the call or the job carries one. */
  agent: string | null;
  agentName: string | null;
  /** "provider/model" as recorded. */
  model: string | null;
  jobId: string | null;
  query: Pick<TaskQuery, "kind">;
  /** Under the "who" line: the failure's reason, the result, the autonomy lines. */
  body?: ReactNode;
  /** The job's session can be opened from here (not while starting, not when it never started). */
  canOpen: boolean;
};

const Pill = memo(function Pill({ slot, tone, sentence, at, children }: { slot: string; tone: Parameters<typeof StatusLogo>[0]["state"]; sentence: string; at: number | null; children: ReactNode }) {
  const [open, toggle] = useGroupExpanded(slot);
  const time = formatClockTime(at);
  return (
    <div className="wm-stline">
      <button type="button" className="wm-st" aria-expanded={open} onClick={toggle} title={sentence}>
        <StatusLogo state={tone} />
        <span className="wm-st-text">{sentence}</span>
        {time && <span className="wm-st-tm">{time}</span>}
        <ChevronRight size={12} aria-hidden="true" className="wm-st-chev" />
      </button>
      <CardMount show={open} k={slot}>
        <div className="wm-st-body">{children}</div>
      </CardMount>
    </div>
  );
});

function TaskLine({ m }: { m: LineModel }) {
  const project = useContext(TaskProjectContext);
  const facts = useTaskFacts({ kind: m.query.kind, jobId: m.jobId, at: m.at, agent: m.agent, title: m.title });
  const modelLabel = useTaskModelLabel(m.model ?? facts?.model);
  const { open, busy, error } = useOpenSession(m.canOpen ? m.jobId : null);
  const words = lineWords(m.state);
  const who = whoRanIt(m.agentName ?? facts?.agentName ?? m.agent, modelLabel);
  return (
    <Pill slot={`task:${m.key}`} tone={words.tone} sentence={lineSentence(m.title, words)} at={m.at}>
      <p className="wm-st-who">
        {facts && <TaskRef facts={facts} project={project} />}
        {who && <span>{who}</span>}
        {who && m.title ? " · " : ""}
        <span>{m.title}</span>
      </p>
      {m.body}
      {m.canOpen && m.jobId && (
        <p className="wm-st-acts">
          <button type="button" className="wm-ref wm-st-open" disabled={busy} onClick={() => void open()}>
            {busy ? "Opening…" : "Open session"}
          </button>
        </p>
      )}
      {error && (
        <p role="alert" className="wm-st-err">
          {error}
        </p>
      )}
    </Pill>
  );
}

function TaskRef({ facts, project }: { facts: TaskFacts; project: string | null }) {
  return (
    <button type="button" className="wm-ref" onClick={() => openWorkItem({ item: facts.itemId, number: facts.number, title: facts.title, project: project ?? undefined })}>
      #{facts.number}
    </button>
  );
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
        key: card.key,
        state: { phase, questions },
        title,
        at: card.createdAt,
        agent: agentSlug(job?.agent),
        agentName,
        model: job?.modelUsed ?? job?.model ?? null,
        jobId: card.jobId,
        query: { kind: "start" },
        canOpen: card.kind !== "starting" && card.kind !== "failed",
        body: card.kind === "failed" ? <p className="wm-st-err" data-testid="background-failure">{card.error}</p> : null,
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
  const agentName = listedName(agents, part.agent);
  const title = job?.title?.trim() || part.name || agentName || agentSlug(part.agent) || "Background task";
  const text = cleanResultText(part.text).trim();
  const lines = [describeExceededActions(part.exceededActions), describeToldActions(part.toldActions), describeBlockedActions(part.blockedActions)].filter((l): l is string => !!l);
  const body = (
    <>
      {text && <ClampedMarkdown text={text} bodyTestId="background-result-text" toggleTestId="background-result-toggle" />}
      {lines.map((l) => (
        <p key={l} className="wm-st-note">
          {l}
        </p>
      ))}
    </>
  );
  return (
    <>
      <TaskLine
        m={{
          key: `${part.jobId ?? part.childSessionId}`,
          state: { phase: "ended", state: part.state, endedBlocked: part.endedBlocked === true },
          title,
          at,
          agent: agentSlug(part.agent),
          agentName,
          model: part.model ?? job?.modelUsed ?? job?.model ?? null,
          jobId,
          query: { kind: "end" },
          canOpen: jobId != null,
          body,
        }}
      />
      {/* what an Architect task proposed waits for a click: it stays in view, outside the fold */}
      {jobId && part.agent === ARCHITECT_AGENT_KEY && <ArchitectChanges jobId={jobId} />}
    </>
  );
});

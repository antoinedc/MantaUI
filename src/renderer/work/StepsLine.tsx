// StepsLine — the quiet "23 steps · read 4 sources · 3 tasks started" line under a finished reply, and the short readable list it opens in place
// (work-modes P6, mockup r9 option A). A disclosure button with `aria-expanded`, not <details>: the open state lives in the shared group-expansion store
// (keyed by the turn), so it survives Virtuoso unmounting an off-screen row, as a tool run's does.
//
// A row that started tasks names each one: its number (a button to the task panel, once the box's lists say which task it is), the agent and the model, the way the mockup's
// "Started 3 tasks · #202 dev · Sonnet 5.5" does. Where the call does not say (a task an agent starts names no agent and no model), the job store and the project's feed answer;
// what neither knows is left out, never guessed (work/StartedTask below).
//
// Each row is a disclosure (`aria-expanded`, on the row's head): it opens today's tool output view for that run in place (`ToolActivityList`, the very list a run's own line opens), so the output
// and diffs of a finished reply are reachable from its steps. Its open state is the run's, keyed by the run's id (`toolGroupExpansion`), as in the transcript's own tool-run lines. No new kind
// of control: the head is the same chevron-and-text disclosure the line above it is.

import { createContext, memo, useContext } from "react";
import { ChevronRight, FileText, Globe, List, Pencil, Rocket, Search, Terminal, Wrench, type LucideIcon } from "lucide-react";
import { CardMount } from "../components/CardMount";
import { DisclosureChevron, ToolActivityList } from "../ToolGroup";
import { formatClockTime } from "../chatUtils";
import { usePackageAgents } from "../packageAgents";
import { packageAgentDisplayName } from "../agentDispatch";
import { findJobById } from "../jobProgress";
import { useStore } from "../store";
import { useTaskModelLabel } from "../taskModel";
import { useGroupExpanded } from "../toolGroupExpansion";
import { TaskProjectContext } from "./chatRefs";
import { openWorkItem } from "./taskPanelStore";
import { whoRanIt } from "./taskLines";
import type { StepRow, StepTask, StepsSummary } from "./stepSummary";
import { useTaskFacts } from "./WorkChatProvider";

const ICONS: Record<string, LucideIcon> = {
  read: FileText,
  list: List,
  search: Search,
  fetch: Globe,
  websearch: Globe,
  edit: Pencil,
  write: Pencil,
  bash: Terminal,
  delegate: Rocket,
};

/**
 * Which tasks get no pill or card here: all of them in a main conversation whose list of asks is on (they are followed there), and, inside
 * a line, the ones drawn as its folded steps (their job and session ids).
 */
export const HideTasksContext = createContext<boolean | ReadonlySet<string>>(false);

export const isTaskHidden = (hide: boolean | ReadonlySet<string>, ...ids: Array<string | null | undefined>): boolean =>
  typeof hide === "boolean" ? hide : ids.some((id) => !!id && hide.has(id));

/** One task a row started: "#202 Dev · Sonnet 5.5 · Merge with main". Every part that is known is said; none is made up. */
function StartedTask({ task }: { task: StepTask }) {
  const project = useContext(TaskProjectContext);
  const job = useStore((s) => findJobById(s.jobs, task.jobId));
  const { agents } = usePackageAgents();
  const agentKey = task.agent ?? job?.agent?.replace(/^agent-/, "") ?? null;
  // a queued task with no id in its answer has not started: no run that started in the window is its run
  const facts = useTaskFacts({ kind: "start", jobId: task.jobId, at: task.queued ? null : task.at, agent: agentKey, title: task.title });
  const model = useTaskModelLabel(task.model ?? job?.modelUsed ?? job?.model ?? facts?.model);
  const agentName = job?.agentName ?? facts?.agentName ?? (agentKey ? packageAgentDisplayName(`agent-${agentKey}`, agents) : null);
  const who = whoRanIt(agentName, model);
  return (
    <li className="wm-step-task" data-testid="wm-step-task">
      {facts && (
        <>
          <button type="button" className="wm-ref" onClick={() => openWorkItem({ item: facts.itemId, number: facts.number, title: facts.title, project: project ?? undefined })}>
            #{facts.number}
          </button>{" "}
        </>
      )}
      {who && <span className="wm-step-who">{who} · </span>}
      <span>{task.title}</span>
    </li>
  );
}

/** One step of the list (also the agent session view's, `AgentSessionView.tsx`). */
export function StepItem({ row, showThinking }: { row: StepRow; showThinking: boolean }) {
  const Icon = ICONS[row.kind] ?? Wrench;
  const hideTasks = useContext(HideTasksContext);
  const at = formatClockTime(row.at);
  const tasks = row.tasks.filter((t) => !isTaskHidden(hideTasks, t.jobId));
  const [open, toggle] = useGroupExpanded(row.group.id);
  return (
    <li className="wm-step">
      <Icon size={14} aria-hidden="true" className="wm-step-ic" />
      <span className="wm-step-text">
        <button type="button" className="wm-step-head" aria-expanded={open} onClick={toggle}>
          <b>{row.title}</b>
          {row.failed > 0 && <span className="wm-step-failed"> · {row.failed} failed</span>}
          {row.detail && <span className="wm-step-detail"> · {row.detail}</span>}
          <DisclosureChevron open={open} />
        </button>
        {tasks.length > 0 && (
          <ul className="wm-step-tasks">
            {tasks.map((t) => (
              <StartedTask key={t.key} task={t} />
            ))}
          </ul>
        )}
      </span>
      {at && <span className="wm-step-tm">{at}</span>}
      <div className="wm-step-out">
        <CardMount show={open} k={`step:${row.group.id}`}>
          <ToolActivityList group={row.group} showThinking={showThinking} />
        </CardMount>
      </div>
    </li>
  );
}

export const StepsLine = memo(function StepsLine({ steps, showThinking = false }: { steps: StepsSummary; showThinking?: boolean }) {
  const slot = `steps:${steps.key}`;
  const [open, toggle] = useGroupExpanded(slot);
  return (
    <div className="wm-steps" data-testid="wm-steps">
      <button type="button" className="wm-steps-line" aria-expanded={open} onClick={toggle}>
        <ChevronRight size={12} aria-hidden="true" className="wm-steps-chev" />
        <span>{steps.line}</span>
        {steps.failed > 0 && <span className="wm-step-failed">· {steps.failed} failed</span>}
      </button>
      <CardMount show={open} k={slot}>
        <ol className="wm-step-list" aria-label="Steps of this reply">
          {steps.rows.map((r) => (
            <StepItem key={r.key} row={r} showThinking={showThinking} />
          ))}
        </ol>
      </CardMount>
    </div>
  );
});

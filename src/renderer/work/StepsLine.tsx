// StepsLine — the quiet "23 steps · read 4 sources · 3 tasks started" line under a finished reply, and the short readable list it opens in place
// (work-modes P6, mockup r9 option A). A disclosure button with `aria-expanded`, not <details>: the open state lives in the shared group-expansion store
// (keyed by the turn), so it survives Virtuoso unmounting an off-screen row, as a tool run's does.
//
// A row that started tasks names each one: its number (a button to the task panel, once the box's lists say which task it is), the agent and the model, the way the mockup's
// "Started 3 tasks · #202 dev · Sonnet 5.5" does. Where the call does not say (a task an agent starts names no agent and no model), the job store and the project's feed answer;
// what neither knows is left out, never guessed (work/StartedTask below).
//
// NOT built, on purpose: opening a call's own output from a step row (the person has not decided whether a row should open today's tool output view). A row is one `Row` component, which
// is the only place a press target for it would go.

import { memo, useContext } from "react";
import { ChevronRight, FileText, Globe, List, Pencil, Rocket, Search, Terminal, Wrench, type LucideIcon } from "lucide-react";
import { CardMount } from "../components/CardMount";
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

/** One task a row started: "#202 Dev · Sonnet 5.5 · Merge with main". Every part that is known is said; none is made up. */
function StartedTask({ task }: { task: StepTask }) {
  const project = useContext(TaskProjectContext);
  const job = useStore((s) => findJobById(s.jobs, task.jobId));
  const { agents } = usePackageAgents();
  const agentKey = task.agent ?? job?.agent?.replace(/^agent-/, "") ?? null;
  const facts = useTaskFacts({ kind: "start", jobId: task.jobId, at: task.at, agent: agentKey, title: task.title });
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

function Row({ row }: { row: StepRow }) {
  const Icon = ICONS[row.kind] ?? Wrench;
  const at = formatClockTime(row.at);
  return (
    <li className="wm-step">
      <Icon size={14} aria-hidden="true" className="wm-step-ic" />
      <span className="wm-step-text">
        <b>{row.title}</b>
        {row.failed > 0 && <span className="wm-step-failed"> · {row.failed} failed</span>}
        {row.detail && <span className="wm-step-detail"> · {row.detail}</span>}
        {row.tasks.length > 0 && (
          <ul className="wm-step-tasks">
            {row.tasks.map((t) => (
              <StartedTask key={t.key} task={t} />
            ))}
          </ul>
        )}
      </span>
      {at && <span className="wm-step-tm">{at}</span>}
    </li>
  );
}

export const StepsLine = memo(function StepsLine({ steps }: { steps: StepsSummary }) {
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
            <Row key={r.key} row={r} />
          ))}
        </ol>
      </CardMount>
    </div>
  );
});

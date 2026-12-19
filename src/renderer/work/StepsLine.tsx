// StepsLine — the quiet "23 steps · read 4 sources · 3 tasks started" line under a finished reply, and the short readable list it opens in place
// (work-modes P6, mockup r9 option A). A disclosure button with `aria-expanded`, not <details>: the open state lives in the shared group-expansion store
// (keyed by the turn), so it survives Virtuoso unmounting an off-screen row, as a tool run's does. `#n` in a row is plain text until the task panel exists.

import { memo } from "react";
import { ChevronRight, FileText, Globe, List, Pencil, Rocket, Search, Terminal, Wrench, type LucideIcon } from "lucide-react";
import { CardMount } from "../components/CardMount";
import { formatClockTime } from "../chatUtils";
import { useGroupExpanded } from "../toolGroupExpansion";
import type { StepRow, StepsSummary } from "./stepSummary";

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

/** One step of the list (also the agent session view's, `AgentSessionView.tsx`). */
export function StepItem({ row }: { row: StepRow }) {
  const Icon = ICONS[row.kind] ?? Wrench;
  const at = formatClockTime(row.at);
  return (
    <li className="wm-step">
      <Icon size={14} aria-hidden="true" className="wm-step-ic" />
      <span className="wm-step-text">
        <b>{row.title}</b>
        {row.failed > 0 && <span className="wm-step-failed"> · {row.failed} failed</span>}
        {row.detail && <span className="wm-step-detail"> · {row.detail}</span>}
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
            <StepItem key={r.key} row={r} />
          ))}
        </ol>
      </CardMount>
    </div>
  );
});

// The decision's Context panel (UI build plan row 7, P4; round 5 §5, mockup `openCtx`): why this question is being asked, as a side sheet that follows the artifact Context panel. The box's
// written text is shown as it is (what led here, the rule, the options and what each does, what happens if it waits, and who wrote it from what); opening the panel is one `needs:context`
// and never a model call. A decision whose text isn't written yet, or couldn't be, says so calmly and shows "The agent's own words" at once. It refreshes when the box says the text arrived
// (`needs.context`), not by polling. "Open #n" opens the task panel, where the decision is about a task.

import { useMemo, useRef } from "react";
import { nowMs } from "../clock";
import { closeDecisionContext, useDecisionContextRef, type DecisionContextRef } from "./decisionContextStore";
import { needsContextView } from "./needsContextView";
import { ReadState } from "./ReadState";
import { Sheet } from "./Sheet";
import { Pill } from "./StatusPill";
import { openWorkItem } from "./taskPanelStore";
import { useWorkRead } from "./useWorkRead";

const EMPTY: DecisionContextRef = { key: "", title: "", own: "", project: null, item: null };

export function DecisionContextPanel() {
  const ref = useDecisionContextRef();
  const read = useWorkRead(ref ? () => window.api.needsContext({ key: ref.key }) : null, ref?.key ?? null, { needsContext: ref?.key, workChanged: false });
  const data = ref ? read.data : null;
  const now = nowMs();
  // the heading stays while the panel slides out (its body does the same inside Sheet)
  const head = useRef(EMPTY);
  if (ref) head.current = ref;
  const shown = ref ?? head.current;
  const view = useMemo(() => (data ? needsContextView(data, shown.own, now) : null), [data, shown.own, now]);

  const openTask = () => {
    if (!shown.item) return;
    closeDecisionContext();
    openWorkItem({ item: shown.item.id, ...(shown.project ? { project: shown.project } : {}), number: shown.item.number });
  };

  return (
    <Sheet open={ref != null} onClose={closeDecisionContext} title={shown.item?.number != null ? `Why #${shown.item.number} needs you` : shown.title} header={<Pill tone="you" label="Context" />} testId="wm-decision-context">
      {read.error != null ? (
        <ReadState loading={false} error={read.error} subject="this decision’s context" onRetry={() => void read.reload()} />
      ) : data == null || view == null ? (
        <ReadState loading={read.loading} error={null} subject="this decision’s context" onRetry={() => void read.reload()} />
      ) : (
        <div className="wm-sb wm-cx">
          {view.note && (
            <p className="wm-cx-gone" role="status">
              {view.note}
            </p>
          )}
          {view.ledHere.length > 0 && (
            <>
              <h2>What led here</h2>
              <ul>
                {view.ledHere.map((l, i) => (
                  <li key={i}>
                    {l.at}: {l.text}
                  </li>
                ))}
              </ul>
            </>
          )}
          {view.rule && (
            <>
              <h2>What the rule says</h2>
              <p>{view.rule}</p>
            </>
          )}
          {view.options.length > 0 && (
            <>
              <h2>The options</h2>
              <ul>
                {view.options.map((o, i) => (
                  <li key={i}>
                    <b>{o.label}</b>
                    {o.recommended ? " (recommended)" : ""}: {o.cost ? `${o.cost} · ` : ""}
                    {o.effect}
                  </li>
                ))}
              </ul>
            </>
          )}
          {view.ifItWaits && (
            <>
              <h2>If it waits</h2>
              <p>{view.ifItWaits}</p>
            </>
          )}
          {view.own && (
            <>
              <h2>The agent’s own words</h2>
              <p>{view.own}</p>
            </>
          )}
          {(view.foot || shown.item) && (
            <div className="wm-gen">
              <span>
                {view.foot}
                {view.stale && " The task has moved on since."}
                {view.foot && shown.item ? " " : ""}
                {shown.item && (
                  <button type="button" className="wm-ref" onClick={openTask}>
                    {shown.item.number != null ? `Open #${shown.item.number}` : "Open the task"}
                  </button>
                )}
              </span>
            </div>
          )}
        </div>
      )}
    </Sheet>
  );
}

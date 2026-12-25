// The task side panel (UI build plan row 5; round 4 §3, mockup `#sheet`): opens from every Activity row and every `#n` of the new screens (`openWorkItem`). A native modal side sheet:
// the status pill, the task's heading, where it started, what is happening, who and on which model, the history on the rail, and two buttons at most. Esc, ×, and a click outside close it,
// and the browser gives focus back to what opened it.
//
//   Open <agent>'s session   only when a run of the task has a session: the same action as "Open session" on a run card (the box opens or re-creates the window, which is selected)
//   Show where it started    only when the task came from a message: opens that conversation (the Conversation tab of the project)
//
// A failure that still stands adds its reason and Run again / Reconnect / Drop (`FailureActions`). Nothing else is drawn (round 4 §3: no run log, no "move to another task"). A read that fails is one calm line with Retry; a slow one shows the loader inside the panel.

import { useEffect, useMemo, useRef, useState } from "react";
import { errText } from "../agents/agentsView";
import { useOpenTask } from "../agents/useOpenTask";
import { failureReason } from "../../shared/workWords.mjs";
import { nowMs } from "../clock";
import { useModelCatalog } from "../modelCatalog";
import { useStore } from "../store";
import { ReadState } from "./ReadState";
import { Sheet } from "./Sheet";
import { Pill } from "./StatusPill";
import { OpenSessionButton, PanelRows } from "./PanelParts";
import { FailureActions } from "./FailureActions";
import { RunResult } from "./runDetail";
import { catalogueOf } from "./projectView";
import { agentOf, factsOf, historyViews, pillFor, sessionRun, startedLine, taskHeading, withRunModel } from "./taskPanelView";
import { closeWorkItem, useWorkItemRef } from "./taskPanelStore";
import { useWorkRead } from "./useWorkRead";
import { useRecoveryOn } from "./workModes";

export type ShowWhere = (project: string, from: { sessionId: string; messageId: string }) => Promise<void>;

export function WorkTaskPanel({ onShowWhere }: {
  /** Opens the conversation the task started from (App owns where that is). Throws the sentence that says why not. */
  onShowWhere: ShowWhere;
}) {
  const ref = useWorkItemRef();
  const key = ref ? `${ref.project ?? ""}:${ref.item}` : null;
  const read = useWorkRead(ref ? () => window.api.workItem({ item: ref.item, ...(ref.project ? { project: ref.project } : {}) }) : null, key, { project: ref?.project });
  const { models } = useModelCatalog();
  const catalogue = useMemo(() => catalogueOf(models), [models]);
  const { open: openSession, busyId, error: sessionError } = useOpenTask();
  const [where, setWhere] = useState<{ busy: boolean; error: string | null }>({ busy: false, error: null });

  // another task, or the panel closed and opened again: nothing of the last one's outcome stays
  useEffect(() => setWhere({ busy: false, error: null }), [key]);

  const data = ref ? read.data : null;
  const now = nowMs();
  const heading = data ? taskHeading(data.item.number, data.item.title) : ref ? taskHeading(ref.number ?? (typeof ref.item === "number" ? ref.item : null), ref.title ?? "") || "Task" : "";
  const pill = data ? pillFor(data) : null;
  const recovery = useRecoveryOn();
  const agent = data ? agentOf(data) : null;
  // opened from a chip: that run is the one in view (no session to open while it has none), whatever else the task has run
  const focus = ref?.run ?? null;
  // an older or unpaired transport that cannot open a run's session gets no button for it
  const run = data && typeof window.api.delegateOpenSession === "function" ? (focus ? (focus.canOpen && focus.jobId ? { jobId: focus.jobId } : null) : sessionRun(data)) : null;
  const subtitle = data ? startedLine(data, now) : null;
  // the Conversation tab it opens is a project's: only a task opened with its project can say where it started
  const from = ref?.project ? (data?.header.startedFrom ?? null) : null;
  // the heading, pill and subtitle stay while the panel slides out (its body does the same inside Sheet)
  const head = useRef({ heading, pill, subtitle });
  if (ref) head.current = { heading, pill, subtitle };

  const session = async () => {
    if (!run) return;
    const before = useStore.getState().navSeq;
    await openSession(run.jobId);
    // the window was selected (the store's navigation counter moved): the panel has done its job
    if (useStore.getState().navSeq !== before) closeWorkItem();
  };

  const showWhere = async () => {
    if (!from || where.busy) return;
    setWhere({ busy: true, error: null });
    try {
      await onShowWhere(ref?.project as string, from);
      setWhere({ busy: false, error: null });
      closeWorkItem();
    } catch (e) {
      setWhere({ busy: false, error: errText(e) });
    }
  };

  return (
    <Sheet open={ref != null} onClose={closeWorkItem} title={head.current.heading} header={head.current.pill ? <Pill tone={head.current.pill.tone} label={head.current.pill.label} /> : undefined} subtitle={head.current.subtitle} testId="wm-task-panel">
      {read.error != null ? (
        <>
          <ReadState loading={false} error={read.error} subject="this task’s history" onRetry={() => void read.reload()} />
          {focus && <RunResult run={focus} heading="This run" />}
        </>
      ) : data == null ? (
        <>
          <ReadState loading={read.loading} error={null} subject="this task’s history" onRetry={() => void read.reload()} />
          {focus && <RunResult run={focus} heading="This run" />}
        </>
      ) : (
        <>
          <dl className="wm-kv">
            {withRunModel(factsOf(data, now, catalogue), focus, catalogue).map((f) => (
              <div key={f.label} className="wm-kv-row">
                <dt>{f.label}</dt>
                <dd>
                  <span className="wm-clamp" title={f.value}>
                    {f.value}
                  </span>
                  {f.note && <span className="wm-muted"> ({f.note})</span>}
                </dd>
              </div>
            ))}
          </dl>
          {data.failure && (
            <div className="wm-panel-fail" data-testid="wm-panel-failure">
              <p className="wm-panel-fail-line">{failureReason(data.failure.endReason, { durationMs: data.failure.durationMs ?? null }) ?? "Didn’t finish"}</p>
              <FailureActions project={ref?.project} item={data.item.id} number={data.item.number} title={data.item.title} actions={data.failure.actions} endReason={data.failure.endReason} model={data.failure.model} beforeReconnect={closeWorkItem} />
            </div>
          )}
          {focus && <RunResult run={focus} heading="This run" />}
          <div className="wm-sb">
            <h2>History</h2>
            <PanelRows rows={historyViews(data, now, catalogue, recovery)} />
            {(run || from) && (
              <div className="wm-acts">
                {run && (
                  <OpenSessionButton agent={focus?.agentName ?? agent?.name} live={(focus ? data.runs.find((r) => r.jobId === focus.jobId)?.live : undefined) ?? data.header.pill === "running"} disabled={busyId != null} busy={busyId === run.jobId} onClick={() => void session()} />
                )}
                {from && (
                  <button type="button" className="wm-btn" disabled={where.busy} aria-busy={where.busy || undefined} onClick={() => void showWhere()}>
                    Show where it started
                    <small>Opens the conversation at the message it came from.</small>
                  </button>
                )}
              </div>
            )}
            {(sessionError || where.error) && (
              <p className="wm-err wm-panel-err" role="alert">
                {sessionError ?? where.error}
              </p>
            )}
          </div>
        </>
      )}
    </Sheet>
  );
}

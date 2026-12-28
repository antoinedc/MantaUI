// The side panel of a background job that belongs to no tracker item (a chip in the conversation whose run the box lists under no task). The task panel's shape (`TaskPanel`): the state's pill, the
// heading, "Started 09:41", the facts (what it is doing, who, the model, how long), the job's own steps, the result, and "Open session". Esc, ×, and a click outside close it (`Sheet`), and the
// browser gives focus back to the chip that opened it. The job is read from the store, so a running one moves on in front of you.

import { useMemo } from "react";
import { nowMs } from "../clock";
import { useModelCatalog } from "../modelCatalog";
import { findJobById } from "../jobProgress";
import { useStore } from "../store";
import { OpenSessionButton, PanelRows } from "./PanelParts";
import { Sheet } from "./Sheet";
import { Pill } from "./StatusPill";
import { RunResult } from "./runDetail";
import { closeJobPanel, useJobPanelRef } from "./jobPanelStore";
import { jobCanOpen, jobFacts, jobPill, jobSteps, jobSubtitle, liveState } from "./jobPanelView";
import { catalogueOf } from "./projectView";
import { useRunRecovery } from "./recoveryState";
import { useOpenSession } from "./openSession";

export function JobPanel() {
  const ref = useJobPanelRef();
  const jobId = ref?.run.jobId ?? null;
  const job = useStore((s) => findJobById(s.jobs, jobId));
  const skew = useStore((s) => (job ? s.jobSkew[job.id] : undefined));
  const { models } = useModelCatalog();
  const catalogue = useMemo(() => catalogueOf(models), [models]);
  const now = nowMs();
  const state = ref ? liveState(ref.state, job) : null;
  // on the live job, not the chip's snapshot: a run that has started since shows the button
  const canOpen = jobId != null && state != null && jobCanOpen(state);
  const { open, busy, error } = useOpenSession(canOpen ? jobId : null);
  const recovery = useRunRecovery(jobId);
  const pill = ref && state ? jobPill(state, recovery) : null;
  const facts = ref ? jobFacts(ref, job, now, skew, catalogue) : [];
  const steps = jobSteps(job);
  // a failure the job record knows when the chip did not (a run that ended since)
  const result = ref ? { ...ref.run, error: ref.run.error ?? (state?.phase === "ended" ? (job?.error ?? null) : null) } : null;

  const session = async () => {
    const before = useStore.getState().navSeq;
    await open();
    // the window was selected (the store's navigation counter moved): the panel has done its job
    if (useStore.getState().navSeq !== before) closeJobPanel();
  };

  return (
    <Sheet open={ref != null} onClose={closeJobPanel} title={ref?.title ?? ""} header={pill ? <Pill tone={pill.tone} label={pill.label} /> : undefined} subtitle={ref ? jobSubtitle(ref, job, now) : null} testId="wm-job-panel">
      {ref && result && (
        <>
          <dl className="wm-kv">
            {facts.map((f) => (
              <div key={f.label} className="wm-kv-row">
                <dt>{f.label}</dt>
                <dd>
                  <span className="wm-clamp" title={f.value}>
                    {f.value}
                  </span>
                </dd>
              </div>
            ))}
          </dl>
          {steps && steps.rows.length > 0 && (
            <div className="wm-sb">
              <h2>{`Steps · ${steps.summary}`}</h2>
              <PanelRows rows={steps.rows} />
            </div>
          )}
          <RunResult run={result} heading="Result" />
          {canOpen && (
            <div className="wm-sb">
              <div className="wm-acts">
                <OpenSessionButton agent={ref.run.agentName} live={state?.phase === "running"} disabled={busy} busy={busy} onClick={() => void session()} />
              </div>
              {error && (
                <p className="wm-err wm-panel-err" role="alert">
                  {error}
                </p>
              )}
            </div>
          )}
        </>
      )}
    </Sheet>
  );
}

// What a status line in the conversation used to say when it expanded, besides who and what: the task's report, the autonomy lines (told / blocked / exceeded) and a start failure's reason.
// The chip no longer expands; it opens a side panel, and both panels (the task's, `TaskPanel`, and the one for a job with no task, `JobPanel`) draw this under their facts.

import { renderMarkdown } from "../MarkdownBody";

/** The run a chip is about, as plain data the panels draw. `canOpen`: the job's session can be opened (not while starting, not when it never started). */
export type RunDetail = {
  jobId: string | null;
  canOpen: boolean;
  /** The agent's display name, when the call or the job carried one. */
  agentName: string | null;
  /** The model-written report of a finished run, cleaned. */
  report: string | null;
  /** The autonomy lines: what the run told you, what was blocked, what it exceeded. */
  notes: string[];
  /** A start failure's reason. */
  error: string | null;
  /** The model the run ran on ("provider/model"), and whether Auto chose it: the task panel names this run's model, not the task's newest run's. */
  model: string | null;
  auto: boolean;
};

export const hasRunResult = (r: Pick<RunDetail, "report" | "notes" | "error">): boolean => !!r.report || r.notes.length > 0 || !!r.error;

/** The run's block of a panel (its heading is the panel's to say: the task panel already has a "Result" fact of its own); nothing when the run has no report, no notes and no failure. */
export function RunResult({ run, heading }: { run: Pick<RunDetail, "report" | "notes" | "error">; heading: string }) {
  if (!hasRunResult(run)) return null;
  return (
    <div className="wm-sb wm-run-result" data-testid="wm-run-result">
      <h2>{heading}</h2>
      {run.report && <div data-testid="background-result-text">{renderMarkdown(run.report)}</div>}
      {run.notes.map((n) => (
        <p key={n} className="wm-run-note">
          {n}
        </p>
      ))}
      {run.error && (
        <p className="wm-err" data-testid="background-failure">
          {run.error}
        </p>
      )}
    </div>
  );
}

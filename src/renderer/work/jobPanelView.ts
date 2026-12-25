// The side panel of a background job that belongs to no tracker item, as words and rows. Pure: the chip's snapshot (`JobPanelRef`) and the job in the store in, what `JobPanel` draws out.
// It has the task panel's shape (pill, heading, subtitle, facts block, rows, one "Open session" button), filled from what a job record has instead of what the tracker has.

import type { DelegateJob } from "../../shared/types";
import { boxNow, plainLine } from "../jobProgress";
import type { JobPanelRef } from "./jobPanelStore";
import type { LogoState } from "./StatusLogo";
import { elapsedText, modelText, timeText, type PillTone } from "./projectView";
import { lineWords, type LineState } from "./taskLines";
import type { RunRecovery } from "../jobProgress";
import type { Facts, HistoryView } from "./taskPanelView";

const TERMINAL: Record<string, string> = { done: "completed", failed: "failed", stopped: "stopped" };
const LIVE_PHASES: ReadonlyArray<LineState["phase"]> = ["running", "paused", "settling"];

/** The state to show: the chip's, unless the job has started or ended since the chip was pressed (the panel stays open while a run moves on). */
export function liveState(s: LineState, job: DelegateJob | undefined): LineState {
  const ended = job ? TERMINAL[job.status] : undefined;
  if (ended && LIVE_PHASES.includes(s.phase)) return { phase: "ended", state: ended };
  return s.phase === "starting" && job?.status === "running" ? { phase: "running", questions: s.questions } : s;
}

/** The job's session can be opened once the run has started (the chip's own rule: not while starting, not when it never started), judged on the state as it is now. */
export const jobCanOpen = (s: LineState): boolean => s.phase !== "starting" && s.phase !== "not-started";

const TONE: Record<LogoState, PillTone> = { run: "you", you: "you", wait: "wait", ok: "ok", bad: "bad", queued: "idle", idle: "idle" };

/** The pill: the chip's own state words, capitalised ("Running", "Done", "Failed to start"). */
export function jobPill(s: LineState, recovery?: RunRecovery): { tone: PillTone; label: string } {
  const w = lineWords(s, recovery);
  return { tone: TONE[w.tone], label: w.words.charAt(0).toUpperCase() + w.words.slice(1) };
}

/** Auto chose the model when the launch named none (the box's own rule for a delegated run, `runItem.mjs`); a run whose job record is gone says nothing of it. */
const autoOf = (job: DelegateJob | undefined): boolean => !!job && job.origin === "delegate" && !(typeof job.requestedModel === "string" && job.requestedModel.includes("/"));

/** The job ran on a model Auto chose: it has a model on record and its launch named none. */
export const jobAuto = (job: DelegateJob | undefined): boolean => !!job?.modelUsed && autoOf(job);

/** "Started 09:41": when the job began, else when the conversation saw it. */
export function jobSubtitle(ref: Pick<JobPanelRef, "at">, job: DelegateJob | undefined, now: number): string | null {
  const at = job?.startedAt || job?.createdAt || ref.at;
  return at ? `Started ${timeText(at, now)}` : null;
}

/** The key/value block: what it is doing now, who, the model (the catalogue's name, "(auto)" when Auto chose it, never "Auto"), how long. A row the job gave no fact for is not drawn. */
export function jobFacts(ref: JobPanelRef, job: DelegateJob | undefined, now: number, skew: number | undefined, catalogue: Map<string, string>): Facts {
  const out: Facts = [];
  const state = liveState(ref.state, job);
  const live = LIVE_PHASES.includes(state.phase);
  const line = live ? plainLine(job?.view?.headline) || plainLine(job?.activity) : "";
  if (line) out.push({ label: "Now", value: line });
  const agent = ref.run.agentName ?? job?.agentName;
  if (agent) out.push({ label: "Who", value: agent });
  const model = job?.modelUsed || job?.model || ref.model;
  const shown = modelText(model, jobAuto(job), catalogue);
  if (shown) out.push({ label: "Model", value: shown });
  // a job that reported only a count (no list) shows it here; one with a list draws it as the panel's Steps section
  const steps = jobSteps(job);
  if (steps && steps.rows.length === 0) out.push({ label: "Steps", value: `${steps.summary} done` });
  const start = job?.view?.startedAt ?? job?.startedAt;
  const end = job?.view?.endedAt ?? job?.finishedAt;
  if (start && end) out.push({ label: "Ran for", value: elapsedText(end - start) });
  else if (start && live) out.push({ label: "Running for", value: elapsedText(boxNow(now, skew) - start) });
  return out;
}

const STEP_LOGO: Record<"done" | "current" | "pending", LogoState> = { done: "ok", current: "run", pending: "queued" };

/** The job's own steps (its checklist, when it reported one), as the rows of the panel's list. `summary`: "2 of 5". */
export function jobSteps(job: DelegateJob | undefined): { summary: string; rows: HistoryView[] } | null {
  const steps = job?.view?.steps;
  if (!steps) return null;
  const rows = steps.items.map((it, i): HistoryView => ({ key: `${i}`, logo: STEP_LOGO[it.status], label: plainLine(it.text, 200), agent: null, model: null, time: "" }));
  return { summary: `${steps.done} of ${steps.total}`, rows };
}

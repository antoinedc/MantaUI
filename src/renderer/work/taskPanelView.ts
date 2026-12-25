// The task side panel as words and rows (UI build plan row 5; round 4 §3–§4, mockup `openItem`). Pure: the box's `work:item` in, what the panel draws out.

import type { ItemHistoryRow, ItemPill, WorkItem } from "../../shared/workTypes";
import type { LogoState } from "./StatusLogo";
import type { PillTone } from "./projectView";
import { failureReason, recoveryText } from "../../shared/workWords.mjs";
import { elapsedText, modelText, timeText } from "./projectView";

export const PILL: Record<ItemPill, { tone: PillTone; label: string }> = {
  running: { tone: "you", label: "Running" },
  done: { tone: "ok", label: "Done" },
  next: { tone: "idle", label: "Next" },
  waiting: { tone: "wait", label: "Waiting" },
  "needs-you": { tone: "you", label: "Needs you" },
};

/** The panel's pill: a task being recovered says so; one whose failure is asked about needs you. */
export function pillFor(item: Pick<WorkItem, "header" | "recovery">): { tone: PillTone; label: string } {
  if (!item.recovery) return PILL[item.header.pill];
  return item.recovery.state === "asking" ? PILL["needs-you"] : { tone: "you", label: "Recovering" };
}

/** "#212 Google's earlier closing time wins". */
export const taskHeading = (number: number | null | undefined, title: string): string => (number != null ? `#${number} ${title}` : title);

/** The line under the heading: "Started from “can we also log …” · 09:41". Nothing when the task did not come from a message. */
export function startedLine(item: Pick<WorkItem, "header" | "history">, now: number): string | null {
  if (!item.header.startedFrom) return null;
  const request = item.history.find((h) => h.kind === "request");
  const created = request ?? item.history.find((h) => h.kind === "created");
  const what = request?.text ? `“${request.text}”` : "your request";
  return `Started from ${what}${created ? ` · ${timeText(created.at, now)}` : ""}`;
}

/** The agent that is on the task or last was: the running row's, else the newest run's in the history. */
export function agentOf(item: Pick<WorkItem, "now" | "history">): { name: string; model: string | null; auto: boolean } | null {
  if (item.now?.agentName || item.now?.agent) return { name: item.now.agentName ?? (item.now.agent as string), model: item.now.model ?? null, auto: item.now.auto === true };
  const run = item.history.find((h) => (h.kind === "run-started" || h.kind === "run-ended") && h.agentName);
  return run ? { name: run.agentName as string, model: run.model ?? null, auto: run.auto === true } : null;
}

export type Facts = Array<{ label: string; value: string; note?: string }>;

/** The key/value block: Result or Now, who, model, how long. A row the box gave no fact for is not drawn (a model the box doesn't know yet is no row: "Auto" is not a model). */
export function factsOf(item: WorkItem, now: number, catalogue: Map<string, string>): Facts {
  const out: Facts = [];
  const pill = item.header.pill;
  if (item.recovery) out.push({ label: "Now", value: recoveryText(item.recovery, (ms) => timeText(ms, now)) });
  else if (pill === "done" && item.result) {
    const r = item.result;
    // a failure with no report of its own says why in one plain sentence; a report is the agent's own words and stays as it is
    const text = r.status === "failed" && r.endReason ? failureReason(r.endReason, { durationMs: r.durationMs ?? null }) : r.text;
    out.push({ label: "Result", value: `${text ?? (r.status === "done" ? "Done" : r.status === "failed" ? "Didn’t finish" : "Stopped")} at ${timeText(r.at, now)}` });
  }
  else if (pill === "needs-you" && item.item.held?.text) out.push({ label: "Now", value: item.item.held.text });
  else if (item.now) out.push({ label: "Now", value: item.now.line ?? "Running" });
  const agent = agentOf(item);
  if (agent) {
    out.push({ label: "Who", value: agent.name });
    const model = modelText(agent.model, agent.auto, catalogue);
    if (model) out.push({ label: "Model", value: model, ...(pill === "done" ? { note: "ran on" } : pill === "next" || pill === "waiting" ? { note: "will run on" } : {}) });
  }
  if (item.now) out.push({ label: "Running for", value: elapsedText(now - item.now.startedAt) });
  return out;
}

/** The Model fact of the run a chip was pressed for, in place of the task's newest run's (a run whose model isn't known leaves the task's row as it was). */
export function withRunModel(facts: Facts, run: { model: string | null; auto: boolean } | null, catalogue: Map<string, string>): Facts {
  const value = run ? modelText(run.model, run.auto, catalogue) : null;
  if (!value) return facts;
  const at = facts.findIndex((f) => f.label === "Model");
  if (at < 0) return [...facts, { label: "Model", value }];
  return facts.map((f, i) => (i === at ? { ...f, value } : f));
}

/** One line of the history: what happened is the label; who did it (the agent) and on what (the model) are parts of their own, so the panel can weigh them differently. */
export type HistoryView = { key: string; logo: LogoState; label: string; agent: string | null; model: string | null; time: string };

/** Who did it and on what, for a run's lines; a model the box doesn't know says nothing (never "Auto"), and with no agent there is no model part. */
const who = (h: ItemHistoryRow, catalogue: Map<string, string>): { agent: string | null; model: string | null } => {
  const agent = h.agentName ?? h.agent ?? null;
  return { agent, model: agent ? modelText(h.model, h.auto, catalogue) : null };
};

const END: Record<NonNullable<ItemHistoryRow["status"]>, { logo: LogoState; word: string }> = { done: { logo: "ok", word: "Finished" }, failed: { logo: "bad", word: "Didn’t finish" }, stopped: { logo: "queued", word: "Stopped" } };

/** The timeline, oldest first (the way it reads into "now"): one line per thing that happened. The newest run that has begun and not ended is the one still going. */
export function historyViews(item: Pick<WorkItem, "history" | "header">, now: number, catalogue: Map<string, string>, recovery = false): HistoryView[] {
  const running = item.header.pill === "running";
  const liveStart = running ? item.history.find((h) => h.kind === "run-started") : undefined;
  return [...item.history]
    .sort((a, b) => a.at - b.at)
    .map((h, i): HistoryView => {
      const by = h.kind === "run-started" || h.kind === "run-ended" ? who(h, catalogue) : { agent: null, model: null };
      let logo: LogoState = "ok";
      let text: string;
      switch (h.kind) {
        case "run-started":
          logo = h === liveStart ? "run" : "ok";
          text = h.text ?? "Started";
          break;
        case "run-ended":
          logo = recovery && h.status === "failed" ? "queued" : END[h.status ?? "done"].logo;
          text = (h.status === "failed" ? failureReason(h.text, { durationMs: h.durationMs ?? null }) : h.text) ?? END[h.status ?? "done"].word;
          break;
        case "created":
          logo = "queued";
          text = "Added";
          break;
        case "request":
          logo = "you";
          text = h.text ? `You asked: ${h.text}` : "You asked for it";
          break;
        case "asked":
          logo = "you";
          text = h.text ? `Asked you: ${h.text}` : "Asked you";
          break;
        case "answered":
          logo = "you";
          text = h.text ? `You answered: ${h.text}` : "You answered";
          break;
        case "report":
          text = h.text ?? "Reported";
          break;
        case "closed":
          logo = h.status === "stopped" ? "queued" : "ok";
          text = h.text ?? (h.status === "stopped" ? "Closed without finishing" : "Closed");
          break;
        case "shipped":
          text = "Shipped";
          break;
        case "version":
          text = "A new version went out";
          break;
        default:
          text = h.text ?? h.kind;
      }
      return { key: `${h.at}:${h.kind}:${i}`, logo, label: text, ...by, time: timeText(h.at, now) };
    });
}

/** The run "Open <agent>'s session" opens: the one going now, else the newest; none when no run has a session. */
export function sessionRun(item: Pick<WorkItem, "runs">): { jobId: string; sessionId: string } | null {
  const withSession = item.runs.filter((r) => r.sessionId);
  const run = withSession.find((r) => r.live) ?? withSession[0];
  return run ? { jobId: run.jobId, sessionId: run.sessionId as string } : null;
}

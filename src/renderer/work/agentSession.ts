// An agent's session as the read-only view shows it (UI build plan row 13, P5; mockup `#session`): Manta's brief, then the steps. Pure: the session's messages in, the brief and the step rows out.
// The brief is the first thing a person (Manta, for an agent) said in the session. The steps are the same rows the conversation's "N steps" line opens (`stepSummary.ts`), in the order they
// happened, one row per run of tool calls in the box's own words. Nothing here reads, and nothing is said that the box didn't.

import type { FleetEnded, FleetTask, OpencodeMessage } from "../../shared/types";
import { concatUserMessageText, isRenderableMessage } from "../chatUtils";
import { layoutTranscript } from "../toolActivity";
import { computeSteps, type StepRow } from "./stepSummary";
import { elapsedText, modelText, timeText } from "./projectView";
import type { LogoState } from "./StatusLogo";
import { beingRecovered } from "./recoveryState";
import type { RunRecovery } from "../jobProgress";

export type Brief = { text: string; at: number | null };

export function briefAndSteps(messages: readonly OpencodeMessage[]): { brief: Brief | null; steps: StepRow[] } {
  const first = messages.find((m) => m.info.role === "user" && isRenderableMessage(m));
  const text = first ? concatUserMessageText(first).trim() : "";
  const brief = first && text ? { text, at: first.info.time?.created ?? null } : null;
  // The layout takes the messages as they are (the box's run views ride on their parts). A session that is still running is read as finished: its newest run is a step like the others.
  const layout = layoutTranscript([...messages], { running: false, showThinking: false });
  const steps = [...computeSteps(messages, layout.blocksByMessage, { running: false }).values()].flatMap((s) => s.rows);
  return { brief, steps };
}

export type SessionHead = {
  logo: LogoState;
  /** The logo's name, where its state's own would be wrong ("Recovering"). */
  logoLabel?: string;
  /** "Running", "Done", … */
  state: string;
  /** "dev with Sonnet 5.5 · 28 min · branch build-duplicate-merge" */
  line: string;
  /** What it is doing now, while it runs. */
  now: string | null;
  agent: string;
  number: number | null;
  title: string;
  jobId: string;
  /** Not ended: it runs, or is paused (Stop applies to both). */
  running: boolean;
  /** Paused by the user: Resume applies beside Stop. */
  paused: boolean;
  /** A task of its own (a job): Stop and its job apply. A chat that is working has none. */
  isTask: boolean;
};

const ENDED: Record<FleetEnded["outcome"], { logo: LogoState; state: string }> = {
  done: { logo: "ok", state: "Done" },
  "didnt-finish": { logo: "bad", state: "Didn’t finish" },
  interrupted: { logo: "bad", state: "Interrupted" },
  stopped: { logo: "queued", state: "Stopped" },
};

/** The header of the session view from the box's row for it (a running one or one that ended today). */
export function sessionHead(row: { kind: "running"; task: FleetTask } | { kind: "ended"; task: FleetEnded }, now: number, catalogue: Map<string, string>, agentName: (slug: string) => string, recovery?: RunRecovery): SessionHead {
  const t = row.task;
  const agent = agentName(t.agentSlug);
  // Auto is a way of choosing, not a model: with no model known the "with …" part is left out
  const model = modelText(t.model, undefined, catalogue);
  const by = model ? `${agent} with ${model}` : agent;
  const base = { agent, number: t.item?.number ?? null, title: t.item?.title ?? t.title, jobId: t.jobId, isTask: t.kind !== "chat" && !!t.jobId };
  if (row.kind === "ended") {
    const recovering = beingRecovered(recovery);
    const end = recovering ? { logo: recovering.logo, logoLabel: recovering.label, state: recovering.words } : ENDED[row.task.outcome];
    return { ...base, ...end, line: [by, `ended at ${timeText(row.task.endedAt, now)}`, row.task.branch ? `branch ${row.task.branch}` : null].filter(Boolean).join(" · "), now: null, running: false, paused: false };
  }
  const paused = row.task.status === "paused-by-you";
  const for_ = row.task.startedAt != null ? elapsedText(now - row.task.startedAt) : null;
  return {
    ...base,
    logo: paused ? "wait" : "run",
    state: paused ? "Paused" : "Running",
    line: [by, paused ? null : for_, row.task.branch ? `branch ${row.task.branch}` : null].filter(Boolean).join(" · "),
    now: paused ? null : row.task.oneLiner?.trim() || null,
    running: true,
    paused,
  };
}

/** The words an instruction about this session carries, and the box's placeholder for it: by the task's number where it has one, else by its title. */
export function aboutSession(h: Pick<SessionHead, "number" | "title">): { ref: string; frame: (typed: string) => string } {
  const ref = h.number != null ? `#${h.number}` : `“${h.title}”`;
  return { ref, frame: (typed) => `Re ${ref}: ${typed}` };
}

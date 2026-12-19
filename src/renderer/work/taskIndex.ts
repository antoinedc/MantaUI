// Which task of the project a line in the conversation is about (UI build plan row 15). The conversation knows a run by its job (`jobId`) and by when it started or ended; the task has a number
// and an id, and the box has no read that turns one into the other. This is the client's match over two reads it already makes for the screen (`work:project`, `work:activity`), and it
// never guesses: a line is matched exactly by the live run's job, or by the one run of this agent that started (or ended) in the same two minutes; two candidates that can't be told apart match
// nothing, and the line then carries no number.
//
// Pure, no React.

import type { ActivityRow, NowRow } from "../../shared/workTypes";

/** How close a run's start (or end) on the box's clock must be to the moment the conversation saw it. */
export const MATCH_WINDOW_MS = 120_000;

export type TaskQuery = {
  /** The line is about a run that started (a start row, a running card) or ended (a result). */
  kind: "start" | "end";
  jobId?: string | null;
  /** When it was seen in the conversation, ms since the epoch. */
  at: number | null;
  /** The agent's slug as the box names it in the feed (`dev`, not `agent-dev`). */
  agent?: string | null;
  title?: string | null;
};

export type TaskFacts = { itemId: string; number: number; title: string; agent: string | null; agentName: string | null; model: string | null };

export type TaskIndex = { now: ReadonlyArray<NowRow>; activity: ReadonlyArray<ActivityRow> };
export const EMPTY_INDEX: TaskIndex = { now: [], activity: [] };

/** `agent-dev` and `dev` are the same agent: the transcript's records carry the first, the feed the second. */
export const agentSlug = (agent: string | null | undefined): string | null => (typeof agent === "string" && agent ? agent.replace(/^agent-/, "") : null);

const norm = (s: string | null | undefined): string => (s ?? "").trim().toLowerCase();

const factsOfNow = (r: NowRow): TaskFacts => ({ itemId: r.itemId, number: r.number, title: r.title, agent: r.agent, agentName: r.agentName, model: r.model });
const factsOfRow = (r: ActivityRow): TaskFacts | null =>
  r.itemId && r.number != null ? { itemId: r.itemId, number: r.number, title: r.title, agent: r.agent ?? null, agentName: r.agentName ?? null, model: r.model ?? null } : null;

export function resolveTask(index: TaskIndex, q: TaskQuery): TaskFacts | null {
  if (q.jobId) {
    const live = index.now.find((r) => r.jobId === q.jobId);
    if (live) return factsOfNow(live);
  }
  if (q.at == null) return null;
  const kind = q.kind === "start" ? "run-started" : "run-ended";
  const agent = agentSlug(q.agent);
  let near = index.activity.filter((r) => r.kind === kind && r.itemId && r.number != null && Math.abs(r.at - q.at!) <= MATCH_WINDOW_MS);
  if (agent) near = near.filter((r) => !r.agent || agentSlug(r.agent) === agent);
  const items = new Set(near.map((r) => r.itemId));
  if (items.size > 1 && q.title) {
    const titled = near.filter((r) => norm(r.title) === norm(q.title));
    if (new Set(titled.map((r) => r.itemId)).size >= 1) near = titled;
  }
  const distinct = new Set(near.map((r) => r.itemId));
  if (distinct.size !== 1) return null;
  // the closest of that item's rows in time carries the agent and model of the run
  const best = near.reduce((a, b) => (Math.abs(b.at - q.at!) < Math.abs(a.at - q.at!) ? b : a));
  return factsOfRow(best);
}

// The conversation's "N steps" line and its readable list (work-modes P6, UI build plan §1 row 15, mockup r9 `.steps` / `.stepl`).
//
// One finished reply (a turn: the assistant messages between two of your messages) gets ONE quiet line, "23 steps · read 4 sources · 3 tasks started", under
// its last message. It opens a short list: one row per run of tool calls, in the BOX's words (`group.view.label`, WS11 D11), plus a row for each task Manta
// started. Nothing here invents wording for a tool call: counts come from the box's `part.view.activity.kind` / `group.view.calls`, and a row says what the
// box says. The only words made here are the quiet line's phrases ("read N sources"), which tally the box's kinds.
//
// Pure, no React, no DOM. Rules that follow the transcript's own: a message a run spilled into draws nothing, so the line sits on the turn's LAST message;
// a turn still running has no line (the working line is its status; the line appears when the reply is complete). Results are stabilised by content so a
// streaming delta does not hand a fresh object to every memoized row (AGENTS.md "Transcript row memoization").

import type { OpencodeMessage, OpencodePart, PartView } from "../../shared/types";
import { isRenderableMessage } from "../chatUtils";
import type { Block, ToolGroup } from "../toolActivity";
import { START_TASK_TOOL, refusalOf, startInputOf } from "../chatTask";

/** One task Manta started inside a run of calls: what the call itself says (its input and its answer), never more. */
export type StepTask = {
  /** The call's part id. */
  key: string;
  /** The title Manta gave the task. */
  title: string;
  /** The agent's slug when the call named one (`agent_handoff`); a task started with `agent_start_task` names none, and the job store says which agent ran it. */
  agent: string | null;
  /** "provider/model" when the call chose one; otherwise the agent's own, which only the job store or the feed knows. */
  model: string | null;
  /** The job's id as the call's answer states it ("(job 1a2b3c4d)"); null when the answer doesn't. */
  jobId: string | null;
  /** When the call ran, ms since the epoch. */
  at: number | null;
  /** The answer says the task is queued ("Queued: all background slots are busy…"): it has not started, so no run that started in the window is its run. */
  queued: boolean;
};

export type StepRow = {
  /** Stable within the turn: the run's id (or the task part's id). */
  key: string;
  /** What the box says the run did ("Read 3 files, ran a command"), or the task row's own sentence. */
  title: string;
  /** The calls inside, as the box words each ("Read a.ts · Ran npm test"), clipped; empty for a lone call (the title already says it). */
  detail: string;
  /** When it started, ms since the epoch; null when the box gave no time. */
  at: number | null;
  failed: number;
  /** The kind of the row's first counted call, for the small icon. */
  kind: string;
  /** The tasks this run started, each with who ran it as far as the call says. Their labels are not repeated in `detail`. */
  tasks: StepTask[];
  /** The run itself (its id is `key`): the row opens today's tool output view for it (`ToolActivityList`). */
  group: ToolGroup;
};

export type StepsSummary = {
  /** The turn's first assistant message id: stable while the turn grows, the key of its open/closed state. */
  key: string;
  steps: number;
  failed: number;
  /** "23 steps · read 4 sources · 3 tasks started" */
  line: string;
  rows: StepRow[];
};

export type StepsByMessage = ReadonlyMap<string, StepsSummary>;
export const NO_STEPS: StepsByMessage = new Map();

const KIND_SOURCES = new Set(["read", "search", "list", "fetch", "websearch"]);
const KIND_EDITS = new Set(["edit", "write"]);
/** Parts of one row's detail before "+N more". */
const DETAIL_MAX = 4;
const MAX_PHRASES = 3;

const view = (p: OpencodePart): PartView | undefined => (p as { view?: PartView }).view;
const stateOf = (p: OpencodePart): { status?: string; time?: { start?: number } } => ((p as { state?: unknown }).state ?? {}) as { status?: string; time?: { start?: number } };
const toolName = (p: OpencodePart): string => String((p as { tool?: unknown }).tool ?? "").toLowerCase().replace(/^(?:mcp|manta)[_-]/, "");

/** Manta starting work for someone else: an agent's task, or a hand-off to one (`agent_handoff`, `agent_start_task`) and a background job. */
const isStartTool = (p: OpencodePart): boolean => {
  const name = toolName(p);
  return name === START_TASK_TOOL || name === "agent_handoff" || view(p)?.activity?.kind === "delegate";
};

const outputOf = (p: OpencodePart): string => {
  const out = (p as { state?: { output?: unknown } }).state?.output;
  return typeof out === "string" ? out : "";
};

/** A call that started a task: finished (not failed, not refused). */
function startedATask(p: OpencodePart): boolean {
  if (p.type !== "tool" || !isStartTool(p)) return false;
  if (stateOf(p).status !== "completed") return false;
  if (toolName(p) === START_TASK_TOOL) return refusalOf(p) == null;
  // the handoff tool answers a refusal as a sentence, not as an error
  if (toolName(p) === "agent_handoff") return !/^Not handed off/.test(outputOf(p));
  return true;
}

/** "(job job_0a1b…)", "(task job_0a1b…,", "(id 1a2b3c4d)" and the older 8-hex ids: how the start tools state the job's id in their answer (agent_handoff, agent_start_task, delegate, the queued text). */
const JOB_ID = /\b(?:job|task|id) (job_[0-9A-Za-z-]+|[0-9a-f]{8})\b/;

function taskOf(p: OpencodePart, messageTime: number | null): StepTask {
  const input = ((p as { state?: { input?: Record<string, unknown> } }).state?.input ?? {}) as Record<string, unknown>;
  const text = (k: string) => (typeof input[k] === "string" ? (input[k] as string).trim() : "");
  const start = stateOf(p).time?.start;
  const agent = text("agent").replace(/^@/, "").toLowerCase();
  return {
    key: p.id,
    title: text("title") || text("description") || view(p)?.activity?.label || "a task",
    agent: agent || null,
    model: text("model") || null,
    jobId: JOB_ID.exec(outputOf(p))?.[1] ?? null,
    at: typeof start === "number" ? start : messageTime,
    queued: /^Queued:/.test(outputOf(p)),
  };
}

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

function partLabel(p: OpencodePart): string {
  if (toolName(p) === START_TASK_TOOL) {
    const { title } = startInputOf(p);
    // a started one is a task of the row (its own line); this is the label of one that was refused or failed
    if (title) return `Task not started: ${title}`;
  }
  return view(p)?.activity?.label ?? "";
}

const clip = (labels: string[]): string => {
  const shown = labels.slice(0, DETAIL_MAX).join(" · ");
  return labels.length > DETAIL_MAX ? `${shown} · +${labels.length - DETAIL_MAX} more` : shown;
};

function rowOfGroup(g: ToolGroup, messageTime: number | null): StepRow {
  const counted = g.items.filter((p) => p.type === "tool");
  const first = g.items[0];
  const start = first ? stateOf(first).time?.start : undefined;
  const started = counted.filter(startedATask);
  const labels = counted.filter((p) => !startedATask(p)).map(partLabel).filter(Boolean);
  const onlyTasks = started.length > 0 && started.length === counted.length;
  return {
    key: g.id,
    // a box without runs sends a stand-in group that says no more than a count; a run of nothing but task starts has the box's generic "Used agent start task" label: it says what it did
    title: onlyTasks ? `Started ${plural(started.length, "task", "tasks")}` : g.fallback ? plural(counted.length, "tool call", "tool calls") : g.view.label,
    detail: g.fallback ? "" : counted.length > 1 ? clip(labels) : "",
    tasks: started.map((p) => taskOf(p, messageTime)),
    at: typeof start === "number" ? start : messageTime,
    failed: g.view.failed,
    group: g,
    kind: onlyTasks ? "delegate" : (counted.map((p) => view(p)?.activity?.kind).find(Boolean) ?? "other"),
  };
}

/** "read 4 sources · made 2 edits · 3 tasks started", from the box's kinds, in a fixed order, at most three phrases; "tasks started" is the one that never drops. */
function phrases(parts: OpencodePart[]): string[] {
  let sources = 0;
  let edits = 0;
  let commands = 0;
  let tasks = 0;
  for (const p of parts) {
    if (p.type !== "tool") continue;
    if (startedATask(p)) {
      tasks++;
      continue;
    }
    const kind = view(p)?.activity?.kind;
    if (!kind) continue;
    if (KIND_SOURCES.has(kind)) sources++;
    else if (KIND_EDITS.has(kind)) edits++;
    else if (kind === "bash") commands++;
  }
  const out: string[] = [];
  if (sources) out.push(`read ${plural(sources, "source", "sources")}`);
  if (edits) out.push(`made ${plural(edits, "edit", "edits")}`);
  if (commands) out.push(`ran ${plural(commands, "command", "commands")}`);
  // Work Manta started for someone else is what the person most wants to see: it takes its place first, and the other phrases give way to it, never the reverse.
  if (!tasks) return out.slice(0, MAX_PHRASES);
  return [...out.slice(0, MAX_PHRASES - 1), `${plural(tasks, "task", "tasks")} started`];
}

/** The assistant messages of each turn, split where one of YOUR messages (or a file) begins: the same boundary `layoutTranscript` uses. */
function turnsOf(messages: readonly OpencodeMessage[]): OpencodeMessage[][] {
  const turns: OpencodeMessage[][] = [];
  let cur: OpencodeMessage[] | null = null;
  for (const m of messages) {
    // Manta's finish sentence or quiet line after a reply is no part of it: it must not take the reply's "N steps" line.
    if (m.info.askDone || m.info.askNote) continue;
    if (m.info.role === "user") {
      if (isRenderableMessage(m)) cur = null;
      continue;
    }
    if (!cur) {
      cur = [];
      turns.push(cur);
    }
    cur.push(m);
  }
  return turns;
}

/**
 * The line for every finished reply that did something, keyed by the message that draws it (the turn's last assistant message).
 * `blocksByMessage` is the layout's own (tool runs included): the runs ARE the steps. While `running` the turn at the tail is left out.
 */
export function computeSteps(
  messages: readonly OpencodeMessage[],
  blocksByMessage: ReadonlyMap<string, readonly Block[]>,
  opts: { running: boolean },
): Map<string, StepsSummary> {
  const out = new Map<string, StepsSummary>();
  const turns = turnsOf(messages);
  const last = messages[messages.length - 1];
  const liveTurn = opts.running && last && last.info.role !== "user" ? turns[turns.length - 1] : null;
  for (const turn of turns) {
    if (turn === liveTurn) continue;
    const rows: StepRow[] = [];
    const counted: OpencodePart[] = [];
    let steps = 0;
    let failed = 0;
    for (const m of turn) {
      for (const b of blocksByMessage.get(m.info.id) ?? []) {
        if (b.kind === "tools") {
          const g = b.group;
          rows.push(rowOfGroup(g, m.info.time?.created ?? null));
          steps += g.view.calls;
          failed += g.view.failed;
          counted.push(...g.items);
        }
      }
    }
    if (steps === 0) continue;
    const host = turn[turn.length - 1];
    out.set(host.info.id, {
      key: turn[0].info.id,
      steps,
      failed,
      line: [plural(steps, "step", "steps"), ...phrases(counted)].join(" · "),
      rows,
    });
  }
  return out;
}

const sameTask = (a: StepTask, b: StepTask): boolean => a.key === b.key && a.title === b.title && a.agent === b.agent && a.model === b.model && a.jobId === b.jobId && a.at === b.at && a.queued === b.queued;

/** The same run, drawing the same parts (a part keeps its identity until it changes, so a call whose output arrived is a change). */
const sameGroup = (a: ToolGroup, b: ToolGroup): boolean => a.id === b.id && a.items.length === b.items.length && a.items.every((p, i) => p === b.items[i]);

const sameRow = (a: StepRow, b: StepRow): boolean =>
  sameGroup(a.group, b.group) && a.key === b.key && a.title === b.title && a.detail === b.detail && a.at === b.at && a.failed === b.failed && a.kind === b.kind && a.tasks.length === b.tasks.length && a.tasks.every((t, i) => sameTask(t, b.tasks[i]));

const sameSteps = (a: StepsSummary, b: StepsSummary): boolean =>
  a.key === b.key && a.steps === b.steps && a.failed === b.failed && a.line === b.line && a.rows.length === b.rows.length && a.rows.every((r, i) => sameRow(r, b.rows[i]));

/** Reuse the previous summaries wherever their content is unchanged (a memoized row keeps its prop identity), and `prev` itself when nothing changed. */
export function stabilizeSteps(prev: StepsByMessage | null, next: Map<string, StepsSummary>): StepsByMessage {
  if (!prev) return next;
  let changed = prev.size !== next.size;
  const out = new Map<string, StepsSummary>();
  for (const [id, s] of next) {
    const old = prev.get(id);
    if (old && sameSteps(old, s)) out.set(id, old);
    else {
      changed = true;
      out.set(id, s);
    }
  }
  return changed ? out : prev;
}

/**
 * The layout's blocks with the tool runs taken out: with the steps line, a reply is bare text and the runs are told by the line. A message left with
 * nothing to draw simply gets `[]` (the row predicate hides it, as for an absorbed message). Arrays without a run are returned as they are, and those
 * with one are cached by the source array, so a streaming delta leaves every other row's `blocks` identity alone.
 */
export function withoutToolBlocks(
  blocksByMessage: ReadonlyMap<string, Block[]>,
  cache: WeakMap<Block[], Block[]>,
): Map<string, Block[]> {
  const out = new Map<string, Block[]>();
  for (const [id, blocks] of blocksByMessage) {
    if (!blocks.some((b) => b.kind === "tools")) {
      out.set(id, blocks);
      continue;
    }
    let stripped = cache.get(blocks);
    if (!stripped) {
      stripped = blocks.filter((b) => b.kind !== "tools");
      cache.set(blocks, stripped);
    }
    out.set(id, stripped);
  }
  return out;
}

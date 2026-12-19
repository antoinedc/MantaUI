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

/** A call that started a task: finished (not failed, not refused). */
function startedATask(p: OpencodePart): boolean {
  if (p.type !== "tool" || !isStartTool(p)) return false;
  if (stateOf(p).status !== "completed") return false;
  return toolName(p) === START_TASK_TOOL ? refusalOf(p) == null : true;
}

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

function partLabel(p: OpencodePart): string {
  if (toolName(p) === START_TASK_TOOL) {
    const { title } = startInputOf(p);
    if (title) return `Started a task: ${title}`;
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
  const labels = counted.map(partLabel).filter(Boolean);
  return {
    key: g.id,
    // a box without runs sends a stand-in group that says no more than a count
    title: g.fallback ? plural(counted.length, "tool call", "tool calls") : g.view.label,
    detail: g.fallback ? "" : counted.length > 1 ? clip(labels) : "",
    at: typeof start === "number" ? start : messageTime,
    failed: g.view.failed,
    kind: counted.map((p) => view(p)?.activity?.kind).find(Boolean) ?? "other",
  };
}

/** "read 4 sources · edited 2 files · 3 tasks started", from the box's kinds, in a fixed order, at most three phrases. */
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
  if (tasks) out.push(`${plural(tasks, "task", "tasks")} started`);
  return out.slice(0, MAX_PHRASES);
}

/** The assistant messages of each turn, split where one of YOUR messages (or a file) begins: the same boundary `layoutTranscript` uses. */
function turnsOf(messages: readonly OpencodeMessage[]): OpencodeMessage[][] {
  const turns: OpencodeMessage[][] = [];
  let cur: OpencodeMessage[] | null = null;
  for (const m of messages) {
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

const sameRow = (a: StepRow, b: StepRow): boolean =>
  a.key === b.key && a.title === b.title && a.detail === b.detail && a.at === b.at && a.failed === b.failed && a.kind === b.kind;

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

// The list of asks as the screen shows it (docs/screens/asks): the groups, the words, and the one rule that is the screen's own to keep.
import type { AskCard, AskFiled, AskFinish, AskLine, AskRun, AskState } from "../../shared/askTypes";
import type { OpencodeMessage } from "../../shared/types";
import { formatClockTime, isRenderableMessage } from "../chatUtils";
import { dayLabel } from "../work/artifactsView";
import { ARCHITECT_AGENT_KEY } from "../agentDispatch";
import { isBackgroundResultPart } from "../backgroundRun";
import { conversationJobIds } from "../work/artifactMatch";
import type { Block } from "../toolActivity";
import type { LogoState } from "../work/StatusLogo";

export const STATE_WORDS: Record<AskState, string> = { needs: "Needs you", stopped: "Didn’t finish", running: "Running", waiting: "Waiting", done: "Done", earlier: "Done" };
/** What a line's state is called: a dropped line is listed with the done ones, but was not done. */
export const stateWords = (a: Pick<AskLine, "state" | "dropped">): string => (a.dropped ? "Dropped" : STATE_WORDS[a.state]);
export const STATE_MARK: Record<AskState, LogoState> = { needs: "you", stopped: "bad", running: "run", waiting: "idle", done: "ok", earlier: "idle" };

/** `folded`: closed until pressed, and left out of the narrow bar's counts. */
const GROUPS: Array<{ state: AskState; heading: string; count: string; folded?: boolean }> = [
  { state: "done", heading: "Done since you last looked", count: "done" },
  { state: "needs", heading: "Needs you", count: "needs you" },
  { state: "stopped", heading: "Didn’t finish", count: "didn’t finish" },
  { state: "running", heading: "Running", count: "running" },
  { state: "waiting", heading: "Waiting", count: "waiting", folded: true },
];

/**
 * The box's lines as this app can show them. A state it doesn't know (an older box's) is an open one, listed under Waiting so that no line
 * vanishes. A line shown as done during this visit stays where it was, although the box now says it has been seen.
 */
export const holdDone = (asks: AskLine[], shownDone: ReadonlySet<string>): AskLine[] =>
  asks.map((a) => {
    if (!Object.hasOwn(STATE_WORDS, a.state)) return { ...a, state: "waiting" as const };
    return a.state === "earlier" && shownDone.has(a.id) ? { ...a, state: "done" as const } : a;
  });

/** A row of the list: a line, or an open card no line shows, which waits with the `needs` lines. */
export type AskRow = AskLine | (AskCard & { state: "needs"; dropped?: never; until?: never });

/** The lines and the loose cards as one list, newest movement first. */
export const askRows = (asks: AskLine[], cards: readonly AskCard[] = []): AskRow[] =>
  cards.length ? [...asks, ...cards.map((c) => ({ ...c, state: "needs" as const }))].sort((a, b) => b.movedAt - a.movedAt) : asks;

export function groupAsks(asks: AskRow[]) {
  return {
    groups: GROUPS.map((g) => ({ ...g, lines: asks.filter((a) => a.state === g.state) })).filter((g) => g.lines.length > 0),
    earlier: asks.filter((a) => a.state === "earlier"),
  };
}

const NAMES_A_DATE = /\b(today|tonight|tomorrow|(mon|tues|wednes|thurs|fri|satur|sun)day|january|february|march|april|june|july|august|september|october|november|december|\d{1,2}(st|nd|rd|th)|\d{1,2} (jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)|(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec) \d{1,2}|\d{4}-\d{2}-\d{2})\b/i;

/** A line's second line, with the date it waits for when the sentence doesn't name one itself. */
export function lineText(a: Pick<AskLine, "line" | "until">, now: number): string {
  if (!a.until || NAMES_A_DATE.test(a.line)) return a.line;
  const day = dayLabel(a.until, now);
  return `${a.line.replace(/[.!?…]$/, "")} · ${day === "Today" || day === "Yesterday" ? day.toLowerCase() : day}`;
}

/** The words that close a line's conversation. A stopped line has its card instead, as has a question; running work says itself. */
export function closingWords(a: Pick<AskLine, "state" | "dropped" | "line" | "movedAt" | "until" | "question">, now: number): string | null {
  if (a.state === "waiting" || (a.state === "needs" && !a.question)) return lineText(a, now);
  if (a.state !== "done" && a.state !== "earlier") return null;
  const day = dayLabel(a.movedAt, now);
  const word = a.dropped ? "Dropped" : "Done";
  if (day === "Today") return `${word} today ${formatClockTime(a.movedAt)}`;
  return `${word} ${day === "Yesterday" ? "yesterday" : day}`;
}

/** The text box's words for a line's conversation. */
export function linePlaceholder(a: Pick<AskLine, "state" | "question">): string {
  if (a.question && !a.question.held) return "Answer in your own words…";
  if (a.state === "done" || a.state === "earlier") return "Write here to pick this up again…";
  return "Reply, or say what to change…";
}

/** What the main conversation shows about lines, where the project's list is on. */
export type MainAsks = { lines: AskLine[]; filed: AskFiled[]; finishes: AskFinish[]; open: (line: AskLine) => void };

/**
 * A user message's "Following" / "Added to" go under the last row of Manta's reply to it: the last drawn assistant row before your next
 * message. What the box posted by itself is no reply. Keyed by that row's id.
 */
export function filedByRow(messages: readonly OpencodeMessage[], drawn: ReadonlySet<string>, filed: readonly AskFiled[]): Map<string, AskFiled[]> {
  const out = new Map<string, AskFiled[]>();
  const byMessage = new Map<string, AskFiled[]>();
  for (const f of filed) byMessage.set(f.messageId, [...(byMessage.get(f.messageId) ?? []), f]);
  let waiting: AskFiled[] | undefined;
  let row: string | null = null;
  const put = () => {
    if (waiting && row) out.set(row, [...(out.get(row) ?? []), ...waiting]);
  };
  for (const m of messages) {
    if (m.info.role === "user") {
      if (!isRenderableMessage(m)) continue;
      put();
      waiting = byMessage.get(m.info.id);
      row = null;
    } else if (!m.info.background && drawn.has(m.info.id)) row = m.info.id;
  }
  put();
  return out;
}

// One stand-in per finish as read, so its row isn't redrawn by every streamed word.
const standInCache = new WeakMap<AskFinish, OpencodeMessage>();
function standInFor(f: AskFinish): OpencodeMessage {
  let m = standInCache.get(f);
  if (!m) {
    m = {
      info: { id: f.messageId, sessionID: f.sessionId, role: "assistant", time: { created: f.at, completed: f.at }, background: true, askDone: { ask: f.ask, title: f.title } },
      parts: [{ id: `${f.messageId}:text:0`, messageID: f.messageId, type: "text", text: f.text }],
    };
    standInCache.set(f, m);
  }
  return m;
}

/**
 * The box posts a finish sentence only once the conversation is idle: until its message is loaded a stand-in with the same id takes its
 * place, in that conversation and not before what is loaded. It goes where the real one will land: by time, but never inside a reply.
 */
export function withStandIns(messages: OpencodeMessage[], sessionId: string, finishes: readonly AskFinish[] = []): { shown: OpencodeMessage[]; standIns: OpencodeMessage[] } {
  const oldest = messages[0]?.info.time?.created;
  const loaded = new Set(messages.map((m) => m.info.id));
  const due = oldest == null ? [] : finishes.filter((f) => f.sessionId === sessionId && f.at >= oldest && !loaded.has(f.messageId)).sort((a, b) => a.at - b.at);
  if (due.length === 0) return { shown: messages, standIns: [] };
  const shown = [...messages];
  const standIns = due.map(standInFor);
  for (const m of standIns) {
    const at = m.info.time!.created!;
    const i = shown.findIndex((o) => (o.info.time?.created ?? 0) > at && (o.info.role === "user" || o.info.background === true));
    shown.splice(i < 0 ? shown.length : i, 0, m);
  }
  return { shown, standIns };
}

/**
 * Where each of a line's runs goes: under the row of the reply that started its task, the last row before it when that reply draws none,
 * and at the end when the start isn't in what is loaded. `drawn` is the ids of the rows on screen.
 */
export function runsByRow(messages: readonly OpencodeMessage[], drawn: ReadonlySet<string>, runs: readonly AskRun[]): { byRow: Map<string, AskRun[]>; atEnd: AskRun[] } {
  const startedAt = new Map<string, number>();
  messages.forEach((m, i) => {
    const calls = m.parts.filter((p) => p.type === "tool");
    for (const id of conversationJobIds([{ ...m, parts: calls }], [])) if (!startedAt.has(id)) startedAt.set(id, i);
  });
  const rowFor = (start: number): string | undefined => {
    for (let i = start; i < messages.length && messages[i].info.role === "assistant"; i++) if (drawn.has(messages[i].info.id)) return messages[i].info.id;
    for (let i = start - 1; i >= 0; i--) if (drawn.has(messages[i].info.id)) return messages[i].info.id;
    return undefined;
  };
  const byRow = new Map<string, AskRun[]>();
  const atEnd: AskRun[] = [];
  for (const run of runs) {
    const start = startedAt.get(run.id);
    const row = start === undefined ? undefined : rowFor(start);
    if (row) byRow.set(row, [...(byRow.get(row) ?? []), run]);
    else atEnd.push(run);
  }
  return { byRow, atEnd };
}

// Stable by the block list it came from (and by which tasks are left out), so a memoized row keeps its props.
const ALL_TASKS = {};
const noPillCache = new WeakMap<object, WeakMap<Block[], Block[]>>();
/** A finished-result line is nothing but a task pill, except an Architect's, which holds the proposals the user acts on. */
export function withoutResultPills(blocksByMessage: ReadonlyMap<string, Block[]>, only?: ReadonlySet<string>): Map<string, Block[]> {
  const out = new Map<string, Block[]>();
  let cache = noPillCache.get(only ?? ALL_TASKS);
  if (!cache) noPillCache.set(only ?? ALL_TASKS, (cache = new WeakMap()));
  const hidden = (b: Block) =>
    b.kind === "part" &&
    isBackgroundResultPart(b.part) &&
    b.part.agent !== ARCHITECT_AGENT_KEY &&
    (!only || only.has(b.part.jobId ?? "") || only.has(b.part.childSessionId));
  for (const [id, blocks] of blocksByMessage) {
    let kept = cache.get(blocks);
    if (!kept) {
      const left = blocks.filter((b) => !hidden(b));
      kept = left.length === blocks.length ? blocks : left;
      cache.set(blocks, kept);
    }
    out.set(id, kept);
  }
  return out;
}

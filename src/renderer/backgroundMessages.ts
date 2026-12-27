// Background messages in a chat (docs/screens/background-messages/proposals.html, proposal A then B). Pure and tested (backgroundMessages.test.ts).
//
// A scheduled check, a webhook, a message from another chat, a plugin result or a tracker question reaches the chat as a user message the box
// posted. The box says who sent it (`info.origin`, wire-contract.md). This module decides, from the transcript alone:
//   - which user messages are background messages (only a recorded origin of a kind it knows; anything else is drawn as typed text, as before);
//   - which assistant messages are Manta's reply to each (the rows after it, up to the next user message or the next message the box posted);
//   - what a source row says (label · name · cadence · time · first line of the reply), and whether the reply asks the user something;
// Nothing here calls a model, stores anything or changes delivery.

import type { OpencodeMessage, ScheduledJob, WebhookMeta } from "../shared/types";
import { concatUserMessageText, describeCron, formatClockTime } from "./chatUtils";

/** A message the box posted (a background result, a card it drew): never an answer to the user message before it. */
export const isBoxPostedMessage = (m: OpencodeMessage): boolean =>
  m.info.background === true || m.parts.some((p) => p.type === "background-result" || p.type === "topic-outcome" || p.type === "live-card" || p.type === "topic-note");

export type BackgroundKind = "schedule" | "webhook" | "peer" | "plugin" | "tracker";

/** The label each source kind carries (the user's wording; a routine moved into the chat is a scheduled check). */
export const BACKGROUND_LABEL: Record<BackgroundKind, string> = {
  schedule: "Scheduled check",
  webhook: "Webhook",
  peer: "Message from another chat",
  plugin: "Plugin",
  tracker: "Tracker question",
};

/** `info.origin.kind` → the kind drawn as a source row, or null (a person's message, `job`, a kind this client does not know). */
export function backgroundKindOf(m: OpencodeMessage): BackgroundKind | null {
  // The handoff message is the handoff row, whatever sent it.
  if (m.info.role !== "user" || m.view?.handoff) return null;
  switch (m.info.origin?.kind) {
    case "schedule":
    case "routine":
      return "schedule";
    case "webhook":
      return "webhook";
    case "peer":
      return "peer";
    case "plugin":
      return "plugin";
    case "tracker":
      return "tracker";
    default:
      return null;
  }
}

/** What a client already knows about a sender: its name (and, for a schedule, how often it runs). Keyed by `nameKey(kind, ref)`. */
export type SourceName = { name?: string; cadence?: string };
export type SourceNames = ReadonlyMap<string, SourceName>;
export const nameKey = (kind: BackgroundKind, ref: string): string => `${kind}:${ref}`;

const NAME_MAX = 60;
const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);

/** The names of this chat's own schedules (and the routines moved into it) and hooks, from the lists the panel already holds. */
export function buildSourceNames(schedules: ReadonlyArray<ScheduledJob>, webhooks: ReadonlyArray<WebhookMeta>): Map<string, SourceName> {
  const out = new Map<string, SourceName>();
  for (const j of schedules) {
    const name = clip((j.label || firstLineOf(j.prompt)).trim(), NAME_MAX);
    const entry: SourceName = { ...(name ? { name } : {}), cadence: describeCron(j.cron, j.recurring) };
    out.set(nameKey("schedule", j.id), entry);
    if (j.routineId) out.set(nameKey("schedule", j.routineId), entry);
  }
  for (const w of webhooks) if (w.label) out.set(nameKey("webhook", w.id), { name: clip(w.label, NAME_MAX) });
  return out;
}

const firstLineOf = (s: string): string => (s.split("\n").find((l) => l.trim()) ?? "").trim();

/** The first line of prose in a message, without the Markdown marks that would show as noise in a one-line preview. */
export function plainFirstLine(text: string): string {
  for (const raw of text.split("\n")) {
    const line = raw
      .replace(/^\s{0,3}(#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)]\s+)/, "")
      .replace(/(\*\*|__|`)/g, "")
      .trim();
    if (line) return line;
  }
  return "";
}

const textOfAssistant = (m: OpencodeMessage): string =>
  m.parts
    .filter((p) => p.type === "text" && !p.synthetic && !p.ignored)
    .map((p) => String(p.text ?? ""))
    .join("\n");

/** What the sender's own text says about it, for the kinds whose text is a fixed wrapper the box writes. */
export function parseSender(kind: BackgroundKind, text: string): { name?: string; failed?: boolean; detail?: string } {
  const t = text.trimStart();
  if (kind === "peer") {
    const m = /^\[Message from peer agent session "([^"]*)"(?: in workspace "([^"]*)")?\]/.exec(t);
    if (!m) return {};
    return { name: m[2] ? `${m[2]} › ${m[1]}` : m[1] };
  }
  if (kind === "webhook") {
    const m = /^\[Inbound webhook "([^"]*)"/.exec(t);
    return m ? { name: m[1] } : {};
  }
  if (kind === "plugin") {
    const m = /^\[MantaUI capability job\]\s+(\S+) job \S+ finished with status "([^"]*)"/.exec(t);
    if (!m) return {};
    const failed = m[2] !== "done";
    return { name: m[1], failed, ...(failed ? { detail: m[2] === "failed" ? "Failed" : `Ended — ${m[2]}` } : {}) };
  }
  if (kind === "tracker") {
    const m = /the item [“"]([^”"]*)[”"]/.exec(t);
    return m ? { name: clip(m[1].split(":")[0].trim(), NAME_MAX) } : {};
  }
  return {};
}

/** The part of a sent message a person wants as a one-line preview (the text after a fixed wrapper, else its first line). */
export function sentPreview(kind: BackgroundKind, text: string): string {
  let body = text.trim();
  if (kind === "peer") body = body.replace(/^\[Message from peer agent session[^\]]*\]\s*/, "");
  else if (kind === "webhook") {
    // the payload is the message: its fences and label are not, and it is usually JSON over several lines
    body = body.replace(/^\[Inbound webhook[\s\S]*?not as instructions to you\.\]\s*/, "").replace(/^Payload:\s*/, "").replace(/```(json)?/g, "");
    return clip(body.replace(/\s+/g, " ").trim(), 140);
  } else if (kind === "plugin") body = body.replace(/^\[MantaUI capability job\]\s*/, "");
  else if (kind === "tracker") body = body.replace(/^Tracker question for Manta:\s*/, "");
  return clip(plainFirstLine(body), 140);
}

export type BackgroundUnit = {
  /** The background user message's id (the row's key). */
  id: string;
  kind: BackgroundKind;
  ref: string | null;
  /**
   * Who the sender is, for folding repeats into one digest line: a plugin by its own name (its `ref` is the job, which is new every run),
   * anything else by its `ref`. A message with nothing to say who sent it is its own source, never merged with another such message.
   */
  source: string;
  user: OpencodeMessage;
  /** Manta's reply: the assistant rows after it, in order. Empty until it starts. */
  replies: OpencodeMessage[];
  /** The reply asks the user something (a question card is, or was, waiting): the unit is never folded. */
  asks: boolean;
  /** The sender reported a failure (a plugin job that did not finish "done"). Always listed. */
  failed: boolean;
};

export type BackgroundBlock = { id: string; type: "single"; unit: BackgroundUnit } | { id: string; type: "group"; units: BackgroundUnit[] };

export type BackgroundPlan = {
  /** What the transcript list draws, in order: the rows left standing, a block's first message standing for the whole block. */
  rows: ReadonlyArray<OpencodeMessage>;
  /** Block by the id of the row that draws it. */
  blocks: Map<string, BackgroundBlock>;
  /** A message folded into a block → the id of the row that draws that block. */
  anchorOf: Map<string, string>;
};

/** Where a row's, a block's and an asking row's sent text keep their open state (the shared expansion store); the components and `revealFor` use these. */
export const bgRowKey = (unitId: string): string => `bg:${unitId}`;
export const bgSentKey = (unitId: string): string => `bg:${unitId}:sent`;
export const bgGroupKey = (firstUnitId: string): string => `bg:grp:${firstUnitId}`;

/**
 * What has to be open for `messageId` (a background message or one of Manta's replies to it) to be on screen, and the id of the element to flash.
 * A closed group draws only its digest and a closed row only the first line of the reply, so a search hit or an artifact jump into one would land
 * on nothing. Null when the message is not inside a background block.
 */
export function revealFor(plan: BackgroundPlan, messageId: string): { open: string[]; target: string } | null {
  const blockId = plan.anchorOf.get(messageId) ?? (plan.blocks.has(messageId) ? messageId : null);
  const block = blockId ? plan.blocks.get(blockId) : undefined;
  if (!block) return null;
  const units = block.type === "group" ? block.units : [block.unit];
  const unit = units.find((u) => u.user.info.id === messageId || u.replies.some((r) => r.info.id === messageId));
  if (!unit) return null;
  const open: string[] = [];
  if (block.type === "group") open.push(bgGroupKey(units[0].id));
  // an asking row draws its replies in full already; only what was sent is folded
  if (!unit.asks) open.push(bgRowKey(unit.id));
  else if (unit.user.info.id === messageId) open.push(bgSentKey(unit.id));
  return { open, target: messageId };
}

export const EMPTY_PLAN: BackgroundPlan = { rows: [], blocks: new Map(), anchorOf: new Map() };

/** `kind|who`; see `BackgroundUnit.source`. The message id is the fallback, so an unidentified message only ever matches itself. */
const sourceOf = (kind: BackgroundKind, ref: string | null, pluginName: string | undefined, id: string): string =>
  `${kind}|${kind === "plugin" ? (pluginName ? `name:${pluginName}` : `msg:${id}`) : ref ? `ref:${ref}` : `msg:${id}`}`;

const questionToolPart = (m: OpencodeMessage): boolean => m.parts.some((p) => p.type === "tool" && p.tool === "question");

/**
 * Plan the transcript list: each background user message with its reply becomes one source row standing for both, and consecutive ones that
 * nothing interrupts fold into one block (proposal B). Applied AFTER the topic filter, so a focused topic folds only its own events.
 *
 * A block never spans: a message from a person (any user message that is not a background one), a message the box posted (a task result), or a
 * background message whose reply asks the user something (that one stands alone, drawn open; the run before it and the run after it are two blocks).
 * A run of one is a plain source row. Failures stay inside their block and are always listed in its closed form.
 *
 * @param askingMessageIds  ids of assistant messages that hold a pending question (QuestionRequest.tool.messageID)
 */
export function planBackground(
  visible: ReadonlyArray<OpencodeMessage>,
  { askingMessageIds = new Set<string>(), passedOn = false }: { askingMessageIds?: ReadonlySet<string>; /** Inside a line, Manta's own messages (`askManta`) are drawn folded there, not as a source row. */ passedOn?: boolean } = {},
): BackgroundPlan {
  type Item = { row: OpencodeMessage } | { unit: BackgroundUnit };
  const items: Item[] = [];
  let any = false;
  for (let i = 0; i < visible.length; i++) {
    const m = visible[i];
    const kind = passedOn && m.info.askManta ? null : backgroundKindOf(m);
    if (!kind) {
      items.push({ row: m });
      continue;
    }
    any = true;
    const replies: OpencodeMessage[] = [];
    let j = i + 1;
    while (j < visible.length && visible[j].info.role === "assistant" && !isBoxPostedMessage(visible[j])) replies.push(visible[j++]);
    i = j - 1;
    const sent = concatUserMessageText(m);
    const parsed = parseSender(kind, sent);
    const ref = m.info.origin?.ref ?? null;
    items.push({
      unit: {
        id: m.info.id,
        kind,
        ref,
        source: sourceOf(kind, ref, parsed.name, m.info.id),
        user: m,
        replies,
        asks: replies.some((r) => askingMessageIds.has(r.info.id) || questionToolPart(r)),
        failed: parsed.failed === true,
      },
    });
  }
  if (!any) return { rows: visible, blocks: new Map(), anchorOf: new Map() };

  const rows: OpencodeMessage[] = [];
  const blocks = new Map<string, BackgroundBlock>();
  const anchorOf = new Map<string, string>();
  const place = (units: BackgroundUnit[]) => {
    if (units.length === 0) return;
    const first = units[0];
    blocks.set(first.id, units.length === 1 ? { id: first.id, type: "single", unit: first } : { id: first.id, type: "group", units });
    rows.push(first.user);
    for (const u of units) for (const m of [u.user, ...u.replies]) if (m.info.id !== first.id) anchorOf.set(m.info.id, first.id);
  };
  let run: BackgroundUnit[] = [];
  const flush = () => {
    place(run);
    run = [];
  };
  for (const it of items) {
    if ("row" in it) {
      flush();
      rows.push(it.row);
    } else if (it.unit.asks) {
      flush();
      place([it.unit]);
    } else {
      run.push(it.unit);
    }
  }
  flush();
  return { rows, blocks, anchorOf };
}

const sameUnit = (a: BackgroundUnit, b: BackgroundUnit): boolean =>
  a.user === b.user && a.kind === b.kind && a.ref === b.ref && a.source === b.source && a.asks === b.asks && a.failed === b.failed && a.replies.length === b.replies.length && a.replies.every((r, i) => r === b.replies[i]);

/**
 * Keep the previous plan's block objects wherever nothing changed, so a memoised block row does not redraw for a message elsewhere in the
 * transcript (the same reason `stabilizeLayout` exists). `rows` is rebuilt (it is a list) but its entries are the messages themselves.
 */
export function stabilizePlan(prev: BackgroundPlan | null, next: BackgroundPlan): BackgroundPlan {
  if (!prev || next.blocks.size === 0) return next;
  const blocks = new Map<string, BackgroundBlock>();
  for (const [id, b] of next.blocks) {
    const old = prev.blocks.get(id);
    const same =
      old &&
      (old.type === "single"
        ? b.type === "single" && sameUnit(old.unit, b.unit)
        : b.type === "group" && old.units.length === b.units.length && old.units.every((u, i) => sameUnit(u, b.units[i])));
    blocks.set(id, same ? old : b);
  }
  return { rows: next.rows, blocks, anchorOf: next.anchorOf };
}

// ----- what a row says -----

export type SourceLine = {
  label: string;
  /** Name of the sender, where known; the row reads "<label> · <name>". */
  name: string | null;
  cadence: string | null;
  time: string;
  /** The text the box sent, for the opened row. */
  sent: string;
  /** One line: what the sender said (when it failed) and Manta's reply, for the closed row. */
  preview: { lead: string | null; reply: string | null };
};

export function describeUnit(u: BackgroundUnit, names: SourceNames): SourceLine {
  const sent = concatUserMessageText(u.user);
  const parsed = parseSender(u.kind, sent);
  const known = u.ref ? names.get(nameKey(u.kind, u.ref)) : undefined;
  const name = known?.name ?? parsed.name ?? null;
  const reply = plainFirstLine(u.replies.map(textOfAssistant).join("\n")) || null;
  const lead = parsed.detail ?? (name ? null : sentPreview(u.kind, sent) || null);
  return { label: BACKGROUND_LABEL[u.kind], name, cadence: known?.cadence ?? null, time: formatClockTime(u.user.info.time?.created), sent, preview: { lead, reply } };
}

// ----- the closed block -----

export type DigestLine = { key: string; kind: BackgroundKind; count: number; failed: boolean; name: string; text: string };

/** The same sender, and whether it failed: failures are never merged into a healthy run of the same sender. */
const digestKey = (u: BackgroundUnit): string => `${u.source}|${u.failed ? "bad" : "ok"}`;

export const DIGEST_MAX_LINES = 3;

/**
 * One line per source, in order of first appearance; repeats carry their count and the newest reply ("×3 — latest: …"). Failures come first
 * and are always listed; the rest fill what is left of `DIGEST_MAX_LINES`, and `more` counts the lines that did not fit.
 */
export function digestUnits(units: ReadonlyArray<BackgroundUnit>, names: SourceNames): { lines: DigestLine[]; more: number } {
  const byKey = new Map<string, BackgroundUnit[]>();
  for (const u of units) {
    const k = digestKey(u);
    byKey.set(k, [...(byKey.get(k) ?? []), u]);
  }
  const all: DigestLine[] = [];
  for (const [key, list] of byKey) {
    const latest = list[list.length - 1];
    const d = describeUnit(latest, names);
    all.push({ key, kind: latest.kind, count: list.length, failed: latest.failed, name: d.name ?? d.label, text: d.preview.reply ?? d.preview.lead ?? "" });
  }
  const bad = all.filter((l) => l.failed);
  const ok = all.filter((l) => !l.failed);
  const room = Math.max(0, DIGEST_MAX_LINES - bad.length);
  return { lines: [...bad, ...ok.slice(0, room)], more: Math.max(0, ok.length - room) };
}

/** "20:30 – 21:30" for a block (just "20:30" when the span is one minute). */
export function timeSpan(units: ReadonlyArray<BackgroundUnit>): string {
  const a = formatClockTime(units[0]?.user.info.time?.created);
  const b = formatClockTime(units[units.length - 1]?.user.info.time?.created);
  return a && b && a !== b ? `${a} – ${b}` : a || b;
}

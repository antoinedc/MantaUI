// What the tracker tells a project's lead chat about holds that are the lead's to act on (spec docs/superpowers/specs/2026-12-17-needs-you-signal.md §4.2),
// and about an answer the user gave in Needs you that the lead carries out (§4.4). Pure: the engine reads the rows and sends the text.
import { createHash } from "node:crypto";

/** The rights the lead already has, named once, in every post. */
export const LEAD_CLOSING = "Close it (tracker_set done or dropped, with a reason), close the step (tracker_label), split it (file the parts, then close this one), relaunch it on an agent or model (agent_handoff naming the item), or ask the user one real question.";
/** An item that is still held this long after the first post is listed once more, then left alone (Fleet shows it as with Manta). */
export const LEAD_REMIND_AFTER_MS = 72 * 3_600_000;

const oneLine = (text, max) => String(text ?? "").replace(/\s+/g, " ").trim().slice(0, max);
/** "15 Dec", in UTC so a post reads the same wherever it is built. */
export const shortDate = (ms) => new Date(ms).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });

/** One line per item: its number, title and the box's sentence (what the hold carries: the failure, the handler's last report), then the user's own unapplied answer. */
function lineOf(it) {
  const said = it.answered ? ` You answered “${oneLine(it.answered.said, 200)}” on ${shortDate(it.answered.at)}; it wasn't carried out.` : "";
  return `- #${it.number} “${oneLine(it.title, 80)}”${it.sentence ? `: ${oneLine(it.sentence, 220)}` : ""}${said}`;
}

/**
 * The one post a project gets for the holds handed to its lead. `items`: `{ number, title, sentence, stage: "new" | "again", answered?: { said, at }, group?: key }`;
 * `groups`: key → `{ label, until }` (the plan limit those items stopped on, `until` already worded). An item with a `group` is named once, under its limit.
 */
export function leadHoldsText({ items, groups = new Map() }) {
  const plain = (stage) => items.filter((it) => it.stage === stage && !it.group);
  const fresh = plain("new"), again = plain("again");
  const parts = [`These items are stopped and the tracker hands them to you, the project's lead (${items.length}). None of them is a question for the user.`];
  if (fresh.length) parts.push("", ...fresh.map(lineOf));
  if (again.length) parts.push("", "Still waiting after 3 days (listed before; this is the last time the tracker lists them):", ...again.map(lineOf));
  for (const [key, g] of groups) {
    const members = items.filter((it) => it.group === key);
    if (members.length) parts.push("", `Stopped on the ${g.label} limit (until ${g.until}) before the breaker existed: ${members.map((m) => `#${m.number}`).join(", ")}.`);
  }
  parts.push("", LEAD_CLOSING);
  return parts.join("\n");
}

/** A retry of the same post is the same message: derived from the project and the holds it lists (item, the hold's own time, new or again). */
export function leadPostMessageId(project, items) {
  const key = items.map((it) => `${it.itemId}:${it.since}:${it.stage}`).sort().join("|");
  return `msg_${createHash("sha256").update(`lead-holds|${project}|${key}`).digest("hex").slice(0, 32)}`;
}

/** The user's answer in Needs you, as the lead reads it: the question, the choice or words, the item. */
export function leadAnswerText({ number, title, question, said }) {
  return `The user answered a question about #${number} “${oneLine(title, 100)}” in Needs you. The question: “${oneLine(question, 300)}”. Their answer: “${oneLine(said, 1000)}”. You are the project's lead, so carry it out. ${LEAD_CLOSING}`;
}

/** One answer, one message (a retry is the same message). */
export function leadAnswerMessageId(itemId, holdSeq) {
  return `msg_${createHash("sha256").update(`lead-answer|${itemId}|${holdSeq}`).digest("hex").slice(0, 32)}`;
}

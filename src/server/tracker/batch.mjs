// The sorter's and the chaser's one batched call per project (spec §8.3): tool-less, one model call, closed lists, JSON out that the box
// validates and applies with the sorter's or chaser's rights. Pure: prompts are built here, the model call is injected into the engine.
import Ajv from "ajv";

export const PRIORITIES = Object.freeze(["urgent", "high", "normal", "low"]);
export const ASK_REASONS = Object.freeze(["scope", "priority", "user-visible", "no-handler", "label-repeat", "no-next-label", "stuck", "no-project", "duty-conflict"]);
/** The reasons a model's own choice may name (the rest are the box's). */
export const MODEL_ASK_REASONS = Object.freeze(["scope", "priority", "user-visible"]);
export const BATCH_MAX = 10;

const ask = { type: "object", additionalProperties: false, required: ["reason", "text"], properties: { reason: { enum: MODEL_ASK_REASONS }, text: { type: "string", minLength: 1, maxLength: 300 } } };
const sortEntry = {
  type: "object", additionalProperties: false, required: ["item"],
  properties: {
    item: { type: "integer", minimum: 1 },
    priority: { enum: PRIORITIES },
    owner: { type: ["string", "null"], maxLength: 100 },
    labels: { type: "array", maxItems: 5, items: { type: "string", maxLength: 80 } },
    mergeInto: { type: "integer", minimum: 1 },
    drop: { type: "object", additionalProperties: false, required: ["reason"], properties: { reason: { type: "string", minLength: 1, maxLength: 200 } } },
    ask,
  },
};
const chaseEntry = {
  type: "object", additionalProperties: false, required: ["item"],
  properties: {
    item: { type: "integer", minimum: 1 },
    comment: { type: "string", minLength: 1, maxLength: 1000 },
    suggest: { type: "object", additionalProperties: false, properties: { labels: { type: "array", maxItems: 5, items: { type: "string", maxLength: 80 } }, priority: { enum: PRIORITIES } } },
    ask,
  },
};
const ajv = new Ajv({ allErrors: false, strict: true });
const validators = { sort: ajv.compile(sortEntry), chase: ajv.compile(chaseEntry) };

/**
 * The JSON array in a model's reply (plain, or inside one Markdown code fence). Entries are validated one by one: a bad entry discards
 * that item only (`bad` names it), the rest stand. `{ ok:true, choices, bad }`, or `{ ok:false, why }` when the reply is no list at all.
 */
export function parseBatchReply(kind, text) {
  let body = String(text ?? "").trim();
  const fence = /^```[a-zA-Z]*\n([\s\S]*?)\n```$/.exec(body);
  if (fence) body = fence[1].trim();
  let value;
  try { value = JSON.parse(body); } catch { return { ok: false, why: "the reply was not JSON" }; }
  if (!Array.isArray(value)) return { ok: false, why: "the reply was not a list" };
  const one = validators[kind];
  const choices = [], bad = [];
  for (const entry of value.slice(0, BATCH_MAX)) {
    if (one(entry)) choices.push(entry); else bad.push(entry?.item ?? null);
  }
  return { ok: true, choices, bad };
}

const oneLine = (text, max) => String(text ?? "").replace(/\s+/g, " ").trim().slice(0, max);
const itemBlock = (i) => ({
  item: i.number, title: oneLine(i.title, 120), why: oneLine(i.why, 300), filedBy: i.filerKind,
  suggested: i.suggested, labels: i.labels, owner: i.owner, priority: i.priority, notes: i.notes ?? [],
});

/** The sorter's prompt: its instructions, the closed lists, the items. */
export function buildSortPrompt({ instructions, labels, owners, items }) {
  return [
    String(instructions || "You sort new work items for a project.").trim(),
    "",
    "You choose from closed lists. Anything outside a list is discarded.",
    `Priorities: ${PRIORITIES.join(", ")}.`,
    `Labels (each means "waiting on something"): ${labels.length ? labels.map((l) => JSON.stringify(l)).join(", ") : "none"}.`,
    `Owners: ${owners.length ? owners.join(", ") : "none"}.`,
    "",
    "For each item answer ONE of: a priority (with optionally an owner and labels to add), mergeInto (the number of an older item that is the same work), drop (with a one-line reason), or ask (reason scope, priority or user-visible, and a short text for the user).",
    'Reply with ONLY a JSON array, one entry per item you decide: [{"item": 12, "priority": "normal", "owner": null, "labels": ["<a label from the list>"]}].',
    "",
    "Items:",
    JSON.stringify(items.map(itemBlock)),
  ].join("\n");
}

/** The chaser's prompt. It can comment, suggest a next label or priority, or ask the user; it cannot launch, stop or message a task. */
export function buildChasePrompt({ instructions, labels, items }) {
  return [
    String(instructions || "You chase work items that have not moved.").trim(),
    "",
    "Each item below has made no progress for its allowed time. For each you may: add a short comment, suggest a next label or priority, or ask the user (reason scope, priority or user-visible).",
    `Labels you may suggest: ${labels.length ? labels.map((l) => JSON.stringify(l)).join(", ") : "none"}.`,
    'Reply with ONLY a JSON array: [{"item": 12, "comment": "...", "suggest": {"labels": ["<a label from the list>"]}}]. Leave an item out to do nothing for it.',
    "",
    "Items:",
    JSON.stringify(items.map((i) => ({ ...itemBlock(i), idleSince: i.idleSince }))),
  ].join("\n");
}

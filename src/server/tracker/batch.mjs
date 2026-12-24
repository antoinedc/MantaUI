// The sorter's and the chaser's one batched call per project (spec §8.3): tool-less, one model call, closed lists, JSON out that the box
// validates and applies with the sorter's or chaser's rights. Pure: prompts are built here, the model call is injected into the engine.
import Ajv from "ajv";
import { ACTION_KINDS, KIND_LABELS, SERVER_KINDS, decide } from "../autonomy.mjs";
import { WORTH_AN_ITEM } from "../../../docs/opencode-plugins-v2/manta/lib/filingRule.mjs";

export const PRIORITIES = Object.freeze(["urgent", "high", "normal", "low"]);
export const ASK_REASONS = Object.freeze(["scope", "priority", "user-visible", "no-handler", "label-repeat", "no-next-label", "stuck", "no-project", "duty-conflict"]);
/** The reasons a model's own choice may name (the rest are the box's). */
export const MODEL_ASK_REASONS = Object.freeze(["scope", "priority", "user-visible"]);
export const BATCH_MAX = 10;
/**
 * The holds that are the tracker's own bookkeeping: they can be settled by picking the item's next step, which the project's sorter may do, so
 * they go to the sorter first, for one pass. Every other reason is a question only the user's authority can settle (or a task's failure, below).
 */
export const MANTA_HOLD_REASONS = Object.freeze(["label-repeat", "no-next-label", "stuck", "no-handler"]);
/** A task that kept dying (its retries or its launches in the round are used up): the box's own stop, written with the failure in words. */
export const TASK_FAILED = "task-failed";
/**
 * The holds the project's lead owns, never the user's (spec 2026-12-17 needs-you-signal §4.1): the bookkeeping holds above, after the sorter's one
 * pass (or at once when the sorter's own pick wrote them), and a task's failure at once. The lead closes, splits, relaunches or asks one real question.
 */
export const LEAD_HOLD_REASONS = Object.freeze([...MANTA_HOLD_REASONS, TASK_FAILED]);
/**
 * Does this hold (the parsed `held` of an item) wait for the user: a real ask. A bookkeeping hold or a task's failure never does, whatever it carries
 * (the sorter, then the project's lead, own those). A question the settle check has not looked at yet (`settle.pending`, spec 2026-12-15 §5.4) is not
 * yet the user's: Manta settles it or hands it over within minutes.
 */
export const holdIsForUser = (held) => !LEAD_HOLD_REASONS.includes(held?.reason) && !held?.settle?.pending;

/**
 * What going with a question's recommendation DOES (spec 2026-12-15 §6): the settings' action kinds, or `close-item` / `wait` / `split` (tracker
 * bookkeeping, no setting), `product` (adds or changes something users see, or what an item promises) or `user-only` (only the user can do or know it).
 */
export const ACT_KINDS = Object.freeze(["edit_code", "handoff", "merge", "deploy", "publish", "send_external", "delete_data", "spend", "settings", "agent_change", "close-item", "wait", "split", "product", "user-only"]);

// A model's question for the user: one plain question sentence; when the answer is a pick, 2 to 4 short options and (optionally) the one it recommends,
// which must be one of them (a check the schema can't state: `askRefused`).
const ask = {
  type: "object", additionalProperties: false, required: ["reason", "text"],
  properties: {
    reason: { enum: MODEL_ASK_REASONS }, text: { type: "string", minLength: 1, maxLength: 300 },
    options: { type: "array", minItems: 2, maxItems: 4, uniqueItems: true, items: { type: "string", minLength: 1, maxLength: 80 } },
    recommended: { type: "string", minLength: 1, maxLength: 80 },
    act: { type: "object", additionalProperties: false, required: ["kind"], properties: { kind: { enum: ACT_KINDS }, regression: { type: "boolean" } } },
  },
};
/** The one rule of an ask the schema can't state: a recommendation is one of the options. A sentence, or null when the ask is fine. */
export const askRefused = (a) => (a && a.recommended !== undefined && !(Array.isArray(a.options) && a.options.includes(a.recommended)) ? "recommended must be one of options" : null);
// The settle check's one call (spec 2026-12-15 §5.4): per question, what the answer would do and whether it is the user's to give. The box's table decides from these fields.
const settleEntry = {
  type: "object", additionalProperties: false, required: ["id", "option", "kind", "regression", "userOnly", "product", "projectForbids", "why"],
  properties: {
    id: { type: "integer", minimum: 1 }, option: { type: ["string", "null"], maxLength: 200 }, kind: { enum: ACT_KINDS },
    regression: { type: "boolean" }, userOnly: { type: "boolean" }, product: { type: "boolean" }, projectForbids: { type: "boolean" },
    why: { type: "string", minLength: 1, maxLength: 200 },
  },
};
// The re-check of a question that has waited: keep it on the list (still relevant) or let it expire (the work moved on), with one line why.
const recheckEntry = {
  type: "object", additionalProperties: false, required: ["item", "decision", "why"],
  properties: { item: { type: "integer", minimum: 1 }, decision: { enum: ["keep", "expire"] }, why: { type: "string", minLength: 1, maxLength: 200 } },
};
const sortEntry = {
  type: "object", additionalProperties: false, required: ["item"],
  properties: {
    item: { type: "integer", minimum: 1 },
    priority: { enum: PRIORITIES },
    note: { type: ["string", "null"] },
    owner: { type: ["string", "null"], maxLength: 100 },
    labels: { type: "array", maxItems: 5, items: { type: "string", maxLength: 80 } },
    mergeInto: { type: "integer", minimum: 1 },
    drop: { type: "object", additionalProperties: false, required: ["reason"], properties: { reason: { type: "string", minLength: 1, maxLength: 200 } } },
    close: { type: "object", additionalProperties: false, required: ["reason"], properties: { reason: { type: "string", minLength: 1, maxLength: 200 } } },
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
const schemaCheck = { sort: ajv.compile(sortEntry), chase: ajv.compile(chaseEntry), recheck: ajv.compile(recheckEntry), settle: ajv.compile(settleEntry) };
/** The first schema rule an entry breaks, in schema words only (`/<field> <keyword>`; a field name that isn't a plain word is shown as `?`), or null when the entry is fine. */
function brokenRule(kind, entry) {
  const check = schemaCheck[kind];
  if (!check(entry)) {
    const [err] = check.errors;
    const field = err.keyword === "additionalProperties" ? err.params.additionalProperty : err.keyword === "required" ? err.params.missingProperty : null;
    const word = field === null ? "" : `/${/^\w{1,40}$/.test(field) ? field : "?"}`;
    return `${err.instancePath}${word || ""} ${err.keyword}`.trim();
  }
  return (kind === "sort" || kind === "chase") && askRefused(entry.ask) ? "/ask/recommended refused" : null;
}

const isList = (v) => Array.isArray(v) && v.every((e) => e && typeof e === "object" && !Array.isArray(e));
const tryJson = (s) => { try { return { value: JSON.parse(s) }; } catch { return null; } };

/** The text of the `[` … matching `]` that starts at `from` (strings and escapes respected), or null when it never closes. */
function bracketSpan(text, from) {
  let depth = 0, inString = false;
  for (let i = from; i < text.length; i++) {
    const c = text[i];
    if (inString) { if (c === "\\") i++; else if (c === '"') inString = false; continue; }
    if (c === '"') inString = true;
    else if (c === "[") depth++;
    else if (c === "]" && --depth === 0) return text.slice(from, i + 1);
  }
  return null;
}

/** The first list of objects in a reply that may carry prose around it: the whole reply, a code fence anywhere, then each `[` in turn. */
function findList(text) {
  const whole = tryJson(text);
  if (whole) return { whole: whole.value };
  for (const m of text.matchAll(/```[a-zA-Z]*\s*\n([\s\S]*?)\n\s*```/g)) {
    const inner = tryJson(m[1].trim());
    if (inner && isList(inner.value)) return { list: inner.value };
  }
  for (let at = text.indexOf("["); at !== -1; at = text.indexOf("[", at + 1)) {
    const span = bracketSpan(text, at);
    const found = span && tryJson(span);
    if (found && isList(found.value)) return { list: found.value };
  }
  return null;
}

/** A short, one-line excerpt of a model's reply for a log line (item titles and model text only). */
export const replyExcerpt = (text, max = 200) => String(text ?? "").replace(/\s+/g, " ").trim().slice(0, max);

/**
 * The JSON array in a model's reply: the reply itself, or the first list of objects inside it when the model wrapped it in prose or a
 * Markdown fence. Entries are validated one by one: a bad entry discards that item only (`bad` names it, `rules` says the first schema rule it broke), the rest stand.
 * `{ ok:true, choices, bad, rules }`, or `{ ok:false, why }` when the reply holds no list at all.
 */
export function parseBatchReply(kind, text) {
  const found = findList(String(text ?? "").trim());
  if (!found) return { ok: false, why: "the reply was not JSON" };
  const value = found.list ?? found.whole;
  if (!Array.isArray(value)) return { ok: false, why: "the reply was not a list" };
  const choices = [], bad = [], rules = [];
  for (const entry of value.slice(0, BATCH_MAX)) {
    const rule = brokenRule(kind, entry);
    if (rule === null) { choices.push(entry); continue; }
    bad.push(entry?.item ?? null);
    rules.push({ item: entry?.item ?? null, rule });
  }
  return { ok: true, choices, bad, rules };
}

/**
 * What the user lets agents do, as facts for the sorter and the chaser (the same groups and words as the lead brief's "When to ask the user"):
 * with them in front of it, a model has no reason to turn an allowed action into a question. "" when the settings couldn't be read (nothing is claimed).
 */
export function renderLimits(policy) {
  if (!policy) return "";
  const group = (level) => ACTION_KINDS.filter((k) => !SERVER_KINDS.includes(k) && decide(k, policy) === level).map((k) => KIND_LABELS[k]);
  // every level is always named, even when nothing is in it, so the rules below can point at a level by its name and never at a position
  const line = (head, kinds) => `- ${head}: ${kinds.length ? `${kinds.join("; ")}.` : "(nothing)."}`;
  return [
    "What the user lets agents do (their own settings, facts):",
    line("Done without asking", group("auto")),
    line("Done, and the user is told afterwards", group("tell")),
    line("Ask first (only after the user says yes)", group("ask")),
    line("Never done", group("never")),
    'Never ask the user about an action listed under "Done without asking" or "Done, and the user is told afterwards": pick the step that makes an agent do it. An action under "Ask first" or "Never done" may be a question (or, for "Never done", a refusal).',
    "A recoverable update of production data (one that can be undone or run again) is an action agents take themselves, never a question to the user. Deleting data, or overwriting it in a way that can't be undone, follows the lines above (the one that says \"delete or overwrite data that cannot be recovered\").",
  ].join("\n");
}

/** What an ask's text must be, and the optional pick: told to the sorter and the chaser (the user answers it on a card, with no chat to explain it). */
const ASK_RULE = 'An ask\'s text is ONE plain question sentence the user can answer on its own, with no jargon. When the answer is a pick between alternatives, add options (2 to 4 short answers) and, if you have a view, recommended (exactly one of the options); otherwise leave both out. Also say what going with your recommendation DOES, in act: {"kind": ...} where kind is one of the settings\' actions above (merge, deploy, publish, send_external, delete_data, spend, settings, agent_change, edit_code, handoff), "close-item" (closes this item), "wait" (changes nothing), "split" (splits it into new items), "product" (adds or changes something users see, or changes what the item promises) or "user-only" (only the user can do or know it); add "regression": true when it makes something that works today stop working.';
const oneLine = (text, max) => String(text ?? "").replace(/\s+/g, " ").trim().slice(0, max);
const itemBlock = (i) => ({
  item: i.number, title: oneLine(i.title, 120), why: oneLine(i.why, 300), filedBy: i.filerKind,
  suggested: i.suggested, labels: i.labels, owner: i.owner, priority: i.priority, notes: i.notes ?? [],
  ...(i.stopped ? { stopped: oneLine(i.stopped, 900) } : {}),
  ...(i.noStep ? { noStep: true } : {}),
  ...(i.gathered ? { gathered: true } : {}),
  ...(i.serious ? { serious: i.serious } : {}),
});

/** The sorter's prompt: its instructions, the closed lists, the items. */
export function buildSortPrompt({ instructions, labels, owners, items, others = [], limits = "" }) {
  return [
    String(instructions || "You sort new work items for a project.").trim(),
    "",
    "You choose from closed lists. Anything outside a list is discarded.",
    `Priorities: ${PRIORITIES.join(", ")}.`,
    `Labels (each means "waiting on something"): ${labels.length ? labels.map((l) => JSON.stringify(l)).join(", ") : "none"}.`,
    `Owners: ${owners.length ? owners.join(", ") : "none"}.`,
    "",
    "An item with a \"stopped\" field was paused by the box, and the field says why: pick its next step, drop it, merge it, or ask the user.",
    ...(items.some((i) => i.noStep) ? ["An item with \"noStep\": true was filed for a task that is already under way, and nobody asked for more work on it: give it no labels."] : []),
    ...(limits ? ["", limits] : []),
    "",
    "For each item answer ONE of: a priority (with optionally an owner and labels to add), mergeInto (the number of an older item: the same work, one this is a small part of, or one about the same place), drop (with a one-line reason), close (the work is finished, for example a note says it shipped; with a one-line reason), or ask (reason scope, priority or user-visible, and text for the user).",
    "",
    `The test for keeping an item. ${WORTH_AN_ITEM} For one that fails it, drop is the normal answer.`,
    'Never drop on your own an item filedBy "user", or a security, privacy, money or data-loss problem reachable today. Never drop one for failing the test when it has labels or "noStep": true (its work is under way). Never merge an item filedBy "user", or one with "serious", into an item that is neither. When the item does not say enough to tell, give it priority low and no labels.',
    ...(items.some((i) => i.gathered) ? ['An item with "gathered": true holds, in its notes, the lines noted while a finished item was worked on. Read them all together: drop is the normal answer, and mergeInto is not one. Otherwise keep this one item only: give it a priority, give it the label that decides the technical approach when the list has one, and put in "note" (at most 1000 characters) which lines are worth doing.'] : []),
    ASK_RULE,
    "",
    "Items:",
    JSON.stringify(items.map(itemBlock)),
    ...(others.length ? ["", "Other open items of this project (number and title only). You may name one in mergeInto; decide nothing else about them.", JSON.stringify(others.map((o) => ({ item: o.item, title: oneLine(o.title, 120) })))] : []),
    "",
    // last, so it is the final thing the model reads, after whatever the agent's own instructions say about how it answers
    'Reply with ONLY a JSON array, with no other text before or after it, one entry per item you decide: [{"item": 12, "priority": "normal", "owner": null, "labels": ["<a label from the list>"]}].',
  ].join("\n");
}

/** The chaser's prompt. It can comment, suggest a next label or priority, or ask the user; it cannot launch, stop or message a task. */
export function buildChasePrompt({ instructions, labels, items, limits = "" }) {
  return [
    String(instructions || "You chase work items that have not moved.").trim(),
    "",
    "Each item below has made no progress for its allowed time. For each you may: add a short comment, suggest a next label or priority, or ask the user (reason scope, priority or user-visible, and text for the user).",
    ASK_RULE,
    `Labels you may suggest: ${labels.length ? labels.map((l) => JSON.stringify(l)).join(", ") : "none"}.`,
    ...(limits ? ["", limits] : []),
    "",
    "Items:",
    JSON.stringify(items.map((i) => ({ ...itemBlock(i), idleSince: i.idleSince }))),
    "",
    'Reply with ONLY a JSON array, with no other text before or after it: [{"item": 12, "comment": "...", "suggest": {"labels": ["<a label from the list>"]}}]. Leave an item out to do nothing for it.',
  ].join("\n");
}

/**
 * The re-check prompt: questions for the user that have waited a day or more, each with what happened on the item since it was asked and the
 * items of the project closed since. The model keeps or expires each; it never answers for the user.
 */
export function buildRecheckPrompt({ items }) {
  return [
    "You re-check questions that were put to the user and have waited a while. A question is still relevant when the user's answer would still change what happens next; it has expired when the work has moved on so that nobody needs the answer any more.",
    "For each item below, decide from what happened since the question was asked: keep it, or let it expire. When you can't tell, keep it. Never answer for the user.",
    "",
    "Items:",
    JSON.stringify(items),
    "",
    'Reply with ONLY a JSON array, with no other text before or after it, one entry per item: [{"item": 12, "decision": "keep", "why": "one short line"}] (decision is "keep" or "expire").',
  ].join("\n");
}

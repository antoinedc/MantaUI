// The checker's method: the prompt, the answer's shape, and what the box does with a checked answer (spec
// 2026-12-28-lines-sort-themselves §2.6, §2.7). The replay uses the same functions, so what it scores is what the box would do.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import Ajv from "ajv";
import { NOW_MAX, asksDecision, textProblem } from "../text.mjs";
import { renderPacket } from "./packet.mjs";

const PROMPT = readFileSync(new URL("./prompt.md", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const nullOr = (schema) => ({ anyOf: [{ type: "null" }, schema] });
const string = { type: "string" };
const object = (properties) => ({ type: "object", additionalProperties: false, required: Object.keys(properties), properties });
const SCHEMA = object({
  state: { type: "string", enum: ["done", "needs", "waiting", "nobody"] },
  asked: { type: "array", items: object({ part: string, facts: { type: "array", items: string } }) },
  rule: object({ done_when: { type: "string", enum: ["merged", "live", "unclear"] }, words: string }),
  result: nullOr(string),
  action: nullOr(string),
  waits_for: nullOr(object({ kind: { type: "string", enum: ["task", "line", "merge", "date", "outside"] }, ref: nullOr(string), until: nullOr(string), text: string })),
  why: nullOr({ type: "string", enum: ["result_not_picked_up", "promised_not_started", "wait_is_over", "other"] }),
});
const validShape = new Ajv({ allErrors: false }).compile(SCHEMA);
const SYSTEM = `${PROMPT}\n# Your answer\n\nReply with one JSON object that matches this JSON schema, and nothing else:\n${JSON.stringify(SCHEMA)}`;
const TRY_IT = /^\s*(please\s+)?(try|test|check|review|have a look|look at|verify)\b/i;
const LIVE_TASK = new Set(["queued", "running", "paused"]);
const WHY = {
  result_not_picked_up: "a result came back and nobody picked it up",
  promised_not_started: "something was promised and not started",
  wait_is_over: "what it waited for is over",
  other: "nothing is moving it",
};
export const LOOKS_FINISHED = "this looks finished: finish it or say what is left";
export const NO_CARD = "the decision it needs from the user is on no card: ask it with a question card";

const read = (text) => JSON.parse(String(text).slice(String(text).indexOf("{"), String(text).lastIndexOf("}") + 1));

function build(packet, refused = null) {
  const note = refused?.length ? `\n\n# Your previous answer to this was refused\n${refused.join("; ")}\nAnswer again, complete.` : "";
  return `${SYSTEM}\n\n${renderPacket(packet)}${note}`;
}

/** The time a `waits_for.until` means: noon UTC of that day. NaN when it isn't a date. */
export const dayOf = (until) => (/^\d{4}-\d{2}-\d{2}$/.test(until ?? "") ? Date.parse(`${until}T12:00:00Z`) : NaN);

function waitProblems(w, packet) {
  if (!w) return ["waiting needs waits_for"];
  const bad = [];
  const problem = textProblem(w.text, NOW_MAX);
  if (problem) bad.push(`waits_for.text: ${problem}`);
  if (w.until !== null && !(dayOf(w.until) > Date.parse(`${packet.today}T23:59:59Z`))) bad.push("waits_for.until must be a date after TODAY");
  if (w.kind === "date" && w.until === null) bad.push("a date wait needs until");
  if (w.kind === "task" && !packet.tasks.some((t) => t.ref === w.ref && LIVE_TASK.has(t.status))) bad.push("waits_for.ref must be a task of this line that is still going");
  if (w.kind === "line" && !packet.others.some((o) => o.ask === w.ref)) bad.push("waits_for.ref must be the id of another open line");
  if (w.kind === "merge" && (!/^[\w.-]+\/[\w./-]+#\d+$/.test(w.ref ?? "") || packet.merges.includes(w.ref))) bad.push("waits_for.ref must be owner/repo#number of a pull request not merged yet");
  return bad;
}

/** Why the answer can't be used; empty when it can. */
function check(text, packet) {
  let answer;
  try {
    answer = read(text);
  } catch {
    return ["not readable: that is not one JSON object"];
  }
  if (!validShape(answer)) return [`not the asked shape: ${validShape.errors[0].instancePath || "the object"} ${validShape.errors[0].message}`];
  const ids = new Set(packet.facts.map((f) => f.id));
  const bad = answer.asked.flatMap((a) => a.facts).filter((id) => !ids.has(id)).map((id) => `there is no fact ${id}`);
  const plain = (value, what) => {
    const problem = value === null ? "it is missing" : textProblem(value, NOW_MAX);
    if (problem) bad.push(`${what}: ${problem}`);
  };
  if (answer.state === "done") {
    plain(answer.result, "result");
    if (!answer.asked.length) bad.push("done needs asked parts");
  }
  if (answer.state === "needs") {
    plain(answer.action, "action");
    if (TRY_IT.test(answer.action ?? "") && packet.facts.some((f) => f.closing)) bad.push("trying or checking something delivered is not an action only the user can take");
  }
  if (answer.state === "waiting") bad.push(...waitProblems(answer.waits_for, packet));
  if (answer.state === "nobody" && !answer.why) bad.push("nobody needs why");
  return bad;
}

/**
 * The conditions under which the box itself closes a line, as far as the facts and the answer say (the last, that nothing changed
 * meanwhile, is the writing's). Answers why not, or an empty list.
 */
export function closeProblems(answer, packet, facts) {
  const bad = [];
  const byId = new Map(packet.facts.map((f) => [f.id, f]));
  const parts = answer.asked.map((a) => a.facts.map((id) => byId.get(id)));
  const closing = parts.flat().filter((f) => f?.closing);
  if (!parts.length || parts.some((p) => !p.length) || parts.flat().some((f) => !f)) bad.push("a part has no fact");
  else if (parts.some((p) => !p.some((f) => f.closing))) bad.push("a part has no fact that can close it"); // (a report beside one is harmless)
  if (packet.cut || packet.unreadable) bad.push("the user's words were only partly read");
  const code = facts.merges.length > 0 || facts.tasks.some((t) => t.commit);
  if (code) {
    const words = answer.rule.words.trim();
    if (answer.rule.done_when !== "merged" || words.split(/\s+/).length < 3 || !packet.rules.includes(words)) bad.push("the project's rules don't say merged is done");
  }
  if (facts.tasks.some((t) => t.missing)) bad.push("a change isn't in the default branch");
  const last = Math.max(0, ...closing.map((f) => f.at));
  if (facts.messages.some((m) => m.at > last)) bad.push("the user wrote after the newest fact");
  return bad;
}

/** What the box does with a checked answer. */
function decide(text, packet, facts) {
  const answer = read(text);
  if (answer.state === "done") {
    const problems = closeProblems(answer, packet, facts);
    if (problems.length) return { do: "ask", reason: LOOKS_FINISHED, problems };
    const ids = new Set(answer.asked.flatMap((a) => a.facts));
    const named = packet.facts.filter((f) => f.closing && ids.has(f.id)).map((f) => f.text);
    return { do: "done", result: answer.result.trim(), facts: named, words: answer.rule.words.trim() };
  }
  if (answer.state === "needs") {
    const action = answer.action.trim();
    // (a line with an open card is never checked, so a decision here is on none)
    return asksDecision(action) ? { do: "ask", reason: NO_CARD } : { do: "needs", action };
  }
  if (answer.state === "waiting") {
    const w = answer.waits_for;
    const ref = ["task", "line", "merge"].includes(w.kind) ? `${w.kind}:${w.ref}` : null;
    return { do: "waiting", text: w.text.trim(), ref, until: w.until === null ? null : dayOf(w.until) };
  }
  return { do: "ask", reason: WHY[answer.why] };
}

/** What the rules alone say of a line, without a model: null when the model is to be asked. */
export function byRules(facts, running) {
  if (facts.cards.some((c) => c.state === "open")) return "needs";
  if (running || facts.tasks.some((t) => !t.superseded && LIVE_TASK.has(t.status) && t.status !== "paused")) return "running";
  const last = facts.tasks.filter((t) => !t.superseded).at(-1);
  if (["failed", "stopped", "paused"].includes(last?.status)) return "stopped";
  if (facts.wait && !facts.wait.over) return "waiting";
  return null;
}

export const method = Object.freeze({
  version: `A-${createHash("sha256").update(SYSTEM).digest("hex").slice(0, 12)}`,
  model: Object.freeze({ providerID: "anthropic", modelID: "claude-opus-5-6" }),
  build,
  check,
  decide,
});

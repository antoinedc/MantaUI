// What the context writer's model may answer, and the checks a reply passes before it is stored (spec §2.8 artifacts, §5.2 questions):
//  1. it is one JSON object of the kind's shape (ajv), every text at most 300 characters;
//  2. every task number, date, time and number in it is in the sources the model was given (contextFacts.mjs);
//  3. artifacts: the quoted request is a verbatim piece of the request text that was given, and names that message;
//     questions: every option label is one of the question's own options.
import Ajv from "ajv";
import { unsupportedFacts } from "./contextFacts.mjs";

export const TEXT_MAX = 300;
const text = (max = TEXT_MAX) => ({ type: "string", minLength: 1, maxLength: max });

export const ARTIFACT_SCHEMA = {
  type: "object", additionalProperties: false, required: ["what", "why", "request", "whatToDo"],
  properties: {
    what: text(), why: text(),
    request: { anyOf: [{ type: "null" }, { type: "object", additionalProperties: false, required: ["quote", "messageRef"], properties: { quote: text(), messageRef: text(200) } }] },
    whatToDo: text(), nextWaits: text(),
  },
};

export const QUESTION_SCHEMA = {
  type: "object", additionalProperties: false, required: ["ledHere", "options", "ifItWaits"],
  properties: {
    ledHere: { type: "array", maxItems: 6, items: { type: "object", additionalProperties: false, required: ["at", "text"], properties: { at: text(40), text: text() } } },
    rule: text(),
    options: { type: "array", maxItems: 8, items: { type: "object", additionalProperties: false, required: ["label", "effect", "recommended"], properties: { label: text(120), cost: text(120), effect: text(), recommended: { type: "boolean" } } } },
    ifItWaits: text(),
  },
};

const ajv = new Ajv({ allErrors: false, strict: true });
const validators = { artifact: ajv.compile(ARTIFACT_SCHEMA), question: ajv.compile(QUESTION_SCHEMA) };

/** The first JSON object in a reply (a model may wrap it in a code fence or a sentence). null when there is none. */
export function parseReply(raw) {
  const s = String(raw ?? "");
  const a = s.indexOf("{"), b = s.lastIndexOf("}");
  if (a < 0 || b <= a) return null;
  try { return JSON.parse(s.slice(a, b + 1)); } catch { return null; }
}

/** Every string of a parsed reply that states facts (the message reference is an id, not prose). */
function proseOf(kind, v) {
  const out = [];
  const walk = (x, key) => {
    if (typeof x === "string") { if (!(kind === "artifact" && key === "messageRef")) out.push(x); }
    else if (Array.isArray(x)) for (const y of x) walk(y, key);
    else if (x && typeof x === "object") for (const [k, y] of Object.entries(x)) walk(y, k);
  };
  walk(v, "");
  return out;
}

const squash = (s) => String(s).replace(/\s+/g, " ").trim();

/**
 * @param {"artifact"|"question"} kind
 * @param {string} raw        the model's reply
 * @param {{ corpus: string, options?: string[], request?: {text: string, messageRef: string}|null }} given   what the model was shown
 * @returns {{ok: true, value: object} | {ok: false, why: string}}
 */
export function checkReply(kind, raw, { corpus, options = [], request = null }) {
  const value = parseReply(raw);
  if (value == null) return { ok: false, why: "not-json" };
  if (!validators[kind](value)) return { ok: false, why: `shape: ${validators[kind].errors?.[0]?.instancePath || "/"} ${validators[kind].errors?.[0]?.message ?? ""}`.trim() };
  const bad = unsupportedFacts(proseOf(kind, value).join("\n"), corpus);
  if (bad.length) return { ok: false, why: `not-in-sources: ${bad.slice(0, 5).join(", ")}` };
  if (kind === "artifact") {
    const q = value.request;
    if (q && (!request || q.messageRef !== request.messageRef || !squash(request.text).includes(squash(q.quote)))) return { ok: false, why: "quote-not-in-request" };
  } else {
    const own = new Set(options.map(squash));
    const stray = value.options.find((o) => !own.has(squash(o.label)));
    if (stray) return { ok: false, why: `option-not-asked: ${stray.label}` };
  }
  return { ok: true, value };
}

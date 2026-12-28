// The reader's method, version A of the replay exam. A better version changes this folder only: everything else knows `version`, `model`,
// `build`, `check` and `decide`. The prompt (prompt.md) goes in word for word. The exam had the answer's schema enforced by the API; the
// box's one-shot enforces none, so the schema is written after the prompt and checked here.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import Ajv from "ajv";
import { flat, openingWords, renderPacket } from "./packet.mjs";

const file = (name) => readFileSync(new URL(name, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const PROMPT = file("./prompt.md");
const KINDS = ["request", "go-ahead", "change", "answer", "nudge", "question", "remark"];
const OWABLE = KINDS.slice(0, 3);
const TITLE_MAX = 60;
const nullOr = (type) => ({ anyOf: [{ type: "null" }, { type }] });
export const SCHEMA = {
  type: "object", additionalProperties: false, required: ["parts"],
  properties: {
    parts: {
      type: "array",
      items: {
        type: "object", additionalProperties: false,
        required: ["sentences", "kind", "wants", "owed", "line", "words", "fit", "title"],
        properties: {
          sentences: { type: "array", items: { type: "integer" } }, kind: { type: "string", enum: KINDS }, wants: { type: "string" },
          owed: { type: "boolean" }, line: nullOr("string"), words: { type: "string" },
          fit: { type: "string", enum: ["shown", "plausible", "none"] }, title: nullOr("string"),
        },
      },
    },
  },
};
const validSchema = new Ajv({ allErrors: false }).compile(SCHEMA);
const SYSTEM = `${PROMPT}\n# Your answer\n\nReply with one JSON object that matches this JSON schema, and nothing else:\n${JSON.stringify(SCHEMA)}`;

/** The answer's JSON, also when a code fence or a sentence slipped in around it. Throws when there is none. */
const parse = (text) => JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));

/** The whole instruction. `refused`: the problems of the answer before, for the one retry. */
function build(packet, refused = null) {
  const { blocks, rest } = renderPacket(packet);
  const note = refused?.length ? `\n\n# Your previous answer to this was refused\n${refused.join("; ")}\nAnswer again, complete.` : "";
  return `${SYSTEM}\n\n${blocks.join("\n")}\n${rest}${note}`;
}

/** Why the answer can't be used; empty when it can. */
function check(text, packet) {
  let answer;
  try {
    answer = parse(String(text));
  } catch {
    return ["not readable: that is not one JSON object"];
  }
  if (!validSchema(answer)) {
    const e = validSchema.errors[0];
    return [`not the asked shape: ${e.instancePath || "the object"} ${e.message}`];
  }
  const lines = new Map(packet.list.map((l) => [l.id, l]));
  const count = packet.sentences.length;
  const bad = [];
  const seen = new Set();
  answer.parts.forEach((p, i) => {
    const k = i + 1;
    for (const x of p.sentences) seen.add(x);
    if ((!p.sentences.length && count) || p.sentences.some((x) => x < 1 || x > count)) bad.push(`part ${k}: use sentence numbers from 1 to ${count}`);
    if ((p.fit === "none") !== (p.line === null)) bad.push(`part ${k}: fit none goes with line null and only there`);
    else if (p.line !== null && !lines.has(p.line)) bad.push(`part ${k}: unknown line ${p.line}`);
    else if (p.fit === "shown") {
      const line = lines.get(p.line);
      if (!flat(p.words) || !` ${flat(`${line.title} ¦ ${line.opening}`)} `.includes(` ${flat(p.words)} `)) {
        bad.push(`part ${k}: words must be copied exactly from the title or opening words of ${p.line}; if nothing there names it, the fit is plausible`);
      }
    }
    if (p.owed && !OWABLE.includes(p.kind)) bad.push(`part ${k}: ${p.kind} cannot be owed`);
    const length = [...(p.title ?? "").trim()].length;
    if (p.owed && p.fit !== "shown" && !(length > 0 && length <= TITLE_MAX)) bad.push(`part ${k}: give a title of 1 to ${TITLE_MAX} characters`);
    if (!p.wants.trim()) bad.push(`part ${k}: say what is wanted`);
  });
  const missed = Array.from({ length: count }, (_, i) => i + 1).filter((n) => !seen.has(n));
  if (missed.length) bad.push(`no part covers sentence ${missed.join(", ")}`);
  return bad;
}

/**
 * What a checked answer does to the list: new unless shown. An owed part not shown opens a line (one per title); any other part with a
 * line joins it; the rest is left unfiled. `ask` is the line's id on the box.
 */
function decide(text, packet) {
  const lines = new Map(packet.list.map((l) => [l.id, l]));
  const opened = new Map();
  const joined = new Map();
  const unfiled = [];
  const merge = (act, more) => (act.sentences = [...new Set([...act.sentences, ...more])].sort((a, b) => a - b));
  for (const p of parse(String(text)).parts) {
    if (p.owed && p.fit !== "shown") {
      const title = p.title.trim();
      const known = opened.get(title.toLowerCase());
      if (known) merge(known, p.sentences);
      else opened.set(title.toLowerCase(), { do: "open", title, sentences: [...p.sentences], opening: openingWords(packet.sentences, p.sentences, p.kind === "go-ahead" ? p.wants.trim() : null) });
    } else if (p.line !== null) {
      const { ask } = lines.get(p.line);
      const known = joined.get(p.line);
      if (known) merge(known, p.sentences);
      else joined.set(p.line, { do: "join", ask, line: p.line, sentences: [...p.sentences] });
    } else unfiled.push({ sentences: p.sentences, kind: p.kind, wants: p.wants });
  }
  return { acts: [...opened.values(), ...joined.values()], unfiled };
}

export const method = Object.freeze({
  version: `A-${createHash("sha256").update(JSON.stringify([SYSTEM, file("./method.mjs"), file("./packet.mjs")])).digest("hex").slice(0, 12)}`,
  model: Object.freeze({ providerID: "anthropic", modelID: "claude-opus-5-6" }),
  build,
  check,
  decide,
});

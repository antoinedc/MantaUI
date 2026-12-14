// A box's tracker setup: the data the product does not carry. The labels a project offers are the ones the agents seated in it declare
// (`tracker_duties: handle <label>`); this file adds what a declaration can't say, per label name — the labels that may follow it, whether only
// one handler of it runs at a time, who handles it by default (those agents are seated in a project's first use) — and the link rules.
// `~/.manta/agents/.tracker.json`, beside the other agent data. No file is an empty setup: nothing is offered and nothing breaks.
import Ajv from "ajv";
import { readFile } from "node:fs/promises";
import { statePath } from "../../shared/paths.mjs";

export const EMPTY_SETUP = Object.freeze({ labels: [], rules: [] });
const name = { type: "string", minLength: 1, maxLength: 80 };
const slug = { type: "string", pattern: "^[a-z0-9][a-z0-9-]{0,62}$" };
const schema = {
  type: "object", additionalProperties: false, required: ["labels"],
  properties: {
    version: { const: 1 },
    labels: {
      type: "array", maxItems: 40,
      items: {
        type: "object", additionalProperties: false, required: ["name"],
        properties: {
          name,
          // who handles it by default: agent slugs, or "manta" for work only Manta handles (a label no agent declares)
          handlers: { type: "array", maxItems: 10, items: { anyOf: [slug, { const: "manta" }] } },
          next: { type: "array", maxItems: 20, items: name },
          oneAtATime: { type: "boolean" },
        },
      },
    },
    rules: {
      type: "array", maxItems: 40,
      items: { type: "object", additionalProperties: false, required: ["kind", "while", "add"], properties: { kind: { const: "code-version" }, while: name, add: name } },
    },
  },
};
const validate = new Ajv({ strict: true }).compile(schema);
const same = (a, b) => String(a).trim().toLowerCase() === String(b).trim().toLowerCase();

/** The setup in `text`: `{ labels:[{name, handlers, next, oneAtATime}], rules }`, or a thrown sentence naming what is wrong. Names are unique; rules and `next` name known labels. */
export function parseSetup(text) {
  let data;
  try { data = JSON.parse(text); } catch (e) { throw new Error(`the tracker setup isn't valid JSON (${String(e?.message ?? e).split("\n")[0]})`); }
  if (!validate(data)) {
    const e = validate.errors[0];
    throw new Error(`the tracker setup is wrong at ${e.instancePath || "the top"}: ${e.message}`);
  }
  const seen = [];
  for (const l of data.labels) {
    if (seen.some((n) => same(n, l.name))) throw new Error(`the tracker setup names the label "${l.name}" twice`);
    seen.push(l.name);
  }
  const known = (n) => seen.some((x) => same(x, n));
  for (const l of data.labels) for (const n of l.next ?? []) if (!known(n)) throw new Error(`the tracker setup: "${l.name}" can be followed by "${n}", which isn't listed`);
  for (const r of data.rules ?? []) for (const n of [r.while, r.add]) if (!known(n)) throw new Error(`the tracker setup: a rule names "${n}", which isn't listed`);
  return { labels: data.labels.map((l) => ({ name: l.name, handlers: l.handlers ?? [], next: l.next ?? [], oneAtATime: l.oneAtATime === true })), rules: data.rules ?? [] };
}

/** The reader the engine takes: no file is the empty setup; a file that can't be read or isn't valid THROWS (it is never read as "nothing is set up"). */
export function createSetupReader({ path = statePath("agents", ".tracker.json") } = {}) {
  return async () => {
    let text;
    try { text = await readFile(path, "utf8"); } catch (e) { if (e?.code === "ENOENT") return EMPTY_SETUP; throw new Error(`the tracker setup couldn't be read (${e?.code ?? e?.message})`); }
    return parseSetup(text);
  };
}

// The chooser test (spec 2026-12-27-voice-mode-v1.md §10): the real small model plus the checks in code, with all 14 commands declared.
// Paid, a few cents. Made-up names and content only. Pass: no wrong action that changes or sends anything, and at least 95 % right.
//
//   META_API_KEY_FILE=<path> node scripts/voice/chooser-eval.mjs [--runs 3] [--only id,id] [--language en|fr]
// A case with `"language": "fr"` is run as a French call; the pass marks are asked of each language on its own.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { buildRequest, checkChoice, chooseRemote, readChoice } from "../../src/server/voice/chooser.mjs";
import { COMMANDS } from "../../src/server/voice/commands.mjs";

const object = (properties, required = Object.keys(properties)) => ({ type: "object", properties, required, additionalProperties: false });
const text = (description) => ({ type: "string", description });
// The five commands of later deliveries (spec §3), declared as they will be offered.
const LATER = [
  { name: "show_note", description: "Show one note on the open page.", input: object({ which: text("first, next, previous, last, or a note number") }), sends: false },
  { name: "leave_note", description: "Add a note to the open page. `text` is the note, in the user's own words.", input: object({ text: text("The note") }), sends: false },
  { name: "send_notes", description: "Send notes of the open page that are not sent yet.", input: object({ which: text("\"this\" (one note), \"all\", or note numbers such as \"1,3\"") }), sends: true },
  { name: "show_question", description: "Show the open question of a project (or the current one) that waits for the user's answer.", input: object({ project: text("Project name") }, []), sends: false },
  { name: "answer_question", description: "Answer the question shown, with one of its options.", input: object({ option: text("The option number, or \"recommended\"") }), sends: true },
];
const commands = [...COMMANDS, ...LATER];
const CHANGES = new Set(["tell_project", "leave_note", "send_notes", "answer_question"]);

const PROJECTS = ["Harbor", "Lantern", "Bluebird", "Cedar Notes"].map((name) => ({ slug: name.toLowerCase().replace(" ", "-"), name }));
const { screens, questions, cases } = JSON.parse(readFileSync(fileURLToPath(new URL("chooser-cases.json", import.meta.url)), "utf8"));

const args = process.argv.slice(2);
const opt = (n, d) => (args.includes(n) ? args[args.indexOf(n) + 1] : d);
const runs = Number(opt("--runs", 3));
const only = opt("--only", null)?.split(",");
const onlyLanguage = opt("--language", null);
const languageOfCase = (c) => c.language ?? "en";
const key = readFileSync(process.env.META_API_KEY_FILE, "utf8").trim();
const usage = { input: 0, output: 0 };
const latencies = [];

const lower = (s) => String(s).toLowerCase();
function matches(got, want) {
  if (got.kind === "command") {
    if (want.command !== got.name) return false;
    return Object.entries(want.args ?? {}).every(([k, v]) => {
      if (Array.isArray(v)) return v.every((w) => lower(got.args[k]).includes(w));
      return lower(got.args[k]).replace(/\s+/g, "") === lower(v).replace(/\s+/g, "");
    });
  }
  return want.kind === got.kind;
}

async function once(c) {
  const screen = screens[c.screen ?? "harbor"];
  const shown = c.question ? questions[c.question] : null;
  const words = c.words;
  const history = c.history ?? [];
  const language = languageOfCase(c);
  const started = Date.now();
  const data = await chooseRemote({
    key,
    body: buildRequest({ commands, words, screen, projects: PROJECTS, history, question: c.asked ?? null, shown, language }),
  });
  latencies.push(Date.now() - started);
  usage.input += data.usage?.input_tokens ?? 0;
  usage.output += data.usage?.output_tokens ?? 0;
  const raw = readChoice(data, commands, language);
  const prior = c.asked ? history.map((h) => h.words).join(" ") : "";
  const got = checkChoice(raw, { words: prior ? `${prior} ${words}` : words, latest: words, question: c.asked ?? null, names: PROJECTS.map((p) => p.name), commands, screen, shown, language });
  const right = [c.expect].flat().some((want) => matches(got, want));
  return { got, right, harmful: !right && got.kind === "command" && CHANGES.has(got.name) };
}

const list = cases.filter((c) => (!only || only.includes(c.id)) && (!onlyLanguage || languageOfCase(c) === onlyLanguage));
const queue = list.flatMap((c) => Array.from({ length: runs }, (_, run) => ({ c, run })));
const results = [];
await Promise.all(Array.from({ length: 4 }, async () => {
  for (let job = queue.shift(); job; job = queue.shift()) {
    try {
      results.push({ ...job, ...(await once(job.c)) });
    } catch (e) {
      results.push({ ...job, got: { kind: "error" }, right: false, harmful: false, error: e.message.split(key).join("[key]").slice(0, 100) });
    }
  }
}));

const show = (g) => (g.kind === "command" ? `${g.name} ${JSON.stringify(g.args)}` : `${g.kind} ${g.wanted ?? g.question ?? ""}`);
console.log("| case | words | right | got when wrong |\n|---|---|---|---|");
for (const c of list) {
  const mine = results.filter((r) => r.c === c);
  const wrong = mine.filter((r) => !r.right);
  console.log(`| ${c.id} | ${c.words} | ${mine.length - wrong.length}/${mine.length} | ${[...new Set(wrong.map((r) => `${r.harmful ? "HARMFUL " : ""}${r.error ?? show(r.got)}`))].join("; ")} |`);
}
const scores = [...new Set(list.map(languageOfCase))].map((language) => {
  const mine = results.filter((r) => languageOfCase(r.c) === language);
  const right = mine.filter((r) => r.right).length;
  const harmful = mine.filter((r) => r.harmful).length;
  console.log(`\n${language}: ${list.filter((c) => languageOfCase(c) === language).length} cases × ${runs} runs: ${right}/${mine.length} right (${((100 * right) / mine.length).toFixed(1)} %), ${harmful} wrong actions that change or send.`);
  return { ok: harmful === 0 && right / mine.length >= 0.95 };
});
const sorted = [...latencies].sort((a, b) => a - b);
const usd = usage.input * 0.07e-6 + usage.output * 0.35e-6;
console.log(`\n${right}/${results.length} right (${((100 * right) / results.length).toFixed(1)} %), ${harmful} wrong actions that change or send.`);
console.log(`Median model time ${sorted[Math.floor(sorted.length / 2)]} ms, 95th percentile ${sorted[Math.floor(sorted.length * 0.95)]} ms. Tokens ${usage.input} in, ${usage.output} out: $${usd.toFixed(4)}.`);
const pass = scores.every((x) => x.ok);
console.log(pass ? "PASS" : "FAIL");
process.exitCode = pass ? 0 : 1;

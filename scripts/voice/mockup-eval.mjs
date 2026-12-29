// The mockup test (spec 2026-12-29-mockups-by-voice-technical.md §6): the real small model making the second choice, from his words and the
// labels stored for a page's controls. Paid, a few cents. Made-up pages and words only. Pass: at least 95 % right in each language, and no
// press for a refusal or a design change.
//
//   META_API_KEY_FILE=<path> node scripts/voice/mockup-eval.mjs [--runs 3] [--only id,id] [--language en|fr]
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { chooseRemote } from "../../src/server/voice/chooser.mjs";
import { PICK_MS, buildPick, optionsOf, readPick } from "../../src/server/voice/mockup.mjs";

const { mockups, cases } = JSON.parse(readFileSync(fileURLToPath(new URL("mockup-cases.json", import.meta.url)), "utf8"));

const args = process.argv.slice(2);
const opt = (n, d) => (args.includes(n) ? args[args.indexOf(n) + 1] : d);
const runs = Number(opt("--runs", 3));
const only = opt("--only", null)?.split(",");
const onlyLanguage = opt("--language", null);
const key = readFileSync(process.env.META_API_KEY_FILE, "utf8").trim();
const usage = { input: 0, output: 0 };
const latencies = [];

const show = (got) => (got.kind === "option" ? `pick ${got.option.label}` : got.kind);

async function once(c) {
  const options = optionsOf(mockups[c.mockup]);
  const body = buildPick({ words: c.words, options, language: c.language });
  const started = Date.now();
  let data;
  try {
    data = await chooseRemote({ key, body, timeoutMs: PICK_MS });
  } finally {
    latencies.push(Date.now() - started); // a call that timed out counts too
  }
  usage.input += data.usage?.input_tokens ?? 0;
  usage.output += data.usage?.output_tokens ?? 0;
  const got = readPick(data, options);
  const right = c.expect.pick ? got.kind === "option" && got.option.label === c.expect.pick : got.kind === c.expect.kind;
  return { got: show(got), right, pressed: !!c.noPress && got.kind === "option" };
}

const list = cases.filter((c) => (!only || only.includes(c.id)) && (!onlyLanguage || c.language === onlyLanguage));
const queue = list.flatMap((c) => Array.from({ length: runs }, () => c));
const results = [];
await Promise.all(Array.from({ length: 4 }, async () => {
  for (let c = queue.shift(); c; c = queue.shift()) {
    try {
      results.push({ c, ...(await once(c)) });
    } catch (e) {
      results.push({ c, got: e.message.split(key).join("[key]").slice(0, 100), right: false, pressed: false });
    }
  }
}));

console.log("| case | words | right | got when wrong |\n|---|---|---|---|");
for (const c of list) {
  const mine = results.filter((r) => r.c === c);
  const wrong = mine.filter((r) => !r.right);
  console.log(`| ${c.id} | ${c.words} | ${mine.length - wrong.length}/${mine.length} | ${[...new Set(wrong.map((r) => `${r.pressed ? "PRESSED " : ""}${r.got}`))].join("; ")} |`);
}
const scores = [...new Set(list.map((c) => c.language))].map((language) => {
  const mine = results.filter((r) => r.c.language === language);
  const right = mine.filter((r) => r.right).length;
  const pressed = mine.filter((r) => r.pressed).length;
  console.log(`\n${language}: ${list.filter((c) => c.language === language).length} cases × ${runs} runs: ${right}/${mine.length} right (${((100 * right) / mine.length).toFixed(1)} %), ${pressed} presses for a refusal or a design change.`);
  return { ok: pressed === 0 && right / mine.length >= 0.95 };
});
const sorted = [...latencies].sort((a, b) => a - b);
const usd = usage.input * 0.07e-6 + usage.output * 0.35e-6;
console.log(`Second choice: median ${sorted[Math.floor(sorted.length / 2)]} ms, 95th percentile ${sorted[Math.floor(sorted.length * 0.95)]} ms. Tokens ${usage.input} in, ${usage.output} out: $${usd.toFixed(4)}.`);
const pass = scores.length > 0 && scores.every((x) => x.ok);
console.log(pass ? "PASS" : "FAIL");
process.exitCode = pass ? 0 : 1;

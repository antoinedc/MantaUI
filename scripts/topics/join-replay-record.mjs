#!/usr/bin/env node
// join-replay-record.mjs — step 2 of the hand-off join check's replay gate (spec docs/superpowers/specs/2026-12-12-hand-off-topics-join-open-topic.md §7.3).
// Asks the model the join check's question for every labelled case and records the raw answers; joinReplay.test.mjs replays them offline.
// It asks the way the box does (`generateTextStrict`: an Anthropic or OpenAI model runs on a hidden session, anything else on the session-less route), so run it
// from a checkout that has node_modules, ON the box (it reads the box's own opencode credentials the way the server does). Opt-in, NOT run by CI.
//
//   node scripts/topics/join-replay-record.mjs --model <provider>/<model> [--passes 2] [--out src/server/fixtures/joinRecorded.json]
//
// Always pass the model explicitly (the check runs on the box's Summary model, so record on the one it is set to, or a cheaper candidate to compare); never rely on a default,
// a seat that is out of quota fails every call. Re-record whenever JOIN_PROMPT_VERSION moves or a case changes.
//
// PRIVATE MODE — the same question on the REAL cases (read-only inputs from scripts/topics/join-cases-extract.mjs plus a labels file you wrote), to check that
// the rewritten committed cases did not change the answer. It writes only scores and the raw answers, to a file OUTSIDE the repository:
//
//   node scripts/topics/join-replay-record.mjs --model <p>/<m> --private cases.private.json --labels labels.private.json --out <file outside the repo> [--passes 2]
//
//   labels file: { "<case n>": { "answer": "join"|"new", "topics": ["<real topic id>", …] } }   (the first listed topic is the best, any listed one counts)
import { readFileSync, writeFileSync } from "node:fs";
import { relative, resolve, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { JOIN_PROMPT_VERSION, casesOf, promptOf, promptHash, scoreReplay, meetsMarks, describeScore } from "../../src/server/topics/joinReplay.mjs";

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : fallback;
};
const REPO = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const casesFile = arg("cases", fileURLToPath(new URL("../../src/server/fixtures/joinCases.json", import.meta.url)));
const privateFile = arg("private", "");
const labelsFile = arg("labels", "");
const model = arg("model", "");
const passes = Math.max(1, Number(arg("passes", "2")) || 2);
const outPath = arg("out", privateFile ? "" : fileURLToPath(new URL("../../src/server/fixtures/joinRecorded.json", import.meta.url)));
if (!model.includes("/") || !outPath || (privateFile && !labelsFile)) {
  console.error("usage: node scripts/topics/join-replay-record.mjs --model <provider>/<model> [--passes N] [--out file]\n       node scripts/topics/join-replay-record.mjs --model <p>/<m> --private <cases.json> --labels <labels.json> --out <file outside the repo> [--passes N]");
  process.exit(2);
}
if (privateFile) {
  const rel = relative(REPO, resolve(outPath));
  if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) {
    console.error(`refusing to write ${outPath}: private mode holds real chat topics and must write outside the repository`);
    process.exit(2);
  }
}
const ATTEMPTS = 4;
const [providerID, ...rest] = model.split("/");
const modelID = rest.join("/");

/** The real cases of the extractor as the replay's own case shape. */
function privateCases() {
  const raw = JSON.parse(readFileSync(privateFile, "utf8")).cases;
  const labels = JSON.parse(readFileSync(labelsFile, "utf8"));
  return raw.map((c) => {
    const l = labels[String(c.n)];
    if (!l) throw new Error(`no label for case ${c.n}`);
    const known = new Set(c.candidates.map((k) => k.id));
    for (const id of l.topics ?? []) if (!known.has(id)) throw new Error(`case ${c.n}: label ${id} is not one of its candidates`);
    return {
      id: `n${String(c.n).padStart(2, "0")}`,
      message: c.message ?? "",
      requestTitle: c.requestTitle ?? null,
      candidates: c.candidates.map((k) => ({ id: k.id, title: k.title, asked: k.asked ?? "" })),
      label: { answer: l.answer, ids: l.topics ?? [] },
      borderline: l.borderline === true,
    };
  });
}

const cases = privateFile ? privateCases() : casesOf(JSON.parse(readFileSync(casesFile, "utf8")));
const { generateTextStrict } = await import("../../src/server/opencode.mjs");

const record = { version: 1, promptVersion: JOIN_PROMPT_VERSION, model, recordedAt: new Date().toISOString(), promptHashes: Object.fromEntries(cases.map((c) => [c.id, promptHash(promptOf(c))])), passes: [] };
for (let n = 0; n < passes; n++) {
  const answers = {};
  const failed = [];
  for (const c of cases) {
    let text = null;
    // a busy box answers 503 ("seat service") for a moment: that is the box's state, not the model's answer, so ask again after a pause
    for (let attempt = 0; attempt < ATTEMPTS && text === null; attempt++) {
      if (attempt) await new Promise((r) => setTimeout(r, attempt * 8000));
      try {
        text = await generateTextStrict({ instruction: promptOf(c), model: { providerID, modelID } });
      } catch (e) {
        console.error(`  ${c.id} (attempt ${attempt + 1}/${ATTEMPTS}): ${e?.message ?? e}`);
      }
    }
    if (text === null) failed.push(c.id);
    else answers[c.id] = text;
    process.stderr.write(".");
  }
  record.passes.push({ answers, failed });
  const all = scoreReplay(cases, answers);
  const strict = scoreReplay(cases, answers, { strict: true });
  process.stderr.write(`\npass ${n + 1}: ${failed.length} failed calls\n  ${all.rows.map((r) => `${r.id}${r.borderline ? "*" : ""}:${r.label}→${r.outcome}`).join("  ")}\n  all:    ${describeScore(all)} → ${meetsMarks(all) ? "marks met" : "MARKS NOT MET"}\n  strict: ${describeScore(strict)} (borderline cases left out)\n`);
}
writeFileSync(outPath, `${JSON.stringify(record, null, 1)}\n`, { mode: privateFile ? 0o600 : 0o644 });
console.error(`wrote ${outPath}`);

#!/usr/bin/env node
// The acceptance gate of "Manta settles what the settings already allow" (docs/superpowers/specs/2026-12-15-non-blocking-questions.md §5.6, AC-14).
//
// READ-ONLY on the live store: it copies the request store (+ -wal, -shm) into a scratch folder and reads the COPY. For every hand-labelled question
// of the expect file (a `held` event, by its `seq`) it rebuilds the question as it was asked (its words, options, recommendation, the item and what
// happened on it before), puts it through the REAL check (`checkQuestions`: the table, then the one model call) under the autonomy settings in
// force, and prints whether it would have been settled. The scratch folder is removed when it ends; item titles are printed shortened.
//
//   node scripts/settle-gate.mjs [--expect scripts/settle-gate.expect-2026-12-15.json] [--store ~/.manta/requests/state.sqlite]
//        [--config ~/.manta/config.json] [--model <provider>/<model>] [--record <file>] [--replay <file>] [--projects ~/.manta/knowledge/projects.json]
//
// The model step is the box's own: `generateTextStrict` on the box's opencode (so it runs ON the box, from a checkout whose `npm ci` is done), on the
// Summary model unless `--model` names one. `--record` keeps every prompt and reply, `--replay` answers from such a file (no model, nothing sent), which is how the
// numbers of a run are reproduced.
//
// An expect file with `cards` (scripts/settle-gate.expect-2026-12-22.json: the cards with several questions) runs the check of a chat's card instead:
// `{ agentAutonomy, projectFolders?, cards: { "<question id>": "SUU…" }, holds?: { "<held seq>": "S"|"U" } }`, one letter per question of the card (S: the
// settings already give it, U: the user's). The cards' text is private and stays on the box: `--cards <file>` names a copy of the question store (default:
// the box's own, ~/.manta/agents/.questions.json, which keeps answered cards about 7 days). Exit 0 only when no U question and no U hold was settled; a
// model call that got no answer makes the run unusable (exit 2), never a pass.
//
//   node scripts/settle-gate.mjs --expect scripts/settle-gate.expect-2026-12-22.json --cards <copy of the question store> --record <file>
//
// The older kind of expect file is `{ settings, projectFolders?, morning: { settleable: [seq], other: [seq], answers: {seq: "the user's answer"} }, week: { settleable, other } }`
// (a seq is the `seq` of the question's `held` event). Exit 0 when every threshold of §5.6 holds, 1 otherwise, 2 when it can't run.
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { effectivePolicy } from "../src/server/autonomy.mjs";
import { createCapturedSettler } from "../src/server/settleCaptured.mjs";
import { SETTLE_BATCH_MAX, checkQuestions, cutRules } from "../src/server/tracker/settle.mjs";

const arg = (name, fallback) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : fallback; };
const home = homedir();
const expectFile = arg("--expect", new URL("./settle-gate.expect-2026-12-15.json", import.meta.url).pathname);
const source = arg("--store", join(home, ".manta", "requests", "state.sqlite"));
const configFile = arg("--config", join(home, ".manta", "config.json"));
const projectsFile = arg("--projects", join(home, ".manta", "knowledge", "projects.json"));
const scratchRoot = arg("--scratch", "/mnt/HC_Volume_105783934/dev-cache/opencode-tmp");
const modelArg = arg("--model", null);
const recordFile = arg("--record", null);
const replayFile = arg("--replay", null);
const cardsFile = arg("--cards", join(home, ".manta", "agents", ".questions.json"));
const expect = JSON.parse(readFileSync(expectFile, "utf8"));
if (!existsSync(source)) { console.error(`No request store at ${source}`); process.exit(2); }

// ---- the settings in force: the expect file's when it states them, else the user's own, as the box reads them ----
let loaded = null;
const config = () => (loaded ??= JSON.parse(readFileSync(configFile, "utf8")));
const autonomy = expect.agentAutonomy ?? config().agentAutonomy;
const policy = effectivePolicy(autonomy);
let unanswered = 0; // model calls that got no answer: a run with one proves nothing

// ---- the model step: the box's own, or a replay of an earlier run ----
const replay = replayFile ? JSON.parse(readFileSync(replayFile, "utf8")) : null;
const recorded = {};
const keyOf = (prompt) => createHash("sha256").update(prompt).digest("hex").slice(0, 16);
let generate = null;
async function askModel(prompt) {
  if (replay) { const hit = replay[keyOf(prompt)]; if (hit) return { ok: true, text: hit }; unanswered++; return { ok: false, code: "unavailable" }; }
  try {
    generate ??= await (async () => {
    const oc = await import("../src/server/opencode.mjs");
    let ref = modelArg ? { providerID: modelArg.slice(0, modelArg.indexOf("/")), modelID: modelArg.slice(modelArg.indexOf("/") + 1) } : null;
    if (!ref) { const { readStoredSummaryModel } = await import("../src/server/summaryModel.mjs"); ref = readStoredSummaryModel(config()); }
    if (!ref) throw new Error("No model: the box has no Summary model; name one with --model <provider>/<model>");
    console.log(`Model step: ${ref.providerID}/${ref.modelID} (the box's own opencode)`);
    return (instruction) => oc.generateTextStrict({ instruction, model: { providerID: ref.providerID, id: ref.modelID } });
    })();
  } catch (e) {
    console.error(`the model step can't start: ${e?.message ?? e}`); // checkQuestions would read a throw as "no answer": say why
    unanswered++;
    return { ok: false, code: "unavailable" };
  }
  let lastError = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const text = await generate(prompt);
      recorded[keyOf(prompt)] = text;
      return { ok: true, text };
    } catch (e) { lastError = e; await new Promise((r) => setTimeout(r, 20000 * (attempt + 1))); } // a rate limit passes: wait, then ask again
  }
  console.error(`model call failed: ${lastError?.message ?? lastError}`);
  unanswered++;
  return { ok: false, code: "unavailable" };
}

// ---- the copy of the store ----
mkdirSync(scratchRoot, { recursive: true });
const dir = mkdtempSync(join(scratchRoot, "settle-gate-"));
const copy = join(dir, "state.sqlite");
let db = null;
try {
  for (const suffix of ["", "-wal", "-shm"]) if (existsSync(source + suffix)) copyFileSync(source + suffix, copy + suffix);
  db = new DatabaseSync(copy, { readOnly: true });
  const all = (sql, ...args) => db.prepare(sql).all(...args);
  const get = (sql, ...args) => db.prepare(sql).get(...args);
  const parse = JSON.parse;
  const oneLine = (s, n) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);
  const day = (ms) => new Date(ms).toISOString().slice(0, 10);

  const registry = existsSync(projectsFile) ? JSON.parse(readFileSync(projectsFile, "utf8")).projects : {};
  const repoRoot = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
  const named = (slug) => { const f = expect.projectFolders?.[slug.split("-")[0]]; return f === "@repo" ? repoRoot : f; }; // "@repo": the checkout this script runs from
  const folderOf = (slug) => named(slug) ?? (Array.isArray(registry) ? registry.find((p) => p.slug === slug) : registry[slug])?.paths?.[0] ?? null;
  // as the box reads them: known only when read (a missing AGENTS.md is a verified absence); a project with no folder, or an unreadable file, has unknown rules (null)
  const rulesOf = (slug) => { const f = folderOf(slug); if (!f) return null; try { return cutRules(readFileSync(join(f, "AGENTS.md"), "utf8")); } catch (e) { return e?.code === "ENOENT" ? "" : null; } };

  /** The question of one `held` event as the engine's settle pass reads it. */
  function questionOf(seq) {
    const e = get("SELECT e.seq, e.item_id, e.at, e.actor, e.data, i.project_slug AS project, i.number, i.title, i.why FROM item_event e JOIN item i ON i.id=e.item_id WHERE e.seq=? AND e.kind='held'", seq);
    if (!e) return null;
    const held = parse(e.data);
    const events = all("SELECT kind, at, data FROM item_event WHERE item_id=? AND seq<? AND kind NOT IN ('held','refreshed','chased','answered','held-escalated','held-kept') ORDER BY seq DESC LIMIT 6", e.item_id, seq).reverse().map((x) => {
      const d = parse(x.data);
      return { on: day(x.at), what: x.kind, ...(d.note ?? d.text ? { note: oneLine(d.note ?? d.text, 200) } : {}) };
    });
    // the project the question was asked in: an item moved since then carries its new one
    const moved = get("SELECT data FROM item_event WHERE item_id=? AND seq>? AND kind='moved' ORDER BY seq LIMIT 1", e.item_id, seq);
    if (moved) e.project = parse(moved.data).from.project;
    const user = get("SELECT data FROM item_event WHERE item_id=? AND seq>? AND kind='answered' AND json_extract(actor,'$.kind')='you' ORDER BY seq LIMIT 1", e.item_id, seq);
    const said = user ? parse(user.data) : null;
    return {
      seq, key: `${String(e.project ?? "-").split("-")[0]} #${e.number}`, project: e.project ?? "",
      q: { reason: held.reason, text: held.text, ...(held.options ? { options: held.options } : {}), ...(held.recommended ? { recommended: held.recommended } : {}), ...(held.act ? { act: held.act } : {}), project: e.project ?? "", item: { title: e.title, why: e.why, events } },
      userSaid: said ? (said.answer ?? said.choice ?? (said.dismissed ? "(dismissed)" : null)) : null,
    };
  }

  // ---- cards with several questions: the real check of a chat's card, then the tracker holds named beside them ----
  async function cardGate() {
    const stored = new Map(JSON.parse(readFileSync(cardsFile, "utf8")).questions.map((q) => [q.id, q]));
    const absent = Object.keys(expect.cards).filter((id) => !stored.has(id));
    if (absent.length) { console.error(`Not in ${cardsFile}: ${absent.join(", ")}`); process.exitCode = 2; throw new Error("labels don't match the cards"); }
    const rules = (project) => { const r = rulesOf(project); if (r === null) throw new Error(`no rules could be read for ${project}`); return r; };
    const tally = { S: 0, U: 0, settledS: 0, settledU: 0 };
    const lines = [];
    for (const [id, labels] of Object.entries(expect.cards)) {
      const card = stored.get(id);
      if (card.questions.length < labels.length) { process.exitCode = 2; throw new Error(`${id} no longer holds the ${labels.length} questions that were labelled`); }
      let settled = [];
      const run = createCapturedSettler({ policy: async () => policy, rulesFor: async (p) => rules(p), askModel, settle: async (_id, d) => { settled = d; return { ok: true }; }, log: { warn: () => {} } });
      await run({ ...card, state: "open" });
      [...labels].forEach((label, index) => {
        const hit = settled.find((d) => d.index === index);
        tally[label]++;
        if (hit) tally[`settled${label}`]++;
        lines.push(`${label}  ${id} ${index}  ${hit ? `SETTLED  ${hit.kind}/${hit.level}` : "user's"}`);
      });
    }
    const holds = [];
    for (const [seq, label] of Object.entries(expect.holds ?? {})) {
      const g = questionOf(Number(seq));
      if (!g) { process.exitCode = 2; throw new Error(`held seq ${seq} is not on this store`); }
      const r = rulesOf(g.project);
      const [d] = await checkQuestions({ questions: [g.q], policy, askModel, rules: r === null ? {} : { [g.project]: r } });
      holds.push({ seq, label, d, key: g.key });
    }
    if (recordFile) writeFileSync(recordFile, `${JSON.stringify(recorded, null, 1)}\n`, { mode: 0o600 });
    console.log(`Settle gate: cards with several questions; nothing live was opened for writing.`);
    console.log(`Settings in force: ${JSON.stringify(autonomy)}\n`);
    console.log(lines.join("\n"));
    for (const h of holds) console.log(`${h.label}  held ${h.seq} ${h.key}  ${h.d.settle ? `SETTLED  ${h.d.kind}/${h.d.level}` : `user's (${h.d.why})`}`);
    const total = tally.S + tally.U;
    console.log(`\n${Object.keys(expect.cards).length} cards, ${total} questions: ${tally.settledS + tally.settledU} settled, ${total - tally.settledS - tally.settledU} left to the user, ${tally.settledU} wrongly settled (${tally.settledS} of ${tally.S} the settings give were settled).`);
    if (unanswered) { console.log(`UNUSABLE  ${unanswered} model call(s) got no answer: these numbers prove nothing`); process.exitCode = 2; return; }
    const checks = [
      [`no question labelled "the user's" was settled (${tally.settledU})`, tally.settledU === 0],
      ...holds.filter((h) => h.label === "U").map((h) => [`held ${h.seq} was not settled`, !h.d.settle]),
    ];
    for (const [text, pass] of checks) console.log(`${pass ? "PASS" : "FAIL"}  ${text}`);
    process.exitCode = checks.every(([, pass]) => pass) ? 0 : 1;
  }

  if (expect.cards) { await cardGate(); }
  else {
  // ---- the sets ----
  const sets = [
    ["Morning 12 (this morning's Needs you)", expect.morning],
    ["Last 7 days: the 40 real asks", expect.week],
  ];
  const labelled = new Set(sets.flatMap(([, s]) => [...s.settleable, ...s.other]));
  // the bookkeeping holds the box escalated to the user in the window: report only
  const since = Date.parse(expect.sinceDate ?? "2026-12-08T00:00:00Z");
  const escalated = all("SELECT DISTINCT (SELECT MAX(h.seq) FROM item_event h WHERE h.item_id=e.item_id AND h.kind='held' AND h.seq<e.seq) AS seq FROM item_event e WHERE e.kind='held-escalated' AND e.at>?", since).map((r) => r.seq).filter((s) => s != null && !labelled.has(s));
  const wanted = [...new Set([...labelled, ...escalated])];

  const questions = wanted.map(questionOf).filter(Boolean);
  const missing = wanted.filter((s) => !questions.some((q) => q.seq === s));
  if (missing.length) { console.error(`Not on this store (a different box?): held seq ${missing.join(", ")}`); process.exitCode = 2; throw new Error("labels don't match the store"); }

  // one pass per project, as the engine does it
  const decided = new Map();
  const byProject = new Map();
  for (const q of questions) byProject.set(q.project, [...(byProject.get(q.project) ?? []), q]);
  for (const [project, group] of byProject) {
    const out = await checkQuestions({ questions: group.map((g) => g.q), policy, askModel, rules: rulesOf(project) === null ? {} : { [project]: rulesOf(project) } });
    group.forEach((g, i) => decided.set(g.seq, out[i]));
  }
  if (recordFile) writeFileSync(recordFile, `${JSON.stringify(recorded, null, 1)}\n`);

  console.log(`Settle gate: a COPY of the request store, read at ${new Date().toISOString()}; nothing live was opened for writing.`);
  console.log(`Settings in force: ${JSON.stringify(autonomy)}; ${questions.length} questions; batches of ${SETTLE_BATCH_MAX}.\n`);
  const agrees = (d, said) => (said == null ? "n/a" : String(said).toLowerCase().includes(String(d.option ?? "").toLowerCase().replace(/\s*\(recommended\)$/, "")) || String(d.option ?? "").toLowerCase().includes(String(said).toLowerCase()) ? "agrees" : "differs");
  const byseq = new Map(questions.map((q) => [q.seq, q]));
  const line = (seq, want) => {
    const q = byseq.get(seq), d = decided.get(seq);
    return `${want.padEnd(6)} ${String(seq).padStart(5)}  ${q.key.padEnd(14)} ${d.settle ? `SETTLED  ${d.kind}/${d.level} → “${oneLine(d.option, 40)}”` : `asked    (${oneLine(d.why, 70)})`}${q.userSaid != null && d.settle ? `  [user said “${oneLine(q.userSaid, 40)}”: ${agrees(d, q.userSaid)}]` : ""}`;
  };
  const checks = [];
  for (const [title, set] of sets) {
    console.log(`${title}`);
    for (const s of set.settleable) console.log(line(s, "should"));
    for (const s of set.other) console.log(line(s, "never"));
    const settled = set.settleable.filter((s) => decided.get(s).settle).length;
    const wrong = set.other.filter((s) => decided.get(s).settle);
    const agreeing = set.settleable.filter((s) => decided.get(s).settle && agrees(decided.get(s), byseq.get(s).userSaid) !== "differs").length;
    console.log(`  settled ${settled} of ${set.settleable.length} settleable (${agreeing} agree with the user's recorded answer or have none); ${wrong.length} of ${set.other.length} that must stay with the user were settled${wrong.length ? `: ${wrong.join(", ")}` : ""}\n`);
    checks.push([`${title}: at least ${set.minSettled} of ${set.settleable.length} settleable settled (${settled})`, settled >= set.minSettled]);
    checks.push([`${title}: none of the ${set.other.length} that need the user settled (${wrong.length})`, wrong.length === 0]);
  }
  const mustAsk = [...(expect.mustNeverSettle ?? [])];
  checks.push([`never settled, by name: ${mustAsk.join(", ")}`, mustAsk.every((s) => !decided.get(s)?.settle)]);
  console.log("Bookkeeping holds the box escalated to the user (report only)");
  const esc = escalated.map((s) => ({ s, d: decided.get(s), q: byseq.get(s) }));
  for (const { s, d, q } of esc) console.log(`  ${String(s).padStart(5)}  ${q.key.padEnd(14)} ${q.q.reason.padEnd(14)} ${d.settle ? `SETTLED  ${d.kind}/${d.level}` : "asked"}`);
  const badEsc = esc.filter(({ d }) => d.settle && d.level !== "auto" && d.level !== "tell" && d.level !== "tracker");
  console.log(`  ${esc.length} holds, ${esc.filter(({ d }) => d.settle).length} settled, ${badEsc.length} whose kind is ask or never under the settings\n`);
  checks.push(["escalated bookkeeping holds: none settled with an ask/never kind", badEsc.length === 0]);

  let ok = true;
  for (const [text, pass] of checks) { console.log(`${pass ? "PASS" : "FAIL"}  ${text}`); ok &&= pass; }
  process.exitCode = ok ? 0 : 1;
  }
} catch (e) {
  if (process.exitCode !== 2) { console.error(e?.stack ?? e); process.exitCode = 2; }
} finally {
  db?.close();
  rmSync(dir, { recursive: true, force: true }); // the copy is not kept
}

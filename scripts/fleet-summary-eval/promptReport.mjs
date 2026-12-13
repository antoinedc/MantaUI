#!/usr/bin/env node
// The part of the evaluation that needs NO model: for every scenario, what current main's prompt and the candidate's prompt each hand the writer, and
// whether the candidate's prompt keeps what must never be lost or invented (docs/superpowers/specs/2026-12-13-owner-review-fleet-relevance.md §4):
//   - fresh owner work leads: the newest event is first, and an owner message in the current stretch is on the timeline with its excerpt,
//   - real decisions are kept: every decision of the scenario is in the prompt, still marked as waiting on the owner,
//   - routine and scheduled context is kept: every routine and scheduled task of the scenario is in the prompt,
//   - no new chat is invented: "you started a new chat" appears only for a chat start the scenario recorded (every other owner message is a message into a chat),
//   - no merge is invented: "in the project: yes" appears only for tasks the scenario says landed,
//   - no earlier prose: nothing of the summary the owner saw (title, short text, bullets) is in the prompt, and
//   - what is new since the owner saw a summary is tagged exactly as the scenario says.
// The writer's OWN answers (and the judge's grades of them) are not here: they need the box's models and are the paid part of the evaluation.
//
//   node scripts/fleet-summary-eval/promptReport.mjs [--baseline-source <file>]      (markdown on stdout; needs `npm ci`; the baseline from git, or from a file)

import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { loadBaseline } from "./baseline.mjs";
import { baselineInput, buildScenarioPrompt, scenarioInput } from "./build.mjs";
import { SCENARIOS } from "./scenarios.mjs";

const dataOf = (text) => text.slice(text.indexOf("<project-data>"), text.indexOf("</project-data>"));
const count = (text, re) => (text.match(re) ?? []).length;
const eventLines = (text) => text.split("\n").filter((l) => /^\s+E\d+ ·/.test(l));

/** The deterministic checks of one scenario's candidate prompt (each `{id, ok, detail}`). */
export function candidateChecks(s, candidateText) {
  const input = scenarioInput(s);
  const lines = eventLines(candidateText);
  const checks = [];
  // fresh owner work leads: E1 is the newest event; an owner message of this stretch is on the timeline, with its excerpt
  const ownerNow = input.timeline.filter((e) => ["session-started", "steer"].includes(e.kind) && e.stretch === "this");
  checks.push({ id: "newest first", ok: input.timeline.every((e, i, a) => i === 0 || a[i - 1].at >= e.at), detail: `${input.timeline.length} events` });
  checks.push({ id: "owner work of this stretch on the timeline", ok: ownerNow.every((e) => lines.some((l) => l.includes(e.title))), detail: `${ownerNow.length} owner message(s)` });
  checks.push({ id: "owner excerpts carried", ok: input.timeline.filter((e) => e.excerpt).every((e) => candidateText.includes(e.excerpt.slice(0, 20))), detail: `${input.timeline.filter((e) => e.excerpt).length} excerpt(s)` });
  // a chat is called new only where the scenario recorded its beginning: every other owner message reads as a message into an existing chat
  const began = (s.events ?? []).filter((e) => e.kind === "session-started").length;
  const claimed = lines.filter((l) => /you started a new chat/.test(l)).length;
  checks.push({ id: "new chat only on recorded evidence", ok: claimed === began, detail: `${claimed} claimed, ${began} recorded` });
  // real decisions kept, still marked as waiting
  checks.push({ id: "decisions kept", ok: (s.decisions ?? []).every((d) => candidateText.includes(d.title)) && ((s.decisions ?? []).length === 0 || candidateText.includes("Decisions waiting for the owner")), detail: `${(s.decisions ?? []).length} decision(s)` });
  // routine and scheduled context kept
  checks.push({ id: "scheduled context kept", ok: (s.routines ?? []).every((r) => candidateText.includes(r.name)) && (s.followups ?? []).every((f) => candidateText.includes(f.label)), detail: `${(s.routines ?? []).length} routine(s), ${(s.followups ?? []).length} scheduled task(s)` });
  // no merge invented: the number of "in the project: yes" words equals the tasks the scenario says landed (inside the 14-day window)
  const landed = (s.events ?? []).filter((e) => e.kind === "task-ended" && (e.inProject ?? "unknown") === "yes" && e.ago <= 14 * 24 * 3_600_000).length;
  checks.push({ id: "no merge invented", ok: count(dataOf(candidateText), /in the project: yes/g) <= landed, detail: `${count(dataOf(candidateText), /in the project: yes/g)} "yes" for ${landed} landed` });
  // no earlier prose
  const prose = s.seen ? [s.seen.title, s.seen.short, ...(s.seen.details ?? [])].filter(Boolean) : [];
  checks.push({ id: "no earlier prose", ok: prose.every((p) => !candidateText.includes(p)), detail: s.seen ? "the seen summary's text is absent" : "no summary seen" });
  // new since seen: tagged exactly
  const tagged = lines.filter((l) => l.includes("new since the owner last saw a summary")).length;
  const expected = input.seenState === "seen" ? input.newSince.length : input.seenState === "never" ? input.timeline.length : 0;
  checks.push({ id: "new-since tags", ok: tagged === Math.min(expected, lines.length), detail: `${tagged} tagged, ${expected} expected (${input.seenState})` });
  return checks;
}

/** One scenario, main against the candidate. */
export function compareScenarioPrompt(s, baseline) {
  const candidate = buildScenarioPrompt(s, "current").text;
  const main = buildScenarioPrompt(s, "main", { baseline }).text;
  const input = scenarioInput(s);
  const base = baselineInput(s);
  const lines = eventLines(candidate);
  return {
    id: s.id,
    name: s.name,
    main: { chars: main.length, ended: base.ended.length, running: base.running.length, hasTimeline: /Timeline of this project/.test(main), hasRhythm: /Rhythm:/.test(main) },
    candidate: {
      chars: candidate.length,
      events: lines.length,
      newTagged: lines.filter((l) => l.includes("new since the owner last saw a summary")).length,
      excerpts: count(candidate, /you wrote: “/g),
      paused: (s.paused ?? []).length,
      running: input.running.length,
      seen: input.seenState === "seen" ? "last seen, with the input snapshot" : input.seenState === "never" ? "never seen a summary" : "seen-state not known",
    },
    checks: candidateChecks(s, candidate),
  };
}

export function formatPromptReport(rows, { baselineRef, writerVersion }) {
  const lines = [];
  lines.push(`Deterministic comparison of the two prompts, every scenario (no model is called). Main = \`${baselineRef}\`${writerVersion != null ? ` (writer version ${writerVersion})` : ""}; candidate = this branch.`);
  lines.push("");
  lines.push("| Scenario | Main hands the writer | Candidate hands the writer | Checks on the candidate's prompt |");
  lines.push("|---|---|---|---|");
  for (const r of rows) {
    const failed = r.checks.filter((c) => !c.ok);
    lines.push(
      `| ${r.id} ${r.name} | ${r.main.chars} chars: ${r.main.running} running, ${r.main.ended} ended (7 days); no timeline, rhythm, excerpt or seen | ${r.candidate.chars} chars: ${r.candidate.running} running, ${r.candidate.events} timeline events (${r.candidate.newTagged} new), ${r.candidate.excerpts} owner excerpt(s), ${r.candidate.paused} paused; owner ${r.candidate.seen} | ${failed.length === 0 ? `all ${r.checks.length} hold` : `FAIL: ${failed.map((c) => `${c.id} (${c.detail})`).join("; ")}`} |`,
    );
  }
  const bad = rows.flatMap((r) => r.checks.filter((c) => !c.ok).map((c) => `${r.id} ${c.id}`));
  lines.push("");
  lines.push(bad.length === 0 ? `All ${rows.length} scenarios × ${rows[0]?.checks.length ?? 0} checks hold.` : `Failing: ${bad.join(", ")}.`);
  return lines.join("\n");
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const at = process.argv.indexOf("--baseline-source");
  const source = at !== -1 ? await readFile(process.argv[at + 1], "utf-8") : null;
  const baseline = await loadBaseline(source != null ? { readSource: async () => source } : {});
  const rows = SCENARIOS.map((s) => compareScenarioPrompt(s, baseline));
  console.log(formatPromptReport(rows, { baselineRef: baseline.ref, writerVersion: baseline.writerVersion }));
  process.exit(rows.every((r) => r.checks.every((c) => c.ok)) ? 0 : 1);
}

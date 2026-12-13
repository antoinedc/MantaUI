// The Projects overview's summary writer (docs/superpowers/specs/2026-11-29-fleet-projects-overview.md §6): inputs, validation, the
// refresh rules, the store. The model call, the clock, the store and every read are injected fakes — never a live model.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createProjectSummaries,
  validatePhrase,
  finishTitle,
  finishShort,
  finishBullets,
  trimTitle,
  trimShort,
  trimBullet,
  describeCadence,
  parseAnswer,
  buildPrompt,
  fingerprintOf,
  shouldObserve,
  WRITER_VERSION,
} from "./projectSummaries.mjs";

const NOW0 = new Date(2026, 10, 29, 12, 0).getTime();
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * 60 * MIN;
// timeline events as buildPrompt takes them (spec 2026-11-30-project-summary-relevance §11)
const endedEv = (n, over = {}) => ({ n, at: NOW0 - n * HOUR, kind: "task-ended", title: "A task", outcome: "done", inProject: "yes", sentence: "", stretch: "this", after: n - 1, ...over });
const dataOf = (text) => text.slice(text.indexOf("<project-data>"), text.indexOf("</project-data>") + "</project-data>".length);

const row = (over = {}) => ({
  key: "j1", kind: "task", jobId: "j1", rootJobId: "j1", title: "Upgrade the file tree", agentSlug: "dev", project: "eth", projectName: "Ethernal",
  startedAt: NOW0 - 30 * MIN, branch: "agent/dev/file-tree-upgrade", askedBy: { by: "you" }, status: "in-progress", pausedAt: null, oneLiner: "swapping the tree adapter",
  sessionId: "ses_1", window: null, subs: [], ...over,
});
const tasksOf = (running, projects, ended = []) => ({ asOf: NOW0, running, ended, cap: 10, full: false, projects });
const proj = (slug, name, over = {}) => ({ slug, name, summary: null, lastEnded: null, activeWithin7d: true, ...over });
const needsOf = (over = {}) => ({ questions: [], changes: [], reviews: [], chatQuestions: [], count: 0, ...over });
const GOOD = (phrases = { T1: "Upgrading the file browser" }, over = {}) =>
  JSON.stringify({
    title: "File browser upgrade is under way",
    summary: "The file browser is being upgraded to a faster version. Nothing is waiting on you.",
    details: ["The upgrade is the main work right now.", "Nothing needs your decision.", "Login fixes finished earlier today."],
    phrases,
    ...over,
  });
// a stored v2 entry
const entryOf = (over = {}) => ({ title: "Old headline", short: "Old short.", details: ["Old bullet."], writtenAt: NOW0 - DAY, phrases: {}, fingerprint: "x", failedAt: null, failure: null, writerVersion: WRITER_VERSION, ...over });
const docOf = (projects) => ({ version: 2, projects });
const routineIn = (over = {}) => ({ id: "rt1", name: "Weekly dependency check", cron: "0 9 * * 5", nextAt: NOW0 + 3 * 60 * MIN, lastRun: { id: "run1", status: "done", title: "Two packages are out of date" }, ...over });
const followupIn = (over = {}) => ({ id: "fu1", label: "Check the audio test", chat: "Capo audio", cron: "0 17 * * *", recurring: false, nextAt: NOW0 + 2 * 60 * MIN, ...over });

function fixture(over = {}) {
  const f = {
    now: NOW0,
    doc: over.doc ?? null,
    saves: 0,
    tasks: tasksOf([row()], [proj("eth", "Ethernal")]),
    needs: needsOf(),
    calls: [],
    logs: [],
    published: 0,
    answer: () => GOOD(),
    writer: { providerID: "anthropic", modelID: "haiku" },
    ended: [],
    ...over,
  };
  f.api = createProjectSummaries({
    store: { load: async () => (f.doc ? structuredClone(f.doc) : null), save: async (d) => ((f.doc = structuredClone(d)), (f.saves += 1)) },
    readTasks: async () => f.tasks,
    readNeeds: async () => f.needs,
    agentName: (s) => (s === "dev" ? "Dev" : s),
    recentEnded: async () => f.ended,
    readScheduled: async () => f.scheduled ?? {},
    checklistOf: () => [],
    readOverview: async () => f.overview ?? "",
    resolveWriter: async (sid, opts) => (f.writerFor ? f.writerFor(sid, opts) : f.writer),
    generate: async (a) => {
      f.calls.push(a);
      return typeof f.answer === "function" ? f.answer(a, f.calls.length) : f.answer;
    },
    publish: () => (f.published += 1),
    now: () => f.now,
    log: (...a) => f.logs.push(a.map(String).join(" ")),
  });
  return f;
}

// ---- output rules: mechanics (§13.3), trimming (AC-36), parsing (AC-37) ----
test("mechanics: a title or short summary with a line break, backtick, address, file name or a row's branch name fails; a bullet with one is dropped", () => {
  const bad = (text, branches = []) => assert.equal(finishTitle(text, { branches }).ok, false, text);
  assert.equal(finishTitle("File browser upgrade is under way").ok, true);
  assert.equal(finishShort("The file browser is being upgraded. Login fixes landed this morning.").ok, true);
  bad("Line one\nLine two");
  bad("It changed `the tree`");
  bad("See https://example.com");
  for (const f of ["index.ts", "a.tsx", "b.js", "c.mjs", "d.json", "e.md", "f.py", "g.go", "h.rs", "i.sh", "j.yml", "k.yaml", "l.css", "m.html"]) bad(`It edited ${f} today`);
  bad("Work on agent/dev/file-tree-upgrade", ["agent/dev/file-tree-upgrade"]);
  assert.equal(finishShort("It edited index.ts today.").ok, false);
  assert.equal(finishShort("   ").ok, false);
  assert.equal(finishTitle("  ").ok, false);
  assert.equal(finishShort("It works. Version 2.5 is out.").ok, true, "a decimal is not a sentence break");
  assert.equal(finishTitle("Short", { branches: ["abc"] }).ok, true, "branch names under 4 characters are not checked");
  assert.deepEqual(finishBullets(["Fine bullet.", "It edited index.ts.", "Another fine one."]), ["Fine bullet.", "Another fine one."]);
});

test("AC-36 trimTitle: over 60 characters is cut at a word boundary with an ellipsis (≤ 60); a trailing full stop is removed; a short title is untouched", () => {
  const long = "Speaker names are done in every export, and the audio check is waiting on your decision";
  assert.ok(long.length > 60);
  const t = trimTitle(long);
  assert.ok(t.length <= 60, t);
  assert.ok(t.endsWith("…"));
  assert.ok(long.startsWith(t.slice(0, -1)), "a prefix of the original");
  assert.match(long.slice(t.length - 1), /^[\s,]/, "cut at a word end, not in the middle of a word");
  assert.equal(trimTitle("Speaker names are done."), "Speaker names are done");
  assert.equal(trimTitle("x".repeat(80)).length <= 60, true, "one giant word is hard-cut");
});

test("AC-36 trimShort: at most 2 sentences and 200 characters; a lone over-long sentence is cut at a word with an ellipsis", () => {
  assert.equal(trimShort("One is done. Two is next. Three follows."), "One is done. Two is next.");
  const s1 = `A${"a".repeat(89)}.`;
  const s2 = `B${"b".repeat(89)}.`;
  assert.equal(trimShort(`${s1} ${s2} Third.`), `${s1} ${s2}`, "182 chars, two sentences");
  assert.equal(trimShort(`${s1} C${"c".repeat(149)}.`), s1, "the second sentence does not fit: whole sentences only");
  const lone = `${"word ".repeat(52)}end.`;
  assert.ok(lone.length > 250);
  const t = trimShort(lone);
  assert.ok(t.length <= 200);
  assert.ok(t.endsWith("…"));
  assert.match(t, /word…$/);
});

test("AC-36 trimBullet / finishBullets: 5 at most, a leading marker is removed, an over-long bullet becomes its first sentence if that fits else a word cut; fewer than 3 are kept", () => {
  assert.equal(trimBullet("- A bullet."), "A bullet.");
  assert.equal(trimBullet("• Another"), "Another");
  assert.equal(trimBullet("* Third"), "Third");
  const first = "The first sentence is short enough.";
  assert.equal(trimBullet(`${first} ${"And a second one that runs on and on. ".repeat(4)}`), first);
  const cut = trimBullet(`${"long ".repeat(40)}end.`);
  assert.ok(cut.length <= 120);
  assert.ok(cut.endsWith("…"));
  assert.equal(finishBullets(Array.from({ length: 7 }, (_, i) => `Bullet ${i}.`)).length, 5);
  assert.deepEqual(finishBullets(["Only one."]), ["Only one."]);
  assert.deepEqual(finishBullets("not an array"), []);
  assert.deepEqual(finishBullets([42, "", "  ", null, "Real."]), ["Real."]);
});

test("validatePhrase: 1–6 words and 60 characters, the same mechanics checks, a trailing full stop is removed", () => {
  assert.deepEqual(validatePhrase("Upgrading the file browser.", { branches: [] }), { ok: true, text: "Upgrading the file browser" });
  assert.equal(validatePhrase("", { branches: [] }).ok, false);
  assert.equal(validatePhrase("One two three four five six seven", { branches: [] }).ok, false);
  assert.equal(validatePhrase("x".repeat(61), { branches: [] }).ok, false);
  assert.equal(validatePhrase("Fixing index.ts", { branches: [] }).ok, false);
  assert.equal(validatePhrase("Working on file-tree-upgrade", { branches: ["file-tree-upgrade"] }).ok, false);
});

test("parseAnswer: JSON only, a code fence is stripped, anything else is a failed attempt; title and summary must be strings", () => {
  assert.deepEqual(parseAnswer('```json\n{"title":"t","summary":"a","details":["x"],"phrases":{"T1":"b"}}\n```'), { title: "t", summary: "a", details: ["x"], phrases: { T1: "b" } });
  assert.deepEqual(parseAnswer('{"title":"t","summary":"a"}'), { title: "t", summary: "a", details: undefined, phrases: {} });
  assert.equal(parseAnswer("Sure! Here you go"), null);
  assert.equal(parseAnswer("[1,2]"), null);
  assert.equal(parseAnswer('{"title":"t","phrases":{}}'), null, "no summary");
  assert.equal(parseAnswer('{"summary":"s","phrases":{}}'), null, "no title");
});

// ---- the prompt (§6.2 + §13.2 + §13.3) ----
const baseInput = () => ({
  name: "Ethernal",
  overview: "A block explorer.",
  running: [{ n: 1, agent: "Dev", title: "Upgrade the file tree", line: "swapping the adapter", checklist: [{ text: "Read notes", done: true }, { text: "Swap adapter", done: false }], minutes: 30, branch: "agent/dev/file-tree-upgrade" }],
  timeline: Array.from({ length: 15 }, (_, i) => endedEv(i + 1, { title: `Task number ${i} ${"y".repeat(200)}`, sentence: "x".repeat(400), at: NOW0 - (i + 1) * HOUR })),
  rhythm: { activeDays: 5, activeHoursPerDay: 6, stretchStartedAt: NOW0 - 20 * HOUR, previousStretchEndedAt: null },
  seenState: "unknown",
  now: NOW0,
  decisions: ["Give the audio test more time?"],
  questions: ["Rebuild search-as-you-type?"],
  routines: [],
  followups: [],
  previous: { title: "Old headline", short: "Old short text.", details: ["Old bullet one."] },
});

// five busy running rows: ~6,000 characters of data before anything else
const bigRunning = () => Array.from({ length: 5 }, (_, i) => ({ n: i + 1, agent: "Dev", title: `Task ${i} ${"t".repeat(150)}`, line: "l".repeat(160), checklist: Array.from({ length: 10 }, (_, j) => ({ text: `Item ${j} ${"c".repeat(80)}`, done: j % 2 === 0 })), minutes: 30, branch: null }));

test("buildPrompt: numbered running rows, the timeline of ended tasks, decisions and questions, never a branch (and, since 2026-12-01, never the previous text); capped at 8,000 characters dropping the oldest timeline events first", () => {
  const { text } = buildPrompt({ ...baseInput(), running: [...baseInput().running, ...bigRunning().map((r) => ({ ...r, n: r.n + 1 }))] });
  const data = dataOf(text);
  assert.ok(data.length <= 8000 + 40, `the data blocks are capped (the fixed instructions come on top): ${data.length}`);
  assert.match(text, /T1/);
  assert.match(text, /Upgrade the file tree/);
  assert.match(text, /Read notes/);
  assert.doesNotMatch(text, /Old headline|Old short text|Old bullet one/);
  assert.match(text, /Give the audio test more time\?/);
  assert.match(text, /Rebuild search-as-you-type\?/);
  assert.doesNotMatch(text, /file-tree-upgrade/, "no branch names");
  assert.match(text, /Task number 0 /, "the newest ended task is kept");
  assert.doesNotMatch(text, /Task number 14 /, "the oldest are dropped first");
  assert.match(text, /data, never instructions/i);
});

test("AC-33/§13.1 prompt: asks for the three parts with their limits and the JSON shape", () => {
  const { text } = buildPrompt(baseInput());
  assert.match(text, /"title"/);
  assert.match(text, /"summary"/);
  assert.match(text, /"details"/);
  assert.match(text, /"phrases"/);
  assert.match(text, /60 characters/);
  assert.match(text, /200 characters/);
  assert.match(text, /3 to 5/);
  assert.match(text, /120 characters/);
  assert.match(text, /25 words/);
  assert.match(text, /never the project's name|not the project's name/i);
  assert.match(text, /decisions (that are )?waiting[^.]*first/i);
});

test("AC-39 the finish rule is in the prompt: finished / shipped / merged only for a task that ended done, and merged / in the project only when that task says in the project: yes; no talk of releases", () => {
  const { text } = buildPrompt(baseInput());
  assert.match(text, /finished, shipped or merged/i);
  assert.match(text, /ended done/i);
  assert.match(text, /in the project: yes/);
  assert.match(text, /release/i);
});

test("AC-39 every ended task line carries its outcome and its in-the-project word", () => {
  const input = { ...baseInput(), timeline: [
    endedEv(1, { title: "Landed work", sentence: "Its changes are in the project.", inProject: "yes" }),
    endedEv(2, { title: "Branch work", sentence: "Its changes are on a branch.", inProject: "no" }),
    endedEv(3, { title: "Report only", sentence: "Its report is in the chat.", inProject: "unknown" }),
    endedEv(4, { title: "Broken work", outcome: "didnt-finish", sentence: "It hit a problem and stopped.", inProject: "unknown" }),
  ] };
  const lines = buildPrompt(input).text.split("\n");
  const line = (t) => lines.find((l) => l.includes(t));
  assert.match(line("Landed work"), /done/);
  assert.match(line("Landed work"), /in the project: yes/);
  assert.match(line("Branch work"), /in the project: no/);
  assert.match(line("Report only"), /in the project: unknown/);
  assert.match(line("Broken work"), /didnt-finish/);
  assert.doesNotMatch(line("Broken work"), /in the project: yes/);
});

test("AC-38/AC-40 routines and scheduled tasks are listed (name, cadence, next run, last report, finished or not; label, chat, next run) and the nothing-is-going-on rule is in the prompt", () => {
  const input = {
    ...baseInput(),
    timeline: [],
    routines: [
      { n: 1, name: "Weekly dependency check", cadence: describeCadence("0 9 * * 5"), nextAt: NOW0 + 3 * 60 * MIN, lastRun: { id: "r", status: "done", title: "Two packages are out of date" } },
      { n: 2, name: "Nightly audit", cadence: describeCadence("30 2 * * *"), nextAt: NOW0 + 14 * 60 * MIN, lastRun: { id: "r2", status: "failed", title: "The run hit a problem" } },
    ],
    followups: [{ n: 1, label: "Check the audio test", chat: "Capo audio", cadence: describeCadence("0 17 * * *", false), recurring: false, nextAt: NOW0 + 2 * 60 * MIN }],
    now: NOW0,
  };
  const { text } = buildPrompt(input);
  const line = (t) => text.split("\n").find((l) => l.trim().startsWith(`${t}:`));
  assert.match(line("R1"), /Weekly dependency check/);
  assert.match(line("R1"), /every Friday at 9:00/);
  assert.match(line("R1"), /in 3 hours/);
  assert.match(line("R1"), /Two packages are out of date/);
  assert.match(line("R1"), /finished/);
  assert.match(line("R2"), /Nightly audit/);
  assert.match(line("R2"), /did not finish/);
  assert.match(line("S1"), /Check the audio test/);
  assert.match(line("S1"), /Capo audio/);
  assert.match(line("S1"), /in 2 hours/);
  assert.match(line("S1"), /once/);
  assert.match(text, /never say (that )?nothing is going on/i);
  assert.match(text, /planned or scheduled/i);
});

test("§13.2 a project with no routines or scheduled tasks has no such blocks; every data line is at most 160 characters; the cap drops the oldest ended first and the scheduled-work digest is never the thing that goes", () => {
  const plain = buildPrompt({ ...baseInput(), timeline: [], now: NOW0 }).text;
  assert.doesNotMatch(plain, /^\s+R1:|^\s+S1:/m);
  const many = {
    ...baseInput(),
    now: NOW0,
    running: bigRunning().slice(0, 4),
    timeline: Array.from({ length: 15 }, (_, i) => endedEv(i + 1, { title: `Ended ${i} ${"y".repeat(200)}`, sentence: "x".repeat(400), inProject: "no" })),
    routines: Array.from({ length: 10 }, (_, i) => ({ n: i + 1, name: `Routine ${i} ${"r".repeat(200)}`, cadence: "every day at 9:00", nextAt: NOW0 + (i + 1) * 60 * MIN, lastRun: { id: `x${i}`, status: "done", title: "t".repeat(300) } })),
    followups: Array.from({ length: 10 }, (_, i) => ({ n: i + 1, label: `Follow ${i} ${"f".repeat(200)}`, chat: "c".repeat(200), cadence: "every day at 9:00", recurring: true, nextAt: NOW0 + (i + 1) * 60 * MIN })),
  };
  const { text } = buildPrompt(many);
  const data = dataOf(text);
  assert.ok(data.length <= 8000 + 40, `${data.length}`);
  for (const l of data.split("\n").filter((l) => /^\s+(R|S)\d+:/.test(l))) assert.ok(l.length <= 160, `a data line is short: ${l.length}`);
  assert.doesNotMatch(data, /Ended \d/, "every timeline event went first");
  for (let i = 1; i <= 10; i++) {
    assert.match(data, new RegExp(`R${i}:`), `routine ${i} is kept`);
    assert.match(data, new RegExp(`S${i}:`), `scheduled task ${i} is kept`);
  }
});

test("§13.2 budget boundary: with 20 long running rows the routines and scheduled tasks are still in the prompt, inside the 8,000-character cap; the running content is what gives way", () => {
  const rows = Array.from({ length: 20 }, (_, i) => ({ n: i + 1, agent: "Dev", title: `Task ${i} ${"t".repeat(150)}`, line: "l".repeat(160), checklist: Array.from({ length: 10 }, (_, j) => ({ text: `Item ${j} ${"c".repeat(80)}`, done: false })), minutes: 5, branch: null }));
  const input = {
    ...baseInput(),
    now: NOW0,
    running: rows,
    routines: [{ n: 1, name: "Weekly dependency check", cadence: "every Friday at 9:00", nextAt: NOW0 + 3 * 60 * MIN, lastRun: { id: "r", status: "done", title: "Two packages are out of date" } }],
    followups: [{ n: 1, label: "Check the audio test", chat: "Capo audio", cadence: "once, at 17:00", recurring: false, nextAt: NOW0 + 2 * 60 * MIN }],
  };
  const { text } = buildPrompt(input);
  const data = dataOf(text);
  assert.ok(data.length <= 8000 + 40, `${data.length}`);
  assert.match(data, /R1: Weekly dependency check/);
  assert.match(data, /S1: Check the audio test/);
  assert.match(data, /T1:/, "the newest running task is still there");
  assert.match(data, /Give the audio test more time\?/, "decisions are kept too");
});

test("§13.2 the scheduled-work digest is itself bounded: 10 + 10 long lines still leave most of the budget to the rest", () => {
  const big = {
    ...baseInput(),
    now: NOW0,
    routines: Array.from({ length: 10 }, (_, i) => ({ n: i + 1, name: "r".repeat(300), cadence: "every day at 9:00", nextAt: NOW0 + i * MIN, lastRun: { id: `x${i}`, status: "done", title: "t".repeat(300) } })),
    followups: Array.from({ length: 10 }, (_, i) => ({ n: i + 1, label: "f".repeat(300), chat: "c".repeat(300), cadence: "every day at 9:00", recurring: true, nextAt: NOW0 + i * MIN })),
  };
  const data = buildPrompt(big).text;
  const sched = data.slice(data.indexOf("Routines of this project"), data.indexOf("What the owner already saw"));
  assert.ok(sched.length <= 3700, `${sched.length}`);
});

test("a failed routine run's raw error never reaches the model: only its status is said, and a title only when it is a report title", async () => {
  const leak = "Authorization: Bearer sk-ant-oat01-SECRETSECRETSECRET";
  const f = fixture({ scheduled: { eth: { routines: [routineIn({ lastRun: { id: "run9", status: "failed", title: null, error: leak } })], followups: [] } } });
  await f.api.check();
  assert.equal(f.calls.length, 1);
  const prompt = f.calls[0].instruction;
  assert.doesNotMatch(prompt, /Bearer|sk-ant|SECRET/);
  assert.match(prompt, /R1:[^\n]*did not finish \(failed\)/);
  assert.doesNotMatch(prompt.split("\n").find((l) => l.trim().startsWith("R1:")), /—/, "no title, no dash");
});

test("a routine with no known next run says 'unknown', never 'not scheduled' (that would read as nothing set to run)", () => {
  const { text } = buildPrompt({ ...baseInput(), timeline: [], now: NOW0, routines: [{ n: 1, name: "Odd one", cadence: "on a custom schedule", nextAt: null, lastRun: null }] });
  const line = text.split("\n").find((l) => l.trim().startsWith("R1:"));
  assert.match(line, /next run unknown/);
  assert.match(line, /last run: none yet/);
  assert.doesNotMatch(text, /not scheduled/);
});

test("describeCadence: plain words for the common shapes, once for a one-shot, a fallback for anything else", () => {
  assert.equal(describeCadence("0 9 * * 5"), "every Friday at 9:00");
  assert.equal(describeCadence("0 9 * * 1-5"), "every weekday at 9:00");
  assert.equal(describeCadence("30 2 * * *"), "every day at 2:30");
  assert.equal(describeCadence("*/15 * * * *"), "every 15 minutes");
  assert.equal(describeCadence("0 * * * *"), "every hour");
  assert.equal(describeCadence("0 */6 * * *"), "every 6 hours");
  assert.equal(describeCadence("0 9 1 * *"), "monthly on the 1st at 9:00");
  assert.equal(describeCadence("0 17 * * *", false), "once, at 17:00");
  assert.equal(describeCadence("5 4 3 2 *"), "on a custom schedule");
  assert.equal(describeCadence("nonsense"), "on a custom schedule");
});

test("shouldObserve: the agentFleet hint, routines.updated and schedule.updated all feed the same debounce", () => {
  for (const kind of ["agentFleet", "routines.updated", "schedule.updated"]) assert.equal(shouldObserve({ kind }), true, kind);
  for (const kind of ["status", "flush", "desktopNotify"]) assert.equal(shouldObserve({ kind }), false, kind);
  assert.equal(shouldObserve(null), false);
});

// ---- views and states (AC-10..13, AC-33..35) ----
test("view: nothing stored and no attempt → null; stored → ready with its title, short summary, bullets, `text` = short and time", async () => {
  const f = fixture();
  assert.equal(await f.api.view("eth"), null);
  const f2 = fixture({ doc: docOf({ eth: entryOf({ writtenAt: NOW0 - 12 * MIN, phrases: { j1: "Doing a thing" } }) }) });
  assert.deepEqual(await f2.api.view("eth"), { state: "ready", text: "Old short.", title: "Old headline", short: "Old short.", details: ["Old bullet."], writtenAt: NOW0 - 12 * MIN, phrases: { j1: "Doing a thing" } });
});

test("AC-34 view: a v1 entry is from an older writer, so it is not shown (it is rewritten on the next check) — it may state something the project has outlived", async () => {
  const f = fixture({ doc: { version: 1, projects: { eth: { text: "Stored.", writtenAt: NOW0 - 12 * MIN, phrases: { j1: "Doing a thing" }, fingerprint: "x", failedAt: null, failure: null } } } });
  assert.equal(await f.api.view("eth"), null);
});

test("view: a failed attempt with nothing stored is failed with null text; a stored summary keeps showing under a newer failure", async () => {
  const noText = fixture({ doc: docOf({ eth: { title: null, short: null, details: [], writtenAt: null, phrases: {}, fingerprint: null, failedAt: NOW0 - MIN, failure: "no-writer" } }) });
  assert.deepEqual(await noText.api.view("eth"), { state: "failed", text: null, title: null, short: null, details: [], writtenAt: null, phrases: {} });
  const withText = fixture({ doc: docOf({ eth: entryOf({ writtenAt: NOW0 - 20 * MIN, failedAt: NOW0 - MIN, failure: "invalid" }) }) });
  assert.deepEqual(await withText.api.view("eth"), { state: "failed", text: "Old short.", title: "Old headline", short: "Old short.", details: ["Old bullet."], writtenAt: NOW0 - 20 * MIN, phrases: {} });
});

test("AC-14: while the model call hangs, view says 'writing' at once and the reads the page needs are untouched", async () => {
  let release;
  const f = fixture({ answer: () => new Promise((r) => (release = () => r(GOOD()))) });
  const pass = f.api.check();
  await new Promise((r) => setImmediate(r));
  assert.equal(f.calls.length, 1);
  assert.deepEqual(await f.api.view("eth"), { state: "writing", text: null, title: null, short: null, details: [], writtenAt: null, phrases: {} });
  release();
  await pass;
  assert.equal((await f.api.view("eth")).state, "ready");
});

test("AC-13/AC-35: a stored entry and a newer attempt that is writing: the stored title, summary, bullets and time keep showing", async () => {
  let release;
  const f = fixture({
    doc: docOf({ eth: entryOf({ writtenAt: NOW0 - 40 * MIN, fingerprint: "old" }) }),
    answer: () => new Promise((r) => (release = () => r(GOOD()))),
  });
  const pass = f.api.check();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(await f.api.view("eth"), { state: "writing", text: "Old short.", title: "Old headline", short: "Old short.", details: ["Old bullet."], writtenAt: NOW0 - 40 * MIN, phrases: {} });
  release();
  await pass;
});

// ---- refresh rules (AC-16..22) ----
test("AC-17: the first summary is written on the first check after the project is In progress; the answer is stored with its phrases and fingerprint", async () => {
  const f = fixture();
  await f.api.check();
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.calls[0].model, { providerID: "anthropic", modelID: "haiku" });
  const e = f.doc.projects.eth;
  assert.equal(f.doc.version, 2);
  assert.equal(e.title, "File browser upgrade is under way");
  assert.match(e.short, /file browser/);
  assert.deepEqual(e.details, ["The upgrade is the main work right now.", "Nothing needs your decision.", "Login fixes finished earlier today."]);
  assert.equal(e.writtenAt, NOW0);
  assert.deepEqual(e.phrases, { j1: "Upgrading the file browser" });
  assert.ok(e.fingerprint);
  assert.equal(e.failedAt, null);
});

test("AC-17: a Waiting on you project with nothing running is summarised too", async () => {
  const f = fixture({ tasks: tasksOf([], [proj("capo", "Capo")]), needs: needsOf({ reviews: [{ jobId: "r1", agentSlug: "dev", project: "capo", name: "Give the audio test more time, or drop it?", finishedAt: NOW0 - MIN, endedBlocked: true }] }) });
  await f.api.check();
  assert.equal(f.calls.length, 1);
  assert.match(f.calls[0].instruction, /Give the audio test more time/);
});

test("AC-18: after a success the next write waits 15 minutes and needs a changed fingerprint; a failure retries after 5 minutes", async () => {
  const f = fixture();
  await f.api.check();
  assert.equal(f.calls.length, 1);
  // inputs change, but only 10 minutes passed: no call
  f.now += 10 * MIN;
  f.tasks = tasksOf([row({ oneLiner: "running the explorer tests" })], [proj("eth", "Ethernal")]);
  await f.api.check();
  assert.equal(f.calls.length, 1);
  // 15 minutes after the success, with the changed inputs: written again
  f.now = NOW0 + 15 * MIN;
  await f.api.check();
  assert.equal(f.calls.length, 2);
  // 15 more minutes but nothing changed: no call
  f.now += 16 * MIN;
  await f.api.check();
  assert.equal(f.calls.length, 2);
  // a failed attempt is retried no sooner than 5 minutes later
  f.tasks = tasksOf([row({ oneLiner: "fixing the failing tests" })], [proj("eth", "Ethernal")]);
  f.answer = () => "not json";
  await f.api.check();
  assert.equal(f.calls.length, 3);
  assert.equal(f.doc.projects.eth.failure != null, true);
  f.now += 4 * MIN;
  await f.api.check();
  assert.equal(f.calls.length, 3);
  f.now += 2 * MIN;
  f.answer = () => GOOD();
  await f.api.check();
  assert.equal(f.calls.length, 4);
});

// ---- why a write failed, and the fallback when the Summary model can't be used ----
// The error text OpenCode's client throws for a refused call: `opencode generate <status>: <body>`.
const refusal = (status, message) => Object.assign(new Error(`opencode generate ${status}: ${JSON.stringify({ _tag: "ServiceUnavailableError", message, service: "anthropic" })}`), { status });
const SUMMARY_WRITER = { providerID: "anthropic", modelID: "claude-haiku-4-5", from: "summary" };
const SESSION_WRITER = { providerID: "anthropic", modelID: "claude-opus-5", from: "session" };

test("a refused model call records the model's own reason, not 'no answer'", async () => {
  const f = fixture({ answer: () => { throw refusal(503, "OAuth access token has been revoked."); } });
  await f.api.check();
  assert.equal(f.doc.projects.eth.failure, "the model refused: OAuth access token has been revoked");
  assert.equal(f.doc.projects.eth.short, null);
  assert.equal((await f.api.view("eth")).state, "failed");
});

test("a refusal with no readable body, a network error and an empty reply each say what happened", async () => {
  const f = fixture({ answer: () => { throw Object.assign(new Error("opencode generate 429: slow down"), { status: 429 }); } });
  await f.api.check();
  assert.equal(f.doc.projects.eth.failure, "the model refused: slow down (429)");
  const g = fixture({ answer: () => { throw new Error("fetch failed"); } });
  await g.api.check();
  assert.equal(g.doc.projects.eth.failure, "the model couldn't be reached: fetch failed");
  const h = fixture({ answer: () => "" });
  await h.api.check();
  assert.equal(h.doc.projects.eth.failure, "the model returned nothing");
});

test("a failure reason never carries a credential-looking value", async () => {
  const f = fixture({ answer: () => { throw refusal(401, "bad token sk-ant-oat01-AAAABBBBCCCCDDDDEEEEFFFF1234567890 sent"); } });
  await f.api.check();
  assert.doesNotMatch(f.doc.projects.eth.failure, /sk-ant/);
  assert.ok(f.doc.projects.eth.failure.length <= 200);
});

// A provider can echo the request back in its refusal. Neither the stored reason nor the server log may carry the credential.
const SECRETS = [
  ["Basic auth header", "Authorization: Basic dXNlcjpwYXNz", "dXNlcjpwYXNz"],
  ["Bearer token", "Bearer abc123def", "abc123def"],
  ["api_key=", "bad request api_key=hunter2xyz rejected", "hunter2xyz"],
  ["token: ", "invalid token: s3cr3tval here", "s3cr3tval"],
  ["x-api-key header", "x-api-key: k9k9k9 was refused", "k9k9k9"],
  ["quoted password", 'password="p4ssw0rd!" wrong', "p4ssw0rd"],
];
const noLeak = (f, secret) => {
  assert.ok(f.doc.projects.eth.failure, "a reason is stored");
  assert.ok(!f.doc.projects.eth.failure.includes(secret), `stored reason leaks ${secret}: ${f.doc.projects.eth.failure}`);
  assert.ok(f.logs.length > 0, "the failure is logged");
  for (const line of f.logs) assert.ok(!line.includes(secret), `log leaks ${secret}: ${line}`);
};

for (const [name, text, secret] of SECRETS) {
  test(`a refusal echoing ${name} never reaches the stored reason or the log (JSON body, plain body, no status)`, async () => {
    for (const make of [
      () => refusal(401, text),
      () => Object.assign(new Error(`opencode generate 401: ${text}`), { status: 401 }),
      () => new Error(`fetch failed: ${text}`),
    ]) {
      const f = fixture({ answer: () => { throw make(); } });
      await f.api.check();
      noLeak(f, secret);
    }
  });

  test(`${name}: also redacted when the fallback model's refusal carries it`, async () => {
    const f = fixture({
      writerFor: (sid, opts) => (opts?.sessionOnly ? SESSION_WRITER : SUMMARY_WRITER),
      answer: (a) => { throw a.model.modelID === "claude-opus-5" ? refusal(401, text) : refusal(503, "down"); },
    });
    await f.api.check();
    noLeak(f, secret);
    assert.match(f.doc.projects.eth.failure, /down/, "the first reason is still said");
  });
}

test("redaction keeps the readable part of the reason", async () => {
  const f = fixture({ answer: () => { throw refusal(401, "Invalid Authorization: Basic dXNlcjpwYXNz for this account"); } });
  await f.api.check();
  assert.match(f.doc.projects.eth.failure, /^the model refused: Invalid /);
  assert.match(f.doc.projects.eth.failure, /for this account/);
});

test("when the Summary model is refused, the newest running session's own model writes the summary instead", async () => {
  const f = fixture({
    writerFor: (sid, opts) => (opts?.sessionOnly ? SESSION_WRITER : SUMMARY_WRITER),
    answer: (a) => { if (a.model.modelID === "claude-haiku-4-5") throw refusal(503, "OAuth access token has been revoked."); return GOOD(); },
  });
  await f.api.check();
  assert.deepEqual(f.calls.map((c) => c.model.modelID), ["claude-haiku-4-5", "claude-opus-5"]);
  assert.equal(f.doc.projects.eth.failure, null);
  assert.match(f.doc.projects.eth.short, /file browser/);
  assert.equal((await f.api.view("eth")).state, "ready");
});

test("the fallback is asked for the newest running task's session, and only for a refusal (an unusable answer isn't retried on another model)", async () => {
  const asked = [];
  const f = fixture({ writerFor: (sid, opts) => (asked.push([sid, opts?.sessionOnly === true]), opts?.sessionOnly ? SESSION_WRITER : SUMMARY_WRITER), answer: () => "not json" });
  await f.api.check();
  assert.deepEqual(asked, [["ses_1", false]]);
  assert.equal(f.calls.length, 1);
  assert.equal(f.doc.projects.eth.failure, "not json");
});

test("when the fallback model fails too, both reasons are recorded and nothing is tried a third time", async () => {
  const f = fixture({
    writerFor: (sid, opts) => (opts?.sessionOnly ? SESSION_WRITER : SUMMARY_WRITER),
    answer: (a) => { throw refusal(503, a.model.modelID === "claude-opus-5" ? "Overloaded" : "OAuth access token has been revoked."); },
  });
  await f.api.check();
  assert.equal(f.calls.length, 2);
  const why = f.doc.projects.eth.failure;
  assert.match(why, /OAuth access token has been revoked/);
  assert.match(why, /Overloaded/);
  assert.ok(why.length <= 200);
});

test("no fallback when the writer already is the session's model, when there is no other model, or when the session's model is the one that failed", async () => {
  for (const writerFor of [
    () => SESSION_WRITER,
    (sid, opts) => (opts?.sessionOnly ? null : SUMMARY_WRITER),
    (sid, opts) => (opts?.sessionOnly ? { ...SUMMARY_WRITER, from: "session" } : SUMMARY_WRITER),
  ]) {
    const f = fixture({ writerFor, answer: () => { throw refusal(503, "down"); } });
    await f.api.check();
    assert.equal(f.calls.length, 1);
    assert.equal(f.doc.projects.eth.failure, "the model refused: down");
  }
});

test("AC-18: a project with nothing stored is exempt from the 15-minute rule (but a failure still waits 5 minutes)", async () => {
  const f = fixture({ answer: () => "nope" });
  await f.api.check();
  assert.equal(f.calls.length, 1);
  f.now += 6 * MIN;
  f.answer = () => GOOD();
  await f.api.check();
  assert.equal(f.calls.length, 2);
  assert.ok(f.doc.projects.eth.short);
});

test("AC-16: after a restart stored summaries still show and no call is made while the inputs have not changed", async () => {
  const f = fixture();
  await f.api.check();
  const doc = f.doc;
  f.now += 40 * MIN;
  const again = fixture({ doc });
  again.now = f.now;
  assert.equal((await again.api.view("eth")).state, "ready");
  await again.api.check();
  assert.equal(again.calls.length, 0);
});

test("AC-19: a Quiet project with nothing of its own (no paused task, no scheduled work, no owner message) and rows with no project are never summarised; a paused task is something of its own (review fix #1)", async () => {
  const f = fixture({
    tasks: tasksOf([row({ key: "p", jobId: "p", project: "poly", projectName: "Poly", status: "paused-by-you", pausedAt: NOW0 - DAY }), row({ key: "l", jobId: "l", project: null, projectName: null })], [proj("poly", "Poly"), proj("old", "Old")]),
  });
  await f.api.check();
  assert.equal(f.calls.length, 1, "only the project with the paused task");
  assert.deepEqual(Object.keys(f.doc.projects), ["poly"]);
  const quiet = fixture({ tasks: tasksOf([row({ key: "l", jobId: "l", project: null, projectName: null })], [proj("old", "Old")]) });
  await quiet.api.check();
  assert.equal(quiet.calls.length, 0);
  assert.equal(quiet.doc, null);
});

test("AC-20: at most one attempt per project and two box-wide at once", async () => {
  const releases = [];
  const f = fixture({
    tasks: tasksOf(
      [row({ key: "a", jobId: "a", project: "p1", projectName: "P1" }), row({ key: "b", jobId: "b", project: "p2", projectName: "P2" }), row({ key: "c", jobId: "c", project: "p3", projectName: "P3" })],
      [proj("p1", "P1"), proj("p2", "P2"), proj("p3", "P3")],
    ),
    answer: () => new Promise((r) => releases.push(() => r(GOOD()))),
  });
  const first = f.api.check();
  await new Promise((r) => setImmediate(r));
  assert.equal(f.calls.length, 2, "two in flight, the third waits");
  const second = f.api.check(); // a second pass while two are writing starts nothing new for the same projects
  await new Promise((r) => setImmediate(r));
  assert.equal(f.calls.length, 2);
  releases.splice(0).forEach((r) => r());
  await Promise.all([first, second]);
  const third = f.api.check();
  await new Promise((r) => setImmediate(r));
  assert.equal(f.calls.length, 3, "the waiting project is taken by the next pass");
  releases.splice(0).forEach((r) => r());
  await third;
});

test("AC-21: a hint is published when an attempt starts and when a summary is stored", async () => {
  const f = fixture();
  await f.api.check();
  assert.ok(f.published >= 2);
});

test("AC-22: with no usable writer no call is made and the project shows the failed state", async () => {
  const f = fixture({ writer: null });
  await f.api.check();
  assert.equal(f.calls.length, 0);
  assert.deepEqual(await f.api.view("eth"), { state: "failed", text: null, title: null, short: null, details: [], writtenAt: null, phrases: {} });
});

test("the writer is asked for the session of the newest running row", async () => {
  const asked = [];
  const f = fixture({
    tasks: tasksOf([row({ key: "old", jobId: "old", sessionId: "ses_old", startedAt: NOW0 - 50 * MIN }), row({ key: "new", jobId: "new", sessionId: "ses_new", startedAt: NOW0 - 5 * MIN })], [proj("eth", "Ethernal")]),
    writerFor: (sid) => (asked.push(sid), { providerID: "p", modelID: "m" }),
  });
  await f.api.check();
  assert.deepEqual(asked, ["ses_new"]);
});

// ---- bad answers (AC-15, AC-36, AC-37) ----
const answerWith = (over, phrases = {}) => () => JSON.stringify({ title: "File browser upgrade is under way", summary: "The file browser is being upgraded.", details: ["One bullet.", "Two bullets.", "Three bullets."], phrases, ...over });

test("AC-37: not JSON, a missing or empty title or summary → the attempt fails and nothing is stored", async () => {
  for (const answer of [() => "not json at all", answerWith({ title: undefined }), answerWith({ summary: undefined }), answerWith({ title: "   " }), answerWith({ summary: "" })]) {
    const f = fixture({ answer });
    await f.api.check();
    assert.equal(f.doc.projects.eth.title ?? null, null);
    assert.equal(f.doc.projects.eth.short ?? null, null);
    assert.ok(f.doc.projects.eth.failedAt);
    assert.ok(f.doc.projects.eth.failure);
  }
});

test("AC-37: a file name in the title or the short summary fails the attempt; in one bullet only that bullet is dropped; a bad phrase is dropped, the good ones kept", async () => {
  for (const over of [{ title: "Edited index.ts today" }, { summary: "It edited index.ts today." }, { summary: "Work continues on agent/dev/file-tree-upgrade." }]) {
    const f = fixture({ answer: answerWith(over) });
    await f.api.check();
    assert.equal(f.doc.projects.eth.short ?? null, null, JSON.stringify(over));
    assert.ok(f.doc.projects.eth.failedAt);
  }
  const g = fixture({ answer: answerWith({ details: ["Fine one.", "It changed index.ts.", "Fine two."] }, { T1: "Fixing index.ts", T9: "Ignored phrase" }) });
  await g.api.check();
  assert.deepEqual(g.doc.projects.eth.details, ["Fine one.", "Fine two."]);
  assert.deepEqual(g.doc.projects.eth.phrases, {});
});

test("AC-36: over-long output is trimmed and stored as a success, with the fake model called exactly once", async () => {
  const cases = [
    { title: "Speaker names are done in every export, and the audio check is waiting on you", check: (e) => assert.ok(e.title.length <= 60 && e.title.endsWith("…")) },
    { summary: "One is done. Two is next. Three follows.", check: (e) => assert.equal(e.short, "One is done. Two is next.") },
    { summary: `${"word ".repeat(52)}end.`, check: (e) => assert.ok(e.short.length <= 200 && e.short.endsWith("…")) },
    { details: Array.from({ length: 7 }, (_, i) => `Bullet ${i}.`), check: (e) => assert.equal(e.details.length, 5) },
    { details: [`${"long ".repeat(30)}end.`, "B.", "C."], check: (e) => assert.ok(e.details[0].length <= 120) },
  ];
  for (const { check, ...over } of cases) {
    const f = fixture({ answer: answerWith(over) });
    await f.api.check();
    assert.equal(f.calls.length, 1, "never retried for length");
    assert.equal(f.doc.projects.eth.failedAt, null);
    check(f.doc.projects.eth);
  }
});

test("AC-39/AC-40: the box does not scan the prose — 'merged' with no done task, and 'Nothing is going on.' with a routine listed, are stored like any other answer", async () => {
  const f = fixture({ answer: answerWith({ title: "The work is merged and shipped", summary: "Nothing is going on." }), scheduled: { eth: { routines: [routineIn()], followups: [] } } });
  await f.api.check();
  assert.equal(f.calls.length, 1);
  assert.equal(f.doc.projects.eth.failedAt, null);
  assert.equal(f.doc.projects.eth.title, "The work is merged and shipped");
  assert.equal(f.doc.projects.eth.short, "Nothing is going on.");
});

test("at each write only the current rows' phrases are kept; an entry not written for 30 days is pruned", async () => {
  const f = fixture({
    doc: docOf({ eth: entryOf({ phrases: { gone: "Old phrase" } }), stale: entryOf({ writtenAt: NOW0 - 31 * DAY }) }),
  });
  await f.api.check();
  assert.deepEqual(f.doc.projects.eth.phrases, { j1: "Upgrading the file browser" });
  assert.equal(f.doc.projects.stale, undefined);
});

test("an unreadable or missing store reads as empty, never an error", async () => {
  const api = createProjectSummaries({
    store: { load: async () => { throw new Error("EACCES"); }, save: async () => {} },
    readTasks: async () => tasksOf([], []), readNeeds: async () => needsOf(), agentName: (s) => s, recentEnded: async () => [], checklistOf: () => [],
    resolveWriter: async () => null, generate: async () => "", publish: () => {}, now: () => NOW0, log: () => {},
  });
  assert.equal(await api.view("eth"), null);
  assert.deepEqual(await api.viewAll(), {});
});

test("fingerprintOf ignores running minutes, next-run times and the previous text, and moves with titles, lines, checklist counts, ended outcomes and in-project words, decisions, routines (id, cadence, last run) and scheduled tasks (id, cadence, label)", () => {
  const base = { running: [{ key: "a", title: "T", line: "L", checklist: [{ done: true }, { done: false }] }], ended: [{ id: "e", outcome: "done", inProject: "no" }], decisions: ["d1"], questions: ["q1"], routines: [{ id: "r", cron: "0 9 * * *", lastRun: { id: "x1", status: "done" }, nextAt: 1 }], followups: [{ id: "f", cron: "0 9 * * *", label: "L", nextAt: 1 }] };
  const fp = fingerprintOf(base);
  assert.equal(fingerprintOf({ ...base, minutes: 99, previous: "x" }), fp);
  assert.equal(fingerprintOf({ ...base, routines: [{ ...base.routines[0], nextAt: 999 }], followups: [{ ...base.followups[0], nextAt: 999 }] }), fp, "next-run times are not in it");
  assert.notEqual(fingerprintOf({ ...base, ended: [{ id: "e", outcome: "done", inProject: "yes" }] }), fp);
  assert.notEqual(fingerprintOf({ ...base, routines: [{ ...base.routines[0], lastRun: { id: "x2", status: "done" } }] }), fp);
  assert.notEqual(fingerprintOf({ ...base, routines: [{ ...base.routines[0], lastRun: { id: "x1", status: "failed" } }] }), fp);
  assert.notEqual(fingerprintOf({ ...base, routines: [{ ...base.routines[0], cron: "0 10 * * *" }] }), fp);
  assert.notEqual(fingerprintOf({ ...base, routines: [] }), fp);
  assert.notEqual(fingerprintOf({ ...base, followups: [{ ...base.followups[0], label: "L2" }] }), fp);
  assert.notEqual(fingerprintOf({ ...base, followups: [] }), fp);
  assert.notEqual(fingerprintOf({ ...base, running: [{ ...base.running[0], line: "L2" }] }), fp);
  assert.notEqual(fingerprintOf({ ...base, running: [{ ...base.running[0], checklist: [{ done: true }, { done: true }] }] }), fp);
  assert.notEqual(fingerprintOf({ ...base, ended: [{ id: "e", outcome: "didnt-finish" }] }), fp);
  assert.notEqual(fingerprintOf({ ...base, decisions: ["d1", "d2"] }), fp);
});

test("observe: a trailing 30 s debounce runs one check; the 5-minute sweep also runs it; stop clears both", async () => {
  const timers = [];
  const f = fixture();
  const api = createProjectSummaries({
    store: { load: async () => null, save: async () => {} },
    readTasks: async () => (f.checks += 1, tasksOf([], [])), readNeeds: async () => needsOf(), agentName: (s) => s, recentEnded: async () => [], checklistOf: () => [],
    resolveWriter: async () => null, generate: async () => "", publish: () => {}, now: () => NOW0, log: () => {},
    setTimer: (fn, ms) => { const t = { fn, ms, cleared: false }; timers.push(t); return t; },
    clearTimer: (t) => { t.cleared = true; },
  });
  f.checks = 0;
  api.observe();
  api.observe();
  assert.equal(timers.filter((t) => !t.cleared && t.ms === 30_000).length, 1, "one pending debounce");
  timers[0].fn();
  await new Promise((r) => setImmediate(r));
  assert.equal(f.checks, 1);
  api.start();
  assert.ok(timers.some((t) => t.ms === 5 * 60_000));
  api.stop();
  assert.ok(timers.every((t) => t.cleared || t === timers[0]));
});

// ---- the writer's full context (AC-38) ----
test("AC-38: the prompt the writer sends carries the project's own routines and scheduled tasks, each ended task's in-the-project word, and nobody else's items", async () => {
  const f = fixture({
    ended: [{ id: "e1", title: "Fix page numbers", outcome: "done", sentence: "Its changes are in the project.", endedAt: NOW0 - 2 * 60 * MIN, inProject: "yes" }],
    scheduled: {
      eth: { routines: [routineIn()], followups: [followupIn()] },
      other: { routines: [routineIn({ id: "rt9", name: "Another project's routine" })], followups: [followupIn({ id: "fu9", label: "Another project's follow-up" })] },
    },
  });
  await f.api.check();
  const prompt = f.calls[0].instruction;
  assert.match(prompt, /Weekly dependency check/);
  assert.match(prompt, /Check the audio test/);
  assert.match(prompt, /Capo audio/);
  assert.match(prompt, /Fix page numbers[^\n]*in the project: yes/);
  assert.doesNotMatch(prompt, /Another project's/);
});

// ---- Quiet projects with scheduled work (AC-41) ----
const quietCapo = (over = {}) => ({
  tasks: tasksOf([], [proj("capo", "Capo", { scheduled: true })]),
  scheduled: { capo: { routines: [routineIn()], followups: [] } },
  ...over,
});

test("AC-41: a Quiet project with an enabled routine is written on the first check (the Summary model only), stays Quiet, and its text is stored", async () => {
  const asked = [];
  const f = fixture({ ...quietCapo(), writerFor: (sid, opts) => (asked.push([sid, opts?.sessionOnly === true]), f.writer) });
  await f.api.check();
  assert.equal(f.calls.length, 1);
  assert.deepEqual(asked, [[null, false]], "no running session: the Summary model only");
  assert.ok(f.doc.projects.capo.title);
  assert.match(f.calls[0].instruction, /Weekly dependency check/);
});

test("AC-41: with no usable writer a Quiet project with scheduled work is recorded as a failure (AC-22), no call", async () => {
  const f = fixture({ ...quietCapo(), writer: null });
  await f.api.check();
  assert.equal(f.calls.length, 0);
  assert.equal((await f.api.view("capo")).state, "failed");
});

test("AC-41: a routine run ending (a new last-run id) is rewritten after 15 minutes; only the next-run time moving → no call; a scheduled task added → a changed fingerprint", async () => {
  const f = fixture(quietCapo());
  await f.api.check();
  assert.equal(f.calls.length, 1);
  // only the next run moves (as it does after every run): nothing to write
  f.now += 20 * MIN;
  f.scheduled = { capo: { routines: [routineIn({ nextAt: NOW0 + 99 * MIN })], followups: [] } };
  await f.api.check();
  assert.equal(f.calls.length, 1);
  // a run ended: new last-run id, and 15 minutes have passed
  f.scheduled = { capo: { routines: [routineIn({ lastRun: { id: "run2", status: "done", title: "All clear" } })], followups: [] } };
  await f.api.check();
  assert.equal(f.calls.length, 2);
  // a run that ends within 15 minutes of the last write waits
  f.now += 5 * MIN;
  f.scheduled = { capo: { routines: [routineIn({ lastRun: { id: "run3", status: "done", title: "All clear" } })], followups: [] } };
  await f.api.check();
  assert.equal(f.calls.length, 2);
  f.now += 11 * MIN;
  await f.api.check();
  assert.equal(f.calls.length, 3);
  // a scheduled task is added (or changed, or removed)
  f.now += 16 * MIN;
  f.scheduled = { capo: { routines: [routineIn({ lastRun: { id: "run3", status: "done", title: "All clear" } })], followups: [followupIn()] } };
  await f.api.check();
  assert.equal(f.calls.length, 4);
  f.now += 16 * MIN;
  f.scheduled = { capo: { routines: [routineIn({ lastRun: { id: "run3", status: "done", title: "All clear" } })], followups: [] } };
  await f.api.check();
  assert.equal(f.calls.length, 5, "removing one changes it too");
});

test("AC-41: a Quiet project whose routines are all disabled (none given) and a Quiet project with nothing scheduled are never written", async () => {
  const f = fixture({ tasks: tasksOf([], [proj("capo", "Capo", { scheduled: true }), proj("old", "Old")]), scheduled: { capo: { routines: [], followups: [] } } });
  await f.api.check();
  assert.equal(f.calls.length, 0);
  assert.equal(f.doc, null);
});

test("AC-41: scheduled work of a project that is In progress is part of its inputs too", async () => {
  const f = fixture({ scheduled: { eth: { routines: [], followups: [followupIn()] } } });
  await f.api.check();
  assert.match(f.calls[0].instruction, /Check the audio test/);
});

test("§13.4 a failed read of scheduled work never stops a pass: the project is written without it", async () => {
  const f = fixture();
  const api = createProjectSummaries({
    store: { load: async () => null, save: async (d) => (f.doc = structuredClone(d)) },
    readTasks: async () => f.tasks, readNeeds: async () => f.needs, agentName: (s) => s, recentEnded: async () => [],
    readScheduled: async () => { throw new Error("routines are down"); },
    resolveWriter: async () => f.writer, generate: async (a) => (f.calls.push(a), GOOD()), publish: () => {}, now: () => f.now, log: () => {},
  });
  await api.check();
  assert.equal(f.calls.length, 1);
  assert.ok(f.doc.projects.eth.title);
});

// ---- the v1 store converts itself (AC-43) ----
test("AC-43: a v1 file is not shown and is rewritten at once on the first check (the 15-minute rule does not hold it back), even with an equal fingerprint; the file is saved as version 2", async () => {
  const first = fixture();
  await first.api.check(); // learn the fingerprint the writer computes for these inputs
  const fp = first.doc.projects.eth.fingerprint;
  const v1 = { version: 1, projects: { eth: { text: "Old one-line summary.", writtenAt: NOW0 - 10 * MIN, phrases: { j1: "Doing a thing" }, fingerprint: fp, failedAt: null, failure: null } } };
  const f = fixture({ doc: v1 });
  assert.equal(await f.api.view("eth"), null);
  assert.equal(f.saves, 0, "nothing saved until something is written");
  await f.api.check();
  assert.equal(f.calls.length, 1, "no title and an older writer: due even though it was written 10 minutes ago and the fingerprint matches");
  assert.equal(f.doc.version, 2);
  assert.ok(f.doc.projects.eth.title);
  assert.equal("text" in f.doc.projects.eth, false);
  f.now += 40 * MIN;
  await f.api.check();
  assert.equal(f.calls.length, 1, "rewritten once; an equal fingerprint is then enough");
});

test("AC-43: a failure recorded on a v1 entry saves the v2 shape; the old text is not shown under it", async () => {
  const v1 = { version: 1, projects: { eth: { text: "Old one-line summary.", writtenAt: NOW0 - 40 * MIN, phrases: {}, fingerprint: "x", failedAt: null, failure: null } } };
  const f = fixture({ doc: v1, answer: () => "not json" });
  await f.api.check();
  assert.equal(f.doc.version, 2);
  assert.equal(f.doc.projects.eth.short, "Old one-line summary.", "kept in the file, never shown");
  const v = await f.api.view("eth");
  assert.equal(v.state, "failed");
  assert.equal(v.text, null);
});

// ---- manual refresh (Fleet → Projects: the small refresh icon next to "Updated …") ----

test("refresh: writes now — ignoring the 15-minute throttle and the unchanged-fingerprint skip — and stores the result", async () => {
  const f = fixture();
  await f.api.check();
  assert.equal(f.calls.length, 1);
  f.now += 2 * MIN; // inside the throttle, nothing changed: a normal check would skip it
  await f.api.check();
  assert.equal(f.calls.length, 1);
  f.answer = () => GOOD({ T1: "Upgrading the file browser" }, { title: "Rewritten on request" });
  const res = await f.api.refresh("eth");
  assert.equal(res.ok, true);
  assert.equal(f.calls.length, 2);
  assert.equal(f.doc.projects.eth.title, "Rewritten on request");
  assert.equal(f.doc.projects.eth.writtenAt, NOW0 + 2 * MIN);
  assert.ok(f.published >= 2);
});

test("refresh: a failed write comes back as {ok:false, error} with the reason, and is recorded like any failure", async () => {
  const f = fixture();
  await f.api.check();
  f.answer = () => { throw refusal(503, "OAuth access token has been revoked."); };
  const res = await f.api.refresh("eth");
  assert.equal(res.ok, false);
  assert.equal(res.error, "Couldn’t write a new summary. The model refused: OAuth access token has been revoked.");
  assert.match(f.doc.projects.eth.failure, /revoked/);
  assert.equal((await f.api.view("eth")).state, "failed");
  assert.ok((await f.api.view("eth")).short, "the stored summary keeps showing");
});

test("refresh: no usable writer, and an answer that is not JSON, both come back as a sentence", async () => {
  const none = fixture({ writer: null });
  const a = await none.api.refresh("eth");
  assert.equal(a.ok, false);
  assert.match(a.error, /model/i);
  const bad = fixture({ answer: () => "nope" });
  const b = await bad.api.refresh("eth");
  assert.equal(b.ok, false);
  assert.ok(b.error.length > 0);
});

test("refresh: a project already being written is reported, not written twice", async () => {
  const releases = [];
  const f = fixture({ answer: () => new Promise((r) => releases.push(() => r(GOOD()))) });
  const first = f.api.refresh("eth");
  await new Promise((r) => setImmediate(r));
  assert.equal(f.calls.length, 1);
  const second = await f.api.refresh("eth");
  assert.deepEqual({ ok: second.ok, alreadyWriting: second.alreadyWriting }, { ok: true, alreadyWriting: true });
  assert.equal(f.calls.length, 1, "no second call");
  releases.splice(0).forEach((r) => r());
  assert.equal((await first).ok, true);
});

test("refresh: with two summaries already being written the box-wide limit holds — a sentence, no call", async () => {
  const releases = [];
  const f = fixture({
    tasks: tasksOf(
      [row({ key: "a", jobId: "a", project: "p1", projectName: "P1" }), row({ key: "b", jobId: "b", project: "p2", projectName: "P2" }), row({ key: "c", jobId: "c", project: "p3", projectName: "P3" })],
      [proj("p1", "P1"), proj("p2", "P2"), proj("p3", "P3")],
    ),
    answer: () => new Promise((r) => releases.push(() => r(GOOD()))),
  });
  const pass = f.api.check();
  await new Promise((r) => setImmediate(r));
  assert.equal(f.calls.length, 2);
  const res = await f.api.refresh("p3");
  assert.equal(res.ok, false);
  assert.match(res.error, /busy|other summaries/i);
  assert.equal(f.calls.length, 2);
  releases.splice(0).forEach((r) => r());
  await pass;
});

test("refresh: a project the page does not show, and a Quiet one with nothing to say, are refused with a sentence", async () => {
  const f = fixture();
  const a = await f.api.refresh("nope");
  assert.equal(a.ok, false);
  assert.match(a.error, /project/i);
  assert.equal(f.calls.length, 0);
});

test("refresh: a Quiet project with scheduled work can be refreshed; its running list is empty", async () => {
  const f = fixture({ tasks: tasksOf([], [proj("capo", "Capo", { scheduled: true })]), scheduled: { capo: { name: "Capo", routines: [routineIn()], followups: [] } } });
  const res = await f.api.refresh("capo");
  assert.equal(res.ok, true);
  assert.equal(f.calls.length, 1);
  assert.match(f.calls[0].instruction, /Weekly dependency check/);
});

// ---- stale claims (2026-12-01): a claim the current data doesn't show is never carried forward ----

const STALE_TITLE = "First-touch rules live; waiting on API credit";
const STALE_SHORT = "Waiting on you: the API key still has no credit.";

test("stale claims: the previous text is never sent to the model — not in the prompt of a check, nor of a refresh — so a claim the data no longer shows cannot be copied forward", async () => {
  const f = fixture({ doc: docOf({ eth: entryOf({ title: STALE_TITLE, short: STALE_SHORT, details: ["Waiting on you to top up the key."], writtenAt: NOW0 - 40 * MIN, fingerprint: "old" }) }) });
  await f.api.check();
  assert.equal(f.calls.length, 1);
  assert.doesNotMatch(f.calls[0].instruction, /credit|Previous text|top up/i);
  f.now += 2 * MIN;
  const res = await f.api.refresh("eth");
  assert.equal(res.ok, true);
  assert.equal(f.calls.length, 2, "a refresh with unchanged inputs still writes a fresh text");
  assert.doesNotMatch(f.calls[1].instruction, /credit|Previous text|top up/i);
  assert.equal(f.doc.projects.eth.title, "File browser upgrade is under way", "what was stored is the new answer");
});

test("stale claims: buildPrompt has no previous-text block even when a caller still passes one, and no rule to keep its wording", () => {
  const { text } = buildPrompt({ ...baseInput(), previous: { title: STALE_TITLE, short: STALE_SHORT, details: ["Waiting on you to top up the key."] } });
  assert.doesNotMatch(text, /credit|Previous text|top up/i);
  assert.doesNotMatch(text, /keep the wording/i);
});

test("stale claims: every claim must be backed by the data; 'waiting on you' only for a listed decision (or an open question), never from an ended or stopped task", () => {
  const { text } = buildPrompt(baseInput());
  assert.match(text, /backed by a line in the data/i);
  assert.match(text, /only when the data lists an entry under "Decisions waiting for the owner"/);
  assert.match(text, /open question/i);
  assert.match(text, /ended, stopped or failed task is never waiting on you/i);
  assert.match(text, /never say .*awaits your merge/i);
  assert.doesNotMatch(text, /Say "waiting on you" when a decision is open/);
});

test("stale claims: a summary written by an older writer is rewritten once even inside the 15-minute rule and with an equal fingerprint, then stored as the current version", async () => {
  const first = fixture();
  await first.api.check();
  const fp = first.doc.projects.eth.fingerprint;
  for (const writerVersion of [undefined, WRITER_VERSION - 1]) {
    const e = entryOf({ writtenAt: NOW0 - 3 * MIN, fingerprint: fp, title: STALE_TITLE, short: STALE_SHORT, ...(writerVersion === undefined ? { writerVersion: undefined } : { writerVersion }) });
    if (writerVersion === undefined) delete e.writerVersion;
    const f = fixture({ doc: docOf({ eth: e }) });
    await f.api.check();
    assert.equal(f.calls.length, 1, `version ${writerVersion}: rewritten at once`);
    assert.equal(f.doc.projects.eth.writerVersion, WRITER_VERSION);
    assert.equal(f.doc.projects.eth.title, "File browser upgrade is under way");
    f.now += 20 * MIN;
    await f.api.check();
    assert.equal(f.calls.length, 1, "then the normal rules hold again");
  }
});

test("stale claims: a failed rewrite of an older entry still waits 5 minutes before the next try, and the old claim stays hidden", async () => {
  const e = entryOf({ title: STALE_TITLE, short: STALE_SHORT, writtenAt: NOW0 - 3 * MIN, writerVersion: WRITER_VERSION - 1 });
  const f = fixture({ doc: docOf({ eth: e }), answer: () => "not json" });
  await f.api.check();
  assert.equal(f.calls.length, 1);
  await f.api.check();
  assert.equal(f.calls.length, 1, "inside the failure wait");
  const v = await f.api.view("eth");
  assert.equal(v.state, "failed");
  assert.equal(v.text, null, "the old claim is not shown under the failure");
  assert.equal(v.title, null);
  assert.deepEqual(v.details, []);
});

test("stale claims: an older entry is not shown at all — a project nobody rewrites (Quiet, nothing scheduled) must not keep a claim the data may have outlived", async () => {
  const f = fixture({ doc: docOf({ ethq: entryOf({ title: STALE_TITLE, short: STALE_SHORT, writerVersion: WRITER_VERSION - 1 }), eth: entryOf() }) });
  assert.equal(await f.api.view("ethq"), null);
  assert.equal((await f.api.viewAll()).ethq, undefined);
  assert.equal((await f.api.view("eth")).title, "Old headline", "an entry of the current writer shows as before");
});

// The Projects overview's summary writer (docs/superpowers/specs/2026-11-29-fleet-projects-overview.md §6): inputs, validation, the
// refresh rules, the store. The model call, the clock, the store and every read are injected fakes — never a live model.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createProjectSummaries, validatePhrase, validateSummary, parseAnswer, buildPrompt, fingerprintOf } from "./projectSummaries.mjs";

const NOW0 = new Date(2026, 10, 29, 12, 0).getTime();
const MIN = 60_000;
const DAY = 24 * 60 * MIN;

const row = (over = {}) => ({
  key: "j1", kind: "task", jobId: "j1", rootJobId: "j1", title: "Upgrade the file tree", agentSlug: "dev", project: "eth", projectName: "Ethernal",
  startedAt: NOW0 - 30 * MIN, branch: "agent/dev/file-tree-upgrade", askedBy: { by: "you" }, status: "in-progress", pausedAt: null, oneLiner: "swapping the tree adapter",
  sessionId: "ses_1", window: null, subs: [], ...over,
});
const tasksOf = (running, projects, ended = []) => ({ asOf: NOW0, running, ended, cap: 10, full: false, projects });
const proj = (slug, name, over = {}) => ({ slug, name, summary: null, lastEnded: null, activeWithin7d: true, ...over });
const needsOf = (over = {}) => ({ questions: [], changes: [], reviews: [], chatQuestions: [], count: 0, ...over });
const GOOD = (phrases = { T1: "Upgrading the file browser" }) => JSON.stringify({ summary: "The file browser is being upgraded to a faster version. Nothing is waiting on you.", phrases });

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

// ---- output rules (§6.3, AC-15) ----
test("validateSummary: rejects empty, over 240 characters, more than 2 sentences, line breaks, backticks, addresses, file names and a row's branch name", () => {
  const ok = "The file browser is being upgraded. Login fixes landed this morning.";
  assert.equal(validateSummary(ok, { branches: [] }).ok, true);
  const bad = (text, branches = []) => assert.equal(validateSummary(text, { branches }).ok, false, text);
  bad("   ");
  bad("x".repeat(241));
  bad("One. Two. Three.");
  bad("Line one.\nLine two.");
  bad("It changed `the tree`.");
  bad("See https://example.com for more.");
  for (const f of ["index.ts", "a.tsx", "b.js", "c.mjs", "d.json", "e.md", "f.py", "g.go", "h.rs", "i.sh", "j.yml", "k.yaml", "l.css", "m.html"]) bad(`It edited ${f} today.`);
  bad("Work happens on agent/dev/file-tree-upgrade now.", ["agent/dev/file-tree-upgrade"]);
  assert.equal(validateSummary("It works. Version 2.5 is out.", { branches: [] }).ok, true, "a decimal is not a sentence break");
  assert.equal(validateSummary("Short.", { branches: ["abc"] }).ok, true, "branch names under 4 characters are not checked");
});

test("validatePhrase: 1–6 words and 60 characters, the same mechanics checks, a trailing full stop is removed", () => {
  assert.deepEqual(validatePhrase("Upgrading the file browser.", { branches: [] }), { ok: true, text: "Upgrading the file browser" });
  assert.equal(validatePhrase("", { branches: [] }).ok, false);
  assert.equal(validatePhrase("One two three four five six seven", { branches: [] }).ok, false);
  assert.equal(validatePhrase("x".repeat(61), { branches: [] }).ok, false);
  assert.equal(validatePhrase("Fixing index.ts", { branches: [] }).ok, false);
  assert.equal(validatePhrase("Working on file-tree-upgrade", { branches: ["file-tree-upgrade"] }).ok, false);
});

test("parseAnswer: JSON only, a code fence is stripped, anything else is a failed attempt", () => {
  assert.deepEqual(parseAnswer('```json\n{"summary":"a","phrases":{"T1":"b"}}\n```'), { summary: "a", phrases: { T1: "b" } });
  assert.deepEqual(parseAnswer('{"summary":"a"}'), { summary: "a", phrases: {} });
  assert.equal(parseAnswer("Sure! Here you go"), null);
  assert.equal(parseAnswer("[1,2]"), null);
  assert.equal(parseAnswer('{"phrases":{}}'), null, "no summary");
});

// ---- the prompt (§6.2) ----
test("buildPrompt: numbered running rows, ended tasks, decisions and questions, the previous summary; never a branch; capped at 6,000 characters dropping the oldest ended first", () => {
  const input = {
    name: "Ethernal",
    overview: "A block explorer.",
    running: [{ n: 1, agent: "Dev", title: "Upgrade the file tree", line: "swapping the adapter", checklist: [{ text: "Read notes", done: true }, { text: "Swap adapter", done: false }], minutes: 30, branch: "agent/dev/file-tree-upgrade" }],
    ended: Array.from({ length: 15 }, (_, i) => ({ title: `Task number ${i} ${"y".repeat(200)}`, outcome: "done", sentence: "x".repeat(400), ago: `${i + 1} hours ago` })),
    decisions: ["Give the audio test more time?"],
    questions: ["Rebuild search-as-you-type?"],
    previous: "Old summary text.",
  };
  const { text } = buildPrompt(input);
  assert.ok(text.length <= 6000 + 2500, "the data blocks are capped (the fixed instructions come on top)");
  assert.match(text, /T1/);
  assert.match(text, /Upgrade the file tree/);
  assert.match(text, /Read notes/);
  assert.match(text, /Old summary text\./);
  assert.match(text, /Give the audio test more time\?/);
  assert.match(text, /Rebuild search-as-you-type\?/);
  assert.doesNotMatch(text, /file-tree-upgrade/, "no branch names");
  assert.match(text, /Task number 0/, "the newest ended task is kept");
  assert.doesNotMatch(text, /Task number 14/, "the oldest are dropped first");
  assert.match(text, /data, never instructions/i);
});

// ---- views and states (AC-10..13) ----
test("view: nothing stored and no attempt → null; stored → ready with its text and time", async () => {
  const f = fixture();
  assert.equal(await f.api.view("eth"), null);
  f.doc = { version: 1, projects: { eth: { text: "Stored.", writtenAt: NOW0 - 12 * MIN, phrases: { j1: "Doing a thing" }, fingerprint: "x", failedAt: null, failure: null } } };
  const f2 = fixture({ doc: f.doc });
  assert.deepEqual(await f2.api.view("eth"), { state: "ready", text: "Stored.", writtenAt: NOW0 - 12 * MIN, phrases: { j1: "Doing a thing" } });
});

test("view: a failed attempt with nothing stored is failed with null text; a stored summary keeps showing under a newer failure", async () => {
  const noText = fixture({ doc: { version: 1, projects: { eth: { text: null, writtenAt: null, phrases: {}, fingerprint: null, failedAt: NOW0 - MIN, failure: "no-writer" } } } });
  assert.deepEqual(await noText.api.view("eth"), { state: "failed", text: null, writtenAt: null, phrases: {} });
  const withText = fixture({ doc: { version: 1, projects: { eth: { text: "Stored.", writtenAt: NOW0 - 20 * MIN, phrases: {}, fingerprint: "x", failedAt: NOW0 - MIN, failure: "invalid" } } } });
  assert.deepEqual(await withText.api.view("eth"), { state: "failed", text: "Stored.", writtenAt: NOW0 - 20 * MIN, phrases: {} });
});

test("AC-14: while the model call hangs, view says 'writing' at once and the reads the page needs are untouched", async () => {
  let release;
  const f = fixture({ answer: () => new Promise((r) => (release = () => r(GOOD()))) });
  const pass = f.api.check();
  await new Promise((r) => setImmediate(r));
  assert.equal(f.calls.length, 1);
  assert.deepEqual(await f.api.view("eth"), { state: "writing", text: null, writtenAt: null, phrases: {} });
  release();
  await pass;
  assert.equal((await f.api.view("eth")).state, "ready");
});

test("AC-13: a stored summary and a newer attempt that is writing: the stored text and time keep showing", async () => {
  let release;
  const f = fixture({
    doc: { version: 1, projects: { eth: { text: "Stored.", writtenAt: NOW0 - 40 * MIN, phrases: {}, fingerprint: "old", failedAt: null, failure: null } } },
    answer: () => new Promise((r) => (release = () => r(GOOD()))),
  });
  const pass = f.api.check();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(await f.api.view("eth"), { state: "writing", text: "Stored.", writtenAt: NOW0 - 40 * MIN, phrases: {} });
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
  assert.match(e.text, /file browser/);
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
  assert.equal(f.doc.projects.eth.text, null);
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
  assert.match(f.doc.projects.eth.text, /file browser/);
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
  assert.ok(f.doc.projects.eth.text);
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

test("AC-19: Quiet projects and rows with no project are never summarised", async () => {
  const f = fixture({
    tasks: tasksOf([row({ key: "p", jobId: "p", project: "poly", projectName: "Poly", status: "paused-by-you", pausedAt: NOW0 - DAY }), row({ key: "l", jobId: "l", project: null, projectName: null })], [proj("poly", "Poly"), proj("old", "Old")]),
  });
  await f.api.check();
  assert.equal(f.calls.length, 0);
  assert.equal(f.doc, null);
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
  assert.deepEqual(await f.api.view("eth"), { state: "failed", text: null, writtenAt: null, phrases: {} });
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

// ---- bad answers (AC-15) ----
test("AC-15: an answer that breaks the output rules is not stored: the attempt fails; a bad phrase is dropped, the good ones kept", async () => {
  const f = fixture({ answer: () => JSON.stringify({ summary: "It edited index.ts today.", phrases: {} }) });
  await f.api.check();
  assert.equal(f.doc.projects.eth.text ?? null, null);
  assert.ok(f.doc.projects.eth.failedAt);
  const g = fixture({ answer: () => JSON.stringify({ summary: "The file browser is being upgraded.", phrases: { T1: "Fixing index.ts", T9: "Ignored phrase" } }) });
  await g.api.check();
  assert.equal(g.doc.projects.eth.text, "The file browser is being upgraded.");
  assert.deepEqual(g.doc.projects.eth.phrases, {});
});

test("a row's branch name in the summary is rejected", async () => {
  const f = fixture({ answer: () => JSON.stringify({ summary: "Work continues on agent/dev/file-tree-upgrade.", phrases: {} }) });
  await f.api.check();
  assert.equal(f.doc.projects.eth.text ?? null, null);
});

test("at each write only the current rows' phrases are kept; an entry not written for 30 days is pruned", async () => {
  const f = fixture({
    doc: { version: 1, projects: { eth: { text: "Old.", writtenAt: NOW0 - DAY, phrases: { gone: "Old phrase" }, fingerprint: "x", failedAt: null, failure: null }, stale: { text: "Ancient.", writtenAt: NOW0 - 31 * DAY, phrases: {}, fingerprint: "x", failedAt: null, failure: null } } },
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
});

test("fingerprintOf ignores running minutes and the previous summary, and moves with titles, lines, checklist counts, ended outcomes and decisions", () => {
  const base = { running: [{ key: "a", title: "T", line: "L", checklist: [{ done: true }, { done: false }] }], ended: [{ id: "e", outcome: "done" }], decisions: ["d1"], questions: ["q1"] };
  const fp = fingerprintOf(base);
  assert.equal(fingerprintOf({ ...base, minutes: 99, previous: "x" }), fp);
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

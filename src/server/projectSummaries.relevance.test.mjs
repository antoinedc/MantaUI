// The summary writer's relevance model (docs/superpowers/specs/2026-11-30-project-summary-relevance.md §5–§8, AC-1 … AC-24).
// The model, the clock, the store and every read are injected fakes — never a live model.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createProjectSummaries, buildPrompt, fingerprintOf, shouldObserve, BY_WORDS } from "./projectSummaries.mjs";

const NOW0 = new Date(2026, 10, 30, 12, 0).getTime();
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

const row = (over = {}) => ({
  key: "j1", kind: "task", jobId: "j1", rootJobId: "j1", title: "Upgrade the file tree", agentSlug: "dev", project: "eth", projectName: "Ethernal",
  startedAt: NOW0 - 30 * MIN, branch: "agent/dev/file-tree-upgrade", askedBy: { by: "you" }, status: "in-progress", pausedAt: null, oneLiner: "swapping the tree adapter",
  sessionId: "ses_1", window: null, subs: [], ...over,
});
const tasksOf = (running) => ({ asOf: NOW0, running, ended: [], cap: 10, full: false, projects: [{ slug: "eth", name: "Ethernal", summary: null, lastEnded: null, activeWithin7d: true }] });
const GOOD = () => JSON.stringify({ title: "File browser upgrade is under way", summary: "The file browser is being upgraded.", details: ["The upgrade is the main work.", "Nothing needs a decision.", "Login fixes finished earlier."], phrases: { T1: "Upgrading the file browser" } });
const entryOf = (over = {}) => ({ title: "Old headline", short: "Old short.", details: ["Old bullet."], writtenAt: NOW0 - DAY, phrases: {}, fingerprint: "x", failedAt: null, failure: null, ...over });
const ev = (over = {}) => ({ kind: "session-started", at: NOW0 - 15 * MIN, by: "you", title: "Pricing page copy", sessionId: "ses_p", messageId: "msg_p", ...over });

function fixture(over = {}) {
  const f = {
    now: NOW0,
    doc: over.doc ?? null,
    saves: 0,
    running: [row()],
    calls: [],
    excerptReads: [],
    ended: [],
    activity: {},
    ...over,
  };
  const make = () =>
    createProjectSummaries({
      store: { load: async () => (f.doc ? structuredClone(f.doc) : null), save: async (d) => ((f.doc = structuredClone(d)), (f.saves += 1)) },
      readTasks: async () => tasksOf(f.running),
      readNeeds: async () => ({ questions: [], changes: [], reviews: [], chatQuestions: [], count: 0, ...(f.needs ?? {}) }),
      agentName: (s) => (s === "dev" ? "Dev" : s),
      recentEnded: async () => f.ended,
      readScheduled: async () => f.scheduled ?? {},
      checklistOf: () => [],
      readOverview: async () => f.overview ?? "",
      resolveWriter: async () => ({ providerID: "anthropic", modelID: "haiku" }),
      generate: async (a) => (f.calls.push(a), typeof f.answer === "function" ? f.answer(a) : (f.answer ?? GOOD())),
      projectActivity: f.noActivityReader ? undefined : async () => (typeof f.activity === "function" ? f.activity() : f.activity),
      userExcerpt: async (sid, mid) => (f.excerptReads.push([sid, mid]), f.excerpts ? (f.excerpts[mid] ?? null) : null),
      publish: () => {},
      now: () => f.now,
      log: () => {},
      setTimer: f.setTimer,
      clearTimer: f.clearTimer,
    });
  f.api = make();
  f.restart = () => (f.api = make());
  return f;
}
const promptOf = (f, i = 0) => f.calls[i].instruction;
const timelineLines = (prompt) => prompt.split("\n").filter((l) => /^\s+E\d+ ·/.test(l)).map((l) => l.trim());

// ---- US1: leads with what the owner is doing now ----
test("AC-1 the timeline lists the owner's new chat first (title, excerpt, this stretch, after it: 0) and the job that ended 3 h ago after it (after it: 1)", async () => {
  const f = fixture({
    ended: [{ id: "j0", title: "Billing export", outcome: "done", sentence: "Its changes are in the project.", endedAt: NOW0 - 3 * HOUR, inProject: "yes" }],
    activity: { eth: { events: [ev()], stamps: [] } },
    excerpts: { msg_p: "rewrite the pricing page so the plans line up" },
  });
  await f.api.check();
  const lines = timelineLines(promptOf(f));
  assert.equal(lines.length, 2, lines.join("\n"));
  assert.match(lines[0], /^E1 · 15 minutes ago · this stretch · after it: 0 ·/);
  assert.match(lines[0], /you started a new chat “Pricing page copy”/);
  assert.match(lines[0], /rewrite the pricing page so the plans line up/);
  assert.match(lines[1], /^E2 · 3 hours ago · this stretch · after it: 1 ·/);
  assert.match(lines[1], /“Billing export” ended: done, in the project: yes/);
});

test("AC-2 a message into a session: 'while it was working' when it was running, 'after it had finished' when not, plain when the box didn't know", async () => {
  const f = fixture({
    activity: {
      eth: {
        events: [
          ev({ kind: "steer", at: NOW0 - 10 * MIN, title: "Passkey login", whileWorking: true, sessionId: "a", messageId: "ma" }),
          ev({ kind: "steer", at: NOW0 - 2 * HOUR, title: "Dark mode", whileWorking: false, sessionId: "b", messageId: "mb" }),
          ev({ kind: "steer", at: NOW0 - 5 * HOUR, title: "Old chat", whileWorking: null, sessionId: "c", messageId: "mc" }),
        ],
        stamps: [],
      },
    },
    excerpts: { ma: "stop the passkey part, fix the reset email bug first" },
  });
  await f.api.check();
  const lines = timelineLines(promptOf(f));
  assert.match(lines[0], /you wrote to “Passkey login” while it was working · you wrote: “stop the passkey part, fix the reset email bug first”/);
  assert.match(lines[1], /you wrote to “Dark mode” after it had finished$/);
  assert.match(lines[2], /you wrote to “Old chat”$/);
});

test("AC-3 who started each piece of work: you / Manta for you / Manta on its own / an agent's conversation / a routine / a scheduled task — on events and on running rows", async () => {
  const started = (by, title, i) => ev({ kind: "task-started", at: NOW0 - (i + 1) * 20 * MIN, by, title, agentSlug: "dev", jobId: `jx${i}`, sessionId: undefined, messageId: undefined });
  const f = fixture({
    running: [row({ jobId: "j1", askedBy: { by: "manta", sessionId: "s" } }), row({ key: "j2", jobId: "j2", title: "Second", startedAt: NOW0 - 40 * MIN, askedBy: { by: "you" } }), row({ key: "j3", jobId: "j3", title: "Third", startedAt: NOW0 - 50 * MIN, askedBy: { by: "routine" } })],
    activity: {
      eth: {
        events: [
          started("you", "By you", 0), started("manta-for-you", "By manta for you", 1), started("manta", "By manta alone", 2), started("agent-chat", "By an agent chat", 3), started("routine", "By a routine", 4),
          ev({ kind: "scheduled-run", by: "schedule", title: "Capo audio", at: NOW0 - 3 * HOUR, sessionId: undefined, messageId: undefined }),
          // j2 is a task Manta started on its own: the record knows more than the Fleet row's `askedBy`
          ev({ kind: "task-started", at: NOW0 - 40 * MIN, by: "manta", title: "Second", agentSlug: "dev", jobId: "j2", sessionId: undefined, messageId: undefined }),
        ],
        stamps: [],
      },
    },
  });
  await f.api.check();
  const prompt = promptOf(f);
  const line = (t) => timelineLines(prompt).find((l) => l.includes(t));
  assert.match(line("By you"), /Dev started “By you” \(asked by you\)/);
  assert.match(line("By manta for you"), /\(asked by Manta, for you\)/);
  assert.match(line("By manta alone"), /\(asked by Manta on its own\)/);
  assert.match(line("By an agent chat"), /\(asked by an agent, from its own conversation\)/);
  assert.match(line("By a routine"), /\(asked by a routine\)/);
  assert.match(line("Capo audio"), /a scheduled task ran in the chat “Capo audio”/);
  const running = (t) => prompt.split("\n").find((l) => l.trim().startsWith(t));
  assert.match(running("T1:"), /started by Manta, for you/, "from the row's askedBy");
  assert.match(running("T2:"), /started by Manta on its own/, "the task's own record wins");
  assert.match(running("T3:"), /started by a routine/);
  assert.equal(BY_WORDS.manta, "Manta on its own");
});

test("AC-4 the prompt carries the lead rules and no longer says to keep the previous wording", async () => {
  const f = fixture();
  await f.api.check();
  const p = promptOf(f);
  assert.doesNotMatch(p, /keep its wording where it is still true|keep the wording of the previous text/i);
  assert.match(p, /A decision waiting on the owner leads/);
  assert.match(p, /most recently started or redirected/);
  assert.match(p, /changes direction counts as the owner's new work/);
  assert.match(p, /never leads while newer work exists/);
  assert.match(p, /not by hours alone/);
  assert.match(p, /last SAW the summary, not since the last automatic rewrite/);
  assert.match(p, /never repeats the title/);
  // the layout: role first, data, then the rules, the output shape and the restated task last
  const iData = p.indexOf("<project-data>");
  assert.ok(p.indexOf("You write where one software project stands") < iData);
  assert.ok(p.indexOf("What leads the title") > p.indexOf("</project-data>"));
  assert.ok(p.indexOf("Answer with JSON only") > p.indexOf("</project-data>"));
  assert.match(p.trim().split("\n").at(-1), /^Now write the JSON/);
});

// ---- US3: the owner's text is protected ----
test("AC-9/AC-10/AC-11 at most 6 owner messages are ever read; an excerpt the reader refuses leaves the event without text; agent/routine/schedule events carry no text; the stored file holds no excerpt", async () => {
  const owner = Array.from({ length: 8 }, (_, i) => ev({ kind: i % 2 ? "steer" : "session-started", at: NOW0 - (i + 1) * 10 * MIN, title: `Chat ${i}`, sessionId: `s${i}`, messageId: `m${i}` }));
  const f = fixture({
    activity: {
      eth: {
        events: [...owner, ev({ kind: "task-started", by: "routine", title: "Routine task", at: NOW0 - 2 * MIN, sessionId: "sr", messageId: "mr", agentSlug: "dev", jobId: "jr" }), ev({ kind: "scheduled-run", by: "schedule", title: "Nightly", at: NOW0 - 3 * MIN, sessionId: "ss", messageId: "ms" })],
        stamps: [],
      },
    },
    excerpts: { m0: "TOPSECRET-AAA first", m1: null, m2: "third excerpt", m3: "fourth", m4: "fifth", m5: "sixth", m6: "SEVENTH-NEVER-READ", m7: "EIGHTH-NEVER-READ", mr: "ROUTINE-PROMPT-TEXT", ms: "SCHEDULE-PROMPT-TEXT" },
  });
  await f.api.check();
  assert.deepEqual(f.excerptReads.map(([, m]) => m), ["m0", "m1", "m2", "m3", "m4", "m5"], "the newest six owner messages, nothing else");
  const p = promptOf(f);
  assert.match(p, /TOPSECRET-AAA first/);
  assert.doesNotMatch(p, /SEVENTH-NEVER-READ|EIGHTH-NEVER-READ|ROUTINE-PROMPT-TEXT|SCHEDULE-PROMPT-TEXT/);
  const m1 = timelineLines(p).find((l) => l.includes("Chat 1"));
  assert.ok(m1, "the event whose excerpt was refused still shows");
  assert.doesNotMatch(m1, /you wrote:/);
  assert.doesNotMatch(JSON.stringify(f.doc), /TOPSECRET|excerpt|third excerpt/, "the summaries file holds no excerpt");
});

test("AC-10 whatever the reader returns, an excerpt in the prompt is at most 140 characters", async () => {
  const f = fixture({ activity: { eth: { events: [ev()], stamps: [] } }, excerpts: { msg_p: `x${"word ".repeat(100)}` } });
  await f.api.check();
  const line = timelineLines(promptOf(f))[0];
  const m = /you wrote: “([^”]*)”/.exec(line);
  assert.ok(m && m[1].length <= 140, String(m?.[1]?.length));
});

// ---- US4: it refreshes when the owner acts ----
test("AC-12 an owner message is a hint into the same debounce; it changes the fingerprint; it is written after the 15 minutes and not before", async () => {
  assert.equal(shouldObserve({ kind: "summaryHint" }), true);
  const base = { running: [], ended: [], decisions: [], questions: [], routines: [], followups: [] };
  assert.notEqual(fingerprintOf({ ...base, userPrompts: ["m1"] }), fingerprintOf(base));
  assert.notEqual(fingerprintOf({ ...base, userPrompts: ["m1"] }), fingerprintOf({ ...base, userPrompts: ["m1", "m2"] }));
  assert.equal(fingerprintOf({ ...base, userPrompts: ["b", "a"] }), fingerprintOf({ ...base, userPrompts: ["a", "b"] }), "order doesn't matter");
  assert.equal(fingerprintOf({ ...base, userPrompts: [] }), fingerprintOf(base), "no owner messages leaves the hash as it was");

  const f = fixture({ activity: { eth: { events: [], stamps: [] } } });
  await f.api.check();
  assert.equal(f.calls.length, 1);
  f.activity = { eth: { events: [ev({ at: f.now + 4 * MIN })], stamps: [] } };
  f.now += 10 * MIN;
  await f.api.check();
  assert.equal(f.calls.length, 1, "10 minutes after the last write: the throttle holds");
  f.now += 6 * MIN;
  await f.api.check();
  assert.equal(f.calls.length, 2, "past the 15 minutes the new owner message makes it due");
});

test("AC-12 the hint runs the check within the 30 s debounce", async () => {
  const timers = [];
  const f = fixture({ setTimer: (fn, ms) => (timers.push({ fn, ms }), { unref() {} }), clearTimer: () => {} });
  f.api.observe();
  assert.equal(timers.at(-1).ms, 30_000);
});

test("AC-13 only ages changing (time passing, nothing else) → no call", async () => {
  const f = fixture({ activity: { eth: { events: [ev()], stamps: [] } } });
  await f.api.check();
  assert.equal(f.calls.length, 1);
  f.now += 40 * MIN; // everything is 40 minutes older; same ids
  f.running = [row({ startedAt: NOW0 - 30 * MIN })];
  await f.api.check();
  assert.equal(f.calls.length, 1);
});

// ---- US5: what the reader already has ----
const seenText = (over = {}) => ({ title: "Checkout redesign in review", short: "Checkout is being reviewed.", details: ["Review is open."], writtenAt: NOW0 - 3 * DAY, seenAt: NOW0 - 3 * DAY + 5 * MIN, via: "view", ...over });

test("AC-14 the seen text, when it was seen and written, exactly the events newer than it are tagged, and their ids close the block", async () => {
  const f = fixture({
    doc: { version: 2, seenReportsSince: NOW0 - 9 * DAY, projects: { eth: entryOf({ writtenAt: NOW0 - 20 * MIN, title: "Unseen headline", fingerprint: "other", seen: seenText() }) } },
    ended: [{ id: "j0", title: "Checkout redesign", outcome: "done", sentence: "", endedAt: NOW0 - 2 * DAY, inProject: "yes" }],
    activity: { eth: { events: [ev({ at: NOW0 - 20 * MIN, title: "Coupon field" }), ev({ kind: "steer", at: NOW0 - 4 * DAY, title: "Old chat", sessionId: "o", messageId: "mo" })], stamps: [] } },
  });
  f.now = NOW0;
  await f.api.check();
  const p = promptOf(f);
  assert.match(p, /The owner last saw this summary 3 days ago \(written 3 days ago\)/);
  assert.match(p, /Title: Checkout redesign in review/);
  const lines = timelineLines(p);
  assert.equal(lines.length, 3);
  assert.match(lines[0], /new since the owner last saw the summary/);
  assert.match(lines[1], /new since the owner last saw the summary/, "the checkout redesign ended 2 days ago, after the seen text was written");
  assert.doesNotMatch(lines[2], /new since/, "older than what the owner saw");
  assert.match(p, /New since the owner last saw it: E1, E2\./);
  assert.doesNotMatch(p, /Unseen headline/, "a text written after, never seen, is not the reader's baseline");
});

test("AC-14 nothing new since the owner last saw it", async () => {
  const f = fixture({
    doc: { version: 2, seenReportsSince: NOW0 - 9 * DAY, projects: { eth: entryOf({ writtenAt: NOW0 - 20 * MIN, fingerprint: "other", seen: seenText({ writtenAt: NOW0 - 20 * MIN, seenAt: NOW0 - 10 * MIN }) }) } },
    activity: { eth: { events: [ev({ at: NOW0 - 2 * HOUR })], stamps: [] } },
  });
  await f.api.check();
  assert.match(promptOf(f), /Nothing new since the owner last saw it\./);
});

test("AC-15 oversized input: the briefing goes first, then the oldest timeline events (never one that is new since the owner last saw it); the scheduled digest is kept whole", async () => {
  const input = {
    name: "Ethernal",
    overview: "B".repeat(600),
    running: Array.from({ length: 4 }, (_, i) => ({ n: i + 1, agent: "Dev", title: `Task ${i} ${"t".repeat(150)}`, line: "l".repeat(160), checklist: [], minutes: 5, branch: null })),
    timeline: Array.from({ length: 25 }, (_, i) => ({ n: i + 1, at: NOW0 - (i + 1) * 30 * MIN, kind: "task-ended", title: `Event ${i + 1} ${"e".repeat(60)}`, outcome: "done", inProject: "yes", sentence: "s".repeat(200), stretch: "this", after: i })),
    rhythm: { activeDays: 3, activeHoursPerDay: 5, stretchStartedAt: NOW0 - 14 * HOUR, previousStretchEndedAt: null },
    seen: seenText({ details: ["d".repeat(110), "d".repeat(110), "d".repeat(110)] }),
    seenState: "seen",
    newSince: [1, 2, 3],
    routines: [{ n: 1, name: "Weekly dependency check", cadence: "every Friday at 9:00", nextAt: NOW0 + 3 * HOUR, lastRun: { id: "r", status: "done", title: "Two packages" } }],
    followups: [{ n: 1, label: "Check the audio test", chat: "Capo audio", cadence: "once, at 17:00", recurring: false, nextAt: NOW0 + 2 * HOUR }],
    decisions: ["Give the audio test more time?"],
    now: NOW0,
  };
  const { text } = buildPrompt(input);
  const data = text.slice(text.indexOf("<project-data>"), text.indexOf("</project-data>"));
  assert.ok(data.length <= 8000 + 20, String(data.length));
  assert.doesNotMatch(data, /About the project/, "the briefing is the first to go");
  assert.match(data, /E1 ·/);
  assert.match(data, /E2 ·/);
  assert.match(data, /E3 ·/);
  assert.doesNotMatch(data, /E25 ·/, "the oldest events are dropped");
  assert.match(data, /R1: Weekly dependency check/);
  assert.match(data, /S1: Check the audio test/);
  assert.match(data, /Give the audio test more time\?/);
  assert.match(data, /T1:/);
  // when every remaining event is new since the owner last saw it, none of them is dropped for room
  const allNew = buildPrompt({ ...input, newSince: input.timeline.map((e) => e.n), running: input.running.slice(0, 1) }).text;
  assert.match(allNew, /E25 ·/);
});

test("AC-17 never seen (reports exist on the box, none for this project): says so, gives no previous text, every event is new", async () => {
  const f = fixture({
    doc: { version: 2, seenReportsSince: NOW0 - 9 * DAY, projects: { eth: entryOf({ title: "Written but nobody read it", short: "Anchoring text.", writtenAt: NOW0 - 20 * MIN, fingerprint: "other" }) } },
    activity: { eth: { events: [ev(), ev({ kind: "steer", at: NOW0 - 3 * HOUR, sessionId: "o", messageId: "mo", title: "Other" })], stamps: [] } },
  });
  await f.api.check();
  const p = promptOf(f);
  assert.match(p, /The owner has not seen a summary of this project yet/);
  assert.doesNotMatch(p, /Written but nobody read it|Anchoring text/);
  assert.ok(timelineLines(p).every((l) => /new since the owner last saw the summary/.test(l)));
});

test("AC-18 a box that never received a report falls back to the previous text, labelled; after the first report, never again — across a restart", async () => {
  const f = fixture({ doc: { version: 2, projects: { eth: entryOf({ title: "Previous headline", writtenAt: NOW0 - 2 * HOUR, fingerprint: "other" }) } } });
  f.now = NOW0;
  await f.api.check();
  assert.match(promptOf(f), /Previous text \(written 2 hours ago; not known whether the owner saw it\)/);
  assert.match(promptOf(f), /Previous headline/);

  // a report arrives for another project's current text: the fallback is off for good
  f.doc.projects.eth = entryOf({ title: "Previous headline", writtenAt: NOW0 - 2 * HOUR, fingerprint: "other" });
  f.doc.projects.other = entryOf({ writtenAt: NOW0 - HOUR });
  f.restart();
  assert.deepEqual(await f.api.reportSeen({ seen: [{ slug: "other", writtenAt: NOW0 - HOUR, via: "view" }] }), { ok: true, recorded: 1, ignored: 0 });
  assert.equal(typeof f.doc.seenReportsSince, "number", "the stamp is on disk");
  f.restart(); // a restart reads it back
  f.calls.length = 0;
  f.now += 20 * MIN;
  await f.api.check();
  const p = promptOf(f);
  assert.doesNotMatch(p, /Previous headline/);
  assert.match(p, /has not seen a summary of this project yet/);
});

// ---- US6: the box learns when a summary was seen ----
test("AC-23 a report for the current version, or the one before it, keeps a copy of that text with the box's receipt time; the stored value survives a restart", async () => {
  const f = fixture({ doc: { version: 2, projects: { eth: entryOf({ title: "Now", short: "Now short.", details: ["n"], writtenAt: NOW0 - 10 * MIN, priorText: { title: "Before", short: "Before short.", details: ["b"], writtenAt: NOW0 - HOUR } }) } } });
  let r = await f.api.reportSeen({ seen: [{ slug: "eth", writtenAt: NOW0 - 10 * MIN, via: "view" }] });
  assert.deepEqual(r, { ok: true, recorded: 1, ignored: 0 });
  assert.deepEqual(f.doc.projects.eth.seen, { title: "Now", short: "Now short.", details: ["n"], writtenAt: NOW0 - 10 * MIN, seenAt: NOW0, via: "view" });
  f.restart();
  assert.equal(f.doc.projects.eth.seen.seenAt, NOW0, "on disk");

  // the version BEFORE the current one (a report that arrives just after a rewrite)
  const g = fixture({ doc: { version: 2, projects: { eth: entryOf({ writtenAt: NOW0 - 10 * MIN, priorText: { title: "Before", short: "Before short.", details: ["b"], writtenAt: NOW0 - HOUR } }) } } });
  r = await g.api.reportSeen({ seen: [{ slug: "eth", writtenAt: NOW0 - HOUR, via: "view" }] });
  assert.equal(r.recorded, 1);
  assert.equal(g.doc.projects.eth.seen.title, "Before");
  assert.equal(g.doc.projects.eth.seen.writtenAt, NOW0 - HOUR);
});

test("AC-23 an older or unknown version, an unknown project, a malformed item are ignored and counted; a report older than the stored seen never replaces it; a bad request is an error", async () => {
  const f = fixture({ doc: { version: 2, projects: { eth: entryOf({ writtenAt: NOW0 - 10 * MIN, seen: seenText({ writtenAt: NOW0 - 10 * MIN, seenAt: NOW0 - 5 * MIN }), priorText: { title: "B", short: "b", details: [], writtenAt: NOW0 - HOUR } }), other: entryOf({ writtenAt: NOW0 - 10 * MIN }) } } });
  const r = await f.api.reportSeen({
    seen: [
      { slug: "eth", writtenAt: NOW0 - 3 * DAY, via: "view" }, // unknown version
      { slug: "nope", writtenAt: NOW0 - 10 * MIN, via: "view" }, // unknown project
      { slug: "other", writtenAt: "x", via: "view" }, // malformed
      { slug: "other", writtenAt: NOW0 - 10 * MIN, via: "scroll" }, // malformed via
      null,
      { slug: "eth", writtenAt: NOW0 - HOUR, via: "view" }, // older than the stored seen
      { slug: "__proto__", writtenAt: 1, via: "view" },
    ],
  });
  assert.deepEqual(r, { ok: true, recorded: 0, ignored: 7 });
  assert.equal(f.doc.projects.eth.seen.title, "Checkout redesign in review", "untouched");
  for (const bad of [undefined, null, {}, { seen: [] }, { seen: "x" }, { seen: Array.from({ length: 51 }, () => ({ slug: "eth", writtenAt: 1, via: "view" })) }]) {
    assert.deepEqual(await f.api.reportSeen(bad), { ok: false, error: "bad request" });
  }
});

test("a repeat report of the same version moves the time forward in memory; the file is written only for a first report, a new text or a step of 5 minutes", async () => {
  const f = fixture({ doc: { version: 2, projects: { eth: entryOf({ writtenAt: NOW0 - 10 * MIN }) } } });
  const report = (via = "view") => f.api.reportSeen({ seen: [{ slug: "eth", writtenAt: NOW0 - 10 * MIN, via }] });
  await report();
  assert.equal(f.saves, 1);
  f.now += 2 * MIN;
  assert.equal((await report()).recorded, 1);
  assert.equal(f.saves, 1, "two minutes later: memory only");
  assert.equal(f.doc.projects.eth.seen.seenAt, NOW0, "the file still has the first time");
  f.now += 4 * MIN; // 6 minutes after the stored time
  await report();
  assert.equal(f.saves, 2);
  assert.equal(f.doc.projects.eth.seen.seenAt, NOW0 + 6 * MIN);
});

test("AC-24 a report makes no model call and changes neither the fingerprint nor the throttle", async () => {
  const f = fixture({ activity: { eth: { events: [ev()], stamps: [] } } });
  await f.api.check();
  assert.equal(f.calls.length, 1);
  const stored = structuredClone(f.doc.projects.eth);
  f.now += 2 * MIN;
  await f.api.reportSeen({ seen: [{ slug: "eth", writtenAt: stored.writtenAt, via: "refresh" }] });
  assert.equal(f.calls.length, 1, "no call");
  const after = f.doc.projects.eth;
  assert.equal(after.fingerprint, stored.fingerprint);
  assert.equal(after.writtenAt, stored.writtenAt);
  assert.equal(after.failedAt, null);
  // still throttled: 15 minutes since the write, a changed input is not written early
  f.running = [row({ title: "A different title" })];
  f.now += 5 * MIN;
  await f.api.check();
  assert.equal(f.calls.length, 1);
  f.now += 10 * MIN;
  await f.api.check();
  assert.equal(f.calls.length, 2, "and written once the 15 minutes are over, as before the report");
});

test("a rewrite keeps what the owner saw and keeps the version it replaces, so a late report for that version still lands", async () => {
  const f = fixture({ activity: { eth: { events: [], stamps: [] } } });
  await f.api.check();
  const first = structuredClone(f.doc.projects.eth);
  await f.api.reportSeen({ seen: [{ slug: "eth", writtenAt: first.writtenAt, via: "view" }] });
  f.running = [row({ title: "Something new" })];
  f.now += 16 * MIN;
  f.answer = () => JSON.stringify({ title: "Second headline", summary: "Second short.", details: ["x"], phrases: {} });
  await f.api.check();
  const e = f.doc.projects.eth;
  assert.equal(e.title, "Second headline");
  assert.equal(e.seen.title, "File browser upgrade is under way", "the seen copy is the first text");
  assert.equal(e.priorText.writtenAt, first.writtenAt);
  assert.equal(e.priorText.title, first.title);
  // the page still showing the first version reports it now
  const r = await f.api.reportSeen({ seen: [{ slug: "eth", writtenAt: first.writtenAt, via: "view" }] });
  assert.equal(r.recorded, 1);
});

test("a stored file from before this feature (no seen, no priorText, no stamp) loads and is rewritten with the new prompt", async () => {
  const f = fixture({ doc: { version: 2, projects: { eth: entryOf({ writtenAt: NOW0 - DAY, fingerprint: "old" }) } } });
  await f.api.check();
  assert.equal(f.calls.length, 1);
  assert.equal(f.doc.projects.eth.priorText.title, "Old headline");
  assert.equal(f.doc.seenReportsSince, undefined);
});

test("a project activity reader that fails, or is absent, never stops a write: the project is written from what it has", async () => {
  const broken = fixture({ activity: () => { throw new Error("db down"); } });
  await broken.api.check();
  assert.equal(broken.calls.length, 1);
  assert.deepEqual(timelineLines(promptOf(broken)), []);
  assert.match(promptOf(broken), /nothing recorded in the last 14 days/);
  const bare = fixture({ noActivityReader: true });
  await bare.api.check();
  assert.equal(bare.calls.length, 1);
});

test("the activity is read once per pass for every project, and not at all when no project is due", async () => {
  let reads = 0;
  const f = fixture({ activity: () => (reads++, { eth: { events: [], stamps: [] } }) });
  await f.api.check();
  assert.equal(reads, 1);
  f.now += 2 * MIN; // inside the 15-minute throttle: not due, nothing read
  await f.api.check();
  assert.equal(reads, 1);
});

test("§6.1 paused work is in the Now block with when it was paused; pausing or resuming it makes the summary due", async () => {
  const paused = row({ key: "j9", jobId: "j9", title: "Split trading settings by market", status: "paused-by-you", pausedAt: NOW0 - 2 * HOUR, startedAt: NOW0 - DAY });
  const f = fixture({ running: [row(), paused] });
  await f.api.check();
  const p = promptOf(f);
  assert.match(p, /Paused by the owner:\n\s+- Dev · “Split trading settings by market” · paused 2 hours ago/);
  assert.doesNotMatch(p.split("Running tasks:")[1].split("Paused by the owner")[0], /Split trading/, "a paused task is not a running one");
  // resuming it (it leaves the paused list) is a change
  f.running = [row()];
  f.now += 16 * MIN;
  await f.api.check();
  assert.equal(f.calls.length, 2);
  assert.doesNotMatch(promptOf(f, 1), /Paused by the owner/);
});

test("a project with only paused work and a routine is written with the paused task in its prompt", async () => {
  const paused = row({ key: "j9", jobId: "j9", title: "Split trading settings", status: "paused-by-you", pausedAt: NOW0 - HOUR });
  const f = fixture({ running: [paused], scheduled: { eth: { routines: [{ id: "rt1", name: "Weekly check", cron: "0 9 * * 5", nextAt: NOW0 + 3 * HOUR, lastRun: null }], followups: [] } } });
  await f.api.check();
  assert.equal(f.calls.length, 1);
  assert.match(promptOf(f), /Paused by the owner:\n\s+- Dev · “Split trading settings” · paused 1 hour ago/);
});

// ---- review fix #1: a quiet project reaches the owner-activity refresh (AC-12, S14) ----
const steerEv = (over = {}) => ev({ kind: "steer", at: NOW0 - 10 * MIN, title: "Passkey login", sessionId: "ses_q", messageId: "msg_q", whileWorking: false, ...over });

test("#1 AC-12 a quiet project (nothing running, nothing scheduled) is written once the owner has written since its last write and the throttle is over — the turn ended before the throttle expired", async () => {
  const f = fixture({ activity: { eth: { events: [], stamps: [] } } });
  await f.api.check();
  assert.equal(f.calls.length, 1, "written while its task ran");
  // 5 minutes later the owner writes into a chat; a short reply comes back and the work is over: nothing is running any more
  f.running = [];
  f.now += 5 * MIN;
  f.activity = { eth: { events: [steerEv({ at: f.now })], stamps: [] } };
  f.now += 3 * MIN;
  await f.api.check();
  assert.equal(f.calls.length, 1, "inside the 15-minute throttle: not yet");
  f.now += 8 * MIN; // 16 minutes after the write
  await f.api.check();
  assert.equal(f.calls.length, 2, "past the throttle the recorded owner message makes the quiet project due");
  assert.match(timelineLines(promptOrigin(f, 1)).join("\n"), /you wrote to “Passkey login” after it had finished/);
  // and then it is quiet again: the same message does not write it a third time
  f.now += 40 * MIN;
  await f.api.check();
  assert.equal(f.calls.length, 2);
});

function promptOrigin(f, i) {
  return f.calls[i].instruction;
}

test("#1 a quiet project with no owner message since its last write is not written; owner activity older than the last write does not count; a project with no summary yet is written for any owner message in the window", async () => {
  const written = NOW0 - 20 * MIN;
  const stored = { version: 2, seenReportsSince: 1, projects: { eth: entryOf({ writtenAt: written, fingerprint: "old" }) } };
  const none = fixture({ running: [], doc: structuredClone(stored), activity: { eth: { events: [steerEv({ at: written - MIN })], stamps: [NOW0 - 5 * MIN] } } });
  await none.api.check();
  assert.equal(none.calls.length, 0, "nothing new from the owner (a job prompt's time is not the owner's)");
  const fresh = fixture({ running: [], doc: structuredClone(stored), activity: { eth: { events: [steerEv({ at: written + MIN })], stamps: [] } } });
  await fresh.api.check();
  assert.equal(fresh.calls.length, 1);
  const first = fixture({ running: [], activity: { eth: { events: [steerEv({ at: NOW0 - 3 * DAY })], stamps: [] } } });
  await first.api.check();
  assert.equal(first.calls.length, 1, "nothing stored yet: the owner's activity in the window gets it a first summary");
  const idle = fixture({ running: [], activity: { eth: { events: [], stamps: [NOW0 - HOUR] } } });
  await idle.api.check();
  assert.equal(idle.calls.length, 0, "a quiet project with no owner activity at all is still never summarised");
});

test("#1 S14 a quiet project with a paused task (nothing scheduled, nothing else) is written, and the paused task is in the prompt", async () => {
  const paused = row({ key: "j9", jobId: "j9", title: "Split trading settings", status: "paused-by-you", pausedAt: NOW0 - 2 * HOUR });
  const f = fixture({ running: [paused], doc: { version: 2, projects: { eth: entryOf({ writtenAt: NOW0 - 20 * MIN, fingerprint: "old" }) } } });
  await f.api.check();
  assert.equal(f.calls.length, 1);
  assert.match(promptOrigin(f, 0), /Paused by the owner:\n\s+- Dev · “Split trading settings” · paused 2 hours ago/);
});

test("#1 the refresh icon is unchanged: a quiet project with nothing of its own (only owner activity) is still refused", async () => {
  const quiet = fixture({ running: [], activity: { eth: { events: [steerEv()], stamps: [] } } });
  assert.equal((await quiet.api.refresh("eth")).ok, false);
  assert.equal(quiet.calls.length, 0);
});

// ---- review fix #2: the input cap never cuts the scheduled work or the last-seen baseline (AC-15 boundary) ----
const bigInput = (over = {}) => ({
  name: "Ethernal",
  overview: "B".repeat(600),
  running: Array.from({ length: 3 }, (_, i) => ({ n: i + 1, agent: "Dev", title: `Task ${i} ${"t".repeat(150)}`, line: "l".repeat(160), checklist: Array.from({ length: 10 }, (_, j) => ({ text: `Item ${j} ${"c".repeat(80)}`, done: false })), minutes: 5, branch: null, by: "you", stretch: "this" })),
  paused: [{ agent: "Dev", title: "P".repeat(100), pausedAt: NOW0 - HOUR }],
  decisions: ["Give the audio test more time? ".repeat(6)],
  timeline: Array.from({ length: 25 }, (_, i) => ({ n: i + 1, at: NOW0 - (i + 1) * 30 * MIN, kind: i % 2 ? "steer" : "task-ended", title: `Event ${i + 1} ${"e".repeat(80)}`, outcome: "done", inProject: "yes", sentence: "s".repeat(200), whileWorking: true, excerpt: "x".repeat(140), stretch: "this", after: i })),
  rhythm: { activeDays: 3, activeHoursPerDay: 5, stretchStartedAt: NOW0 - 14 * HOUR, previousStretchEndedAt: null },
  seen: { title: "T".repeat(80), short: "S".repeat(240), details: Array.from({ length: 5 }, (_, i) => `Seen bullet ${i} ${"d".repeat(120)}`), writtenAt: NOW0 - 3 * DAY, seenAt: NOW0 - 3 * DAY, via: "view" },
  seenState: "seen",
  newSince: Array.from({ length: 25 }, (_, i) => i + 1),
  routines: Array.from({ length: 10 }, (_, i) => ({ n: i + 1, name: `Routine ${i} ${"r".repeat(200)}`, cadence: "every day at 9:00", nextAt: NOW0 + (i + 1) * HOUR, lastRun: { id: `x${i}`, status: "done", title: "t".repeat(300) } })),
  followups: Array.from({ length: 10 }, (_, i) => ({ n: i + 1, label: `Follow ${i} ${"f".repeat(200)}`, chat: "c".repeat(200), cadence: "every day at 9:00", recurring: true, nextAt: NOW0 + (i + 1) * HOUR })),
  now: NOW0,
  ...over,
});
const dataBetween = (text) => text.slice(text.indexOf("<project-data>") + "<project-data>\n".length, text.indexOf("\n</project-data>"));

test("#2 AC-15 all 25 events new + a full schedule + a long seen text: the data fits the cap, the protected event lines are compacted, and the Now, scheduled and seen blocks are complete", () => {
  const input = bigInput();
  const { text } = buildPrompt(input);
  const data = dataBetween(text);
  assert.ok(data.length <= 8000, `data ${data.length}`);
  // the scheduled-work digest, whole: exactly what it is on its own
  const alone = dataBetween(buildPrompt(bigInput({ timeline: [], newSince: [], running: [], paused: [], decisions: [], seen: null, seenState: "never", overview: "" })).text);
  const sched = alone.slice(alone.indexOf("Routines of this project"), alone.indexOf("What the owner already saw"));
  assert.ok(sched.length > 3000, "a really full schedule");
  assert.ok(data.includes(sched), "the scheduled block is intact");
  // the seen block, whole, ending with every new event's id
  const ids = Array.from({ length: 25 }, (_, i) => `E${i + 1}`).join(", ");
  assert.ok(data.endsWith(`  New since the owner last saw it: ${ids}.`), "the last-seen block ends intact");
  for (const b of input.seen.details) assert.ok(data.includes(b), "seen bullets");
  assert.ok(data.includes(input.seen.short) && data.includes(input.seen.title));
  // the Now block
  assert.match(data, /Decisions waiting for the owner:\n\s+- Give the audio test more time\?/);
  assert.match(data, /T1: Dev · Task 0 /);
  assert.match(data, /Paused by the owner:/);
  // every new event is accounted for: listed (compacted, newest first, with its tag) or folded into the "not listed" line — and the newest is always listed
  const lines = data.split("\n").filter((l) => /^\s+E\d+ ·/.test(l));
  const folded = Number(/\((\d+) older events that are new since the owner last saw the summary are not listed\)/.exec(data)?.[1] ?? 0);
  assert.equal(lines.length + folded, 25);
  assert.ok(lines.length >= 10, `a good share of them stays: ${lines.length}`);
  assert.ok(lines.every((l) => /new since the owner last saw the summary/.test(l)));
  assert.match(lines[0], /^\s+E1 · /);
  assert.match(lines.at(-1), new RegExp(`^\\s+E${lines.length} · `), "the oldest ones are the ones folded");
});

test("#2 compaction goes in steps: lines are shortened before any is dropped; with the room really gone the OLDEST protected events collapse into one 'not listed' line and the newest stay", () => {
  const roomy = dataBetween(buildPrompt(bigInput({ routines: [], followups: [], running: bigInput().running.slice(0, 1), decisions: [], paused: [] })).text);
  const roomyLines = roomy.split("\n").filter((l) => /^\s+E\d+ ·/.test(l));
  assert.equal(roomyLines.length, 25);
  assert.ok(roomyLines.some((l) => l.includes("you wrote:")), "with room the excerpts stay");
  const tight = dataBetween(buildPrompt(bigInput()).text);
  const tightLines = tight.split("\n").filter((l) => /^\s+E\d+ ·/.test(l));
  assert.ok(Math.max(...tightLines.map((l) => l.length)) < Math.max(...roomyLines.map((l) => l.length)), "the lines were compacted");
  // an extreme case: very long seen text and decisions on top → events collapse, the rest stays whole
  const extreme = bigInput({ decisions: Array.from({ length: 8 }, (_, i) => `Decision ${i} ${"d".repeat(150)}`), questions: Array.from({ length: 8 }, (_, i) => `Question ${i} ${"q".repeat(110)}`) });
  const out = dataBetween(buildPrompt(extreme).text);
  assert.ok(out.length <= 8000, String(out.length));
  assert.match(out, /older events that are new since the owner last saw the summary are not listed/);
  assert.match(out, /E1 ·/);
  assert.ok(out.endsWith(`New since the owner last saw it: ${Array.from({ length: 25 }, (_, i) => `E${i + 1}`).join(", ")}.`));
  assert.match(out, /R10: /);
  assert.match(out, /S10: /);
});

test("#2 a normal input is untouched by the compaction (the lines are the full ones)", () => {
  const timeline = [
    { n: 1, at: NOW0 - 30 * MIN, kind: "steer", title: "Passkey login", whileWorking: true, excerpt: "fix the reset email bug first", stretch: "this", after: 0 },
    { n: 2, at: NOW0 - HOUR, kind: "task-ended", title: "Billing export", outcome: "done", inProject: "yes", sentence: "Its changes are in the project.", stretch: "this", after: 1 },
  ];
  const out = dataBetween(buildPrompt(bigInput({ routines: [], followups: [], running: [], paused: [], decisions: [], timeline, newSince: [1, 2] })).text);
  assert.match(out, /E1 · 30 minutes ago · this stretch · after it: 0 · new since the owner last saw the summary · you wrote to “Passkey login” while it was working · you wrote: “fix the reset email bug first”\n/);
  assert.match(out, /E2 · 1 hour ago · this stretch · after it: 1 · new since the owner last saw the summary · “Billing export” ended: done, in the project: yes — Its changes are in the project\.\n/);
  assert.doesNotMatch(out, /not listed/);
});

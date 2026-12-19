// goPinAsk.mjs: when work on a hand-picked OpenCode Go model stops on Go's limit, the box asks once and carries out the answer
// (docs/superpowers/specs/2026-12-18-pinned-go-model-at-limit-ask.md FR-001 … FR-008, FR-011). Expected values come from the spec's wording and rules.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildQuestion, createGoPinAsk, decideAnswer, episodeOf, isGoModel, shouldAsk, WAIT_LABEL } from "./goPinAsk.mjs";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 11, 18, 10, 5); // Fri 18 Dec 10:05 UTC
const MON = Date.UTC(2026, 11, 21, 0, 0); // Mon 21 Dec 00:00 UTC: Go's weekly reset
const GO = "opencode-go/gpt-6-luna";
const LIMIT = { limited: true, provider: "opencode-go", label: "OpenCode Go", resetsAt: MON, window: "weekly", source: "meter" };
const fmt = (ms) => `T${ms}`;

// ---- FR-001 the trigger ----

test("shouldAsk: a hand-picked Go model at a weekly or monthly limit more than 5 hours away asks; every other case doesn't", () => {
  assert.deepEqual(shouldAsk({ model: GO, handPicked: true, limit: LIMIT, now: NOW }), { ask: true, window: "weekly" });
  assert.deepEqual(shouldAsk({ model: GO, handPicked: true, limit: { ...LIMIT, window: "monthly", resetsAt: NOW + 20 * DAY }, now: NOW }), { ask: true, window: "monthly" });
  assert.deepEqual(shouldAsk({ model: GO, handPicked: true, limit: { ...LIMIT, resetsAt: NOW + 20 * DAY, window: null }, now: NOW }), { ask: true, window: "monthly" }, "a reset more than a week away can only be the monthly window");
  assert.equal(shouldAsk({ model: GO, handPicked: true, limit: { ...LIMIT, resetsAt: null, window: null }, now: NOW }).ask, true, "an unknown reset time still asks");

  assert.equal(shouldAsk({ model: GO, handPicked: false, limit: LIMIT, now: NOW }).ask, false, "Auto-routed work (#96) is not asked about");
  assert.equal(shouldAsk({ model: "openai/gpt-6.2-sol", handPicked: true, limit: { ...LIMIT, provider: "codex" }, now: NOW }).ask, false, "another provider's limit behaves as today");
  assert.equal(shouldAsk({ model: GO, handPicked: true, limit: { limited: false }, now: NOW }).ask, false);
  assert.equal(shouldAsk({ model: GO, handPicked: true, limit: { ...LIMIT, window: "session", resetsAt: NOW + 6 * HOUR }, now: NOW }).ask, false, "the 5-hour window never asks");
  assert.equal(shouldAsk({ model: GO, handPicked: true, limit: { ...LIMIT, resetsAt: NOW + 4 * HOUR }, now: NOW }).ask, false, "a reset 4 hours away waits as today");
  assert.equal(shouldAsk({ model: GO, handPicked: true, limit: { ...LIMIT, resetsAt: NOW + 5 * HOUR }, now: NOW }).ask, false, "exactly 5 hours is not more than 5 hours");
});

test("isGoModel / episodeOf", () => {
  assert.deepEqual([isGoModel(GO), isGoModel("anthropic/claude-sonnet-5-5"), isGoModel(null)], [true, false, false]);
  assert.equal(episodeOf(MON + 40_000), episodeOf(MON - 20_000), "a reset time read from the meter and from the refusal, seconds apart, is one episode");
  assert.notEqual(episodeOf(MON), episodeOf(MON + 7 * DAY));
  assert.equal(episodeOf(null), null);
});

// ---- FR-004 the card ----

const SUGG = [{ key: "anthropic/claude-sonnet-5-5", name: "Claude Sonnet 5.5" }, { key: "openai/gpt-6.2-sol", name: "GPT-6.2 Sol" }];
const card = (over = {}) => buildQuestion({ who: "@tech-lead", taskTitle: "plan the pricing page", project: "ronda", modelName: "GPT-6 Luna", window: "weekly", resetsAt: MON, suggestions: SUGG, formatTime: fmt, now: NOW, ...over });

test("buildQuestion: the wording and option order of FR-004; the first suggestion is recommended when the reset is more than 24 hours away", () => {
  const c = card();
  assert.equal(c.questions[0].question, `@tech-lead's task “plan the pricing page” (ronda) stopped: its model, OpenCode Go · GPT-6 Luna, is at Go's weekly limit until T${MON}. Run it on another model now, or wait?`);
  assert.deepEqual(c.questions[0].options.map((o) => o.label), ["Run it on Claude Sonnet 5.5 (Recommended)", "Run it on GPT-6.2 Sol", `Wait for the reset (T${MON})`]);
  assert.equal(c.questions[0].multiple, false);
  assert.deepEqual(c.choices, [{ label: "Run it on Claude Sonnet 5.5", model: "anthropic/claude-sonnet-5-5" }, { label: "Run it on GPT-6.2 Sol", model: "openai/gpt-6.2-sol" }]);
});

test("buildQuestion: a reset under 24 hours away recommends the wait; one suggestion gives two options; an unknown reset says so; a conversation is worded as one", () => {
  const soon = card({ resetsAt: NOW + 10 * HOUR, suggestions: [SUGG[0]] });
  assert.deepEqual(soon.questions[0].options.map((o) => o.label), ["Run it on Claude Sonnet 5.5", `Wait for the reset (T${NOW + 10 * HOUR}) (Recommended)`]);
  const unknown = card({ resetsAt: null, window: null });
  assert.match(unknown.questions[0].question, /is at Go's usage limit until Go's limit resets\. Run it on/);
  assert.equal(unknown.questions[0].options.at(-1).label, WAIT_LABEL);
  assert.equal(unknown.questions[0].options[0].label.endsWith("(Recommended)"), true);
  assert.match(card({ who: null }).questions[0].question, /^The task “plan the pricing page” \(ronda\) stopped/, "a task no agent owns");
  assert.equal(card({ conversation: true }).questions[0].question, `This conversation's model, OpenCode Go · GPT-6 Luna, is at Go's weekly limit until T${MON}. Continue on another model now, or wait?`);
});

// ---- FR-006 / FR-007 the answer ----

test("decideAnswer: a picked suggestion switches; the wait label (marked or not) waits; anything else is typed text", () => {
  const { choices, waitLabel } = card();
  const action = { choices, waitLabel };
  assert.deepEqual(decideAnswer(action, [["Run it on Claude Sonnet 5.5 (Recommended)"]]), { kind: "switch", model: "anthropic/claude-sonnet-5-5" });
  assert.deepEqual(decideAnswer(action, [["Run it on GPT-6.2 Sol"]]), { kind: "switch", model: "openai/gpt-6.2-sol" });
  assert.deepEqual(decideAnswer(action, [[waitLabel]]), { kind: "wait" });
  assert.deepEqual(decideAnswer(action, [[`${waitLabel} (Recommended)`]]), { kind: "wait" });
  assert.deepEqual(decideAnswer(action, [["gpt 6.2 mini"]]), { kind: "typed", text: "gpt 6.2 mini" });
});

// ---- the engine ----

function rig() {
  const calls = { captured: [], switched: [], logs: [], warns: [] };
  const state = {
    now: NOW,
    limit: { ...LIMIT },
    work: "stopped",
    suggestions: ["opencode-go/kimi-k3", "anthropic/claude-sonnet-5-5", "openai/gpt-6.2-sol", "google/gemini-4"],
    resolve: async (t) => {
      throw new Error(`No model matched "${t}". Closest models: openai/gpt-6.2-sol.`);
    },
    switchResult: { ok: true },
    capture: null,
  };
  const questions = {
    captureBox: async (spec) => {
      if (state.capture) return state.capture;
      calls.captured.push(spec);
      const dup = calls.captured.slice(0, -1).some((c) => c.action.work.id === spec.action.work.id && c.action.episode === spec.action.episode);
      return dup ? { created: false, id: "sq_1" } : { created: true, id: "sq_1" };
    },
  };
  const names = { [GO]: "GPT-6 Luna", "anthropic/claude-sonnet-5-5": "Claude Sonnet 5.5", "openai/gpt-6.2-sol": "GPT-6.2 Sol" };
  const go = createGoPinAsk({
    questions,
    limitOfModel: () => state.limit,
    suggest: async () => state.suggestions,
    nameOf: (k) => names[k] ?? k.split("/")[1],
    resolveModel: (t) => state.resolve(t),
    switchers: {
      job: async (id, m) => (calls.switched.push(["job", id, m]), state.switchResult),
      row: async (id, m) => (calls.switched.push(["row", id, m]), state.switchResult),
      chat: async (id, m) => (calls.switched.push(["chat", id, m]), state.switchResult),
    },
    workState: async () => state.work,
    formatTime: fmt,
    now: () => state.now,
    log: { info: (l) => calls.logs.push(l), warn: (l) => calls.warns.push(l) },
  });
  return { go, calls, state };
}

const WORK = (over = {}) => ({
  work: { kind: "job", id: "job_1" },
  model: GO,
  handPicked: true,
  limit: LIMIT,
  who: "@tech-lead",
  agentSlug: "tech-lead",
  agentName: "Tech lead",
  taskTitle: "plan the pricing page",
  project: "ronda",
  owner: { kind: "job", jobId: "job_1" },
  rootJobId: "job_1",
  jobId: "job_1",
  parentSessionID: "ses_parent",
  ...over,
});

test("ask: stores ONE box-written question with Auto's choices minus every Go model, the work and the episode; a repeat in the same episode adds none", async () => {
  const r = rig();
  const first = await r.go.ask(WORK());
  assert.deepEqual([first.asked, first.id], [true, "sq_1"]);
  const [spec] = r.calls.captured;
  assert.deepEqual(spec.action.suggestions, ["anthropic/claude-sonnet-5-5", "openai/gpt-6.2-sol"], "the Go model is left out and at most two are offered");
  assert.deepEqual([spec.action.kind, spec.action.provider, spec.action.work, spec.action.episode, spec.action.model], ["switch-model", "opencode-go", { kind: "job", id: "job_1" }, episodeOf(MON), GO]);
  assert.deepEqual([spec.agentSlug, spec.project, spec.parentSessionID, spec.rootJobId], ["tech-lead", "ronda", "ses_parent", "job_1"]);
  assert.match(spec.questions[0].question, /^@tech-lead's task “plan the pricing page” \(ronda\) stopped/);
  assert.ok(r.calls.logs.some((l) => /^\[go-pin-ask\] work=job:job_1 episode=2026-12-21T00:00:00.000Z created/.test(l)));

  const again = await r.go.ask(WORK());
  assert.deepEqual([again.asked, again.why], [false, "already asked in this episode"]);
  assert.equal(r.calls.logs.filter((l) => /created/.test(l)).length, 1, "one log line per question created");
});

test("ask: no question for Auto-routed work, another provider, a reset 4 hours away, or when no other model can run the work", async () => {
  const r = rig();
  assert.equal((await r.go.ask(WORK({ handPicked: false }))).asked, false);
  assert.equal((await r.go.ask(WORK({ model: "openai/gpt-6.2-sol" }))).asked, false);
  assert.equal((await r.go.ask(WORK({ limit: { ...LIMIT, resetsAt: NOW + 4 * HOUR } }))).asked, false);
  r.state.suggestions = ["opencode-go/kimi-k3"];
  const none = await r.go.ask(WORK());
  assert.deepEqual([none.asked, none.why], [false, "no other model can run the work"]);
  assert.equal(r.calls.captured.length, 0);
});

test("ask: a store failure or a failing suggestion read is a warning, never a throw, and nothing is asked", async () => {
  const stored = rig();
  stored.state.capture = { created: false, error: "Couldn't read the saved questions" };
  assert.equal((await stored.go.ask(WORK())).asked, false);
  assert.ok(stored.calls.warns.some((w) => /Couldn't read the saved questions/.test(w)));

  const suggesting = rig();
  suggesting.state.suggestions = null; // the suggestion read answered nothing usable
  assert.equal((await suggesting.go.ask(WORK())).asked, false);
  assert.ok(suggesting.calls.warns.length > 0);
});

const Q = async (r, work = WORK()) => {
  await r.go.ask(work);
  return { action: r.calls.captured.at(-1).action };
};

test("carryOut: picking a suggestion continues THAT work on that model and nothing else", async () => {
  const r = rig();
  const q = await Q(r);
  const out = await r.go.carryOut(q, [["Run it on Claude Sonnet 5.5 (Recommended)"]]);
  assert.deepEqual(out, { ok: true, delivery: "continue" });
  assert.deepEqual(r.calls.switched, [["job", "job_1", "anthropic/claude-sonnet-5-5"]]);
  assert.ok(r.calls.logs.some((l) => /answered-switch to=anthropic\/claude-sonnet-5-5/.test(l)));
  const row = rig();
  await row.go.carryOut(await Q(row, WORK({ work: { kind: "row", id: "dsp_1" } })), [["Run it on GPT-6.2 Sol"]]);
  assert.deepEqual(row.calls.switched, [["row", "dsp_1", "openai/gpt-6.2-sol"]]);
});

test("carryOut: wait changes nothing and launches nothing", async () => {
  const r = rig();
  const q = await Q(r);
  assert.deepEqual(await r.go.carryOut(q, [[q.action.waitLabel]]), { ok: true, delivery: "none" });
  assert.deepEqual(r.calls.switched, []);
  assert.ok(r.calls.logs.some((l) => /answered-wait/.test(l)));
});

test("carryOut: a typed name is matched against the usable models; no match, or a Go model, is refused with a sentence and launches nothing (US-4)", async () => {
  const r = rig();
  const q = await Q(r);
  const none = await r.go.carryOut(q, [["gpt 9"]]);
  assert.deepEqual(none, { ok: false, error: 'No model matched "gpt 9". Closest models: openai/gpt-6.2-sol.' });
  r.state.resolve = async () => "opencode-go/kimi-k3";
  const go = await r.go.carryOut(q, [["kimi"]]);
  assert.equal(go.ok, false);
  assert.match(go.error, /kimi-k3 is on OpenCode Go too/);
  assert.deepEqual(r.calls.switched, []);
  r.state.resolve = async () => "openai/gpt-6.2-sol";
  assert.equal((await r.go.carryOut(q, [["gpt 6.2 sol"]])).ok, true);
  assert.deepEqual(r.calls.switched, [["job", "job_1", "openai/gpt-6.2-sol"]]);
});

test("carryOut: after Go's limit reset, or once the work ran again, a model answer is refused and nothing is launched twice", async () => {
  const r = rig();
  const q = await Q(r);
  r.state.limit = { limited: false, roomAt: NOW + 1 };
  const reset = await r.go.carryOut(q, [["Run it on Claude Sonnet 5.5"]]);
  assert.deepEqual(reset, { ok: false, error: "Go's limit has reset; this task is running on its own model again." });
  r.state.limit = { ...LIMIT };
  r.state.now = MON + 1; // the stored reset time passed, no fresh meter reading
  assert.equal((await r.go.carryOut(q, [["Run it on Claude Sonnet 5.5"]])).ok, false);
  r.state.now = NOW;
  r.state.work = "moved-on";
  assert.equal((await r.go.carryOut(q, [["Run it on Claude Sonnet 5.5"]])).ok, false);
  r.state.work = "gone";
  assert.deepEqual(await r.go.carryOut(q, [["Run it on Claude Sonnet 5.5"]]), { ok: false, error: "That task no longer exists; ask in a chat instead." });
  assert.deepEqual(r.calls.switched, []);
  r.state.work = "stopped"; // (the refusals left nothing behind: the same answer works while the work is stopped on the limit)
  assert.equal((await r.go.carryOut(q, [["Run it on Claude Sonnet 5.5"]])).ok, true);
});

test("carryOut: a launch the box refuses leaves its sentence for the card; an unexpected error is logged and the card gets a plain sentence, never the raw error", async () => {
  const r = rig();
  const q = await Q(r);
  r.state.switchResult = { ok: false, error: "GPT-6.2 Sol can't run tasks right now: unticked in Models" };
  assert.deepEqual(await r.go.carryOut(q, [["Run it on GPT-6.2 Sol"]]), { ok: false, error: "GPT-6.2 Sol can't run tasks right now: unticked in Models" });
  r.state.switchResult = null;
  r.state.work = "stopped";
  const warns = [];
  const boom = createGoPinAsk({
    questions: {},
    limitOfModel: () => LIMIT,
    suggest: async () => [],
    nameOf: (k) => k,
    resolveModel: async (t) => t,
    switchers: {
      job: async () => {
        throw new Error("ECONNREFUSED /home/dev/secret/path");
      },
    },
    workState: async () => "stopped",
    formatTime: fmt,
    now: () => NOW,
    log: { info: () => {}, warn: (l) => warns.push(l) },
  });
  const out = await boom.carryOut(q, [["Run it on GPT-6.2 Sol"]]);
  assert.equal(out.ok, false);
  assert.doesNotMatch(out.error, /ECONNREFUSED|secret/);
  assert.ok(warns.some((w) => /ECONNREFUSED/.test(w)));
});

test("stale: the question lapses when a fresh reading says Go has room, the stored reset time passed, or the work ran again; no reading keeps it", async () => {
  const r = rig();
  const q = await Q(r);
  assert.equal(await r.go.stale(q), null);
  r.state.limit = { limited: false }; // no reading is not room (a restart loses the in-memory fact)
  assert.equal(await r.go.stale(q), null);
  r.state.limit = { limited: false, roomAt: NOW };
  assert.equal(await r.go.stale(q), "Go's limit has reset");
  r.state.limit = { ...LIMIT };
  r.state.now = MON;
  assert.equal(await r.go.stale(q), "Go's limit has reset");
  r.state.now = NOW;
  r.state.work = "moved-on";
  assert.equal(await r.go.stale(q), "The task ran again on its own");
  assert.ok(r.calls.logs.some((l) => /lapsed/.test(l)));
});

// ---- a conversation (US-5 / AC10) ----

const CHAT = (over = {}) => WORK({ work: { kind: "chat", id: "ses_chat" }, conversation: true, who: null, taskTitle: "", owner: { kind: "chat" }, rootJobId: "", jobId: "", parentSessionID: "ses_chat", agentSlug: null, agentName: "Manta", ...over });

test("ask: a conversation gets the conversation wording, the same options, and is owned by its chat (so the card shows in its transcript)", async () => {
  const r = rig();
  assert.equal((await r.go.ask(CHAT())).asked, true);
  const spec = r.calls.captured[0];
  assert.equal(spec.questions[0].question, `This conversation's model, OpenCode Go · GPT-6 Luna, is at Go's weekly limit until T${MON}. Continue on another model now, or wait?`);
  assert.deepEqual(spec.questions[0].options.map((o) => o.label), ["Run it on Claude Sonnet 5.5 (Recommended)", "Run it on GPT-6.2 Sol", `Wait for the reset (T${MON})`]);
  assert.deepEqual([spec.owner, spec.parentSessionID, spec.action.work], [{ kind: "chat" }, "ses_chat", { kind: "chat", id: "ses_chat" }]);
});

test("carryOut: picking a model for a conversation continues THAT conversation on it; its refusals speak of the conversation", async () => {
  const r = rig();
  const q = await Q(r, CHAT());
  assert.deepEqual(await r.go.carryOut(q, [["Run it on GPT-6.2 Sol"]]), { ok: true, delivery: "continue" });
  assert.deepEqual(r.calls.switched, [["chat", "ses_chat", "openai/gpt-6.2-sol"]]);
  r.calls.switched.length = 0;
  r.state.limit = { limited: false, roomAt: NOW + 1 };
  assert.deepEqual(await r.go.carryOut(q, [["Run it on GPT-6.2 Sol"]]), { ok: false, error: "Go's limit has reset; this conversation can run on its own model again." });
  r.state.limit = { ...LIMIT };
  r.state.work = "moved-on";
  assert.deepEqual(await r.go.carryOut(q, [["Run it on GPT-6.2 Sol"]]), { ok: false, error: "This conversation is already running again; nothing was sent." });
  r.state.work = "gone";
  assert.deepEqual(await r.go.carryOut(q, [["Run it on GPT-6.2 Sol"]]), { ok: false, error: "That conversation no longer exists." });
  assert.deepEqual(r.calls.switched, []);
});

test("stale: a conversation's question lapses with the conversation's own words", async () => {
  const r = rig();
  const q = await Q(r, CHAT());
  r.state.work = "moved-on";
  assert.equal(await r.go.stale(q), "The conversation ran again on its own");
});

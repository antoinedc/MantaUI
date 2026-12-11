import { test } from "node:test";
import assert from "node:assert/strict";
import { createModelPass, estimateTokens, MODEL_CAPS, parseAnswer, resolveAnswer, splitWindows, TOPIC_WORK_TYPE, topicListLines, targetTopics, buildPrompt } from "./modelPass.mjs";

const msgs = (n, from = 1) => Array.from({ length: n }, (_, i) => ({ id: `msg_${from + i}`, text: `message ${from + i}`, answer: "ok" }));
const WRITER = { providerID: "p", modelID: "cheap" };

function rig({ replies, caps, budget, writer = WRITER, day = 0 } = {}) {
  const calls = [];
  const added = [];
  const booked = [];
  let inFlight = 0;
  let maxInFlight = 0;
  let usedToday = day;
  const queue = [...(replies ?? [])];
  const pass = createModelPass({
    resolveWriter: async () => writer,
    generate: async (a) => {
      calls.push(a);
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      const next = queue.length ? queue.shift() : (a2) => a2;
      const reply = typeof next === "function" ? next(a) : next;
      if (reply instanceof Error) throw reply;
      return reply;
    },
    budget: budget === undefined ? { check: async () => ({ ok: true }), record: async (x) => void booked.push(x) } : budget,
    ledger: { usage: () => ({ calls: usedToday }), add: (d, u) => { usedToday += u.calls; added.push([d, u]); } },
    caps: { ...MODEL_CAPS, ...caps },
    now: () => Date.UTC(2026, 11, 10, 12),
  });
  return { pass, calls, added, booked, maxInFlight: () => maxInFlight };
}
const ok = (topics, plainChat = []) => JSON.stringify({ topics, plainChat });
const topic = (title, ids) => ({ title, messageIds: ids, whereItStood: "stood", conclusionOrNull: null });

test("the caps are exactly the ones the brief fixes", () => {
  assert.deepEqual({ ...MODEL_CAPS }, { messagesPerCall: 60, windowsPerUnit: 6, outputTokensPerCall: 2000, callsPerRun: 80, inputTokensPerRun: 500_000, outputTokensPerRun: 100_000, callsPerDay: 100, concurrency: 2, timeoutMs: 90_000, invalidRetries: 1 });
});

test("an answer is validated: fenced JSON passes; extra top-level keys, too many topics, a bad shape or prose do not; extra entry keys are dropped", () => {
  assert.ok(parseAnswer(ok([topic("A", ["m1"])])));
  assert.ok(parseAnswer(`\`\`\`json\n${ok([topic("A", ["m1"])])}\n\`\`\``));
  assert.equal(parseAnswer("Sure! Here you go"), null);
  assert.ok(parseAnswer(`Here is the sorting: ${ok([topic("A", ["m1"])])} Hope that helps.`), "a sentence around the JSON is tolerated");
  const why = {};
  assert.equal(parseAnswer(ok(Array.from({ length: 13 }, (_, i) => topic(`T${i}`, ["m1"]))), why), null);
  assert.match(why.reason, /topics must NOT have more than 12 items/);
  const cut = resolveAnswer(parseAnswer(ok([{ title: "word ".repeat(40), messageIds: ["m1"], whereItStood: "y".repeat(900), conclusionOrNull: "z".repeat(900) }])), msgs(1));
  assert.ok(cut.topics[0].title.length <= 80 && cut.topics[0].whereItStood.length <= 400 && cut.topics[0].conclusion.length <= 400, "every field ends within its limit");
  const topExtra = {};
  assert.equal(parseAnswer(JSON.stringify({ topics: [], plainChat: [], extra: 1 }), topExtra), null);
  assert.match(topExtra.reason, /must NOT have additional properties \(the key "extra"\)/, "the refusal names the exact key");
  assert.equal(parseAnswer(ok(Array.from({ length: 13 }, (_, i) => topic(`T${i}`, ["m1"])))), null, "at most 12 topics");
  assert.ok(parseAnswer(ok([topic("x".repeat(81), ["m1"])])), "a long title is accepted here and cut to 80 when the answer is resolved");
  assert.equal(parseAnswer(ok([{ title: "A", messageIds: [] }])), null, "a topic needs a message");
});

test("ids the input never had are dropped; a message named twice stays in the first topic; an unmentioned message is plain chat", () => {
  const window = msgs(4);
  const r = resolveAnswer(JSON.parse(ok([topic("A", ["m1", "m2", "m9"]), topic("B", ["m2", "m3"])], ["m3", "m1"])), window);
  assert.deepEqual(r.topics.map((t) => [t.title, t.messageIds]), [["A", ["msg_1", "msg_2"]], ["B", ["msg_3"]]]);
  assert.deepEqual(r.plainChat, ["msg_4"]);
});

test("a unit is cut into windows of 60 messages; beyond 6 windows the oldest messages are left for the 'earlier' topic", () => {
  assert.equal(splitWindows(msgs(60)).windows.length, 1);
  assert.equal(splitWindows(msgs(61)).windows.length, 2);
  const big = splitWindows(msgs(400));
  assert.equal(big.windows.length, 6);
  assert.ok(big.windows.every((w) => w.length === 60));
  assert.equal(big.earlier.length, 40);
  assert.equal(big.earlier[0].id, "msg_1");
  assert.equal(big.windows[0][0].id, "msg_41", "the newest 360 go to the model");
});

test("with no writer nothing is called, and the reason is given", async () => {
  const r = rig({ writer: null });
  const out = await r.pass.runUnit({ title: "t", messages: msgs(5), groups: [] });
  assert.deepEqual([out.ok, out.reason, r.calls.length], [false, "no writer", 0]);
});

test("the background-work setting is asked first: a refusal means zero calls", async () => {
  const asked = [];
  const r = rig({ budget: { check: async (a) => (asked.push(a), { ok: false, reason: "off" }), record: async () => {} } });
  const out = await r.pass.runUnit({ title: "t", messages: msgs(5), groups: [] });
  assert.deepEqual([out.ok, out.reason, r.calls.length], [false, "background budget: off", 0]);
  assert.deepEqual(asked, [{ workType: TOPIC_WORK_TYPE, model: WRITER, resort: false }]);
});

test("a good answer is returned, every call is booked on the budget and on the day ledger", async () => {
  const r = rig({ replies: [ok([topic("Login bug", ["m1", "m2"]), topic("Pricing", ["m3"])], ["m4"])] });
  const out = await r.pass.runUnit({ title: "Envie", messages: msgs(4), groups: [{ requests: ["Fix login"], jobs: ["job one"], branches: ["fix-login"], messageIds: ["msg_1"] }], backgroundCount: 7 });
  assert.equal(out.ok, true);
  assert.deepEqual(out.topics.map((t) => [t.title, t.messageIds]), [["Login bug", ["msg_1", "msg_2"]], ["Pricing", ["msg_3"]]]);
  assert.deepEqual(out.plainChat, ["msg_4"]);
  assert.equal(out.usage.calls, 1);
  assert.equal(r.booked.length, 1);
  assert.equal(r.booked[0].workType, TOPIC_WORK_TYPE);
  assert.equal(r.booked[0].inLedger, false);
  assert.equal(r.added[0][0], "2026-12-10");
  const prompt = r.calls[0].instruction;
  assert.match(prompt, /Conversation title: Envie/);
  assert.match(prompt, /requests: Fix login; jobs: job one; branches: fix-login; messages: m1/);
  assert.match(prompt, /7 other message\(s\)/);
  assert.deepEqual(r.calls[0].model, WRITER);
});

test("an invalid answer is asked for once more; a second invalid answer fails the unit and no partial result is returned", async () => {
  const again = rig({ replies: ["not json", ok([topic("A", ["m1"])])] });
  const o1 = await again.pass.runUnit({ title: "t", messages: msgs(3), groups: [] });
  assert.equal(o1.ok, true);
  assert.equal(again.calls.length, 2);
  const bad = rig({ replies: ["nope", "still nope"] });
  const o2 = await bad.pass.runUnit({ title: "t", messages: msgs(3), groups: [] });
  assert.deepEqual([o2.ok, bad.calls.length], [false, 2]);
  assert.match(o2.reason, /^model failed: invalid answer \(not JSON/);
  const thrown = rig({ replies: [new Error("seat refused"), new Error("seat refused")] });
  const o3 = await thrown.pass.runUnit({ title: "t", messages: msgs(3), groups: [] });
  assert.match(o3.reason, /model failed: seat refused/);
});

test("the retry says what was wrong with the answer it refused; the first call's prompt is unchanged", async () => {
  const r = rig({ replies: [JSON.stringify({ topics: [topic("A", ["m1"])], plainChat: [], summary: "x" }), ok([topic("A", ["m1"])])] });
  const out = await r.pass.runUnit({ title: "t", messages: msgs(3), groups: [] });
  assert.equal(out.ok, true);
  assert.equal(r.calls.length, 2);
  const [first, second] = r.calls.map((c) => c.instruction);
  assert.doesNotMatch(first, /previous answer was refused/);
  assert.equal(second, `${first}\nYour previous answer was refused: ${"answer must NOT have additional properties (the key \"summary\")"}. Answer again in exactly the format above, with at most 12 entries.`);

  const thirteen = rig({ replies: [ok(Array.from({ length: 13 }, (_, i) => topic(`T${i}`, ["m1"]))), ok([topic("A", ["m1"])])] });
  await thirteen.pass.runUnit({ title: "t", messages: msgs(3), groups: [] });
  assert.match(thirteen.calls[1].instruction, /Your previous answer was refused: \/topics must NOT have more than 12 items\. Answer again/);

  const notJson = rig({ replies: ["nope", ok([topic("A", ["m1"])])] });
  await notJson.pass.runUnit({ title: "t", messages: msgs(3), groups: [] });
  assert.match(notJson.calls[1].instruction, /previous answer was refused: not JSON/);

  const thrown = rig({ replies: [new Error("seat 503"), ok([topic("A", ["m1"])])] });
  await thrown.pass.runUnit({ title: "t", messages: msgs(3), groups: [] });
  assert.equal(thrown.calls[1].instruction, thrown.calls[0].instruction, "a service error is not an answer: the same prompt again");
});

test("the keys dropped from entries are counted by name and logged once per name", async () => {
  const logs = [];
  const pass = createModelPass({
    resolveWriter: async () => WRITER,
    generate: async () => ok([{ ...topic("A", ["m1"]), confidence: 1 }]),
    budget: null,
    ledger: { usage: () => ({ calls: 0 }), add: () => {} },
    log: (...a) => logs.push(a.join(" ")),
    now: () => Date.UTC(2026, 11, 10, 12),
  });
  await pass.runUnit({ title: "t", messages: msgs(3), groups: [] });
  await pass.runUnit({ title: "t", messages: msgs(3), groups: [] });
  assert.deepEqual(pass.droppedKeys(), { confidence: 2 });
  assert.equal(logs.filter((l) => /confidence/.test(l)).length, 1);
});

test("an answer longer than 2,000 estimated tokens is refused", async () => {
  const long = ok([{ title: "A", messageIds: ["m1"], whereItStood: "x".repeat(400) }], []) + " ".repeat(MODEL_CAPS.outputTokensPerCall * 4 + 10);
  assert.ok(estimateTokens(long) > MODEL_CAPS.outputTokensPerCall);
  const r = rig({ replies: [long, long] });
  const out = await r.pass.runUnit({ title: "t", messages: msgs(3), groups: [] });
  assert.equal(out.ok, false);
  assert.match(out.reason, /output limit/);
});

test("a long unit is read in windows of 60, one after the other: each window is shown the topics found so far and a topic that crosses a boundary stays one", async () => {
  const cont = (n, ids, extra = {}) => ({ continues: `T${n}`, messageIds: ids, whereItStood: "later", conclusionOrNull: null, ...extra });
  const r = rig({ replies: [ok([topic("Login bug", ["m1", "m2"]), topic("Pricing", ["m3"])]), ok([cont(1, ["m1"]), topic("Other", ["m2"])]), ok([cont(1, ["m1"], { conclusionOrNull: "fixed and shipped" }), cont(3, ["m2"])])] });
  const out = await r.pass.runUnit({ title: "t", messages: msgs(150), groups: [] });
  assert.equal(out.ok, true);
  assert.equal(out.windows, 3);
  assert.equal(r.calls.length, 3);
  assert.equal(r.maxInFlight(), 1, "the windows of one unit never run in parallel");
  assert.doesNotMatch(r.calls[0].instruction, /already found/, "the first window has nothing to continue");
  assert.match(r.calls[1].instruction, /already found[^\n]*\nT1: Login bug — stood\nT2: Pricing — stood\n/);
  assert.match(r.calls[2].instruction, /T3: Other/, "a topic opened in window 2 is listed to window 3");
  assert.deepEqual(out.topics.map((t) => [t.title, t.messageIds.length, t.conclusion]), [["Login bug", 4, "fixed and shipped"], ["Pricing", 1, null], ["Other", 2, null]]);
  assert.deepEqual(out.topics[0].messageIds, ["msg_1", "msg_2", "msg_61", "msg_121"]);
});

test("a later window's word on whether a topic had ended replaces the earlier one; a topic it does not touch keeps its own", async () => {
  const ended = { title: "Done thing", messageIds: ["m1"], whereItStood: "w", conclusionOrNull: "shipped" };
  const r = rig({ replies: [ok([ended, topic("Open thing", ["m2"])]), ok([{ continues: "T2", messageIds: ["m1"], conclusionOrNull: null }])] });
  const out = await r.pass.runUnit({ title: "t", messages: msgs(70), groups: [] });
  assert.deepEqual(out.topics.map((t) => [t.title, t.conclusion]), [["Done thing", "shipped"], ["Open thing", null]]);
});

test("a topic number the window was not shown is an invalid answer (asked again once); the list shows the 40 most recently touched topics under their own numbers", async () => {
  const bad = rig({ replies: [ok([topic("A", ["m1"])]), ok([{ continues: "T7", messageIds: ["m1"] }]), ok([{ continues: "T1", messageIds: ["m1"] }])] });
  const out = await bad.pass.runUnit({ title: "t", messages: msgs(70), groups: [] });
  assert.equal(out.ok, true);
  assert.equal(bad.calls.length, 3, "the unknown T7 cost one retry");
  assert.deepEqual(out.topics.map((t) => t.messageIds.length), [2]);

  const many = Array.from({ length: 45 }, (_, i) => ({ title: `Topic ${i + 1}`, messageIds: [`m${(i % 12) + 1}`] }));
  const lines = topicListLines(many.map((t, i) => ({ ...t, whereItStood: "", conclusion: null, touchedAt: i === 0 ? 100 : i })));
  assert.equal(lines.length, 40);
  assert.equal(lines[0], "T1: Topic 1", "the first topic was touched last, so it stays listed, under its own number");
  assert.equal(lines.at(-1), "T45: Topic 45");
  assert.ok(!lines.some((l) => l.startsWith("T2:")), "the least recently touched ones are left out");
});

test("an unknown key inside an entry is dropped: the answer resolves the same as without it, and the key's name is reported", () => {
  const clean = ok([topic("A", ["m1", "m2"]), topic("B", ["m3"])], ["m4"]);
  const noisy = ok([{ ...topic("A", ["m1", "m2"]), confidence: 0.9 }, { ...topic("B", ["m3"]), notes: "x", confidence: 1 }], ["m4"]);
  const why = {};
  const a = parseAnswer(noisy, why);
  assert.ok(a, "an extra key in an entry no longer refuses the answer");
  assert.deepEqual(resolveAnswer(a, msgs(4)), resolveAnswer(parseAnswer(clean), msgs(4)));
  assert.deepEqual(why.dropped, ["confidence", "notes", "confidence"]);
  assert.deepEqual(parseAnswer(clean, {}).topics, JSON.parse(clean).topics, "a clean answer is passed through as it is");
});

test("everything else stays strict next to the tolerance: 13 topics, an entry with no message, an unknown id shape, a bad continues, a non-object entry", () => {
  assert.equal(parseAnswer(ok(Array.from({ length: 13 }, (_, i) => ({ ...topic(`T${i}`, ["m1"]), extra: 1 })))), null, "13 topics are refused even when entries carry extra keys");
  assert.equal(parseAnswer(ok([{ title: "A", messageIds: [], extra: 1 }])), null);
  assert.equal(parseAnswer(ok([{ title: "A", messageIds: ["m".repeat(13)], extra: 1 }])), null);
  assert.equal(parseAnswer(ok([{ continues: "T9", messageIds: ["m1"], extra: 1 }]), {}, 2), null);
  assert.equal(parseAnswer(ok(["A"])), null);
  assert.equal(parseAnswer(JSON.stringify({ topics: [{ ...topic("A", ["m1"]), extra: 1 }], plainChat: [], more: 1 })), null, "a top-level extra key still refuses");
});

test("an answer entry has a title (new topic) or `continues` (an earlier one), never neither; with both it is read as `continues` when that T is listed, else as `title`", () => {
  assert.ok(parseAnswer(ok([{ continues: "T1", messageIds: ["m1"] }]), {}, 1));
  const why = {};
  const both = parseAnswer(ok([{ title: "A", continues: "T1", messageIds: ["m1"] }]), why, 1);
  assert.deepEqual(both.topics, [{ continues: "T1", messageIds: ["m1"] }], "both, T1 listed: the entry continues T1");
  assert.deepEqual(resolveAnswer(both, msgs(1)).topics.map((t) => [t.title, t.continues]), [[undefined, 0]]);
  const bothBad = parseAnswer(ok([{ title: "A", continues: "T5", messageIds: ["m1"] }]), {}, 1);
  assert.deepEqual(bothBad.topics, [{ title: "A", messageIds: ["m1"] }], "both, T5 not listed: the entry is a new topic");
  assert.deepEqual(parseAnswer(ok([{ title: "A", continues: "later", messageIds: ["m1"] }]), {}, 1).topics, [{ title: "A", messageIds: ["m1"] }]);
  assert.deepEqual(parseAnswer(ok([{ title: "A", continues: "T1", messageIds: ["m1"] }]), {}, 0).topics, [{ title: "A", messageIds: ["m1"] }], "nothing to continue yet: a new topic");
  assert.equal(parseAnswer(ok([{ messageIds: ["m1"] }])), null);
  assert.equal(parseAnswer(ok([{ continues: "topic one", messageIds: ["m1"] }]), {}, 1), null);
  assert.equal(parseAnswer(ok([{ continues: "T2", messageIds: ["m1"] }]), why, 1), null);
  assert.match(why.reason, /T2 is not one of the topics listed/);
  assert.equal(parseAnswer(ok([{ continues: "T1", messageIds: ["m1"] }]))?.topics.length, undefined, "with no earlier topic, nothing can be continued");
});

test("a unit beyond 6 windows sends the newest 360 messages and hands the older ones back as 'earlier'", async () => {
  const r = rig({ replies: Array.from({ length: 6 }, () => ok([topic("T", ["m1"])])) });
  const out = await r.pass.runUnit({ title: "t", messages: msgs(400), groups: [] });
  assert.equal(r.calls.length, 6);
  assert.equal(out.earlier.length, 40);
});

test("a cap that would not hold the whole unit refuses it before any call: calls per run, calls per day, input tokens per run, output tokens per run", async () => {
  const perRun = rig({ caps: { callsPerRun: 2 } });
  assert.equal((await perRun.pass.runUnit({ title: "t", messages: msgs(150), groups: [] })).reason, "cost cap: calls per run");
  assert.equal(perRun.calls.length, 0, "nothing was called for a unit that would be cut off");

  const perDay = rig({ day: 99 });
  assert.equal((await perDay.pass.runUnit({ title: "t", messages: msgs(70), groups: [] })).reason, "cost cap: calls per day");
  assert.equal(perDay.calls.length, 0);

  const input = rig({ caps: { inputTokensPerRun: 50 } });
  assert.equal((await input.pass.runUnit({ title: "t", messages: msgs(10), groups: [] })).reason, "cost cap: input tokens per run");

  const output = rig({ caps: { outputTokensPerRun: 10 }, replies: ["x".repeat(400)] });
  const first = await output.pass.runUnit({ title: "t", messages: msgs(2), groups: [] });
  assert.equal(first.ok, false, "the first answer used the output budget up (and was invalid)");
  const second = await output.pass.runUnit({ title: "t", messages: msgs(2), groups: [] });
  assert.equal(second.reason, "cost cap: output tokens per run");
});

test("the calls of one run are counted across units", async () => {
  const r = rig({ caps: { callsPerRun: 3 }, replies: [ok([topic("A", ["m1"])]), ok([topic("A", ["m1"])]), ok([topic("A", ["m1"])])] });
  assert.equal((await r.pass.runUnit({ title: "t", messages: msgs(70), groups: [] })).ok, true);
  assert.equal((await r.pass.runUnit({ title: "t", messages: msgs(10), groups: [] })).ok, true);
  assert.equal((await r.pass.runUnit({ title: "t", messages: msgs(10), groups: [] })).reason, "cost cap: calls per run");
  assert.equal(r.pass.usage().calls, 3);
});

test("a stop request ends the unit without a partial answer", async () => {
  const ctl = new AbortController();
  const r = rig({ replies: [() => (ctl.abort(), ok([topic("A", ["m1"])]))] });
  const out = await r.pass.runUnit({ title: "t", messages: msgs(3), groups: [], signal: ctl.signal });
  assert.deepEqual([out.ok, out.reason], [false, "stopped"]);
});

test("the prompt says how many topics a window should come to: about one per ten messages, at most one per six, and a later window's are new ones", () => {
  assert.deepEqual([1, 6, 10, 11, 16, 21, 57, 60].map(targetTopics), [[1, 1], [1, 1], [1, 2], [1, 2], [2, 3], [2, 4], [6, 10], [6, 10]]);
  const w = (n) => Array.from({ length: n }, (_, i) => ({ id: `msg_${i}`, text: `message ${i}`, answer: "" }));
  assert.match(buildPrompt({ title: "t", window: w(16), groups: [], backgroundCount: 0 }), /This window has 16 messages: aim for about 2–3 topics for it, no more\./);
  assert.match(buildPrompt({ title: "t", window: w(16), groups: [], backgroundCount: 0, found: [{ title: "Earlier", whereItStood: "", conclusion: null, touchedAt: 1 }] }), /aim for about 2–3 new topics for it/);
});

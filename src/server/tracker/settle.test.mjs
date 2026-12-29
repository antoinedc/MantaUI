// The settle check (spec 2026-12-15 §5): the table, the model step that feeds it, and every way it must fail closed. The model is a fake: what is checked is
// what the box DECIDES from its fields (a model never decides), and that no model is called where the spec says none is.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ACTION_KINDS, LEVELS, decide, effectivePolicy } from "../autonomy.mjs";
import { ACT_KINDS, parseBatchReply } from "./batch.mjs";
import { actOf, spokenPick, voiceCovers, buildSettlePrompt, checkQuestions, cutRules, isPureWait, judge, judgeModelAnswer, screen, RULES_CEILING, RULES_MAX } from "./settle.mjs";

const AUTONOMOUS = effectivePolicy({ mode: "autonomous" }); // merge auto; deploy, publish, send, delete tell; spend ask
const TELL_SPEND = effectivePolicy({ mode: "autonomous", overrides: { spend: "tell" } }); // the user's own settings (15 Dec 2026)
const BALANCED = effectivePolicy({ mode: "balanced" }); // merge, deploy, … ask
const never = async () => { throw new Error("no model call was expected"); };
const reply = (...entries) => async () => ({ ok: true, text: JSON.stringify(entries) });
const entry = (over = {}) => ({ id: 1, option: "Close it", kind: "close-item", regression: false, userOnly: false, product: false, projectForbids: false, why: "the fix shipped", ...over });
const Q = (over = {}) => ({ reason: "scope", text: "The CLI fix is published as 2.4.0, so can this item be closed?", options: ["Close it", "Keep it open"], recommended: "Close it", project: "p", ...over });

test("AC-8: an ask whose act is tracker bookkeeping (close-item) settles from the table alone — no model call — under every autonomy level", async () => {
  for (const policy of [AUTONOMOUS, BALANCED, effectivePolicy({ mode: "cautious" }), null]) {
    const [d] = await checkQuestions({ questions: [Q({ act: { kind: "close-item" } })], policy, askModel: never });
    assert.equal(d.settle, true);
    assert.deepEqual([d.kind, d.level, d.option, d.outside], ["close-item", "tracker", "Close it", false]);
  }
});

test("a wait needs no recommended option: the option that says so, or the word itself", async () => {
  const [a] = await checkQuestions({ questions: [Q({ options: ["Wait for the Mac", "Ship now", "Drop it"], recommended: undefined, act: { kind: "wait" } })], policy: null, askModel: never });
  assert.deepEqual([a.settle, a.option], [true, "Wait for the Mac"]);
  const [b] = await checkQuestions({ questions: [Q({ options: undefined, recommended: undefined, act: { kind: "wait" } })], policy: null, askModel: never });
  assert.equal(b.option, "Wait");
});

test("a split is never settled (the box can't split yet): whoever calls it one — the asker, or the model — the question stays the user's, with that reason", async () => {
  const [a] = await checkQuestions({ questions: [Q({ act: { kind: "split" } })], policy: AUTONOMOUS, askModel: never, rules: { p: "" } });
  assert.equal(a.settle, false);
  assert.match(a.why, /split/);
  const q = Q({ act: undefined, text: "Split #3 into one item per screen?", options: ["Split it", "Keep it whole"], recommended: "Split it" });
  const [m] = await checkQuestions({ questions: [q], policy: AUTONOMOUS, askModel: reply(entry({ option: "Split it", kind: "split" })), rules: { p: "" } });
  assert.equal(m.settle, false);
  assert.match(m.why, /split/);
});

test("AC-9: an outside action (merge) under Autonomous settles after the model's project check — one call, which only line 6 comes from", async () => {
  const seen = [];
  const askModel = async (prompt) => { seen.push(prompt); return { ok: true, text: JSON.stringify([entry({ option: "Merge it", kind: "merge" })]) }; };
  const q = Q({ text: "Merging needs you: merge now, or tell me what's holding it?", options: ["Merge it", "Hold"], recommended: "Merge it", act: { kind: "merge" } });
  const [d] = await checkQuestions({ questions: [q], policy: AUTONOMOUS, askModel, rules: { p: "Agents may merge reviewed PRs." } });
  assert.equal(d.settle, true);
  assert.deepEqual([d.kind, d.level, d.outside, d.option], ["merge", "auto", true, "Merge it"]);
  assert.equal(seen.length, 1);
  assert.match(seen[0], /Agents may merge reviewed PRs\./);
  assert.match(seen[0], /Done without asking: .*merge work into another branch/);
});

test("AC-9: the same merge under Balanced (merge = ask) goes to the user with no model call; unreadable settings go to the user with no model call", async () => {
  const q = Q({ act: { kind: "merge" } });
  for (const policy of [BALANCED, null, effectivePolicy({ mode: "cautious" })]) {
    const [d] = await checkQuestions({ questions: [q], policy, askModel: never });
    assert.equal(d.settle, false, JSON.stringify(policy));
  }
});

test("AC-9: spend follows the user's own level: Tell settles, Ask goes to the user", async () => {
  const q = Q({ act: { kind: "spend" }, text: "OK to spend about $0.02?", options: ["Yes", "No"], recommended: "Yes" });
  const ok = await checkQuestions({ questions: [q], policy: TELL_SPEND, askModel: reply(entry({ option: "Yes", kind: "spend" })), rules: { p: "" } });
  assert.equal(ok[0].settle, true);
  assert.equal(ok[0].level, "tell");
  const no = await checkQuestions({ questions: [q], policy: AUTONOMOUS, askModel: never });
  assert.equal(no[0].settle, false);
});

test("AC-10: act.regression:true (a recommendation that makes something that works stop working) reaches the user, with no model call", async () => {
  const [d] = await checkQuestions({ questions: [Q({ options: ["Ship it and accept the test failing", "Keep holding"], recommended: "Ship it and accept the test failing", act: { kind: "deploy", regression: true } })], policy: AUTONOMOUS, askModel: never });
  assert.equal(d.settle, false);
  assert.match(d.why, /stop working/);
});

test("AC-10: a product call and a user-only thing reach the user, whatever the settings", async () => {
  for (const kind of ["product", "user-only"]) {
    const [d] = await checkQuestions({ questions: [Q({ act: { kind } })], policy: AUTONOMOUS, askModel: never });
    assert.equal(d.settle, false, kind);
  }
});

test("AC-10: no recommended option and several options is not a clear answer (act placed: no model call)", async () => {
  const [d] = await checkQuestions({ questions: [Q({ recommended: undefined, act: { kind: "merge" } })], policy: AUTONOMOUS, askModel: never });
  assert.equal(d.settle, false);
  assert.match(d.why, /clear answer/);
});

test("AC-10: no-project and duty-conflict are routing choices: never settled, no model call", async () => {
  for (const reason of ["no-project", "duty-conflict"]) {
    const [d] = await checkQuestions({ questions: [Q({ reason, act: { kind: "close-item" } })], policy: AUTONOMOUS, askModel: never });
    assert.equal(d.settle, false, reason);
  }
});

test("AC-10: a question the user answered in the last 7 days is theirs again (the re-ask guard), even a settleable one", async () => {
  const [d] = await checkQuestions({ questions: [Q({ act: { kind: "close-item" }, answeredBefore: true })], policy: AUTONOMOUS, askModel: never });
  assert.equal(d.settle, false);
});

test("AC-10: an outside action the project's own rules forbid (a MantaUI release) goes to the user, whatever the setting", async () => {
  const q = Q({ text: "The fix is merged but no release is cut. Cut a release now?", options: ["Cut it", "Wait"], recommended: "Cut it", act: { kind: "deploy" } });
  const [d] = await checkQuestions({ questions: [q], policy: AUTONOMOUS, askModel: reply(entry({ option: "Cut it", kind: "deploy", projectForbids: true, why: "an agent never releases" })), rules: { p: "A release is one human tag push. An agent never pushes a tag or deploys." } });
  assert.equal(d.settle, false);
  assert.match(d.why, /project's own rules/);
});

test("AC-10: the model step failing in any way — a throw, a refusal, a budget wait, an unreadable or invalid reply, a missing entry — leaves the question with the user", async () => {
  const q = Q({ act: undefined });
  const ways = {
    throws: never,
    refused: async () => ({ ok: false, code: "unavailable" }),
    notJson: async () => ({ ok: true, text: "I think you should close it." }),
    invalid: reply({ id: 1, option: "Close it" }),
    otherId: reply(entry({ id: 7 })),
    empty: reply(),
  };
  for (const [name, askModel] of Object.entries(ways)) {
    const [d] = await checkQuestions({ questions: [q], policy: AUTONOMOUS, askModel });
    assert.equal(d.settle, false, name);
  }
  const [budget] = await checkQuestions({ questions: [q], policy: AUTONOMOUS, askModel: async () => ({ ok: false, code: "budget" }) });
  assert.deepEqual([budget.settle, budget.budget], [false, true]);
});

test("AC-11: a box-worded question with no act: the model reads what the action is, and the table decides from its fields", async () => {
  const q = { reason: "stuck", text: "#27 has been stuck since 2026-12-11", project: "ronda", item: { title: "Clean up dev VMs", why: "9 dev VMs left running", events: [{ on: "2026-12-11", what: "commented", note: "9 dev- VMs are still running; remove them" }] } };
  const [d] = await checkQuestions({ questions: [q], policy: TELL_SPEND, askModel: reply(entry({ option: "Remove them", kind: "delete_data", why: "the project's own dev VMs" })), rules: { ronda: "" } });
  assert.deepEqual([d.settle, d.kind, d.level, d.option], [true, "delete_data", "tell", "Remove them"]);
  // under Cautious the same words are an ask-first action: the user's
  const [c] = await checkQuestions({ questions: [q], policy: effectivePolicy({ mode: "cautious" }), askModel: reply(entry({ option: "Remove them", kind: "delete_data" })) });
  assert.equal(c.settle, false);
});

test("the model's fields never decide on their own: product, userOnly and regression are vetoes; the option must be an option (and the recommended one)", () => {
  const q = Q();
  assert.equal(judgeModelAnswer(q, entry(), { policy: null }).settle, true);
  assert.equal(judgeModelAnswer(q, entry({ product: true }), { policy: null }).settle, false);
  assert.equal(judgeModelAnswer(q, entry({ userOnly: true }), { policy: null }).settle, false);
  assert.equal(judgeModelAnswer(q, entry({ regression: true }), { policy: null }).settle, false);
  assert.equal(judgeModelAnswer(q, entry({ option: "Something else" }), { policy: null }).settle, false);
  assert.equal(judgeModelAnswer(q, entry({ option: "Keep it open" }), { policy: null }).settle, false, "not the recommended one");
  assert.equal(judgeModelAnswer(q, entry({ option: null }), { policy: null }).settle, false);
  assert.equal(judgeModelAnswer(Q({ options: undefined, recommended: undefined }), entry({ option: "Close it" }), { policy: null }).settle, true, "a free answer when the question has no options");
  assert.equal(judgeModelAnswer(q, null, { policy: null }).settle, false);
});

test("judge: an unknown kind is the user's; an irreversible delete follows its own level, never the model's view", () => {
  assert.equal(judge({ act: { kind: "teleport" }, option: "x", policy: AUTONOMOUS }).settle, false);
  assert.equal(judge({ act: { kind: "delete_data" }, option: "x", policy: AUTONOMOUS }).level, "tell");
  assert.equal(judge({ act: { kind: "delete_data" }, option: "x", policy: BALANCED }).settle, false);
  assert.equal(screen(undefined).outcome, "user");
});

test("the prompt carries the settings, the project's rules cut to 8 KB at most, and every question with its item's facts", () => {
  const rules = "R".repeat(RULES_CEILING + 500); // (projectRules.mjs picks the cut, up to the ceiling)
  const prompt = buildSettlePrompt({ questions: [{ id: 1, project: "p", reason: "scope", text: "Close it?", options: ["Yes", "No"], item: { title: "T", why: "W", events: [{ on: "2026-12-10", what: "commented", note: "done" }] } }], policy: AUTONOMOUS, rules: { p: rules } });
  assert.match(prompt, /What the user lets agents do/);
  assert.ok(prompt.includes("R".repeat(RULES_CEILING)) && !prompt.includes("R".repeat(RULES_CEILING + 1)));
  assert.match(prompt, /"question":"Close it\?"/);
  assert.match(prompt, /2026-12-10 commented: done/);
  assert.equal(cutRules("x".repeat(9000)).length, RULES_MAX);
});

test("a batch of more than 8 questions is asked in chunks, each question answered by its own entry", async () => {
  const calls = [];
  const askModel = async (prompt) => {
    calls.push(prompt);
    const n = (prompt.match(/"id":/g) ?? []).length;
    return { ok: true, text: JSON.stringify(Array.from({ length: n }, (_, k) => entry({ id: k + 1, option: k % 2 ? "Keep it open" : "Close it" }))) };
  };
  const questions = Array.from({ length: 11 }, (_, i) => Q({ text: `Question ${i}: close it?`, act: undefined }));
  const out = await checkQuestions({ questions, policy: AUTONOMOUS, askModel });
  assert.equal(calls.length, 2);
  assert.equal(out.length, 11);
  assert.ok(out.some((d) => d.settle) && out.some((d) => !d.settle), "the second option is not the recommended one: that one is the user's");
});

test("the settle reply format: entries are validated one by one, a bad one is dropped", () => {
  const ok = entry();
  const parsed = parseBatchReply("settle", JSON.stringify([ok, { ...ok, id: 2, kind: "nonsense" }, { ...ok, id: 3, extra: 1 }]));
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.choices.map((c) => c.id), [1]);
  assert.equal(parsed.bad.length, 2);
});

test("an ask may carry act (the sorter's and chaser's reply format), and it must be a known kind", () => {
  const good = { item: 1, ask: { reason: "scope", text: "Close it?", options: ["Close it", "Keep it"], recommended: "Close it", act: { kind: "close-item" } } };
  assert.equal(parseBatchReply("chase", JSON.stringify([good])).choices.length, 1);
  assert.equal(parseBatchReply("sort", JSON.stringify([good])).choices.length, 1);
  const bad = { item: 1, ask: { ...good.ask, act: { kind: "explode" } } };
  assert.equal(parseBatchReply("chase", JSON.stringify([bad])).choices.length, 0);
});

test("a recommendation that is only to wait is a wait, with no model call; one that waits but accepts a failure is not", async () => {
  const wait = Q({ text: "The Mac has been unreachable for days; wait for it, ship unverified, or drop?", options: ["Wait for the Mac", "Ship now, note unverified", "Drop it"], recommended: "Wait for the Mac" });
  const [d] = await checkQuestions({ questions: [wait], policy: null, askModel: never });
  assert.deepEqual([d.settle, d.kind, d.level, d.option], [true, "wait", "tracker", "Wait for the Mac"]);
  assert.equal(screen({ ...wait, recommended: "Wait, and accept the failing test" }).outcome, "model");
});

test("only a pure wait is a wait from its words: a recommendation that starts as a wait and does more goes to the full check, and no one can call it a wait", async () => {
  for (const w of ["Wait", "Wait.", "Wait for the Mac", "Wait for v1.2 to land", "Hold off for now", "Keep waiting", "Hold on until CI is green"]) assert.equal(isPureWait(w), true, w);
  for (const w of ["Wait, then deploy", "Wait for CI and then merge", "Hold off and ship tomorrow", "Wait until it is green, then publish", "Wait. Then deploy it.", "Wait; merge after", "Wait for review, close it afterwards", "Wait (and deploy)", "Deploy now", ""]) assert.equal(isPureWait(w), false, w);
  const base = Q({ options: ["Wait, then deploy to production", "Keep it open"], act: undefined });
  const compound = { ...base, recommended: "Wait, then deploy to production" };
  assert.equal(screen(compound).outcome, "model", "no wait is read into it: the model reads the whole answer");
  // the model, reading it, names the deploy: the settings and the project's rules decide (Balanced: deploy = ask)
  const [asked] = await checkQuestions({ questions: [compound], policy: BALANCED, askModel: reply(entry({ option: compound.recommended, kind: "deploy" })), rules: { p: "" } });
  assert.equal(asked.settle, false);
  // an asker or a model that calls the compound answer a wait is refused
  assert.equal((await checkQuestions({ questions: [{ ...compound, act: { kind: "wait" } }], policy: null, askModel: never }))[0].settle, false);
  const [m] = await checkQuestions({ questions: [compound], policy: AUTONOMOUS, askModel: reply(entry({ option: compound.recommended, kind: "wait" })), rules: { p: "" } });
  assert.equal(m.settle, false);
  assert.match(m.why, /more than wait/);
  // a pure wait is still settled with no model call
  assert.equal((await checkQuestions({ questions: [{ ...base, recommended: "Wait for the Mac" }], policy: null, askModel: never }))[0].settle, true);
});

test("project rules that weren't read are not 'no rules': an action outside the tracker stays the user's when the read failed or the project is unknown; a verified absence and tracker bookkeeping are unaffected", async () => {
  const merge = Q({ options: ["Merge it", "Hold"], recommended: "Merge it", act: { kind: "merge" } });
  const model = reply(entry({ option: "Merge it", kind: "merge" }));
  for (const [name, rules, q] of [["failed read (no entry)", {}, merge], ["rules not a string", { p: null }, merge], ["no project", { "": "" }, { ...merge, project: "" }], ["project missing", {}, { ...merge, project: undefined }]]) {
    const [d] = await checkQuestions({ questions: [q], policy: AUTONOMOUS, askModel: model, rules });
    assert.equal(d.settle, false, name);
    assert.match(d.why, /written rules couldn't be established/, name);
  }
  const noRules = Q({ act: undefined, options: ["Merge it", "Hold"], recommended: "Merge it", text: "Merge it now?" });
  const [unknown] = await checkQuestions({ questions: [noRules], policy: AUTONOMOUS, askModel: model, rules: {} });
  assert.equal(unknown.settle, false, "the model's reading of an unasked-about action too");
  const [none] = await checkQuestions({ questions: [merge], policy: AUTONOMOUS, askModel: model, rules: { p: "" } });
  assert.equal(none.settle, true, "a project verified to have no written rules");
  assert.equal((await checkQuestions({ questions: [{ ...Q({ act: { kind: "close-item" } }), project: "" }], policy: AUTONOMOUS, askModel: never, rules: {} }))[0].settle, true, "bookkeeping needs no rules");
});

test("the words of an answer veto it: accepting a failure, a known-red test or a defect is a regression whatever the model read or the asker said", async () => {
  const q = Q({ options: ["Ship the fix and accept the Michi test failing", "Keep holding"], recommended: "Ship the fix and accept the Michi test failing", act: { kind: "deploy" } });
  assert.equal((await checkQuestions({ questions: [q], policy: AUTONOMOUS, askModel: never }))[0].settle, false);
  const noAct = { ...q, act: undefined };
  const out = await checkQuestions({ questions: [noAct], policy: AUTONOMOUS, askModel: reply(entry({ option: noAct.recommended, kind: "deploy", regression: false })) });
  assert.equal(out[0].settle, false);
  assert.match(out[0].why, /stop working/);
});

test("a bookkeeping hold (stuck, a step that came back, no next step) is never settled by a tracker kind a model read into it; a concrete outside action the item names still can be", async () => {
  const stuck = { reason: "stuck", text: "#27 has been stuck since 2026-12-11", project: "p", item: { title: "VMs left running", why: "9 dev VMs", events: [] } };
  for (const kind of ["wait", "close-item"]) {
    const [d] = await checkQuestions({ questions: [stuck], policy: AUTONOMOUS, askModel: reply(entry({ option: "Wait", kind })) });
    assert.equal(d.settle, false, kind);
    assert.match(d.why, /no answer of its own/);
  }
  const [del] = await checkQuestions({ questions: [stuck], policy: TELL_SPEND, askModel: reply(entry({ option: "Remove them", kind: "delete_data" })), rules: { p: "" } });
  assert.equal(del.settle, true);
});

test("AC-10: a question with no act whose action the project's rules forbid (the model says so) is the user's, even when the settings allow the action", async () => {
  const q = Q({ act: undefined, text: "The fix is merged on main. Cut a release now?", options: ["Cut it", "Wait"], recommended: "Cut it" });
  const [forbidden] = await checkQuestions({ questions: [q], policy: AUTONOMOUS, askModel: reply(entry({ option: "Cut it", kind: "deploy", projectForbids: true })), rules: { p: "An agent never releases." } });
  assert.equal(forbidden.settle, false);
  assert.match(forbidden.why, /project's own rules/);
  const [allowed] = await checkQuestions({ questions: [q], policy: AUTONOMOUS, askModel: reply(entry({ option: "Cut it", kind: "deploy", projectForbids: false })), rules: { p: "Agents may release." } });
  assert.deepEqual([allowed.settle, allowed.kind, allowed.level], [true, "deploy", "tell"]);
});

// iPhone app C2
test("actOf: every action kind needs a tap at Ask and at Never, and none at Auto or Tell me", () => {
  for (const kind of ACT_KINDS.filter((k) => ACTION_KINDS.includes(k))) {
    for (const level of LEVELS) {
      assert.deepEqual(actOf(kind, { [kind]: level }), { kind, confirm: level !== "auto" && level !== "tell" }, `${kind} at ${level}`);
    }
    assert.deepEqual(actOf(kind, null), { kind, confirm: true }, `${kind}, settings unreadable`);
    assert.deepEqual(actOf(kind, {}), { kind, confirm: true }, `${kind}, no level`);
  }
});

test("actOf: tracker bookkeeping needs no tap; what only the user decides, and a kind nobody knows, do", () => {
  for (const kind of ["close-item", "wait"]) assert.deepEqual(actOf(kind, AUTONOMOUS), { kind, confirm: false });
  for (const kind of ["split", "product", "user-only"]) assert.deepEqual(actOf(kind, AUTONOMOUS), { kind, confirm: true });
  for (const kind of [null, undefined, "nonsense", "learn_preference"]) assert.deepEqual(actOf(kind, AUTONOMOUS), { kind: null, confirm: true });
});

test("a question that stays the user's keeps the kind the check found", async () => {
  const q = Q({ text: "Deploy it?", options: ["Deploy", "Don't"], recommended: "Deploy" });
  const [d] = await checkQuestions({ questions: [q], policy: BALANCED, askModel: reply(entry({ option: "Deploy", kind: "deploy" })), rules: { p: "" } });
  assert.deepEqual([d.settle, d.kind], [false, "deploy"]);
  // the model read another option than the recommended one: its kind describes that one, so none is kept
  const [other] = await checkQuestions({ questions: [q], policy: BALANCED, askModel: reply(entry({ option: "Don't", kind: "wait" })), rules: { p: "" } });
  assert.deepEqual([other.settle, other.kind], [false, undefined]);
  // "wait, then deploy" is not a wait
  const [mixed] = await checkQuestions({ questions: [Q({ options: ["Wait, then deploy"], recommended: "Wait, then deploy" })], policy: BALANCED, askModel: reply(entry({ option: "Wait, then deploy", kind: "wait" })), rules: { p: "" } });
  assert.deepEqual([mixed.settle, mixed.kind], [false, undefined]);
});

test("actOf names the one answer the kind describes; a spoken answer is covered only when it is that answer and needs no tap", () => {
  assert.deepEqual(actOf("edit_code", AUTONOMOUS, "Fix it"), { kind: "edit_code", confirm: decide("edit_code", AUTONOMOUS) !== "auto" && decide("edit_code", AUTONOMOUS) !== "tell", option: "Fix it" });
  const free = actOf("close-item", AUTONOMOUS, "Close it");
  assert.equal(voiceCovers(free, "Close it"), true);
  for (const other of ["Keep it open", "close it", "Close it and deploy", ""]) assert.equal(voiceCovers(free, other), false, other);
  assert.equal(voiceCovers(actOf("close-item", AUTONOMOUS), "Close it"), false, "no option, nothing covered");
  assert.equal(voiceCovers(actOf("deploy", BALANCED, "Deploy"), "Deploy"), false, "needs a tap");
});

test("the option the check judged stays with the kind, also when the project's rules can't be read", async () => {
  const q = Q({ options: ["Fix it first", "Deploy it now"], recommended: "Fix it first" });
  const [d] = await checkQuestions({ questions: [q], policy: effectivePolicy({ mode: "autonomous", overrides: { edit_code: "auto" } }), askModel: reply(entry({ option: "Fix it first", kind: "edit_code" })), rules: {} });
  assert.deepEqual([d.settle, d.kind, d.option], [false, "edit_code", "Fix it first"]);
});

// ---------------------------------------------------------------------------------------------------------------------------
// Voice mode §6: the lock on an answer given in a call
// ---------------------------------------------------------------------------------------------------------------------------
const card = (labels = ["Centered", "Left"], over = {}) => ({ questions: [{ question: "Which layout?", options: labels.map((label) => ({ label, description: "" })), multiple: false, ...over }] });
const tapFor = ({ kind = "product", option = "Centered", question = card(), picked = "Centered", settings = AUTONOMOUS } = {}) =>
  spokenPick({ act: { kind, ...(option ? { option } : {}) }, question, picked: [[picked]], settings }).tap;

test("spokenPick: every action kind needs a tap at Ask and at Never, and none at Auto or Tell me", () => {
  for (const kind of ACT_KINDS.filter((k) => ACTION_KINDS.includes(k))) {
    for (const level of LEVELS) assert.equal(tapFor({ kind, settings: { [kind]: level } }), level === "ask" || level === "never", `${kind} at ${level}`);
    assert.equal(tapFor({ kind, settings: {} }), true, `${kind}, no level`);
  }
});

test("spokenPick: the kinds no setting covers need no tap, a kind nobody knows does", () => {
  for (const kind of ["product", "user-only", "split", "wait", "close-item"]) assert.equal(tapFor({ kind, settings: BALANCED }), false, kind);
  for (const kind of [null, undefined, "nonsense", "learn_preference"]) assert.equal(spokenPick({ act: { kind, option: "Centered" }, question: card(), picked: [["Centered"]], settings: AUTONOMOUS }).tap, true, String(kind));
  assert.equal(spokenPick({ act: null, question: card(), picked: [["Centered"]], settings: AUTONOMOUS }).tap, true);
});

test("spokenPick: settings that can't be read need a tap, whatever the kind", () => {
  for (const kind of ["product", "wait", "close-item", "merge"]) assert.equal(tapFor({ kind, settings: null }), true, kind);
});

test("spokenPick: two questions on a card, several answers allowed, several picked, or free text need a tap", () => {
  const one = card().questions[0];
  assert.equal(tapFor({ question: { questions: [one, one] } }), true);
  assert.equal(tapFor({ question: card(undefined, { multiple: true }) }), true);
  assert.equal(spokenPick({ act: { kind: "product" }, question: card(), picked: [["Centered", "Left"]], settings: AUTONOMOUS }).tap, true);
  assert.equal(tapFor({ picked: "something else" }), true);
  assert.equal(tapFor({ question: card([]), picked: "yes" }), true);
});

test("spokenPick: after a wait or a close, only the option the check judged goes by voice", () => {
  for (const kind of ["wait", "close-item"]) {
    assert.equal(tapFor({ kind, picked: "Centered" }), false, kind);
    assert.equal(tapFor({ kind, picked: "Left" }), true, kind);
    assert.equal(tapFor({ kind, option: null }), true, `${kind}, no judged option`);
  }
  assert.equal(tapFor({ kind: "product", picked: "Left" }), false, "an ordinary product choice");
});

test('spokenPick: an option called "Merge it now" on a product question needs a tap with merge at Ask and none at Auto', () => {
  const question = card(["Merge it now", "Change the colour"]);
  const said = (settings) => tapFor({ question, option: "Change the colour", picked: "Merge it now", settings });
  assert.equal(said(effectivePolicy({ mode: "balanced" })), true);
  assert.equal(said(effectivePolicy({ mode: "balanced", overrides: { merge: "auto" } })), false);
});

test("spokenPick: each action word in the label or the description counts for its own kind", () => {
  const words = { merge: ["merge", "Merging"], deploy: ["Deploy", "release", "deployed"], publish: ["publish"], send_external: ["Send", "sent"], delete_data: ["delete", "Remove", "removing"], spend: ["buy", "pay", "spend"] };
  const allAuto = Object.fromEntries(ACTION_KINDS.map((k) => [k, "auto"]));
  for (const [kind, list] of Object.entries(words)) {
    for (const word of list) {
      for (const question of [card([`${word} it`]), { questions: [{ options: [{ label: "Do it", description: `This will ${word} the branch` }], multiple: false }] }]) {
        const picked = question.questions[0].options[0].label;
        assert.equal(tapFor({ question, picked, settings: { ...allAuto, [kind]: "ask" } }), true, `${word} at Ask`);
        assert.equal(tapFor({ question, picked, settings: allAuto }), false, `${word} at Auto`);
      }
    }
  }
  assert.equal(tapFor({ question: card(["Show the payload"]), picked: "Show the payload", settings: BALANCED }), false, "a word that only starts like one");
});

const LAYOUT = "Approve the new layout and deploy it to production?";
const asked = (question, labels = ["Yes", "No"]) => ({ questions: [{ question, options: labels.map((label) => ({ label, description: "" })), multiple: false }] });
const deployAt = (level) => effectivePolicy({ mode: "balanced", overrides: { deploy: level } });

test("spokenPick: an action named by the question counts, whatever the answer says", () => {
  for (const [question, labels, picked] of [[LAYOUT, ["Yes", "No"], "Yes"], ["The new layout is ready. Ship it?", ["Yes", "No"], "Yes"], ["The new layout is ready. What now?", ["Ship it", "Wait"], "Ship it"]]) {
    const card = asked(question, labels);
    assert.equal(tapFor({ question: card, picked, settings: deployAt("ask") }), true, `${question} ${picked} at Ask`);
    assert.equal(tapFor({ question: card, picked, settings: deployAt("auto") }), false, `${question} ${picked} at Auto`);
  }
  assert.equal(tapFor({ question: asked("Which layout?", ["Centered", "Left"]), settings: BALANCED }), false);
});

test("spokenPick: the other ways of naming an action count for their own kind", () => {
  const words = {
    deploy: ["Ship it", "Shipping today", "Go live now", "Roll out the layout", "Rolled it out", "Push to production", "Push it to prod"],
    publish: ["Post the announcement"],
    send_external: ["Post a reply", "Email the customers", "E-mail them"],
    delete_data: ["Erase the rows", "Wipe the disk"],
    spend: ["Purchase the plan"],
  };
  const allAuto = Object.fromEntries(ACTION_KINDS.map((k) => [k, "auto"]));
  for (const [kind, list] of Object.entries(words)) {
    for (const phrase of list) {
      for (const [question, picked] of [[asked(`${phrase}?`), "Yes"], [card([phrase]), phrase]]) {
        assert.equal(tapFor({ question, picked, settings: { ...allAuto, [kind]: "ask" } }), true, `${phrase} at Ask`);
        assert.equal(tapFor({ question, picked, settings: allAuto }), false, `${phrase} at Auto`);
      }
    }
  }
});

test("spokenPick: French words that name an action ask for a tap at Ask and none at Auto, in the label, the description and the question", () => {
  const words = {
    merge: ["Fusionner", "Branches fusionnées", "Une fusion"],
    deploy: ["Mettre en ligne", "Mettre en production", "Déployer", "C'est déployé", "Mets-le en ligne", "Mise en ligne", "Passe en prod"],
    publish: ["Publier", "Publiez la page", "Rendre la page publique"],
    send_external: ["Envoyer", "L’envoyer", "Envoie un courriel", "Transmettez-le"],
    delete_data: ["Supprimer les anciennes données", "Données effacées", "Videz la table", "Détruisez-les"],
    spend: ["Payer", "Acheter", "Achète-le", "Dépensé"],
  };
  const allAuto = Object.fromEntries(ACTION_KINDS.map((k) => [k, "auto"]));
  for (const [kind, list] of Object.entries(words)) {
    for (const phrase of list) {
      const inDescription = { questions: [{ question: "Et ?", options: [{ label: "Oui", description: phrase }], multiple: false }] };
      for (const [question, picked] of [[card([phrase]), phrase], [inDescription, "Oui"], [asked(`${phrase} ?`, ["Oui", "Attendre"]), "Oui"]]) {
        assert.equal(tapFor({ question, picked, settings: { ...allAuto, [kind]: "ask" } }), true, `${phrase} at Ask`);
        assert.equal(tapFor({ question, picked, settings: allAuto }), false, `${phrase} at Auto`);
      }
    }
  }
});

test("spokenPick: everyday French words need no tap", () => {
  const allAsk = Object.fromEntries(ACTION_KINDS.map((k) => [k, "ask"]));
  for (const phrase of ["vide", "livre", "livraison", "boutique en ligne", "grand public", "page publique", "régler", "règle", "commande", "poste de travail", "le lien renvoie vers", "écran", "paix", "envol", "confusion", "mettre le titre à gauche"]) {
    assert.equal(tapFor({ question: card([phrase]), picked: phrase, settings: allAsk }), false, phrase);
  }
});

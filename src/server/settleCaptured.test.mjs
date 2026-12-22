// The settle check of a question a session asked (spec 2026-12-15 §5.4, AC-12): the pinned message goes to the asker, the question turns settled and is listed nowhere.
import { test } from "node:test";
import assert from "node:assert/strict";
import { effectivePolicy } from "./autonomy.mjs";
import { createCapturedSettler } from "./settleCaptured.mjs";

const AUTONOMOUS = effectivePolicy({ mode: "autonomous" });
const reply = (over = {}) => async () => ({ ok: true, text: JSON.stringify([{ id: 1, option: "Yes, close all three (Recommended)", kind: "close-item", regression: false, userOnly: false, product: false, projectForbids: false, otherProject: false, why: "all three shipped", ...over }]) });
const QUESTION = (over = {}) => ({
  id: "sq_aaaaaaaaaaaaaaaa", state: "open", project: "ronda", taskName: "Ronda chat",
  questions: [{ question: "Close #28, #35 and #39 as already done?", options: [{ label: "Yes, close all three (Recommended)", description: "" }, { label: "No, keep them open", description: "" }], multiple: false }],
  ...over,
});
const rig = (over = {}) => {
  const settled = [];
  const warned = [];
  const run = createCapturedSettler({ policy: async () => AUTONOMOUS, askModel: reply(), settle: async (id, d) => { settled.push([id, d]); return { ok: true }; }, log: { warn: (m) => warned.push(m) }, ...over });
  return { run, settled, warned };
};

test("AC-12: the Ronda question \"Close #28, #35 and #39 as already done?\" with a recommended option is settled: the question store is told with the option, the kind and the level", async () => {
  const r = rig();
  assert.deepEqual(await r.run(QUESTION()), { settled: true });
  assert.deepEqual(r.settled, [["sq_aaaaaaaaaaaaaaaa", [{ index: 0, option: "Yes, close all three (Recommended)", kind: "close-item", level: "tracker", why: "all three shipped" }]]]);
});

test("a card that is one question allowing several answers is the user's: the model would say yes, and is never asked", async () => {
  let asked = 0;
  const r = rig({ askModel: async (p) => { asked++; return reply()(p); } });
  assert.equal((await r.run(QUESTION({ questions: [{ ...QUESTION().questions[0], multiple: true }] }))).settled, false);
  assert.deepEqual(r.settled, []);
  assert.equal(asked, 0);
});

const SEND = { question: "Send the supplier the evidence of the two slow machines?", options: [{ label: "Yes, send it (Recommended)", description: "" }, { label: "No", description: "" }], multiple: false };
const WORDING = { question: "Which wording should the empty screen use?", options: [{ label: "Nothing here yet (Recommended)", description: "" }, { label: "No items", description: "" }], multiple: false };
const entryFor = (over) => ({ id: 1, option: "Yes, send it (Recommended)", kind: "send_external", regression: false, userOnly: false, product: false, projectForbids: false, otherProject: false, dependsOnAnother: false, why: "a send", ...over });
const two = (...entries) => async () => ({ ok: true, text: JSON.stringify(entries) });
const BOTH = two(entryFor({}), entryFor({ id: 2, option: "Nothing here yet (Recommended)", kind: "product", product: true }));

test("a card mixing a send go-ahead with a wording choice settles only the first, from one model call that shows each question the other", async () => {
  const prompts = [];
  const r = rig({ askModel: async (p) => { prompts.push(p); return BOTH(p); } });
  assert.deepEqual(await r.run(QUESTION({ questions: [SEND, WORDING] })), { settled: true });
  assert.equal(prompts.length, 1);
  const asked = JSON.parse(prompts[0].split("Questions:\n")[1].split("\n")[0]);
  assert.deepEqual(asked.map((q) => [q.question, q.onTheSameCard.map((o) => o.question)]), [[SEND.question, [WORDING.question]], [WORDING.question, [SEND.question]]]);
  assert.deepEqual(r.settled, [["sq_aaaaaaaaaaaaaaaa", [{ index: 0, option: "Yes, send it (Recommended)", kind: "send_external", level: "tell", why: "a send" }]]]);
});

test("every question of a card settled: they go to the store together, once", async () => {
  const r = rig({ askModel: two(entryFor({}), entryFor({ id: 2 })) });
  await r.run(QUESTION({ questions: [SEND, SEND] }));
  assert.equal(r.settled.length, 1);
  assert.deepEqual(r.settled[0][1].map((d) => d.index), [0, 1]);
});

test("on a card with a pick-several question, that one stays the user's: the model is not asked about it, and the others are still checked", async () => {
  let prompt = "";
  const r = rig({ askModel: async (p) => { prompt = p; return two(entryFor({}))(p); } });
  const several = { ...WORDING, multiple: true };
  await r.run(QUESTION({ questions: [several, SEND] }));
  const asked = JSON.parse(prompt.split("Questions:\n")[1].split("\n")[0]);
  assert.deepEqual(asked.map((q) => q.question), [SEND.question]);
  assert.deepEqual(asked[0].onTheSameCard.map((o) => o.question), [WORDING.question]);
  assert.deepEqual(r.settled[0][1].map((d) => d.index), [1]);
});

test("a question whose answer depends on another on the card stays, and a failed model call settles nothing of a card", async () => {
  const dep = rig({ askModel: two(entryFor({ dependsOnAnother: true }), entryFor({ id: 2, dependsOnAnother: true })) });
  assert.equal((await dep.run(QUESTION({ questions: [SEND, SEND] }))).settled, false);
  const down = rig({ askModel: async () => ({ ok: false, code: "unavailable" }) });
  assert.equal((await down.run(QUESTION({ questions: [SEND, WORDING] }))).settled, false);
  assert.deepEqual([...dep.settled, ...down.settled], []);
});

test("everything that isn't a clean yes leaves the question open: unreadable settings, a refused model, a regression, a user-only answer, a settle that is refused", async () => {
  for (const [name, over] of Object.entries({
    settings: { policy: async () => { throw new Error("config unreadable") }, askModel: reply({ kind: "merge", option: "Yes, close all three (Recommended)" }) },
    model: { askModel: async () => ({ ok: false, code: "unavailable" }) },
    regression: { askModel: reply({ regression: true }) },
    userOnly: { askModel: reply({ userOnly: true, kind: "user-only" }) },
    other: { askModel: reply({ option: "No, keep them open" }) },
    refused: { settle: async () => ({ ok: false, error: "the session is gone" }) },
  })) {
    const r = rig(over);
    const out = await r.run(QUESTION());
    assert.equal(out.settled, false, name);
  }
});

test("a throw anywhere is logged and the question stays open", async () => {
  const r = rig({ settle: async () => { throw new Error("boom"); } });
  assert.equal((await r.run(QUESTION())).settled, false);
  assert.match(r.warned[0], /stays open for the user/);
});

test("an outside action on a captured question reads the project's rules first (line 6): a release the project forbids stays open", async () => {
  const q = QUESTION({ questions: [{ question: "Cut the release now?", options: [{ label: "Cut it (Recommended)", description: "" }, { label: "Wait", description: "" }], multiple: false }] });
  const r = rig({ rulesFor: async () => "An agent never pushes a tag or deploys.", askModel: reply({ option: "Cut it (Recommended)", kind: "deploy", projectForbids: true }) });
  assert.equal((await r.run(q)).settled, false);
  const ok = rig({ rulesFor: async () => "Agents may deploy.", askModel: reply({ option: "Cut it (Recommended)", kind: "deploy" }) });
  assert.equal((await ok.run(q)).settled, true);
  assert.equal(ok.settled[0][1][0].level, "tell");
});

test("an outside action on a captured question stays open when the project's rules couldn't be read or its project isn't resolved; a project verified to have no rules is settled; closing needs no rules", async () => {
  const merge = (over = {}) => QUESTION({ questions: [{ question: "Merge the approved PR now?", options: [{ label: "Merge it (Recommended)", description: "" }, { label: "Hold", description: "" }], multiple: false }], ...over });
  const mergeReply = reply({ option: "Merge it (Recommended)", kind: "merge" });
  const failed = rig({ policy: async () => effectivePolicy({ mode: "autonomous" }), askModel: mergeReply, rulesFor: async () => { throw new Error("disk error"); } });
  assert.equal((await failed.run(merge())).settled, false, "a failed read of the rules");
  assert.match(failed.warned[0], /couldn't read the written rules/);
  const unresolved = rig({ policy: async () => effectivePolicy({ mode: "autonomous" }), askModel: mergeReply, rulesFor: async () => "" });
  assert.equal((await unresolved.run(merge({ project: "" }))).settled, false, "no project");
  assert.deepEqual(unresolved.settled, []);
  const none = rig({ policy: async () => effectivePolicy({ mode: "autonomous" }), askModel: mergeReply, rulesFor: async () => "" });
  assert.equal((await none.run(merge())).settled, true, "verified: the project has no rules");
  const close = rig({ rulesFor: async () => { throw new Error("disk error"); } });
  assert.equal((await close.run(QUESTION({ project: "" }))).settled, true, "closing is tracker bookkeeping: no rules needed");
});

// Owner review 2026-12-22, findings 2 and 3: two rules of the box's own code for a chat's or a task's question, whatever the model says
const ASK = (recommended, ...others) => QUESTION({ questions: [{ question: "Should the list show archived entries?", options: [recommended, ...others].map((label) => ({ label, description: "" })), multiple: false }] });

test("a chat's or a task's question is never settled as `wait`: \"keep it as it is\" is the user's, whether the model calls it a wait or the words alone do", async () => {
  const model = rig({ askModel: reply({ option: "No, keep it as it is (Recommended)", kind: "wait" }) });
  assert.equal((await model.run(ASK("No, keep it as it is (Recommended)", "Yes, show them"))).settled, false);
  assert.deepEqual(model.settled, []);
  const words = rig({ askModel: reply({ option: "Wait for CI (Recommended)", kind: "wait" }) });
  assert.equal((await words.run(ASK("Wait for CI (Recommended)", "Merge it now"))).settled, false);
  assert.deepEqual(words.settled, []);
});

test("a question with no recommended answer stays the user's, though the model picks one of its options", async () => {
  const r = rig({ askModel: reply({ option: "Deploy it", kind: "deploy" }), rulesFor: async () => "" });
  assert.equal((await r.run(ASK("Deploy it", "Leave it"))).settled, false);
  assert.deepEqual(r.settled, []);
});

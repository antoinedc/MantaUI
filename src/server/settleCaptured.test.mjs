// The settle check of a question a session asked (spec 2026-12-15 §5.4, AC-12): the pinned message goes to the asker, the question turns settled and is listed nowhere.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { effectivePolicy } from "./autonomy.mjs";
import { createCapturedSettler } from "./settleCaptured.mjs";

const AUTONOMOUS = effectivePolicy({ mode: "autonomous" });
const reply = (over = {}) => async () => ({ ok: true, text: JSON.stringify([{ id: 1, option: "Yes, close all three (Recommended)", kind: "close-item", regression: false, userOnly: false, product: false, projectForbids: false, why: "all three shipped", ...over }]) });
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
  assert.deepEqual(r.settled, [["sq_aaaaaaaaaaaaaaaa", { option: "Yes, close all three (Recommended)", kind: "close-item", level: "tracker", why: "all three shipped" }]]);
});

test("a card with several questions, or one that allows several answers, is the user's: the model would say yes, and is never asked", async () => {
  let asked = 0;
  const r = rig({ askModel: async (p) => { asked++; return reply()(p); } });
  const two = QUESTION({ questions: [QUESTION().questions[0], QUESTION().questions[0]] });
  assert.equal((await r.run(two)).settled, false);
  assert.equal((await r.run(QUESTION({ questions: [{ ...QUESTION().questions[0], multiple: true }] }))).settled, false);
  assert.deepEqual(r.settled, []);
  assert.equal(asked, 0);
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
  assert.equal(ok.settled[0][1].level, "tell");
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

test("iPhone app C2: a question that stays the user's keeps the kind the check found; a settled one doesn't need it", async () => {
  const noted = [];
  const noteKind = async (id, kind, option) => noted.push([id, kind, ...(option ? [option] : [])]);
  await rig({ askModel: reply({ userOnly: true, kind: "user-only" }), noteKind }).run(QUESTION());
  await rig({ noteKind, settle: async () => ({ ok: false, error: "the session is gone" }) }).run(QUESTION());
  assert.equal((await rig({ noteKind }).run(QUESTION())).settled, true);
  assert.deepEqual(noted.map(([id, kind]) => [id, kind]), [["sq_aaaaaaaaaaaaaaaa", "user-only"], ["sq_aaaaaaaaaaaaaaaa", "close-item"]]);
  assert.match(noted[1][2], /\S/, "the judged option goes with the kind");
});

const classifier = (over = {}) => {
  const noted = [];
  const r = rig({ get: async () => QUESTION(), noteKind: async (...a) => { noted.push(a); }, ...over });
  return { ...r, noted, classify: r.run.classifyQuestion };
};

test("classifyQuestion keeps the kind and the judged option, also of an answer the settings would settle, and never settles", async () => {
  const r = classifier();
  await r.classify("sq_aaaaaaaaaaaaaaaa");
  assert.deepEqual(r.noted, [["sq_aaaaaaaaaaaaaaaa", "close-item", "Yes, close all three (Recommended)"]]);
  assert.deepEqual(r.settled, []);
});

test("classifyQuestion keeps what a question that stays the user's would do; an unreadable model step or a gone question keeps nothing", async () => {
  const product = classifier({ askModel: reply({ kind: "product", product: true }) });
  await product.classify("sq_aaaaaaaaaaaaaaaa");
  assert.deepEqual(product.noted, [["sq_aaaaaaaaaaaaaaaa", "product", "Yes, close all three (Recommended)"]]);
  for (const over of [{ askModel: async () => ({ ok: false, code: "unavailable" }) }, { get: async () => null }, { get: async () => QUESTION({ state: "answered" }) }]) {
    const r = classifier(over);
    await r.classify("sq_aaaaaaaaaaaaaaaa");
    assert.deepEqual([r.noted, r.settled], [[], []]);
  }
});

test("the box's wiring hands the store the judged option too (index.mjs once dropped it)", () => {
  const source = readFileSync(new URL("./index.mjs", import.meta.url), "utf-8");
  assert.match(source, /noteKind: taskQuestions\.noteKind,/);
});

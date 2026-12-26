// handoff/engine.openCards.test.mjs — the successor is told which question cards are already waiting, read when the prompt is sent,
// over the real question store: an answer to an old card reaches the successor, and asking it again makes no second card.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTaskQuestions, QUESTIONS_FILE } from "../taskQuestions.mjs";
import { readyRecord, standardWorld } from "./testWorld.mjs";

const form = (id, sessionID, question) => ({ id, sessionID, metadata: { kind: "question" }, fields: [{ key: "a", description: question, type: "select", options: [{ label: "Yes", value: "y" }, { label: "No", value: "n" }] }] });

async function world() {
  const w = standardWorld();
  const root = await mkdtemp(join(tmpdir(), "open-cards-"));
  let engine = null;
  const questions = createTaskQuestions({
    root,
    delegate: { rootJobOf: (j) => j.id, loadRecords: async () => [] },
    oc: { replyQuestion: async () => {} },
    sessions: {
      isBusy: async () => false,
      send: (args) => engine.admitPrompt(args),
      liveEnd: async (sid) => engine.resolveAdmissionTarget(sid).target,
    },
    defer: (fn) => fn(),
    log: {},
  });
  engine = w.build({ openQuestions: (sid) => questions.openFor(sid) });
  const ask = (id, sid, text) => questions.captureSession(form(id, sid, text), { kind: "chat", parentSessionID: sid, title: "work" });
  return { w, engine, questions, ask, root, cleanup: () => rm(root, { recursive: true, force: true }) };
}

const listed = (text) => [...text.matchAll(/^- (sq_[0-9a-f]+): /gm)].map((m) => m[1]);

test("the successor's first message lists exactly the cards open when it is sent; the old card's answer reaches it and a repeat makes none", async () => {
  const x = await world();
  const kept = await x.ask("f1", "ses_p", "Ship it on Friday?");
  const answered = await x.ask("f2", "ses_p", "Keep the banner?");
  const r = await readyRecord(x.w, { engine: x.engine }); // the handoff text is written here
  const late = await x.ask("f3", "ses_p", "Rename the menu?");
  await (await x.questions.answer(answered.id, [["Yes"]])).done;

  const out = await x.engine.start(r.id, { how: "clear", disposition: "send" });
  const [first] = x.w.accepted(out.successorId);
  assert.deepEqual(listed(first.text), [kept.id, late.id]);
  assert.match(first.text, /“Ship it on Friday\?” \(options: Yes \/ No\)/);
  assert.match(first.text, /answers will reach this conversation as messages\. Don't ask them again\./);

  await (await x.questions.answer(kept.id, [["No"]])).done;
  assert.match(x.w.accepted(out.successorId).at(-1).text, /Ship it on Friday\?": No/);

  assert.equal((await x.ask("f4", out.successorId, "Rename the menu?")).id, late.id);
  assert.notEqual((await x.ask("f5", out.successorId, "Something else?")).id, late.id);
  await x.cleanup();
});

for (const disposition of ["draft", "armed"]) {
  test(`a ${disposition} handoff carries the list too`, async () => {
    const x = await world();
    const card = await x.ask("f1", "ses_p", "Ship it on Friday?");
    const r = await readyRecord(x.w, { engine: x.engine });
    const out = await x.engine.start(r.id, { how: "clear", disposition, origin: "auto" });
    const cont = x.engine._state.continuations[out.successorId];
    assert.deepEqual(listed(disposition === "draft" ? cont.draft : cont.preamble), [card.id]);
    await x.cleanup();
  });
}

test("a branch is told the answers stay with the original; no open cards adds nothing", async () => {
  const x = await world();
  const empty = await x.engine.start((await readyRecord(x.w, { engine: x.engine })).id, { how: "new-session", disposition: "send" });
  assert.doesNotMatch(x.w.accepted(empty.successorId)[0].text, /Questions already waiting/);

  await x.ask("f1", "ses_p", "Ship it on Friday?");
  const branch = await x.engine.start((await readyRecord(x.w, { engine: x.engine })).id, { how: "new-session", disposition: "send" });
  const text = x.w.accepted(branch.successorId)[0].text;
  assert.match(text, /answers go to the original conversation, not to you\. Don't ask them again\./);
  await x.cleanup();
});

test("cards that can't be read: the message says so instead of looking like none are waiting", async () => {
  const x = await world();
  await writeFile(join(x.root, QUESTIONS_FILE), "{broken");
  const out = await x.engine.start((await readyRecord(x.w, { engine: x.engine })).id, { how: "clear", disposition: "send" });
  assert.match(x.w.accepted(out.successorId)[0].text, /couldn't read the open cards; check before asking/);
  await x.cleanup();
});

test("the successor's first message carries the project's open asks", async () => {
  const w = standardWorld();
  const engine = w.build({ openAsks: async () => ["- ask_1: Slow calendar on phones"] });
  const out = await engine.start((await readyRecord(w, { engine })).id, { how: "clear", disposition: "send" });
  assert.match(w.accepted(out.successorId)[0].text, /ask_1: Slow calendar on phones/);
});

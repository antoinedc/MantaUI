import test from "node:test";
import assert from "node:assert/strict";
import { initialConv, initialWorkerConv as initialWorkerConvImpl, reduceConv, reduceWorkerConv } from "./index.mjs";
import { frame as bare, only, sends, stepWith } from "./testkit.mjs";

const frame = (type, body) => ({ ...bare(type, body), workerId: "w1" });
const step = stepWith(reduceConv);
const wstep = stepWith(reduceWorkerConv);
const OPEN = { convId: "c1", sessionId: "s1", projectId: "p1", workdir: { source: "local", localPath: "/w" }, agent: "build", model: "m", ruleset: [] };
const cmd = (name, extra = {}) => ({ kind: "cmd", name, ...extra });
const fresh = () => initialConv({ ...OPEN, workerId: "w1" });
const part = (messageId, extra = {}) => frame("conv.part", { convId: "c1", sessionId: "s1", messageId, messageSeq: 1, ordinal: 0, partId: "prt", rev: 0, final: true, part: {}, ...extra });
const status = (state) => frame("conv.status", { convId: "c1", state, at: 1 });
const types = (effects) => sends(effects).map((f) => f.type);

test("open ↔ busy follows conv.status; error and idle go back to open", () => {
  let s = fresh();
  assert.equal(s.status, "open");
  for (const [st, expect] of [["busy", "busy"], ["retry", "busy"], ["idle", "open"], ["busy", "busy"], ["error", "open"]]) {
    s = step(s, status(st)).state;
    assert.equal(s.status, expect, st);
  }
  assert.equal(step(s, frame("conv.status", { convId: "other", state: "busy", at: 1 })).state.status, "open", "another conversation's status");
});

test("resync after a welcome sends conv.open, then every unreported prompt in order", () => {
  let s = fresh();
  s = step(s, cmd("prompt", { messageId: "m1", parts: [{ text: "a" }] })).state;
  s = step(s, cmd("prompt", { messageId: "m2", parts: [{ text: "b" }] })).state;
  s = step(s, part("m1")).state; // the worker reported m1's message
  const out = step(s, cmd("resync"));
  assert.deepEqual(types(out.effects), ["conv.open", "conv.prompt"]);
  assert.deepEqual(sends(out.effects)[0].body, OPEN);
  assert.equal(sends(out.effects)[1].body.messageId, "m2");
  assert.equal(step(step(out.state, part("m2")).state, cmd("resync")).effects.length, 1, "only conv.open once every prompt is reported");
});

test("I8: a prompt is sent when issued, stays pending until the worker reports its message, and is never duplicated in the list", () => {
  let s = fresh();
  let out = step(s, cmd("prompt", { messageId: "m1", parts: [{ text: "a" }] }));
  assert.deepEqual(sends(out.effects), [{ v: 1, type: "conv.prompt", body: { convId: "c1", messageId: "m1", parts: [{ text: "a" }] } }]);
  assert.equal(out.state.prompts[0].reported, false);
  s = out.state;
  out = step(s, cmd("prompt", { messageId: "m1", parts: [{ text: "a" }] }));
  assert.equal(out.state.prompts.length, 1);
  assert.equal(out.effects.length, 0, "same messageId again: nothing new to send");
  // a part of another message, or another conversation, does not clear it
  assert.equal(step(s, part("other")).state.prompts[0].reported, false);
  assert.equal(step(s, frame("conv.part", { convId: "zzz", sessionId: "s", messageId: "m1", messageSeq: 1, ordinal: 0, partId: "p", rev: 0, final: true, part: {} })).state.prompts[0].reported, false);
  assert.equal(step(s, part("m1", { rev: 0, final: false })).state.prompts[0].reported, true, "any part of the message proves it arrived");
});

test("open|busy ─worker lost→ detached; a prompt then waits for a re-home", () => {
  let s = step(fresh(), status("busy")).state;
  s = step(s, cmd("workerLost")).state;
  assert.equal(s.status, "detached");
  let out = step(s, cmd("prompt", { messageId: "m1", parts: [] }));
  assert.equal(out.state.needsRehome, true);
  assert.equal(sends(out.effects).length, 0);
  assert.equal(step(out.state, cmd("resync")).effects.length, 0, "no commands to a worker that is gone");
  assert.equal(step(out.state, status("busy")).state.status, "detached", "stale traffic is not applied");
  out = step(out.state, cmd("rehome", { workerId: "w2", sessionId: "s1-imported" }));
  assert.equal(out.state.status, "open");
  assert.equal(out.state.workerId, "w2");
  assert.equal(out.state.needsRehome, false);
  assert.deepEqual(types(out.effects), ["conv.open", "conv.prompt"]);
  assert.equal(sends(out.effects)[0].body.sessionId, "s1-imported");
  assert.equal(step(fresh(), cmd("rehome", { workerId: "w2" })).effects[0].log.level, "warn", "rehome only applies to a detached conversation");
});

test("asks: recorded once, answered once, answer re-sent on resync until the conversation goes idle", () => {
  let s = fresh();
  const ask = frame("conv.ask", { convId: "c1", askId: "a1", kind: "question", body: { q: "?" } });
  s = step(s, ask).state;
  s = step(s, ask).state;
  assert.equal(s.asks.length, 1);
  assert.equal(step(s, cmd("answer", { askId: "nope", answer: 1 })).effects.length, 0);
  let out = step(s, cmd("answer", { askId: "a1", answer: "yes" }));
  assert.deepEqual(sends(out.effects), [{ v: 1, type: "conv.answer", body: { convId: "c1", askId: "a1", answer: "yes" } }]);
  assert.equal(step(out.state, cmd("answer", { askId: "a1", answer: "no" })).effects.length, 0, "answering twice does nothing");
  assert.deepEqual(types(step(out.state, cmd("resync")).effects), ["conv.open", "conv.answer"]);
  out = step(out.state, status("idle"));
  assert.deepEqual(types(step(out.state, cmd("resync")).effects), ["conv.open"]);
});

test("a stop is stored until the turn is reported over, and sent again between the messages before and after it", () => {
  let s = step(fresh(), cmd("prompt", { messageId: "m1", parts: [] })).state;
  s = step(s, cmd("abort")).state;
  s = step(s, cmd("prompt", { messageId: "m2", parts: [] })).state;
  const said = (effects) => sends(effects).map((f) => f.body.messageId ?? f.type);
  assert.deepEqual(said(step(s, cmd("resync")).effects), ["conv.open", "m1", "conv.abort", "m2"]);
  for (const over of [status("idle"), status("error"), part("m2")]) {
    assert.ok(!said(step(step(s, over).state, cmd("resync")).effects).includes("conv.abort"), over.frame.body.state ?? "a later message's report");
  }
  for (const not of [status("busy"), part("m1")]) assert.ok(said(step(step(s, not).state, cmd("resync")).effects).includes("conv.abort"));
  const moved = step(step(s, cmd("workerLost")).state, cmd("rehome", { workerId: "w2" }));
  assert.ok(!said(moved.effects).includes("conv.abort"), "another machine runs nothing of that turn");
});

test("abort goes to the worker only while attached", () => {
  assert.deepEqual(types(step(fresh(), cmd("abort")).effects), ["conv.abort"]);
  const d = step(fresh(), cmd("workerLost")).state;
  assert.equal(step(d, cmd("abort")).effects.length, 0);
});

test("worker side: conv.open is idempotent; a prompt reaches opencode once however often it is re-sent", () => {
  const open = frame("conv.open", OPEN);
  const prompt = (id) => frame("conv.prompt", { convId: "c1", messageId: id, parts: [{ text: id }] });
  let s = initialWorkerConvImpl({ convId: "c1" });
  const effects = [];
  for (const ev of [open, open, prompt("m1"), prompt("m1"), open, prompt("m2"), prompt("m1"), prompt("m2")]) {
    const out = wstep(s, ev);
    s = out.state;
    effects.push(...out.effects);
  }
  const to = only(effects, "toOpencode");
  assert.deepEqual(to.map((x) => x.op + (x.messageId ?? "")), ["open", "promptm1", "promptm2"]);
});

test("worker side: a prompt before conv.open is ignored (the coordinator re-sends it after open); answers dedupe by askId; other conversations ignored", () => {
  let s = initialWorkerConvImpl({ convId: "c1" });
  let out = wstep(s, frame("conv.prompt", { convId: "c1", messageId: "m1", parts: [] }));
  assert.equal(only(out.effects, "toOpencode").length, 0);
  assert.ok(out.effects[0].log);
  assert.deepEqual(out.state.prompts, [], "not marked as seen, so the re-send is delivered");
  s = wstep(s, frame("conv.open", OPEN)).state;
  out = wstep(s, frame("conv.prompt", { convId: "c1", messageId: "m1", parts: [] }));
  assert.equal(only(out.effects, "toOpencode").length, 1);
  const ans = frame("conv.answer", { convId: "c1", askId: "a1", answer: 1 });
  const a1 = wstep(s, ans);
  assert.equal(only(a1.effects, "toOpencode").length, 1);
  assert.equal(only(wstep(a1.state, ans).effects, "toOpencode").length, 0);
  assert.equal(only(wstep(s, frame("conv.prompt", { convId: "zzz", messageId: "m9", parts: [] })).effects, "toOpencode").length, 0);
  assert.deepEqual(only(wstep(s, frame("conv.abort", { convId: "c1" })).effects, "toOpencode"), [{ op: "abort", convId: "c1" }]);
});

test("a former holder's traffic changes nothing; a stranger's is an error", () => {
  let s = step(step(fresh(), cmd("workerLost")).state, cmd("rehome", { workerId: "w2" })).state;
  assert.deepEqual(s.holders, ["w1", "w2"]);
  assert.equal(step(s, status("busy")).state.status, "open", "w1 no longer has it");
  s = step(s, { ...status("busy"), workerId: "w2" }).state;
  assert.equal(s.status, "busy");
  assert.equal(step(s, { ...status("idle"), workerId: "w9" }).effects[0].log.level, "error");
});

test("worker side: a message stored but not yet taken is performed again after a crash, one that was taken is not", () => {
  let s = wstep(initialWorkerConvImpl({ convId: "c1" }), frame("conv.open", OPEN)).state;
  for (const id of ["m1", "m2"]) s = wstep(s, frame("conv.prompt", { convId: "c1", messageId: id, parts: [{ text: id }] })).state;
  s = wstep(s, cmd("delivered", { messageId: "m1" })).state;
  assert.deepEqual(only(wstep(s, cmd("recover")).effects, "toOpencode").map((x) => x.op + (x.messageId ?? "")), ["open", "promptm2"]);
  assert.equal(s.prompts[0].parts, undefined, "the text is not kept once the engine has it");
});

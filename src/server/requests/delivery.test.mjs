import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequestStore } from "./store.mjs";
import { createRequestDelivery, currentRequestLaunch } from "./delivery.mjs";

async function world(t) {
  const root = await mkdtemp(join(tmpdir(), "request-delivery-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = createRequestStore({ path: join(root, "state.sqlite"), now: () => 10 });
  store.enroll({ sessionId: "lead", projectSlug: "pilot-1234567890", enabled: true });
  store.reserveHuman({ sessionId: "lead", messageId: "human", text: "Build the seeded table", createdAt: 10 });
  store.delivered({ sessionId: "lead", messageId: "human", origin: "user" });
  const source = { userMessageId: "human", start: 0, end: 22, quote: "Build the seeded table" };
  const args = { agent: "dev", title: "Sort table", brief: "Implement both directions", source, stage: "develop" };
  const body = { ...args, sessionID: "lead", messageID: "assistant", callID: "call" };
  const messages = [{ info: { id: "assistant", role: "assistant", agent: "build" }, parts: [{ type: "tool", tool: "agent_handoff", callID: "call", state: { status: "running", input: args, time: { start: 11 } } }] }];
  const delivery = createRequestDelivery({ store, path: join(root, "state.sqlite"), listMessages: async () => messages });
  t.after(() => { delivery.close(); store.close(); });
  const classify = () => store.classify({ sessionId: "lead", messageId: "human", intents: [{ kind: "new", span: { start: 0, end: 22, quote: source.quote }, title: "Sort table" }] });
  return { store, delivery, messages, args, body, classify, root };
}

test("dispatch holds pending source then resumes once, replaying completed calls before consume", async (t) => {
  const w = await world(t);
  let launches = 0;
  const launch = async (input) => { currentRequestLaunch().beginLaunch(); launches++; assert.equal(input.brief, w.args.brief); return { ok: true, jobId: "reserved" }; };
  const pending = await w.delivery.dispatch({ tool: "agent_handoff", input: w.body, launch });
  assert.equal(pending.status, "pending_binding");
  assert.equal(launches, 0);
  w.classify();
  w.messages[0].parts[0].state.status = "completed";
  await w.delivery.reconcile({ launch: { agent_handoff: launch } });
  const replay = await w.delivery.dispatch({ tool: "agent_handoff", input: w.body, launch });
  assert.equal(replay.status, "started");
  assert.equal(launches, 1);
  assert.equal(replay.operationId, pending.operationId);
  await assert.rejects(w.delivery.dispatch({ tool: "agent_handoff", input: { ...w.body, brief: "Changed" }, launch }), /input|call/i);
});

test("source/stage and exact invocation are required, not the sole open request", async (t) => {
  const w = await world(t); w.classify();
  let launches = 0;
  const launch = async () => { launches++; return { ok: true }; };
  await assert.rejects(w.delivery.dispatch({ tool: "agent_handoff", input: { ...w.body, source: undefined }, launch }), /call|source|request/i);
  await assert.rejects(w.delivery.dispatch({ tool: "agent_handoff", input: { ...w.body, stage: undefined }, launch }), /call|stage|request/i);
  assert.equal(launches, 0);
});

test("unknown send never launches again, including a new tool call id", async (t) => {
  const w = await world(t); w.classify();
  let launches = 0;
  const launch = async () => { currentRequestLaunch().beginLaunch(); launches++; throw new Error("lost acknowledgement"); };
  const first = await w.delivery.dispatch({ tool: "agent_handoff", input: w.body, launch });
  assert.equal(first.code, "START_UNKNOWN");
  assert.equal((await w.delivery.dispatch({ tool: "agent_handoff", input: w.body, launch })).code, "START_UNKNOWN");
  w.messages[0].parts.push({ ...w.messages[0].parts[0], callID: "second" });
  await assert.rejects(w.delivery.dispatch({ tool: "agent_handoff", input: { ...w.body, callID: "second" }, launch }), /pending/i);
  assert.equal(launches, 1);
});

test("restart adoption reads matching job, child and exact prompt; a missing store never proves another launch safe", async (t) => {
  const w = await world(t); w.classify();
  let launches = 0;
  const result = await w.delivery.dispatch({ tool: "agent_handoff", input: w.body, launch: async () => { currentRequestLaunch().beginLaunch(); launches++; throw new Error("lost send acknowledgement"); } });
  const op = w.store.resolvePending(result.operationId);
  let childReads = 0, promptReads = 0, childFound = false;
  const reopened = createRequestDelivery({ store: w.store, path: join(w.root, "state.sqlite"),
    readJobs: async () => [{ id: op.jobId, inputHash: w.delivery.journal.operationHash(op.operationId), childSessionID: op.childSessionId, requestTracking: { operationId: op.operationId }, launch: { messageId: op.launchMessageId } }],
    readChild: async () => { childReads++; return { state: childFound ? "found" : "unknown" }; },
    readPrompt: async (sid, mid) => { promptReads++; assert.equal(sid, op.childSessionId); assert.equal(mid, op.launchMessageId); return { state: "found" }; },
  });
  t.after(() => reopened.close());
  await reopened.reconcile();
  assert.equal(w.store.resolvePending(op.operationId).status, "unknown");
  assert.equal(childReads, 1); assert.equal(promptReads, 1);
  childFound = true; await reopened.reconcile();
  assert.equal(w.store.resolvePending(op.operationId).status, "started");
  assert.equal(launches, 1);
});

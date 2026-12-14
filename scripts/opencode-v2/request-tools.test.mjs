import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { transpileTree } from "./ts-loader.mjs";
import { loadV1Tools } from "./v1-tools.mjs";

test("real tool twins forward every tracking input and actual call identity; pending never reports a started job; request_report forwards its words and identity", async (t) => {
  process.env.MANTA_SERVER_URL = "http://manta.test";
  process.env.MANTA_BOX_TOKEN = "ab".repeat(16);
  const tree = await transpileTree(fileURLToPath(new URL("../../docs/opencode-plugins-v2/manta", import.meta.url)));
  const { allTools } = await import(pathToFileURL(join(tree.dir, "tools", "index.mjs")).href);
  const v1 = await loadV1Tools();
  const originalFetch = globalThis.fetch;
  t.after(async () => { globalThis.fetch = originalFetch; await tree.cleanup(); await v1.cleanup(); });
  const calls = [];
  globalThis.fetch = async (url, init) => { calls.push({ url: String(url), body: init?.body ? JSON.parse(init.body) : null }); return Response.json({ ok: true, status: "pending_binding", operationId: "op_issued" }); };
  const tracking = { source: { userMessageId: "human", start: 0, end: 4, quote: "Sort" }, requestId: "req_issued", requestRevision: 1, inputEvidenceIds: ["ev_revision"], resumeOperationId: "op_issued" };
  const ctx = { sessionID: "caller", messageID: "message", callID: "actual-call", directory: "/synthetic" };
  for (const [name, args] of [["delegate", { prompt: "Review", ...tracking }], ["delegate_send", { id: "job_issued", prompt: "Fix", ...tracking }]]) {
    for (const tool of [v1.tools[name], allTools.find((tool) => tool.name === name)]) {
      const output = await tool.execute(args, ctx);
      assert.match(output, /no job has started/i);
      assert.doesNotMatch(output, /^Started|^Sent another/);
      const body = calls.at(-1).body;
      assert.equal(body.callID, "actual-call"); assert.equal(body.messageID, "message");
      for (const key of Object.keys(tracking)) assert.deepEqual(body[key], tracking[key]);
    }
  }
  for (const name of ["agent_handoff", "agent_start_task"]) {
    const tool = allTools.find((tool) => tool.name === name);
    const output = await tool.execute({ agent: "dev", title: "Sort", brief: "Fix", project: "pilot-1234567890", ...tracking }, ctx);
    assert.match(output, /no job has started/i);
    for (const key of Object.keys(tracking)) assert.deepEqual(calls.at(-1).body[key], tracking[key]);
  }
  await allTools.find((tool) => tool.name === "request_context").execute({}, ctx);
  const url = new URL(calls.at(-1).url);
  assert.deepEqual(Object.fromEntries(url.searchParams), { sessionID: "caller", messageID: "message", callID: "actual-call" });
  await allTools.find((tool) => tool.name === "request_context").execute({ cursor: "issued.signature" }, ctx);
  assert.deepEqual(Object.fromEntries(new URL(calls.at(-1).url).searchParams), { sessionID: "caller", messageID: "message", callID: "actual-call", cursor: "issued.signature" });
  const report = { text: "Sorts both ways now.", label: "approved", codeVersionId: "ev_v2", refersTo: ["ev_note"], requestId: "req_issued" };
  await allTools.find((tool) => tool.name === "request_report").execute(report, ctx);
  assert.deepEqual(calls.at(-1).body, { ...report, sessionID: "caller", messageID: "message", callID: "actual-call" });
  assert.equal(allTools.some((tool) => tool.name === "request_observe"), false, "the old observe tool is gone");
});

test("no tool offers a workflow stage, and no tool text assumes one", async (t) => {
  const tree = await transpileTree(fileURLToPath(new URL("../../docs/opencode-plugins-v2/manta", import.meta.url)));
  const { allTools } = await import(pathToFileURL(join(tree.dir, "tools", "index.mjs")).href);
  const v1 = await loadV1Tools();
  t.after(async () => { await tree.cleanup(); await v1.cleanup(); });
  const tracked = ["delegate", "delegate_send", "agent_handoff", "agent_start_task"];
  for (const name of tracked) {
    const twin = allTools.find((tool) => tool.name === name);
    assert.ok(twin.input.properties.inputEvidenceIds, `${name} still takes scoped inputs`);
    assert.equal("stage" in twin.input.properties, false, `${name} (V2) has no stage parameter`);
    if (v1.tools[name]) assert.equal("stage" in v1.tools[name].args, false, `${name} (V1) has no stage parameter`);
  }
  for (const tool of allTools) {
    assert.doesNotMatch(JSON.stringify(tool.input) + tool.description, /default develop|review for a reviewer|\bstage\b/i, `${tool.name} states no workflow assumption`);
  }
  for (const tool of allTools.filter((t) => t.name.startsWith("request_"))) {
    assert.doesNotMatch(JSON.stringify(tool.input) + tool.description, /verdict|approved|changes[- ]required|reviewer|finding|\bphase\b/i, `${tool.name} offers no review vocabulary`);
  }
});

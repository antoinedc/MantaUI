import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { transpileTree } from "./ts-loader.mjs";
import { loadV1Tools } from "./v1-tools.mjs";

test("real tool twins forward every tracking input and actual call identity; pending never reports a started job", async (t) => {
  process.env.MANTA_SERVER_URL = "http://manta.test";
  process.env.MANTA_BOX_TOKEN = "ab".repeat(16);
  const tree = await transpileTree(fileURLToPath(new URL("../../docs/opencode-plugins-v2/manta", import.meta.url)));
  const { allTools } = await import(pathToFileURL(join(tree.dir, "tools", "index.mjs")).href);
  const v1 = await loadV1Tools();
  const originalFetch = globalThis.fetch;
  t.after(async () => { globalThis.fetch = originalFetch; await tree.cleanup(); await v1.cleanup(); });
  const calls = [];
  globalThis.fetch = async (url, init) => { calls.push({ url: String(url), body: init?.body ? JSON.parse(init.body) : null }); return Response.json({ ok: true, status: "pending_binding", operationId: "op_issued" }); };
  const tracking = { source: { userMessageId: "human", start: 0, end: 4, quote: "Sort" }, requestId: "req_issued", requestRevision: 1, stage: "review", inputEvidenceIds: ["ev_revision"], resumeOperationId: "op_issued" };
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
  const evidence = { revisionEvidenceId: "ev_C2", verdict: "approved", findingTexts: [], resolvedFindingEvidenceIds: ["ev_C1_finding"] };
  await allTools.find((tool) => tool.name === "request_observe").execute({ attemptId: "att_issued", kind: "review", evidence }, ctx);
  assert.deepEqual(calls.at(-1).body, { attemptId: "att_issued", kind: "review", evidence, sessionID: "caller", messageID: "message", callID: "actual-call" });
});

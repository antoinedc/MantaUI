// A queued launch (the box was full) is told to the model as queued: place in line, no retry, no second handoff; a queued job lists as waiting
// and its stop says nothing ran (V1 and V2 twins of the delegate tools; agent_handoff / agent_start_task are V2 only).
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { transpileTree } from "./ts-loader.mjs";
import { loadV1Tools } from "./v1-tools.mjs";

test("a queued launch is told to the model as queued (place in line, no retry, no second handoff); a queued job lists as waiting and its stop says nothing ran (V1 and V2 twins)", async (t) => {
  process.env.MANTA_SERVER_URL = "http://manta.test";
  process.env.MANTA_BOX_TOKEN = "ab".repeat(16);
  const tree = await transpileTree(fileURLToPath(new URL("../../docs/opencode-plugins-v2/manta", import.meta.url)));
  const { allTools } = await import(pathToFileURL(join(tree.dir, "tools", "index.mjs")).href);
  const v1 = await loadV1Tools();
  const originalFetch = globalThis.fetch;
  t.after(async () => { globalThis.fetch = originalFetch; await tree.cleanup(); await v1.cleanup(); });
  let answer;
  globalThis.fetch = async () => new Response(JSON.stringify(answer), { status: 200 });
  const ctx = { sessionID: "ses_lead", messageID: "msg_1", callID: "call_1", directory: "/work" };
  const QUEUED = /^Queued: all background slots are busy\. It is number 2 in line and starts by itself when a slot frees; its result comes back to this chat like any task\. Do not schedule a retry and do not hand it off again\. To cancel it, stop it like a running task\. \(job job_q\)$/;

  answer = { ok: true, queued: true, position: 2, job: { id: "job_q", name: "slug" }, id: "job_q" };
  for (const tool of [v1.tools.delegate, allTools.find((x) => x.name === "delegate")]) assert.match(await tool.execute({ prompt: "Do it" }, ctx), QUEUED);
  answer = { ok: true, queued: true, position: 2, jobId: "job_q", agentName: "Dev" };
  assert.match(await allTools.find((x) => x.name === "agent_handoff").execute({ agent: "dev", title: "T", brief: "B" }, ctx), QUEUED);
  answer = { ok: true, queued: true, position: 2, jobId: "job_q", project: { id: "p", name: "P" } };
  assert.match(await allTools.find((x) => x.name === "agent_start_task").execute({ project: "p", title: "T", brief: "B" }, ctx), QUEUED);

  // held for disk space, not for a slot: the model is told that
  const DISK = /^Queued: the box's disk is nearly full\. It is number 2 in line and starts by itself when there is space again;/;
  answer = { ok: true, queued: true, position: 2, job: { id: "job_q", name: "slug", waitReason: "disk" }, id: "job_q" };
  assert.match(await allTools.find((x) => x.name === "delegate").execute({ prompt: "Do it" }, ctx), DISK);
  answer = { ok: true, queued: true, position: 2, jobId: "job_q", agentName: "Dev", disk: true };
  assert.match(await allTools.find((x) => x.name === "agent_handoff").execute({ agent: "dev", title: "T", brief: "B" }, ctx), DISK);

  answer = { jobs: [{ id: "job_q", name: "slug", title: "Fix the parser", agentName: "Dev", agent: "agent-dev", status: "queued", waiting: "Waiting for a slot · 2nd in line" }] };
  for (const tool of [v1.tools.delegate_list, allTools.find((x) => x.name === "delegate_list")]) {
    assert.match(await tool.execute({}, ctx), /job_q "Fix the parser" queued \(Waiting for a slot · 2nd in line\) agent=Dev/);
  }
  answer = { ok: true, queued: true };
  for (const tool of [v1.tools.delegate_stop, allTools.find((x) => x.name === "delegate_stop")]) {
    assert.match(await tool.execute({ id: "job_q" }, ctx), /^Removed queued job "job_q"\. It had not started, so nothing ran and no result will be posted\.$/);
  }
  // the lead is told, in every place it reads about handoffs, not to build a retry schedule
  for (const d of [v1.tools.delegate.description, allTools.find((x) => x.name === "agent_handoff").description, allTools.find((x) => x.name === "agent_start_task").description]) {
    assert.match(d, /never create a retry schedule for a refused or queued/);
  }
});

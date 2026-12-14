// delegate_stop sends the caller's own session AND its running call (the box verifies the caller, then checks ownership); delegate_list shows a handed-off task by its title and agent.
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { transpileTree } from "./ts-loader.mjs";
import { loadV1Tools } from "./v1-tools.mjs";

const TRACKED = "job_f16bb57d-1c2e-4a7b-9d3f-0a1b2c3d4e5f";

test("delegate_stop names the calling session and relays a refusal; delegate_list names title and agent (V1 and V2 twins)", async (t) => {
  process.env.MANTA_SERVER_URL = "http://manta.test";
  process.env.MANTA_BOX_TOKEN = "ab".repeat(16);
  const tree = await transpileTree(fileURLToPath(new URL("../../docs/opencode-plugins-v2/manta", import.meta.url)));
  const { allTools } = await import(pathToFileURL(join(tree.dir, "tools", "index.mjs")).href);
  const v1 = await loadV1Tools();
  const originalFetch = globalThis.fetch;
  t.after(async () => { globalThis.fetch = originalFetch; await tree.cleanup(); await v1.cleanup(); });
  const calls = [];
  let answer = { status: 200, body: { ok: true } };
  globalThis.fetch = async (url, init) => {
    calls.push({ method: init?.method ?? "GET", path: new URL(String(url)).pathname + new URL(String(url)).search, body: init?.body ? JSON.parse(init.body) : null });
    return new Response(JSON.stringify(answer.body), { status: answer.status });
  };
  const ctx = { sessionID: "ses_lead", messageID: "msg_1", callID: "call_1", directory: "/work" };
  for (const tool of [v1.tools.delegate_stop, allTools.find((x) => x.name === "delegate_stop")]) {
    answer = { status: 200, body: { ok: true } };
    const out = await tool.execute({ id: TRACKED }, ctx);
    assert.match(out, /^Stopped background job "job_f16bb57d/);
    assert.deepEqual(calls.at(-1), { method: "POST", path: `/api/delegate/${TRACKED}/stop`, body: { sessionID: "ses_lead", messageID: "msg_1", callID: "call_1" } });
    answer = { status: 403, body: { ok: false, error: "that job belongs to another session" } };
    await assert.rejects(tool.execute({ id: TRACKED }, ctx), /that job belongs to another session/);
  }
  answer = { status: 200, body: { jobs: [
    { id: TRACKED, name: "dev-fix-the-parser", title: "Fix the parser", agentName: "Dev", agent: "agent-dev", status: "running", branch: "job/x" },
    { id: "abc12345", name: "slug-only-name", status: "done" },
  ] } };
  for (const tool of [v1.tools.delegate_list, allTools.find((x) => x.name === "delegate_list")]) {
    const out = await tool.execute({}, ctx);
    assert.match(out, new RegExp(`${TRACKED} "Fix the parser" running agent=Dev branch=job/x`));
    assert.doesNotMatch(out, /dev-fix-the-parser/, "the slug is never shown when a title exists");
    assert.match(out, /abc12345 "slug-only-name" done/, "an older box sends no title: the name still shows");
  }
});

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

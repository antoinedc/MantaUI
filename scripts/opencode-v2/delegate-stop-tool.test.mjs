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

test("delegate_send says a running job was steered (no new round) and a finished one got another round (V1 and V2 twins)", async (t) => {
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
  for (const tool of [v1.tools.delegate_send, allTools.find((x) => x.name === "delegate_send")]) {
    answer = { ok: true, steered: true };
    const steered = await tool.execute({ id: TRACKED, prompt: "sort descending" }, ctx);
    assert.match(steered, /^Sent your message to the running job "job_f16bb57d/);
    assert.match(steered, /result will still arrive/);
    assert.doesNotMatch(steered, /another round/);
    answer = { ok: true, job: { id: "round2", name: "dev-fix" } };
    assert.match(await tool.execute({ id: TRACKED, prompt: "fix it" }, ctx), /^Sent another round to background job "dev-fix" \(id round2\)/);
  }
});

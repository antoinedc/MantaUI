// git_publish / git_fetch (V2-only tools, agent-isolation spec US-7, FR-015): what they send to the box and what the model reads back.
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { transpileTree } from "./ts-loader.mjs";

async function load(t) {
  process.env.MANTA_SERVER_URL = "http://manta.test";
  process.env.MANTA_BOX_TOKEN = "ab12".repeat(8);
  const tree = await transpileTree("docs/opencode-plugins-v2/manta");
  const original = globalThis.fetch;
  const calls = [];
  let reply = { status: 200, body: {} };
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), method: init.method, body: JSON.parse(init.body) });
    return new Response(JSON.stringify(reply.body), { status: reply.status });
  };
  t.after(async () => {
    globalThis.fetch = original;
    await tree.cleanup();
  });
  const mod = await import(pathToFileURL(join(tree.dir, "tools", "git.mjs")).href);
  const tool = (name) => mod.tools.find((x) => x.name === name);
  return { calls, tool, answer: (status, body) => (reply = { status, body }) };
}
const CONTEXT = { sessionID: "ses_one", messageID: "msg_one", callID: "call_one" };

test("git_publish sends the live call's identity and the title and body, never a branch, and says where the draft pull request is", async (t) => {
  const { calls, tool, answer } = await load(t);
  answer(200, { ok: true, branch: "agent/x", pushed: true, pr: { url: "https://forge.test/o/r/pull/7", number: 7, draft: true } });
  const out = await tool("git_publish").execute({ title: "T", body: "B" }, CONTEXT);
  assert.deepEqual(calls, [{ url: "http://manta.test/api/agent/publish", method: "POST", body: { sessionID: "ses_one", messageID: "msg_one", callID: "call_one", title: "T", body: "B" } }]);
  assert.equal(out, "Pushed agent/x. Draft pull request #7: https://forge.test/o/r/pull/7");
  assert.equal(Object.hasOwn(tool("git_publish").input.properties, "branch"), false, "the branch is the session folder's, not an input");
});

test("git_publish with no pull request tells the model why, in the box's words", async (t) => {
  const { tool, answer } = await load(t);
  answer(200, { ok: true, branch: "agent/x", pushed: true, pr: null, note: "pr_not_allowed", message: "Pushed agent/x. This job may not open pull requests; the lead or you decide what ships." });
  assert.equal(await tool("git_publish").execute({}, CONTEXT), "Pushed agent/x. This job may not open pull requests; the lead or you decide what ships.");
});

test("git_publish that the box refuses throws the box's message (what to do next), not a code", async (t) => {
  const { tool, answer } = await load(t);
  answer(200, { ok: false, error: "default_branch", message: "Manta won't push main: agents can only push branches they created. Publish a new work branch instead." });
  await assert.rejects(() => tool("git_publish").execute({}, CONTEXT), { message: "Manta won't push main: agents can only push branches they created. Publish a new work branch instead." });
  answer(403, { ok: false, error: "Couldn't verify which session is calling git_publish: The calling tool input could not be verified" });
  await assert.rejects(() => tool("git_publish").execute({}, CONTEXT), /could not be verified/);
});

test("git_fetch returns the copy's path and the command that brings it into the repository", async (t) => {
  const { calls, tool, answer } = await load(t);
  answer(200, { ok: true, copyPath: "/home/u/.manta-agent-repos/abc.git", updated: ["refs/heads/main"] });
  const out = await tool("git_fetch").execute({}, CONTEXT);
  assert.deepEqual(calls, [{ url: "http://manta.test/api/agent/fetch", method: "POST", body: { sessionID: "ses_one", messageID: "msg_one", callID: "call_one" } }]);
  assert.match(out, /Updated in its copy: refs\/heads\/main/);
  assert.match(out, /git fetch \/home\/u\/\.manta-agent-repos\/abc\.git '\+refs\/heads\/\*:refs\/remotes\/origin\/\*'/);
  answer(200, { ok: false, error: "fetch_failed", message: "Manta couldn't fetch the remote: boom" });
  await assert.rejects(() => tool("git_fetch").execute({}, CONTEXT), { message: "Manta couldn't fetch the remote: boom" });
});

test("git_fetch sends the branch it was asked for, and passes on what the answer says about it", async (t) => {
  const { calls, tool, answer } = await load(t);
  const note = "task/other differs between Manta's box and the forge: this is the box's.";
  answer(200, { ok: true, copyPath: "/c.git", updated: ["refs/heads/task/other"], note });
  const out = await tool("git_fetch").execute({ branch: "task/other" }, CONTEXT);
  assert.equal(calls[0].body.branch, "task/other");
  assert.ok(out.split("\n").includes(note), out);
  assert.deepEqual(Object.keys(tool("git_fetch").input.properties), ["branch"]);
});

test("git_merge sends the live call's identity with the number, commit and options, and reads back what the box says", async (t) => {
  const { calls, tool, answer } = await load(t);
  answer(200, { ok: true, status: "waiting", message: "Manta merges it once its required checks have passed." });
  assert.equal(await tool("git_merge").execute({ number: 7, commit: "abc1234", whenChecksPass: true }, CONTEXT), "Manta merges it once its required checks have passed.");
  assert.deepEqual(calls, [{ url: "http://manta.test/api/agent/merge", method: "POST", body: { sessionID: "ses_one", messageID: "msg_one", callID: "call_one", number: 7, commit: "abc1234", whenChecksPass: true } }]);
  const props = tool("git_merge").input.properties;
  assert.deepEqual(Object.keys(props).sort(), ["commit", "method", "number", "project", "whenChecksPass"], "no way to name a repository or to skip a check");
  assert.deepEqual(tool("git_merge").input.required, ["number", "commit"]);
  answer(200, { ok: false, error: "never", message: "Merging is turned off in the user's autonomy settings, so nothing was merged." });
  await assert.rejects(() => tool("git_merge").execute({ number: 7, commit: "abc1234" }, CONTEXT), /turned off/);
});

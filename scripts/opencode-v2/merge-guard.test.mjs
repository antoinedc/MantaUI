// The raw forge merge command in a shell (fix design 2026-12-22 brief 3): before it runs, the plugin's `execute.before` asks the box
// (which holds the patterns, the chat and the setting) and fails the call with the box's sentence. Anything the box can't say lets the
// command run, so a chat is never left without a way to merge. Pure: a fake box, no opencode binary.

import { after, afterEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { loadManta, pluginCtx, restoreFetchAfterEach } from "./manta-plugin-kit.mjs";

const { tree, imp } = await loadManta("5e4f".repeat(8));
after(() => tree.cleanup());
restoreFetchAfterEach(afterEach);
const pluginDef = (await imp("index.mjs")).default;
const REFUSAL = "Not run: merge with the git_merge tool instead.";

async function plugin(box) {
  const asked = [];
  globalThis.fetch = async (url, init) => {
    const path = new URL(String(url)).pathname;
    if (path !== "/api/agent/merge-command") return new Response('{"text":""}');
    asked.push(JSON.parse(init.body));
    return box();
  };
  const ctx = pluginCtx();
  const before = [];
  ctx.tool.hook = async (name, fn) => void (name === "execute.before" && before.push(fn));
  await pluginDef.setup(ctx);
  const call = async (command, tool = "shell") => {
    for (const fn of before) await fn({ tool, sessionID: "ses_x", messageID: "msg_1", id: "call_1", input: { command } });
  };
  return { asked, call };
}

describe("the merge command guard", () => {
  test("a merge command the box refuses fails with the box's sentence", async () => {
    const p = await plugin(() => new Response(JSON.stringify({ refuse: REFUSAL })));
    await assert.rejects(p.call("cd /repo && gh pr merge 7 --squash --admin"), { message: REFUSAL });
    await assert.rejects(p.call("glab mr merge 7"), { message: REFUSAL });
    assert.deepEqual(p.asked[0], { sessionID: "ses_x", command: "cd /repo && gh pr merge 7 --squash --admin" });
  });

  test("commands that can't be a forge merge never ask the box", async () => {
    const p = await plugin(() => new Response(JSON.stringify({ refuse: REFUSAL })));
    for (const command of ["ls", "git merge origin/main", "gh pr view 7"]) await p.call(command);
    await p.call("gh pr merge 7", "glob"); // (`read` would be refused by the file guard: no path)
    assert.equal(p.asked.length, 0);
  });

  test("the box lets it run, or can't say (older server, error, unreachable): the command runs", async () => {
    for (const box of [() => new Response(JSON.stringify({ refuse: null })), () => new Response("{}", { status: 404 }), () => new Response("nonsense"), () => { throw new Error("ECONNREFUSED"); }]) {
      const p = await plugin(box);
      await p.call("gh pr merge 7");
      assert.equal(p.asked.length, 1);
    }
  });
});

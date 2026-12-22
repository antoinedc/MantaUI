// The file tools stay in the chat's project (fix design 2026-12-22 brief 4): before `edit`, `write` or `patch` runs, the plugin's
// `execute.before` asks the box and fails the call with the box's sentence. No answer means refused. Pure: a fake box, no opencode binary.

import { after, afterEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { loadManta, pluginCtx, restoreFetchAfterEach } from "./manta-plugin-kit.mjs";

const { tree, imp } = await loadManta("5e4f".repeat(8));
after(() => tree.cleanup());
restoreFetchAfterEach(afterEach);
const pluginDef = (await imp("index.mjs")).default;
const REFUSAL = "This chat works on own only, so nothing was written in other.";
const PATCH = "*** Begin Patch\n*** Add File: a/new.txt\n+x\n*** Update File: b.txt\n*** Move to: c/d.txt\n@@\n-x\n+y\n*** Delete File: ../e.txt\n*** End Patch";

async function plugin(box) {
  const asked = [];
  globalThis.fetch = async (url, init) => {
    const path = new URL(String(url)).pathname;
    if (path !== "/api/agent/write-check") return new Response('{"text":""}');
    asked.push(JSON.parse(init.body));
    return box();
  };
  const ctx = pluginCtx();
  const before = [];
  ctx.tool.hook = async (name, fn) => void (name === "execute.before" && before.push(fn));
  await pluginDef.setup(ctx);
  const call = async (tool, input) => {
    for (const fn of before) await fn({ tool, sessionID: "ses_x", messageID: "msg_1", id: "call_1", input });
  };
  return { asked, call };
}
const answer = (refuse) => () => new Response(JSON.stringify({ refuse }));

describe("the file write guard", () => {
  test("every file of an edit, a write and a patch is asked about", async () => {
    const p = await plugin(answer(null));
    await p.call("edit", { path: "/r/a.txt", oldString: "a", newString: "b" });
    await p.call("write", { path: "b.txt", content: "" });
    await p.call("patch", { patchText: PATCH });
    await p.call("apply_patch", { patchText: PATCH });
    assert.deepEqual(p.asked.map((a) => a.paths), [["/r/a.txt"], ["b.txt"], ["a/new.txt", "b.txt", "c/d.txt", "../e.txt"], ["a/new.txt", "b.txt", "c/d.txt", "../e.txt"]]);
    assert.equal(p.asked[0].sessionID, "ses_x");
  });

  test("an indented header and CRLF lines are read as opencode reads them", async () => {
    const p = await plugin(answer(null));
    await p.call("patch", { patchText: "*** Begin Patch\r\n  *** Add File:   /other/a \r\n+x\r\n\t*** Delete File: /other/b\r\n*** End Patch\r\n" });
    assert.deepEqual(p.asked[0].paths, ["/other/a", "/other/b"]);
  });

  test("the box's refusal fails the call in its words", async () => {
    const p = await plugin(answer(REFUSAL));
    await assert.rejects(p.call("write", { path: "/other/a", content: "" }), { message: REFUSAL });
    await assert.rejects(p.call("patch", { patchText: PATCH }), { message: REFUSAL });
  });

  test("no answer means nothing is written: unreachable, an error, an older server, nonsense", async () => {
    for (const box of [() => new Response("{}", { status: 404 }), () => new Response("{}", { status: 500 }), () => new Response("nonsense"), () => new Response("{}"), () => { throw new Error("ECONNREFUSED"); }]) {
      const p = await plugin(box);
      await assert.rejects(p.call("edit", { path: "a" }), { message: /couldn't check which project/ });
    }
  });

  test("a write whose file can't be told is refused; other tools never ask", async () => {
    const p = await plugin(answer(REFUSAL));
    await assert.rejects(p.call("write", { content: "x" }), { message: /couldn't tell which file/ });
    await assert.rejects(p.call("patch", { patchText: "nothing" }), { message: /couldn't tell which file/ });
    await p.call("read", { path: "/other/a" });
    await p.call("shell", { command: "ls" });
    assert.equal(p.asked.length, 0);
  });
});

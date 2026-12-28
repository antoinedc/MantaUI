// Ask and Never in chats (fix design 2026-12-22 brief 6): before a shell command, `serve_page` or `webhook_create` runs, the plugin asks the
// box and fails the call with the box's sentence. With no answer, only a call on Manta's built-in list is refused. Pure: a fake box.

import { after, afterEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { loadManta, pluginCtx, restoreFetchAfterEach } from "./manta-plugin-kit.mjs";
import { KIND_PATTERNS } from "../../src/server/autonomy.mjs";

const { tree, imp } = await loadManta("c0de".repeat(8));
after(() => tree.cleanup());
restoreFetchAfterEach(afterEach);
const pluginDef = (await imp("index.mjs")).default;
const { LISTED_COMMAND, COMMAND_UNCHECKED, GUARDED_TOOLS } = await imp("lib/commandGuard.mjs");
const REFUSAL = "Your settings say to ask before this (x).";

async function plugin(box) {
  const asked = [];
  globalThis.fetch = async (url, init) => {
    const path = new URL(String(url)).pathname;
    if (path !== "/api/agent/command-check") return new Response('{"text":""}');
    asked.push(JSON.parse(init.body));
    return box();
  };
  const ctx = pluginCtx();
  const before = [];
  const added = new Map();
  ctx.tool.transform = async (cb) => cb({ add: (t) => added.set(t.name, t), update() {} });
  ctx.tool.hook = async (name, fn) => void (name === "execute.before" && before.push(fn));
  await pluginDef.setup(ctx);
  const call = async (command, tool = "shell") => {
    for (const fn of before) await fn({ tool, sessionID: "ses_x", messageID: "msg_1", id: "call_1", input: { command } });
  };
  return { asked, call, added };
}

const down = () => {
  throw new Error("ECONNREFUSED");
};

describe("the command guard", () => {
  test("a command the box refuses fails with its sentence; an allowed one runs", async () => {
    const refused = await plugin(() => new Response(JSON.stringify({ refuse: REFUSAL })));
    await assert.rejects(refused.call("gh release delete v1"), { message: REFUSAL });
    assert.deepEqual(refused.asked[0], { sessionID: "ses_x", tool: "shell", command: "gh release delete v1" });
    const allowed = await plugin(() => new Response(JSON.stringify({ refuse: null })));
    await allowed.call("gh release delete v1");
  });

  test("with no answer a listed command is refused and any other runs", async () => {
    for (const box of [down, () => new Response("{}", { status: 500 }), () => new Response("{}")]) {
      const p = await plugin(box);
      await assert.rejects(p.call("gh release delete v1"), { message: COMMAND_UNCHECKED });
      await p.call("ls -la");
    }
  });

  test("the fallback list covers every built-in command", () => {
    for (const [kind, { bash }] of Object.entries(KIND_PATTERNS)) {
      for (const [pattern, label] of bash) assert.match(pattern.replace(/\*/g, " x "), LISTED_COMMAND, `${kind}: ${label}`);
    }
    assert.deepEqual(Object.values(KIND_PATTERNS).flatMap((k) => k.tools).sort(), [...GUARDED_TOOLS].sort());
  });

  test("serve_page and webhook_create ask before they run", async () => {
    const p = await plugin(() => new Response(JSON.stringify({ refuse: REFUSAL })));
    for (const name of GUARDED_TOOLS) {
      await assert.rejects(p.added.get(name).execute({}, { sessionID: "ses_x", messageID: "msg_1", id: "call_1" }), { message: REFUSAL });
    }
    assert.deepEqual(p.asked.map((a) => a.tool), GUARDED_TOOLS);
  });
});

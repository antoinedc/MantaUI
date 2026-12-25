// A long foreground `shell` wait must not hold a turn of a chat the lead leads (lib/shellWait.ts): the plugin's `execute.before` hook turns it
// into a background command, keeping the requested limit. "Led" is the tool-set answer the plugin already has (lib/toolScope.ts); every
// other session, and a session with no answer, is left alone. Driven through the plugin's own hooks. No network, no opencode binary.

import { after, afterEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { loadManta, pluginCtx, restoreFetchAfterEach } from "./manta-plugin-kit.mjs";

const { tree, imp } = await loadManta("7c6d".repeat(8));
after(() => tree.cleanup());
restoreFetchAfterEach(afterEach);
const pluginDef = (await imp("index.mjs")).default;

/** The plugin set up against a fake box answering `toolSet` (`{ keep, cache? }`, or null: the box can't say), and its hooks. */
async function plugin(toolSet) {
  const asked = [];
  globalThis.fetch = async (url) => {
    const path = new URL(String(url)).pathname;
    asked.push(path);
    if (path !== "/api/agents/tool-set") return new Response('{"text":""}');
    return toolSet ? new Response(JSON.stringify(toolSet)) : new Response("{}", { status: 503 });
  };
  const ctx = pluginCtx();
  const before = [];
  ctx.tool.hook = async (name, fn) => void (name === "execute.before" && before.push(fn));
  await pluginDef.setup(ctx);
  return {
    asked,
    /** One model request of the session, which is when the plugin asks the box. */
    request: (sessionID) => ctx.hooks.context.fn({ sessionID, system: [], messages: [], tools: { shell: {}, agent_handoff: {} } }),
    /** The input the tool runs with after every `execute.before` hook. */
    async call(sessionID, input, tool = "shell") {
      const event = { tool, sessionID, agent: "build", messageID: "msg_1", id: "call_1", input };
      for (const fn of before) await fn(event);
      return event.input;
    },
  };
}

const TEN_MIN = 600_000;
const wait = (extra) => ({ command: "gh run watch 1", timeout: TEN_MIN, ...extra });

describe("a chat the lead leads", () => {
  const led = async () => {
    const p = await plugin({ keep: ["lead"] });
    await p.request("ses_led");
    return p;
  };

  test("a 10-minute foreground command runs in the background with its limit kept", async () => {
    const p = await led();
    assert.deepEqual(await p.call("ses_led", wait()), { command: "gh run watch 1", timeout: TEN_MIN, background: true });
    assert.deepEqual(await p.call("ses_led", wait({ background: false, workdir: "/w" })), { command: "gh run watch 1", timeout: TEN_MIN, background: true, workdir: "/w" });
  });

  test("no timeout (0) goes to the background too", async () => {
    const p = await led();
    assert.deepEqual(await p.call("ses_led", wait({ timeout: 0 })), { command: "gh run watch 1", timeout: 0, background: true });
  });

  test("5 minutes or less, or the default limit, is untouched", async () => {
    const p = await led();
    for (const input of [wait({ timeout: 120_000 }), wait({ timeout: 300_000 }), { command: "ls" }]) {
      assert.deepEqual(await p.call("ses_led", { ...input }), input);
    }
    assert.equal((await p.call("ses_led", wait({ timeout: 300_001 }))).background, true);
  });

  test("a command already in the background, and another tool, are untouched", async () => {
    const p = await led();
    const bg = wait({ background: true });
    assert.equal(await p.call("ses_led", bg), bg);
    const other = wait();
    assert.equal(await p.call("ses_led", other, "subagent"), other);
  });

  test("no request to the box is made for a tool call", async () => {
    const p = await led();
    // (the command guard asks about every shell command: lib/commandGuard.ts)
    const n = p.asked.length;
    await p.call("ses_led", wait());
    assert.deepEqual(p.asked.slice(n), ["/api/agent/command-check"]);
  });
});

describe("every other session is untouched", () => {
  // the box's own answers for each kind (src/server/agentsToolSet.test.mjs)
  for (const [kind, answer] of [
    ["a task", { keep: [], cache: false }],
    ["a subagent", { keep: [] }],
    ["a specialist's own chat", { keep: ["ownChat"] }],
    ["a live routine run", { keep: [], cache: false }],
    ["an Architect round", { keep: ["architect"], cache: false }],
    ["a session the box can't classify", null],
  ]) {
    test(kind, async () => {
      const p = await plugin(answer);
      await p.request("ses_x");
      const input = wait();
      assert.equal(await p.call("ses_x", input), input);
      assert.equal(input.background, undefined);
    });
  }

  test("a session never asked about", async () => {
    const p = await plugin({ keep: ["lead"] });
    await p.request("ses_led");
    const input = wait();
    assert.equal(await p.call("ses_other", input), input);
  });
});

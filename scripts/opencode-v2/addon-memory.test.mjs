// What the add-ons remember about a chat outlives its folder (owner review of the idle-folder unload, finding 2). OpenCode loads an add-on as
// a fresh module copy, and runs its setup again, at every folder boot: two transpiled trees set up one after the other are a chat before and
// after its folder was unloaded. What the chat sends must not change between them. Pure: no network, no opencode binary.

import { after, afterEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { pathToFileURL, fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { IDENTITY, loadManta, pluginCtx, restoreFetchAfterEach, sleep } from "./manta-plugin-kit.mjs";
import { loadClaudeMax } from "./claude-max-kit.mjs";
import { transpileTree } from "./ts-loader.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const trees = [];
after(() => Promise.all(trees.map((t) => t.cleanup())));
restoreFetchAfterEach(afterEach);

const answer = (body) => new Response(JSON.stringify(body), { status: 200 });

/** A folder boot of the `manta` add-on: a fresh copy, set up; returns its `context` hook. */
async function bootManta() {
  const { tree, imp } = await loadManta("5c5c".repeat(8));
  trees.push(tree);
  const ctx = pluginCtx();
  await (await imp("index.mjs")).default.setup(ctx);
  return ctx.hooks.context.fn;
}

const user = (text) => ({ role: "user", content: [{ type: "text", text }] });
const assistant = (text) => ({ role: "assistant", content: [{ type: "text", text }] });
const request = (sessionID, messages) => ({ sessionID, system: [IDENTITY], messages: structuredClone(messages), tools: { agent_handoff: {}, agent_propose: {}, shell: {} } });

describe("a chat that goes on after its folder was unloaded", () => {
  const BOX = { brief: "LEAD-BRIEF", work: "WORK GOING ON: 1", keep: ["lead"], briefing: { text: "PROJECT-BRIEFING", token: "t1" } };
  /** A chat's first reply in one copy of the add-on, then its second in the copy a folder reload makes, the box saying `later` by then. */
  async function acrossReload(sessionID, later) {
    let box = BOX;
    globalThis.fetch = async (url) => {
      const path = new URL(String(url)).pathname;
      if (!box) throw new Error("the box can't answer");
      if (path === "/api/agents/lead-brief") return answer({ text: box.brief });
      if (path === "/api/agents/running-work") return answer({ text: box.work });
      if (path === "/api/agents/tool-set") return answer({ keep: box.keep });
      if (path === "/api/knowledge/briefing") return answer(box.briefing);
      return answer({ text: "", ok: true });
    };
    const history = [user("first")];
    const before = request(sessionID, history);
    await (await bootManta())(before);
    assert.match(before.messages[0].content[0].text, /WORK GOING ON: 1/);
    box = later;
    const next = request(sessionID, [...history, assistant("ok"), user("second")]);
    await (await bootManta())(next);
    assert.deepEqual(next.messages[0], before.messages[0], "the message already sent is unchanged");
    return { before, next };
  }

  test("sends the same earlier messages, system text and tools when the box says the same", async () => {
    const { before, next } = await acrossReload("ses_same", { ...BOX, work: "WORK GOING ON: 2" });
    assert.deepEqual(next.system, before.system);
    assert.deepEqual(Object.keys(next.tools), Object.keys(before.tools));
    assert.match(next.messages[2].content[0].text, /WORK GOING ON: 2/, "the new message gets today's note");
  });

  test("is told a changed team list or rule, and gets a changed tool set", async () => {
    const { before, next } = await acrossReload("ses_changed", { ...BOX, brief: "LEAD-BRIEF-ASK-FIRST", keep: [] });
    assert.deepEqual(
      next.system.map((b) => b.text),
      before.system.map((b) => b.text.replace("LEAD-BRIEF", "LEAD-BRIEF-ASK-FIRST")),
    );
    assert.ok("agent_handoff" in before.tools && !("agent_handoff" in next.tools));
  });

  test("keeps what it knows when the box can't answer", async () => {
    const { before, next } = await acrossReload("ses_down", null);
    assert.deepEqual(next.system, before.system);
    assert.deepEqual(Object.keys(next.tools), Object.keys(before.tools));
  });

  test("a background session that had paused keeps its 1-hour cache", async () => {
    const boot = async () => {
      const { tree, load } = await loadClaudeMax();
      trees.push(tree);
      return load("cachePolicy");
    };
    let now = 1_000_000;
    const policy = (lib) => lib.createCacheTtlPolicy({ facts: async () => ({ root: false, internal: false }), stored: () => "never-chosen", now: () => now });
    const first = policy(await boot());
    assert.equal(await first("ses_job_unload", "primary"), "5m");
    now += 6 * 60_000;
    assert.equal(await first("ses_job_unload", "primary"), "1h");
    now += 60_000;
    assert.equal(await policy(await boot())("ses_job_unload", "primary"), "1h");
  });

  test("keeps the GPT-6.2 rewrite paused after the endpoint refused it (#35)", async () => {
    const instructions = "SYSTEM-PROMPT";
    const body = JSON.stringify({ model: "gpt-6.2-sol", instructions, input: [{ role: "user", content: "hi" }] });
    let resends = 0;
    globalThis.fetch = async (input) => {
      if (input instanceof Request && input.url.startsWith("https://chatgpt.com/")) {
        resends++;
        return answer({});
      }
      return answer({ seatId: null, live: true });
    };
    /** A folder boot of `manta-claude-max`, then one Codex request through it; `status` is what the endpoint answers. */
    const send = async (status) => {
      const { tree } = await loadClaudeMax();
      trees.push(tree);
      const ctx = { ...pluginCtx(), provider: { transform: async () => {} } };
      await (await import(pathToFileURL(join(tree.dir, "index.mjs")).href)).default.setup(ctx);
      const event = {
        sessionID: "ses_pause_unload",
        model: { id: "gpt-6.2-sol" },
        request: new Request("https://chatgpt.com/backend-api/codex/responses", { method: "POST", body }),
      };
      await ctx.hooks["http.request"].fn(event);
      const sentBody = await event.request.clone().json();
      event.response = new Response("{}", { status });
      await ctx.hooks["http.response"].fn(event);
      return sentBody;
    };
    assert.equal((await send(400)).input[0].role, "developer", "the first copy rewrites");
    assert.equal(resends, 1);
    assert.equal((await send(200)).instructions, instructions, "the next copy still has the rewrite paused");
  });

  test("the context-budget note already said is not said again", async () => {
    globalThis.fetch = async (url) =>
      String(url).includes("/api/optimizer/policy")
        ? answer({ enabled: false, handoff: { mode: "auto", contextTokens: 80_000, budget: 100_000, measuredAt: Date.now() } })
        : answer({});
    const src = join(HERE, "..", "..", "docs", "opencode-plugins-v2", "manta-optimizer");
    const stub = pathToFileURL(join(HERE, "v2-plugin-stub.mjs")).href;
    /** One boot, then two requests: the first only asks for the session's policy, the second can carry the note. */
    const said = async () => {
      const tree = await transpileTree(src, { rewrite: (code) => code.replace(/from\s+["']@opencode\/plugin["']/, `from "${stub}"`) });
      trees.push(tree);
      const ctx = pluginCtx();
      await (await import(pathToFileURL(join(tree.dir, "index.mjs")).href)).default.setup(ctx);
      let notes = 0;
      for (let i = 0; i < 2; i++) {
        const event = { sessionID: "ses_budget_unload", messages: [user("go")] };
        await ctx.hooks.context.fn(event);
        notes += event.messages.length - 1;
        await sleep(20);
      }
      return notes;
    };
    assert.equal(await said(), 1);
    assert.equal(await said(), 0);
  });
});

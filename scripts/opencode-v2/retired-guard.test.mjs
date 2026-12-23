// A chat that was handed off must not run the turn a late background result wakes it for (lib/retiredGuard.ts): before the model request
// that answers a result, the plugin asks the box, and throws when the chat is retired (on OpenCode 2.0.30 that fails the turn with no model
// request: shell-relay.e2e.mjs). Unit tests on the module and through the plugin's own hook. No network, no opencode binary.

import { after, afterEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { loadManta, pluginCtx, restoreFetchAfterEach } from "./manta-plugin-kit.mjs";
import { createWorld } from "../../src/server/handoff/testWorld.mjs";

const { tree, imp } = await loadManta("9a1b".repeat(8));
after(() => tree.cleanup());
restoreFetchAfterEach(afterEach);
const { createRetiredGuard } = await imp("lib/retiredGuard.mjs");
const pluginDef = (await imp("index.mjs")).default;

const user = (text, id = "msg_r1") => ({ id, role: "user", content: [{ type: "text", text }] });
const SHELL = '<shell id="sh_1" state="completed" command="sleep 1">\nok\n</shell>';
const TASK = '<subagent sessionID="ses_c" state="completed" description="d">\nok\n</subagent>';
// What OpenCode 2.6.7 sends for the same results (its session/background-result.ts).
const SHELL_267 = '<background-result kind="shell" id="sh_1" state="completed" command="sleep 1">\nok\n</background-result>';
const TASK_267 = '<background-result kind="subagent" sessionID="ses_c" state="completed" description="d">\nok\n</background-result>';
const request = (...messages) => ({ sessionID: "ses_old", system: [], messages, tools: {} });

/** A guard over a fake box that answers `answers` in turn (the last one repeats): a verdict, "down", or an HTTP status. The clock only moves when the guard sleeps. */
function guard(...answers) {
  let clock = 0;
  const asked = [];
  const logged = [];
  const g = createRetiredGuard({
    fetch: async (url) => {
      asked.push(new URL(url));
      const a = answers.length > 1 ? answers.shift() : answers[0];
      if (a === "down") throw new Error("ECONNREFUSED");
      if (typeof a === "number") return { ok: false, status: a, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => ({ verdict: a }) };
    },
    base: () => "http://manta.test",
    headers: () => ({}),
    now: () => clock,
    sleep: async (ms) => void (clock += ms),
    log: (m) => logged.push(m),
  });
  return { g, asked, logged, elapsed: () => clock };
}

describe("which requests are asked about", () => {
  test("only a request answering a background result (shell or task), naming the session and that message", async () => {
    for (const text of [SHELL, TASK, SHELL_267, TASK_267]) {
      const { g, asked } = guard("run");
      await g.onContext(request(user("go", "msg_u"), user(text)));
      assert.equal(asked.length, 1);
      assert.equal(asked[0].pathname, "/api/handoff/result-wake");
      assert.deepEqual(Object.fromEntries(asked[0].searchParams), { sessionID: "ses_old", messageID: "msg_r1" });
    }
  });

  test("never for a person's message, a tool loop, or an event without messages", async () => {
    const { g, asked } = guard("refuse");
    await g.onContext(request(user("go")));
    await g.onContext(request(user(SHELL), { id: "msg_a", role: "assistant", content: [] }, { role: "tool", content: [] }));
    await g.onContext({ sessionID: "ses_old" });
    await g.onContext(undefined);
    assert.equal(asked.length, 0);
  });
});

describe("the verdict", () => {
  test("refuse throws; run lets the request through", async () => {
    await assert.rejects(guard("refuse").g.onContext(request(user(SHELL))), /handed off/);
    await guard("run").g.onContext(request(user(SHELL)));
  });

  test("wait holds the request until the handoff has settled, also while the box can't be reached", async () => {
    const committed = guard("wait", "wait", "down", "down", "refuse");
    await assert.rejects(committed.g.onContext(request(user(SHELL))), /handed off/);
    assert.equal(committed.asked.length, 5);
    const rolledBack = guard("wait", "run");
    await rolledBack.g.onContext(request(user(SHELL)));
    assert.equal(rolledBack.asked.length, 2);
  });

  test("a handoff that never settles ends in a refusal, not a request that hangs for ever", async () => {
    const { g, elapsed } = guard("wait");
    await assert.rejects(g.onContext(request(user(SHELL))), /handed off/);
    assert.ok(elapsed() >= 600_000 && elapsed() < 700_000, `${elapsed()} ms`);
  });

  test("a box that is restarting is asked again; one that stays down lets the request through, and says so", async () => {
    await assert.rejects(guard("down", 503, "refuse").g.onContext(request(user(SHELL))), /handed off/);
    const down = guard("down");
    await down.g.onContext(request(user(SHELL)));
    assert.ok(down.elapsed() >= 30_000 && down.elapsed() < 40_000, `${down.elapsed()} ms`);
    assert.equal(down.logged.length, 1);
  });

  test("an older box without the route lets the request through at once", async () => {
    const { g, asked } = guard(404);
    await g.onContext(request(user(SHELL)));
    assert.equal(asked.length, 1);
  });
});

// ---- a slow box: the guard against the real engine ------------------------------------------------------------

/** ses_old was handed off; the guard asks the real engine, and gives an ask 40 ms as the plugin gives it 5 s. `tick(n)` runs on the n-th pause. */
function slowBox(tick = () => {}) {
  const w = createWorld({ mode: "off" });
  w.disk.json = JSON.stringify({ version: 1, records: {}, links: { ses_old: { replacedBy: "ses_new", branches: [] }, ses_new: { replaces: "ses_old", branches: [] } } });
  w.timelines.set("ses_old", [{ id: "msg_idle", type: "idle" }, { id: "msg_r1", type: "synthetic", metadata: { source: "shell", jobID: "sh_1" } }]);
  const engine = w.build({ resultReadGraceMs: 2 });
  let clock = 0;
  let pauses = 0;
  const g = createRetiredGuard({
    fetch: async (url) => {
      const q = new URL(url).searchParams;
      let timer;
      const verdict = await Promise.race([
        engine.resultWake({ sessionId: q.get("sessionID"), messageId: q.get("messageID") }),
        new Promise((_, reject) => (timer = setTimeout(reject, 40, new Error("timed out")))),
      ]).finally(() => clearTimeout(timer));
      return { ok: true, status: 200, json: async () => ({ verdict }) };
    },
    base: () => "http://manta.test",
    headers: () => ({}),
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
      tick(++pauses);
    },
    log: () => {},
  });
  return { w, g, elapsed: () => clock };
}

test("a replaced chat whose timeline takes longer to read than the box can be unreachable is still refused, on one read", async () => {
  let release;
  const read = new Promise((r) => (release = r));
  const { w, g, elapsed } = slowBox((n) => n === 45 && release());
  w.beforeTimeline = () => read;
  await assert.rejects(g.onContext(request(user(SHELL))), /handed off/);
  assert.ok(elapsed() > 30_000, `${elapsed()} ms`);
  assert.equal(w.timelineReads.length, 1);
});

test("a replaced chat whose timeline keeps failing to read is never run", async () => {
  const { w, g, elapsed } = slowBox();
  w.failReads.add("ses_old");
  await assert.rejects(g.onContext(request(user(SHELL))), /handed off/);
  assert.ok(elapsed() >= 600_000, `${elapsed()} ms`);
});

test("the plugin's context hook refuses the retired chat's turn (the refusal is not swallowed)", async () => {
  globalThis.fetch = async (url) => new Response(new URL(String(url)).pathname === "/api/handoff/result-wake" ? '{"verdict":"refuse"}' : '{"text":""}');
  const ctx = pluginCtx();
  await pluginDef.setup(ctx);
  await assert.rejects(ctx.hooks.context.fn(request(user(SHELL))), /handed off/);
});

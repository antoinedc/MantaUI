// boxReadAround.test.mjs — reading around a message must not hold up the server, however much the messages hold.
import test from "node:test";
import assert from "node:assert/strict";
import { contextAround, CONTEXT_LIMITS } from "./boxReadContext.mjs";
import { closeDbWorkers } from "./dbOffload.mjs";
import { createFixtureDb, sqliteAvailable, withFixtureDb } from "./fixtures/opencodeV2DbFixture.mjs";

const hasSqlite = await sqliteAvailable();

/** The longest the event loop went without running a 1 ms timer while `fn` ran. */
async function longestStall(fn) {
  let longest = 0;
  let last = performance.now();
  const tick = () => {
    const now = performance.now();
    longest = Math.max(longest, now - last);
    last = now;
  };
  const timer = setInterval(tick, 1);
  try {
    const result = await fn();
    tick();
    return { result, longest };
  } finally {
    clearInterval(timer);
  }
}

test("around: 40 messages of heavy tool output are answered in budget without stalling the server", async (t) => {
  if (!hasSqlite) return t.skip("node:sqlite unavailable on this runtime");
  const messages = Array.from({ length: 40 }, (_, i) => ({ id: `m${i}`, sessionId: "s", timeCreated: 1000 + i, data: { role: "assistant" } }));
  const parts = messages.flatMap((m) =>
    Array.from({ length: 20 }, (_, p) => ({
      id: `p_${m.id}_${p}`,
      messageId: m.id,
      sessionId: "s",
      timeCreated: m.timeCreated,
      data: { type: "tool", tool: "bash", state: { status: "completed", output: 'a "line"\n'.repeat(800) } },
    })),
  );
  const fixture = await createFixtureDb({ sessions: [{ id: "s", directory: "/repo", timeUpdated: 2000 }], messages, parts });
  try {
    await withFixtureDb(fixture, async () => {
      // the worker is started first: its startup is not what is measured
      await contextAround({ sessionId: "s", messageId: "m0", before: 0, after: 0 });
      const { result, longest } = await longestStall(() => contextAround({ sessionId: "s", messageId: "m39", before: 39, after: 0 }));
      assert.equal(result.status, "ok", result.detail);
      assert.equal(result.truncated, true);
      assert.ok(result.messages.some((m) => m.anchor), "the asked message is kept");
      assert.ok(Buffer.byteLength(JSON.stringify(result)) <= CONTEXT_LIMITS.textBudgetBytes);
      // The target is 50 ms (measured: a few ms); the margin is for a loaded CI machine. On the main thread it took seconds.
      assert.ok(longest < 250, `the event loop stalled for ${Math.round(longest)} ms`);
    });
  } finally {
    await closeDbWorkers();
    fixture.close();
  }
});

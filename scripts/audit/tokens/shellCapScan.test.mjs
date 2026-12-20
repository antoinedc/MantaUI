import { test } from "node:test";
import assert from "node:assert/strict";
import { capShellText } from "../../../docs/opencode-plugins-v2/manta/lib/shellCap.ts";
import { createFixtureDb, sqliteAvailable, withFixtureDb } from "../../../src/server/fixtures/opencodeV2DbFixture.mjs";
import { scanTrialSessions } from "./shellCapScan.mjs";

const T = Date.UTC(2026, 11, 18, 10, 0);
const stamp = (arm, extra = {}) => JSON.stringify({ manta: { shellCap: arm, ...extra } });
const tool = (name, input, text) => ({ type: "tool", id: `t_${name}`, name, state: { status: "completed", input, ...(text === undefined ? {} : { content: [{ type: "text", text }] }) } });
const assistant = (id, sessionId, seq, content, over = {}) => ({
  id, sessionId, timeCreated: T + seq,
  v2: { type: "assistant", data: { agent: "build", model: { providerID: "anthropic", id: "claude-sonnet-5-5" }, cost: 0.5, time: { created: T + seq }, content, ...over } },
});

test("the scan reads the trial's sessions only: stamped, active in the window, with their tool calls, priced requests and compactions", { skip: !(await sqliteAvailable()) }, async () => {
  const body = Array.from({ length: 700 }, (_, k) => `ok line ${String(k).padStart(5, "0")} the quick brown fox jumps over the lazy`).join("\n");
  const capped = capShellText(body, "/tool_abc").text;
  const fixture = await createFixtureDb({
    sessions: [
      { id: "on1", parentId: "lead", timeCreated: T, timeUpdated: T + 10_000 },
      { id: "off1", timeCreated: T, timeUpdated: T + 10_000 },
      { id: "chat", timeCreated: T, timeUpdated: T + 10_000 }, // no stamp
      { id: "old", timeCreated: T - 9e9, timeUpdated: T - 8e9 }, // stamped but last active before the window
    ],
    messages: [
      assistant("m1", "on1", 1, [tool("shell", { command: "npm   test\n" }, capped), tool("read", { filePath: "/p", offset: 5 }, "short"), tool("shell", { command: "ls" }, "a short result")]),
      assistant("m2", "on1", 2, [], { model: { providerID: "openai", id: "claude-sonnet-5-5" } }), // another provider (even with a priced model name): no priced request
      { id: "m3", sessionId: "on1", timeCreated: T + 3, v2: { type: "compaction", data: {} } },
      { id: "m4", sessionId: "on1", timeCreated: T + 4, v2: { type: "user", data: { text: "hi" } } },
      assistant("m5", "off1", 1, [tool("bash", { command: "cat big" }, body)]),
      assistant("m6", "chat", 1, [tool("shell", { command: "x" }, body)]),
      assistant("m7", "old", 1, [tool("shell", { command: "x" }, body)]),
    ],
  });
  try {
    const { DatabaseSync } = await import("node:sqlite");
    const rw = new DatabaseSync(fixture.dbPath);
    rw.exec("ALTER TABLE session_v2 ADD COLUMN metadata TEXT"); // the real store has it; the shared fixture's schema leaves it out
    const set = rw.prepare("UPDATE session_v2 SET metadata = ? WHERE id = ?");
    set.run(stamp("on", { shellCapTask: "jobA" }), "on1");
    set.run(stamp("off"), "off1");
    set.run(stamp("on"), "old");
    rw.close();
    await withFixtureDb(fixture, async ({ dbPath }) => {
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const { sessions } = scanTrialSessions(db, { since: T - 1000, until: T + 60_000 });
        assert.deepEqual(sessions.map((s) => [s.sid, s.arm, s.parent]).sort(), [["off1", "off", null], ["on1", "on", "lead"]]);
        const on = sessions.find((s) => s.sid === "on1");
        assert.deepEqual(on.calls.map((c) => [c.seq, c.i, c.name, c.cmd, c.out, c.ranged]), [
          [0, 0, "shell", "npm test", capped.length, false], // message numbers run from 0 in a session
          [0, 1, "read", "", 5, true],
          [0, 2, "shell", "ls", 14, false],
        ]);
        assert.equal(on.calls[0].text, capped, "a long shell result keeps its text");
        assert.equal(on.calls[2].text, null, "a short one does not");
        assert.equal(on.calls[0].t, T + 1);
        assert.deepEqual(on.reqs.map((r) => [r.seq, r.model, r.cost]), [[0, "claude-sonnet-5-5", 0.5]]);
        assert.deepEqual(on.comps, [{ s: "on1", seq: 2 }]);
        const off = sessions.find((s) => s.sid === "off1");
        assert.deepEqual([off.calls[0].name, off.calls[0].cmd, off.calls[0].out, off.calls[0].text === body], ["bash", "cat big", body.length, true]);
      } finally {
        db.close();
      }
    });
  } finally {
    fixture.close();
  }
});

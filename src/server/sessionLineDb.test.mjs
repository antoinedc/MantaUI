// The last lines of a list's rows are read from opencode's database in one go (#455): no opencode request per row, and a
// bounded fallback for the rows the database doesn't have (a task machine's session) or when it can't be read.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createSessionLines, statusLineOf } from "./sessionLine.mjs";
import { runDbTask } from "./dbOffload.mjs";
import { summarizeTranscript } from "./peers.mjs";
import { mapTimeline } from "../shared/opencodeV2.mjs";
import { createFixtureDb, withFixtureDb, sqliteAvailable } from "./fixtures/opencodeV2DbFixture.mjs";

const skip = (await sqliteAvailable()) ? false : "node:sqlite unavailable";

// the wiring of index.mjs
const readLastLines = async (ids) => (await runDbTask("sessionLastLines", { ids }, { timeoutMs: 5_000, lane: "user" })).lines;

const user = (text) => ({ type: "user", data: { text, time: { created: 1 } } });
const assistant = (...content) => ({ type: "assistant", data: { content, time: { created: 1 } } });
const text = (t) => ({ type: "text", text: t });
const tool = { type: "tool", id: "toolu_1", name: "shell", state: { status: "completed", input: {}, content: [] } };
const background = { type: "synthetic", data: { text: "done", metadata: { source: "subagent", childID: "ses_child", state: "completed" } } };

/** sessions: { [id]: rows, oldest first } */
function seed(sessions) {
  const messages = [];
  for (const [sid, rows] of Object.entries(sessions)) {
    rows.forEach((v2, i) => messages.push({ id: `msg_${sid}_${String(i).padStart(3, "0")}`, sessionId: sid, timeCreated: i + 1, v2 }));
  }
  return { sessions: Object.keys(sessions).map((id) => ({ id })), messages };
}

async function withDb(sessions, fn) {
  const fixture = await createFixtureDb(seed(sessions));
  try {
    return await withFixtureDb(fixture, fn);
  } finally {
    fixture.close();
  }
}

/** An opencode that never answers: it only ends when its request is aborted (and not even then with `deaf`). */
function silentOpencode({ deaf = false } = {}) {
  const calls = { ids: [], inFlight: 0, most: 0 };
  const lastAssistantOf = (sid, { signal }) => {
    calls.ids.push(sid);
    calls.most = Math.max(calls.most, ++calls.inFlight);
    return new Promise((_, reject) => {
      if (!deaf) signal.addEventListener("abort", () => (calls.inFlight--, reject(signal.reason)), { once: true });
    });
  };
  return { calls, lastAssistantOf };
}

const ids = (n) => Array.from({ length: n }, (_, i) => `ses_${String(i).padStart(2, "0")}`);
const chats = (n) => Object.fromEntries(ids(n).map((id) => [id, [user("go"), assistant(text(`Done with ${id.replace("_", " ")}.`))]]));

test("50 conversations get their lines without one opencode request", { skip }, async () => {
  await withDb(chats(50), async () => {
    const opencode = silentOpencode();
    const lines = createSessionLines({ readReports: async () => ({}), readLastLines, lastAssistantOf: opencode.lastAssistantOf });
    const out = await lines.read(ids(50).map((sessionId) => ({ sessionId })));
    assert.equal(out.ses_00, "Done with ses 00.");
    assert.equal(out.ses_49, "Done with ses 49.");
    assert.deepEqual(opencode.calls.ids, []);
  });
});

test("an opencode that never answers still gives the rows in under 5 s, a machine session included", { skip }, async () => {
  await withDb(chats(3), async () => {
    for (const deaf of [false, true]) {
      const opencode = silentOpencode({ deaf });
      const lines = createSessionLines({ readReports: async () => ({}), readLastLines, lastAssistantOf: opencode.lastAssistantOf });
      const started = Date.now();
      const out = await lines.read([...ids(3), "ses_machine"].map((sessionId) => ({ sessionId })));
      assert.ok(Date.now() - started < 5_000, `took ${Date.now() - started} ms`);
      assert.deepEqual(out, { ses_00: "Done with ses 00.", ses_01: "Done with ses 01.", ses_02: "Done with ses 02.", ses_machine: "" });
      assert.deepEqual(opencode.calls.ids, ["ses_machine"], "absent from the database is asked, not taken as empty");
    }
  });
});

test("a row that runs out of time keeps its last known line", async () => {
  let clock = 1_000_000;
  let answer = async () => "Waiting for the build.";
  const lines = createSessionLines({
    readReports: async () => ({}),
    readLastLines: async () => ({}),
    lastAssistantOf: (sid, opts) => answer(sid, opts),
    now: () => clock,
    fallbackMs: 30,
  });
  assert.deepEqual(await lines.read([{ sessionId: "ses_m" }]), { ses_m: "Waiting for the build." });
  clock += 60_000;
  answer = silentOpencode().lastAssistantOf;
  assert.deepEqual(await lines.read([{ sessionId: "ses_m" }]), { ses_m: "Waiting for the build." });
});

test("an unreadable database: at most 4 requests at a time, one time limit for all of them", async () => {
  const opencode = silentOpencode();
  const lines = createSessionLines({
    readReports: async () => ({}),
    readLastLines: async () => {
      throw new Error("no readable opencode.db");
    },
    lastAssistantOf: opencode.lastAssistantOf,
    fallbackMs: 50,
  });
  const out = await lines.read(ids(12).map((sessionId) => ({ sessionId })));
  assert.deepEqual(Object.values(out), Array(12).fill(""));
  assert.equal(opencode.calls.most, 4);
  assert.equal(opencode.calls.ids.length, 4, "no request starts after the time is up");
});

test("a list longer than 200 rows is not read again within the 20 s", async () => {
  const asked = [];
  const lines = createSessionLines({
    readReports: async () => ({}),
    readLastLines: async (sids) => (asked.push(sids.length), Object.fromEntries(sids.map((s) => [s, "ok"]))),
  });
  const targets = ids(300).map((sessionId) => ({ sessionId }));
  await lines.read(targets);
  await lines.read(targets);
  assert.deepEqual(asked, [300]);
});

// The same line as the request-per-row reader gave: the newest 6 messages of the transcript, the last assistant one with text.
const SAME = {
  ses_parts: [[user("go"), assistant(text("First part.\n"), tool, text("Second part."))], "Second part."],
  ses_joined: [[assistant(text("Half a "), text("sentence."))], "Half a sentence."],
  ses_toolonly: [[user("go"), assistant(text("I'll look.")), assistant(tool)], "I'll look."],
  ses_old: [[assistant(text("Too old.")), ...Array.from({ length: 6 }, () => assistant(tool))], ""],
  ses_sixth: [[assistant(text("Just in.")), ...Array.from({ length: 5 }, () => user("more"))], "Just in."],
  // a background task's card is one of the 6 messages; bookkeeping records are not
  ses_card: [[assistant(text("Too old.")), ...Array.from({ length: 5 }, () => user("x")), background], ""],
  ses_book: [[assistant(text("Still here.")), ...Array.from({ length: 9 }, () => ({ type: "idle", data: {} }))], "Still here."],
  ses_running: [[assistant(text("Earlier.")), user("go"), assistant()], "Earlier."],
  ses_compacted: [[assistant(text("Before.")), { type: "compaction", data: { status: "completed", summary: "## Objective\nShip it." } }], "Ship it."],
  ses_long: [[assistant(text(`Intro.\n- ${"word ".repeat(3000)}\n\n\`\`\`\n`))], statusLineOf(`- ${"word ".repeat(3000)}`)],
  ses_empty: [[], ""],
};

test("the database reader gives the same line as the transcript read it replaces", { skip }, async () => {
  const sessions = Object.fromEntries(Object.entries(SAME).map(([id, [rows]]) => [id, rows]));
  await withDb(sessions, async () => {
    const opencode = silentOpencode();
    const lines = createSessionLines({ readReports: async () => ({}), readLastLines, lastAssistantOf: opencode.lastAssistantOf });
    const out = await lines.read(Object.keys(SAME).map((sessionId) => ({ sessionId })));
    for (const [id, [rows, expected]] of Object.entries(SAME)) {
      const records = rows.map((r, i) => ({ ...r.data, id: `m${i}`, type: r.type }));
      const before = statusLineOf(summarizeTranscript(mapTimeline(records, { sessionID: id }).slice(-6)).lastAssistant ?? "");
      assert.equal(before, expected, `${id}: the transcript read`);
      assert.equal(out[id], expected, `${id}: the database read`);
    }
    assert.deepEqual(opencode.calls.ids, []);
  });
});

test("a report or a to-do still wins, and such a row is not looked up", { skip }, async () => {
  await withDb(chats(3), async () => {
    const asked = [];
    const lines = createSessionLines({
      readReports: async () => ({ ses_00: { label: "Auditing", updatedAt: Date.now() } }),
      todosOf: (sid) => (sid === "ses_01" ? [{ content: "write tests", status: "in_progress" }] : null),
      readLastLines: (sids) => (asked.push(...sids), readLastLines(sids)),
    });
    const out = await lines.read(ids(3).map((sessionId) => ({ sessionId })));
    assert.deepEqual(out, { ses_00: "Auditing", ses_01: "write tests", ses_02: "Done with ses 02." });
    assert.deepEqual(asked, ["ses_02"]);
  });
});

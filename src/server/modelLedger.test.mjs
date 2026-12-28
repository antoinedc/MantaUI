// Tests for modelLedger.mjs — the read-only spend/latency ledger.
// Pure: all fixtures run against `aggregate`, never a real database. Run via
// `npm run test:server` (node:test).

import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { readSessionMetaFor, tokensSent, aggregate, aggregateEndpointStats, aggregateBySession, aggregateDailySeries, aggregateHourlySeries, endpointSummary, _resetEndpointSummaryCache, fetchLedgerRows, ROUTING_LEDGER_WINDOW_MS } from "./modelLedger.mjs";
import { _resetDbHandle } from "./opencodeDb.mjs";
import { _setWorkerFactory, _shutdownOffload } from "./dbOffload.mjs";
import { Worker } from "node:worker_threads";

// ---- V2 store helpers -----------------------------------------------------
// The suite's message data was written in V1's flat shape ({role, providerID,
// modelID, cost, tokens, time}). OpenCode V2 stores the same turn as a
// `session_message` row: type 'user' | 'assistant', assistant data
// {model:{providerID,id}, cost, tokens, time, content}. This converts a seeded
// V1-shaped JSON string into the V2 (type, data) pair; text that is not JSON is
// kept verbatim as a malformed assistant row.
function v2Row(dataStr) {
  let d;
  try {
    d = JSON.parse(dataStr);
  } catch {
    return { type: "assistant", data: dataStr };
  }
  if (!d || typeof d !== "object") return { type: "assistant", data: dataStr };
  if (d.role === "user") return { type: "user", data: JSON.stringify({ text: d.content ?? "", time: { created: 1 } }) };
  const { role: _r, providerID, modelID, ...rest } = d;
  return { type: "assistant", data: JSON.stringify({ ...rest, model: { providerID, id: modelID }, content: rest.content ?? [] }) };
}
// node:sqlite's DatabaseSync, or (after t.skip) null on a runtime without it.
async function sqliteOrSkip(t) {
  try {
    return (await import("node:sqlite")).DatabaseSync;
  } catch {
    t.skip("node:sqlite unavailable on this runtime");
    return null;
  }
}
const V2_LEDGER_SCHEMA = `
  CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT, agent TEXT, directory TEXT, time_updated INTEGER);
  CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
  CREATE INDEX session_message_session_time_created_id_idx ON session_message(session_id, time_created, id);
`;
let v2Seq = 0;
function insertV2Message(db, id, sessionId, ts, dataStr) {
  const { type, data } = v2Row(dataStr);
  db.prepare("INSERT OR REPLACE INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?,?,?,?,?,?,?)").run(id, sessionId, type, ++v2Seq, ts, ts, data);
}


// Fixture builder. Fill only the fields a test cares about.
function row(over = {}) {
  return {
    providerID: "anthropic",
    modelID: "claude-sonnet-4-6",
    agent: "build",
    parentId: null,
    directory: "/work/proj",
    cost: 0,
    input: 0,
    output: 0,
    reasoning: 0,
    cacheRead: 0,
    cacheWrite: 0,
    startedMs: 0,
    completedMs: 0,
    ...over,
  };
}

const closeTo = (actual, expected, tol, msg) =>
  assert.ok(Math.abs(actual - expected) <= tol, `${msg}: ${actual} !≈ ${expected} (±${tol})`);

// Assert every numeric field in the ledger is finite (no NaN/Infinity).
function assertFinite(ledger) {
  const nums = [ledger.totals, ledger.cacheShare, ...ledger.byModel, ...ledger.byAgent, ...ledger.byProject];
  for (const obj of nums) {
    for (const v of Object.values(obj)) {
      if (typeof v === "number") assert.ok(Number.isFinite(v), `non-finite value: ${v}`);
    }
  }
}

test("cache-share fractions sum to 1 and match a hand-computed fixture", () => {
  const ledger = aggregate([
    row({ cost: 1, input: 100, output: 10, cacheRead: 50, cacheWrite: 40 }),
  ]);
  // proxy = 100 + 10 + 50 + 40 = 200
  closeTo(ledger.cacheShare.output, 10 / 200, 1e-9, "output");
  closeTo(ledger.cacheShare.cacheRead, 50 / 200, 1e-9, "cacheRead");
  closeTo(ledger.cacheShare.cacheWrite, 40 / 200, 1e-9, "cacheWrite");
  closeTo(ledger.cacheShare.input, 100 / 200, 1e-9, "input");
  const sum =
    ledger.cacheShare.output + ledger.cacheShare.cacheRead + ledger.cacheShare.cacheWrite + ledger.cacheShare.input;
  closeTo(sum, 1, 1e-3, "sum");
});

test("costPerTurn and tokensPerSec correct on a 3-row fixture", () => {
  const ledger = aggregate([
    row({ providerID: "p", modelID: "m", cost: 6, output: 200, startedMs: 1000, completedMs: 3000 }),
    row({ providerID: "p", modelID: "m", cost: 4, output: 100, startedMs: 2000, completedMs: 4000 }),
    row({ providerID: "p", modelID: "m", cost: 2, output: 300, startedMs: 500, completedMs: 1500 }),
  ]);
  const model = ledger.byModel[0];
  assert.equal(model.key, "p/m");
  assert.equal(model.turns, 3);
  // cost 6+4+2 = 12, / 3 turns
  closeTo(model.costPerTurn, 4, 1e-9, "costPerTurn");
  closeTo(model.outPerTurn, 200, 1e-9, "outPerTurn");
  // output 200+100+300 = 600; durations 2000+2000+1000 ms = 5s → 600/5 = 120
  closeTo(model.tokensPerSec, 120, 1e-9, "tokensPerSec");
  assertFinite(ledger);
});

test("missing/zero/oversize durations are excluded from timing but included in cost", () => {
  const validMs = 5000; // 5s, in budget
  const ledger = aggregate([
    row({ cost: 10, output: 100, startedMs: 100, completedMs: 100 + validMs }), // valid
    row({ cost: 20, output: 100, startedMs: 1000, completedMs: undefined }), // completed missing
    row({ cost: 30, output: 100, startedMs: 1000, completedMs: 1000 }), // zero-length
    row({ cost: 40, output: 100, startedMs: 1000, completedMs: 1000 + 601_000 }), // > 600s
  ]);
  // All four still count for cost.
  assert.equal(ledger.totals.turns, 4);
  closeTo(ledger.totals.cost, 100, 1e-9, "cost");
  const model = ledger.byModel[0];
  closeTo(model.costPerTurn, 25, 1e-9, "costPerTurn");
  // Timing uses only the single valid row: output 100, duration 5s → 20 tok/s.
  closeTo(model.tokensPerSec, 100 / 5, 1e-9, "tokensPerSec");
  // 1 timed turn < 5 → percentiles null.
  assert.equal(model.p50Ms, null);
  assert.equal(model.p90Ms, null);
  assertFinite(ledger);
});

test("p50/p90 are null below 5 timed turns, finite above", () => {
  const few = aggregate([
    row({ startedMs: 0, completedMs: 100 }),
    row({ startedMs: 0, completedMs: 200 }),
  ]);
  assert.equal(few.byModel[0].p50Ms, null);
  assert.equal(few.byModel[0].p90Ms, null);

  const five = aggregate([
    row({ startedMs: 1000, completedMs: 1100 }),
    row({ startedMs: 1000, completedMs: 1200 }),
    row({ startedMs: 1000, completedMs: 1300 }),
    row({ startedMs: 1000, completedMs: 1400 }),
    row({ startedMs: 1000, completedMs: 1500 }),
  ]);
  assert.equal(typeof five.byModel[0].p50Ms, "number");
  assert.equal(typeof five.byModel[0].p90Ms, "number");
  assertFinite(five);
});

test("empty input yields all zeros and no NaN", () => {
  const ledger = aggregate([]);
  assert.equal(ledger.totals.turns, 0);
  assert.equal(ledger.totals.cost, 0);
  assert.equal(ledger.totals.input, 0);
  assert.equal(ledger.totals.output, 0);
  assert.equal(ledger.totals.cacheRead, 0);
  assert.equal(ledger.totals.cacheWrite, 0);
  assert.equal(ledger.byModel.length, 0);
  assert.equal(ledger.byAgent.length, 0);
  assert.equal(ledger.byProject.length, 0);
  // Explicit NaN/Infinity assertion (test 5).
  for (const v of Object.values(ledger.totals)) assert.ok(Number.isFinite(v));
  for (const v of Object.values(ledger.cacheShare)) assert.ok(Number.isFinite(v));
});

test("byAgent marks isChild correctly from parentId", () => {
  const ledger = aggregate([
    row({ agent: "explore", parentId: "ses-child" }), // subagent session
    row({ agent: "explore", parentId: "ses-child" }),
    row({ agent: "build", parentId: null }), // top-level session
    row({ agent: "general", providerID: "x", modelID: "y", parentId: "ses-2" }),
  ]);
  const byAgent = Object.fromEntries(ledger.byAgent.map((a) => [a.agent, a]));
  assert.equal(byAgent.explore.isChild, true);
  assert.equal(byAgent.build.isChild, false);
  assert.equal(byAgent.general.isChild, true);
  assertFinite(ledger);
});

test("every array is sorted by cost descending", () => {
  const ledger = aggregate([
    row({ providerID: "a", modelID: "a", cost: 5, agent: "one", directory: "/x", startedMs: 0, completedMs: 100 }),
    row({ providerID: "a", modelID: "b", cost: 9, agent: "two", directory: "/y", startedMs: 0, completedMs: 100 }),
    row({ providerID: "a", modelID: "c", cost: 2, agent: "three", directory: "/z", startedMs: 0, completedMs: 100 }),
  ]);
  const desc = (arr, get) => arr.every((v, i) => i === 0 || get(arr[i - 1]) >= get(v));
  assert.ok(desc(ledger.byModel, (m) => m.cost));
  assert.ok(desc(ledger.byAgent, (a) => a.cost));
  assert.ok(desc(ledger.byProject, (p) => p.cost));
  assert.equal(ledger.byModel[0].key, "a/b");
});

// ---- aggregateBySession (Optimizer P1.1) ----
// Rows are the flat ledger rows from fetchLedgerRows (sessionID + tokens).

function srow(over = {}) {
  return {
    sessionID: "s1",
    cost: 0,
    input: 0,
    cacheRead: 0,
    cacheWrite: 0,
    output: 0,
    startedMs: 0,
    ...over,
  };
}

test("aggregateBySession orders by cost descending and caps at the top 20", () => {
  // 25 sessions, all cost 1 except the first two (higher cost) — expect the
  // highest-cost one first, then exactly 20 entries.
  const rows = [];
  for (let i = 0; i < 25; i++) {
    rows.push(srow({ sessionID: `s${String(i).padStart(2, "0")}`, cost: 1 }));
  }
  rows.push(srow({ sessionID: "hot", cost: 50 }));
  rows.push(srow({ sessionID: "warm", cost: 30 }));

  const out = aggregateBySession(rows);
  assert.equal(out.length, 20);
  assert.equal(out[0].sessionID, "hot");
  assert.equal(out[1].sessionID, "warm");
  // The rest are descending by cost, all equal (1).
  for (let i = 1; i < out.length - 1; i++) {
    assert.ok(out[i].cost >= out[i + 1].cost, "cost must be non-increasing");
  }
});

test("aggregateBySession folds tokensSent = input + cacheRead + cacheWrite + output and collapses null session", () => {
  const out = aggregateBySession([
    srow({ sessionID: "a", input: 1, cacheRead: 2, cacheWrite: 3, output: 4, cost: 5 }),
    srow({ sessionID: "a", input: 10, cacheRead: 0, cacheWrite: 0, output: 0, cost: 1 }),
    srow({ sessionID: null, input: 100, cacheRead: 0, cacheWrite: 0, output: 0, cost: 2 }),
    srow({ sessionID: null, input: 0, cacheRead: 0, cacheWrite: 0, output: 50, cost: 2 }),
  ]);
  const a = out.find((e) => e.sessionID === "a");
  const nul = out.find((e) => e.sessionID === null);
  assert.deepEqual(a, { sessionID: "a", turns: 2, cost: 6, tokensSent: 20 });
  // null sessions collapse into ONE bucket so spend is never dropped.
  assert.deepEqual(nul, { sessionID: null, turns: 2, cost: 4, tokensSent: 150 });
});

// ---- aggregateDailySeries (Optimizer P1.1) ----

test("aggregateDailySeries zero-fills days with no rows, oldest→newest", () => {
  // now = a known local date; put one row on today and one 2 days ago.
  const now = new Date(2026, 7, 24, 12, 0, 0).getTime(); // Aug 24 2026
  const twoDaysAgo = new Date(2026, 7, 22, 12, 0, 0).getTime();
  const out = aggregateDailySeries(
    [
      srow({ startedMs: now, input: 1, cacheRead: 0, cacheWrite: 0, output: 9 }),
      srow({ startedMs: twoDaysAgo, input: 5, cacheRead: 5, cacheWrite: 5, output: 5 }),
    ],
    5,
    now,
  );
  assert.equal(out.length, 5);
  assert.equal(out[0].day, "2026-08-20");
  assert.equal(out[0].tokensSent, 0); // no row
  assert.equal(out[2].day, "2026-08-22");
  assert.equal(out[2].tokensSent, 20); // 5+5+5+5
  assert.equal(out[4].day, "2026-08-24");
  assert.equal(out[4].tokensSent, 10); // 1+9
  // oldest→newest
  for (let i = 0; i < out.length - 1; i++) assert.ok(out[i].day < out[i + 1].day);
});

test("aggregateDailySeries default window is 30 days", () => {
  const now = new Date(2026, 0, 5).getTime();
  const out = aggregateDailySeries([], 30, now);
  assert.equal(out.length, 30);
  assert.equal(out[0].day, "2025-12-07");
  assert.equal(out[29].day, "2026-01-05");
});

test("aggregateDailySeries tokensSent formula: input=1,cacheRead=2,cacheWrite=3,output=4 → 10", () => {
  const now = new Date(2026, 7, 24, 12, 0, 0).getTime();
  const out = aggregateDailySeries(
    [srow({ startedMs: now, input: 1, cacheRead: 2, cacheWrite: 3, output: 4 })],
    1,
    now,
  );
  assert.equal(out.length, 1);
  assert.equal(out[0].tokensSent, 10);
});

test("tokensSent (exported for the background budget): all input buckets + output; reasoning is not counted (the ledger's own series must not change)", () => {
  assert.equal(tokensSent({ input: 1, cacheRead: 2, cacheWrite: 3, output: 4 }), 10);
  assert.equal(tokensSent({ input: 1, cacheRead: 2, cacheWrite: 3, output: 4, reasoning: 5 }), 10);
  assert.equal(tokensSent({ input: null, output: "x", reasoning: undefined }), 0);
  assert.equal(tokensSent(null), 0);
});

// ---- aggregateHourlySeries (BET-1369) ----

test("aggregateHourlySeries zero-fills hours with no rows, oldest→newest", () => {
  // now = a known local time; put one row on the current hour and one 2h prior.
  const now = new Date(2026, 7, 24, 14, 30, 0).getTime(); // Aug 24 2026 14:30
  const twoHoursAgo = new Date(2026, 7, 24, 12, 45, 0).getTime();
  const out = aggregateHourlySeries(
    [
      srow({ startedMs: now, input: 1, cacheRead: 0, cacheWrite: 0, output: 9 }),
      srow({ startedMs: twoHoursAgo, input: 5, cacheRead: 5, cacheWrite: 5, output: 5 }),
    ],
    24,
    now,
  );
  assert.equal(out.length, 24);
  assert.equal(out[0].hour, "2026-08-23T15"); // oldest bucket is 23h before now
  assert.equal(out[0].tokensSent, 0); // no row in the oldest hour
  assert.equal(out[2].hour, "2026-08-23T17");
  assert.equal(out[2].tokensSent, 0); // no row
  assert.equal(out[23].hour, "2026-08-24T14"); // newest = the current hour
  assert.equal(out[23].tokensSent, 10); // 1+9
  assert.equal(out[21].hour, "2026-08-24T12");
  assert.equal(out[21].tokensSent, 20); // 5+5+5+5
  // oldest→newest
  for (let i = 0; i < out.length - 1; i++) assert.ok(out[i].hour < out[i + 1].hour);
});

test("aggregateHourlySeries default window is 24 hours", () => {
  const now = new Date(2026, 0, 5, 9, 0, 0).getTime();
  const out = aggregateHourlySeries([], 24, now);
  assert.equal(out.length, 24);
  assert.equal(out[0].hour, "2026-01-04T10");
  assert.equal(out[23].hour, "2026-01-05T09");
});

test("aggregateHourlySeries bucket boundary: a row at a fractional minute lands in its own hour", () => {
  const now = new Date(2026, 0, 5, 12, 0, 0).getTime();
  const rowMs = new Date(2026, 0, 5, 10, 59, 0).getTime();
  const out = aggregateHourlySeries([srow({ startedMs: rowMs, input: 3 })], 24, now);
  // out[23] is the hour of `now` (12:00) → 11; the row at 10:59 belongs to the
  // 10:00 hour, which is 2 buckets before 12:00 → out[21].
  assert.equal(out[23].hour, "2026-01-05T12");
  assert.equal(out[22].hour, "2026-01-05T11");
  assert.equal(out[22].tokensSent, 0);
  assert.equal(out[21].hour, "2026-01-05T10");
  assert.equal(out[21].tokensSent, 3);
});

test("aggregateHourlySeries over a DST 'spring forward' day yields exactly 24 buckets", () => {
  // 2026-03-08 12:00 local (US DST spring-forward, a 23-hour day).
  // recentBucketKeys walks with setHours, so the 23-hour day neither duplicates
  // nor skips a bucket — it yields exactly 24 strictly-increasing hour keys.
  const now = new Date(2026, 2, 8, 12, 0, 0).getTime();
  const out = aggregateHourlySeries([], 24, now);
  assert.equal(out.length, 24);
  // i=0 → the hour of `now`; i=23 → setHours(12-23=-11) wraps to 2026-03-07T13
  // (23 real hours back across the 23-hour day).
  assert.equal(out[0].hour, "2026-03-07T13");
  assert.equal(out[23].hour, "2026-03-08T12");
  for (let i = 0; i < out.length - 1; i++) assert.ok(out[i].hour < out[i + 1].hour);
});

// ---- aggregateEndpointStats (per-endpoint reliability/speed/latency/mix) ----

const readTool = {
  name: "read",
  input_schema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
};

test("aggregateEndpointStats produces the per-endpoint shape over fixture rows", () => {
  const stats = aggregateEndpointStats([
    // Endpoint A, request 1 — one clean tool call, 200 output tokens in 1s.
    {
      providerID: "anthropic", modelID: "claude-sonnet",
      input: 100, output: 200, cacheRead: 50, cacheWrite: 40,
      startedMs: 1000, completedMs: 2000,
      toolCalls: [{ name: "read", arguments: { path: "/a" } }], tools: [readTool],
    },
    // Endpoint A, request 2 — two calls, one bogus → the WHOLE request errors.
    {
      providerID: "anthropic", modelID: "claude-sonnet",
      input: 50, output: 300, cacheRead: 0, cacheWrite: 0,
      startedMs: 1000, completedMs: 2000,
      toolCalls: [
        { name: "read", arguments: { path: "/b" } },
        { name: "bogus", arguments: {} },
      ],
      tools: [readTool],
    },
    // Endpoint B — a single clean request, distinct model.
    {
      providerID: "anthropic", modelID: "claude-opus",
      input: 10, output: 20, cacheRead: 0, cacheWrite: 0,
      startedMs: 1000, completedMs: 2000,
      toolCalls: [{ name: "read", arguments: { path: "/c" } }], tools: [readTool],
    },
  ]);

  const sonnet = stats["anthropic/claude-sonnet"];
  // Two tool-ending requests; the second is errored → requests 2, errored 1.
  assert.deepEqual(sonnet.reliability, { requests: 2, errored: 1, rate: 0.5 });
  // mix: raw token-count sums.
  assert.deepEqual(sonnet.mix, { input: 150, output: 500, cacheRead: 50, cacheWrite: 40 });
  // Timing reflects two 1s timed turns.
  assert.equal(typeof sonnet.latency.p50Ms, "number");
  assert.equal(typeof sonnet.latency.p90Ms, "number");
  assert.equal(typeof sonnet.speed.p50TokensPerSec, "number");
  assert.equal(typeof sonnet.speed.p90TokensPerSec, "number");

  const opus = stats["anthropic/claude-opus"];
  assert.deepEqual(opus.reliability, { requests: 1, errored: 0, rate: 0 });

  // Rows without tool calls do not inflate reliability.
  const clean = aggregateEndpointStats([
    { providerID: "p", modelID: "m", input: 0, output: 0, cacheRead: 0, cacheWrite: 0, toolCalls: [], tools: [] },
    { providerID: "p", modelID: "m", input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  ]);
  assert.deepEqual(clean["p/m"].reliability, { requests: 0, errored: 0, rate: 0 });
  assert.equal(clean["p/m"].latency.p50Ms, null); // no timed turns
});

test("endpointSummary returns { supported:false } with no zeros when the DB is unavailable", async () => {
  const prev = process.env.MANTA_OPENCODE_DB;
  process.env.MANTA_OPENCODE_DB = "/nonexistent/opencode.db";
  _resetDbHandle();
  try {
    const res = await endpointSummary();
    // A `supported:false` card must not look like "perfect reliability" — no
    // zeros smuggled in, no per-endpoint numbers at all.
    assert.deepEqual(res, { supported: false });
    assert.equal("reliability" in res, false);
  } finally {
    if (prev === undefined) delete process.env.MANTA_OPENCODE_DB;
    else process.env.MANTA_OPENCODE_DB = prev;
    _resetDbHandle();
  }
});

test("endpointSummary reads the tool calls inline in the V2 message content so reliability is measured, not uniformly 0 (BET-1297)", async (t) => {
  // V1 kept a message's tool parts in a separate `part` table; V2 inlines them
  // in the assistant message's `content`. Reading the wrong place measured zero
  // tool-call requests on every endpoint and every reliability rate came back
  // 0. This seeds a real DB with tool content and asserts it reaches
  // aggregateReliability. It needs node:sqlite (Node
  // 22.5+); on the CI runtime (Node 20) node:sqlite is absent and the ledger
  // correctly degrades to { supported:false } — nothing to assert, so skip.
  let DatabaseSync;
  try {
    ({ DatabaseSync } = await import("node:sqlite"));
  } catch {
    t.skip("node:sqlite unavailable on this runtime — endpointSummary degrades to unsupported");
    return;
  }
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "manta-ledger-"));
  const dbPath = join(dir, "opencode.db");
  try {
    const seed = new DatabaseSync(dbPath);
    seed.exec(V2_LEDGER_SCHEMA);
    const now = Date.now();
    seed.prepare("INSERT INTO session_v2 (id, parent_id, agent, directory) VALUES (?,?,?,?)").run("s1", null, "build", "/w");
    const msgMeta = { model: { providerID: "anthropic", id: "claude-sonnet" }, tokens: { input: 10, output: 20, cache: { read: 0, write: 0 } }, time: { created: now - 2000, completed: now - 1000 } };
    const toolMsg = (id, input) =>
      seed
        .prepare("INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?,?,?,?,?,?,?)")
        .run(id, "s1", "assistant", ++v2Seq, now, now, JSON.stringify({ ...msgMeta, content: [{ type: "tool", id: `toolu_${id}`, name: "read", state: { status: "completed", input } }] }));
    // Request 1: clean object arguments -> valid.
    toolMsg("a1", { path: "/a" });
    // Request 2: arguments are a string that fails JSON.parse -> invalid-json,
    // an errored request (its whole request errors per aggregateReliability).
    toolMsg("a2", "{not json}");
    seed.close();

    const prev = process.env.MANTA_OPENCODE_DB;
    process.env.MANTA_OPENCODE_DB = dbPath;
    _resetDbHandle();
    try {
      const res = await endpointSummary({ sinceMs: now - 60_000 });
      assert.equal(res.supported, true);
      const ep = res.endpoints?.["anthropic/claude-sonnet"];
      assert.ok(ep, "expected the endpoint to be measured");
      // Two tool-ending requests, one malformed -> requests 2, errored 1.
      assert.deepEqual(ep.reliability, { requests: 2, errored: 1, rate: 0.5 });
    } finally {
      if (prev === undefined) delete process.env.MANTA_OPENCODE_DB;
      else process.env.MANTA_OPENCODE_DB = prev;
      _resetDbHandle();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- fetchLedgerRows projected-query parity (BET-1358) ----
//
// fetchLedgerRows was optimized from "stream full `data` blobs + JSON.parse +
// role-filter in JS" to a SQL json_extract projection. These DB-backed tests
// prove the projected rows are the exact same flat SHAPE the old JS-parse path
// produced (deep-compare on well-formed rows) and that aggregate() totals are
// byte-identical even with absent/null cost+token fields and missing time —
// while a non-assistant (and a malformed-JSON) message stays excluded.
//
// Reference: the pre-BET-1358 fetchLedgerRows (assistantRows + JSON.parse +
// role filter + JS shape mapping). Mirrors the removed implementation so the
// new SQL projection can be compared against "what it used to produce".
async function legacyFetchLedgerRows(db, sinceMs) {
  const sql = `
    SELECT m.id AS msg_id, m.data AS msg_data,
           s.id AS session_id, s.parent_id AS parent_id,
           s.agent AS agent, s.directory AS directory
    FROM session_message m JOIN session_v2 s ON s.id = m.session_id
    WHERE m.type = 'assistant' AND m.time_created >= ?`;
  const stmt = db.prepare(sql);
  const out = [];
  for (const row of stmt.all(sinceMs)) {
    let data;
    try {
      data = JSON.parse(row.msg_data);
    } catch {
      continue;
    }
    if (!data || typeof data !== "object") continue;
    const tokens = data.tokens ?? {};
    const cache = tokens.cache ?? {};
    out.push({
      providerID: data.model?.providerID ?? null,
      modelID: data.model?.id ?? null,
      sessionID: row.session_id != null ? String(row.session_id) : null,
      agent: row.agent ?? data.agent ?? null,
      parentId: row.parent_id != null ? String(row.parent_id) : null,
      directory: row.directory ?? null,
      cost: data.cost,
      input: tokens.input,
      output: tokens.output,
      reasoning: tokens.reasoning,
      cacheRead: cache.read,
      cacheWrite: cache.write,
      startedMs: data.time?.created,
      completedMs: data.time?.completed,
    });
  }
  return out;
}

// Open an opencode-shaped read-only DB seeded from raw message `data` strings
// (so a test can plant genuinely malformed JSON, not just JSON-encoded values).
function openLedgerFixture(DatabaseSync, dbPath, messages, sessions) {
  const seed = new DatabaseSync(dbPath);
  seed.exec(V2_LEDGER_SCHEMA);
  const insSess = seed.prepare("INSERT INTO session_v2 (id, parent_id, agent, directory) VALUES (?,?,?,?)");
  for (const s of sessions) insSess.run(s.id, s.parentId ?? null, s.agent ?? null, s.directory ?? null);
  for (const m of messages) insertV2Message(seed, m.id, m.sessionId, m.ts, m.data);
  seed.close();
  return new DatabaseSync(dbPath, { readOnly: true });
}

test("fetchLedgerRows projected query deep-compares to the legacy JS-parse shape on well-formed rows (BET-1358)", async (t) => {
  const DatabaseSync = await sqliteOrSkip(t);
  if (!DatabaseSync) return;
  const dir = mkdtempSync(join(tmpdir(), "manta-ledger-shape-"));
  const now = Date.now();
  const messages = [
    { id: "a1", sessionId: "s1", ts: now - 5000, data: JSON.stringify({ role: "assistant", providerID: "anthropic", modelID: "claude-sonnet", cost: 0.05, tokens: { input: 100, output: 50, reasoning: 10, cache: { read: 200, write: 300 } }, time: { created: now - 4000, completed: now - 3900 } }) },
    { id: "a2", sessionId: "s2", ts: now - 3000, data: JSON.stringify({ role: "assistant", providerID: "openai", modelID: "gpt-4o", cost: 0.2, tokens: { input: 500, output: 100, reasoning: 0, cache: { read: 0, write: 0 } }, time: { created: now - 2000, completed: now - 1800 } }) },
    { id: "u1", sessionId: "s1", ts: now - 2000, data: JSON.stringify({ role: "user", content: "hi" }) },
    { id: "bad", sessionId: "s1", ts: now - 1000, data: "{not json" },
  ];
  const sessions = [
    { id: "s1", parentId: null, agent: "build", directory: "/w1" },
    { id: "s2", parentId: "child-of-s1", agent: "build", directory: "/w2" },
  ];
  try {
    const db = openLedgerFixture(DatabaseSync, join(dir, "opencode.db"), messages, sessions);
    try {
      const projected = await fetchLedgerRows(db, now - 60_000);
      const legacy = await legacyFetchLedgerRows(db, now - 60_000);
      assert.deepEqual(projected, legacy);
      assert.equal(projected.length, 2);
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fetchLedgerRows: absent/null cost+token fields aggregate to 0 exactly as today; non-assistant and malformed rows excluded (BET-1358)", async (t) => {
  const DatabaseSync = await sqliteOrSkip(t);
  if (!DatabaseSync) return;
  const dir = mkdtempSync(join(tmpdir(), "manta-ledger-mixed-"));
  const now = Date.now();
  const messages = [
    // Full row: only this one carries cost and cache.
    { id: "a1", sessionId: "s1", ts: now - 5000, data: JSON.stringify({ role: "assistant", providerID: "anthropic", modelID: "claude-sonnet", cost: 0.5, tokens: { input: 100, output: 50, reasoning: 10, cache: { read: 200, write: 300 } }, time: { created: now - 4000, completed: now - 3900 } }) },
    // No cost, no tokens, only a start time (no completion).
    { id: "a2", sessionId: "s2", ts: now - 4000, data: JSON.stringify({ role: "assistant", providerID: "openai", modelID: "gpt-4o", time: { created: now - 3000 } }) },
    // No cache object, explicit null cost.
    { id: "a3", sessionId: "s2", ts: now - 3000, data: JSON.stringify({ role: "assistant", providerID: "anthropic", modelID: "claude-haiku", cost: null, tokens: { input: 7, output: 8 } }) },
    // Non-assistant message in the window — must be excluded.
    { id: "u1", sessionId: "s1", ts: now - 2000, data: JSON.stringify({ role: "user", content: "hello" }) },
    // Malformed JSON — must be skipped, never throw.
    { id: "bad", sessionId: "s1", ts: now - 1000, data: "{not json" },
  ];
  const sessions = [
    { id: "s1", parentId: null, agent: "build", directory: "/w1" },
    { id: "s2", parentId: null, agent: "build", directory: "/w2" },
  ];
  try {
    const db = openLedgerFixture(DatabaseSync, join(dir, "opencode.db"), messages, sessions);
    try {
      const projected = await fetchLedgerRows(db, now - 60_000);
      const legacy = await legacyFetchLedgerRows(db, now - 60_000);
      assert.equal(projected.length, 3);
      assert.equal(legacy.length, 3);
      // Both implementations must fold to byte-identical aggregate totals
      // (absent/null cost+token leaves become 0 via num(), as they always did).
      assert.deepEqual(aggregate(projected), aggregate(legacy));
      const totals = aggregate(projected).totals;
      assert.equal(totals.turns, 3);
      assert.equal(totals.cost, 0.5);
      assert.equal(totals.input, 107); // 100 + 0 + 7
      assert.equal(totals.output, 58); // 50 + 0 + 8
      assert.equal(totals.cacheRead, 200);
      assert.equal(totals.cacheWrite, 300);
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- incremental ledger row cache ----
//
// fetchLedgerRows is served from an in-memory cache that is warmed in small
// yielding pages and refreshed incrementally. These tests use a real in-memory
// SQLite with opencode's shape (incl. the (session_id,time_created,id) index and
// session.time_updated) and count queries by wrapping db.prepare.
{
  const { createLedgerRowCache, ledgerRescanFloor, selectSessionsToScan, mergeLedgerEntries } = await import("./modelLedger.mjs");
  let SqliteMod = null;
  try {
    SqliteMod = await import("node:sqlite");
  } catch {
    SqliteMod = null;
  }

  const asst = (o = {}) => JSON.stringify({ role: "assistant", providerID: "anthropic", modelID: "claude-sonnet", cost: 0.1, tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 20, write: 30 } }, time: { created: o.created ?? 1, completed: o.completed }, ...(o.extra ?? {}) });

  function memDb() {
    const db = new SqliteMod.DatabaseSync(":memory:");
    db.exec(V2_LEDGER_SCHEMA);
    const api = {
      db,
      session(id, { parentId = null, agent = "build", directory = "/w", updated = 1 } = {}) {
        db.prepare("INSERT OR REPLACE INTO session_v2 VALUES (?,?,?,?,?)").run(id, parentId, agent, directory, updated);
      },
      touch(id, updated) {
        db.prepare("UPDATE session_v2 SET time_updated=? WHERE id=?").run(updated, id);
      },
      msg(id, sid, ts, data) {
        insertV2Message(db, id, sid, ts, data);
      },
    };
    return api;
  }

  // Wrap prepare() so a test can count message-table page queries.
  function spy(db) {
    const counts = { pages: 0, sessions: 0 };
    const orig = db.prepare.bind(db);
    db.prepare = (sql) => {
      const st = orig(sql);
      const kind = /FROM session_message/.test(sql) ? "pages" : /FROM session_v2/.test(sql) ? "sessions" : null;
      if (!kind) return st;
      const all = st.all.bind(st);
      st.all = (...a) => {
        counts[kind]++;
        return all(...a);
      };
      return st;
    };
    return counts;
  }

  const skip = (t) => {
    if (!SqliteMod) {
      t.skip("node:sqlite unavailable on this runtime");
      return true;
    }
    return false;
  };
  const clockNow = () => {
    const c = { t: 1_000_000 };
    c.now = () => c.t;
    return c;
  };
  // The SQL json_extract projection (old and new) yields null for absent fields
  // where the legacy JS path yielded undefined; compare on the SQL convention.
  const nullify = (rows) => rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v === undefined ? null : v])));
  const sortRows = (rows) => nullify([...rows]).sort((a, b) => String(a.sessionID + a.startedMs).localeCompare(String(b.sessionID + b.startedMs)));

  test("ledger cache: warm load returns the same rows as the legacy query (multi-page)", async (t) => {
    if (skip(t)) return;
    const f = memDb();
    f.session("s1", { agent: "build", directory: "/w1" });
    f.session("s2", { parentId: "s1", agent: "plan", directory: "/w2" });
    for (let i = 0; i < 25; i++) f.msg(`a${i}`, "s1", 1000 + i, asst({ created: 1000 + i, completed: 1100 + i }));
    for (let i = 0; i < 7; i++) f.msg(`b${i}`, "s2", 2000 + i, asst({ created: 2000 + i, completed: 2100 + i }));
    f.msg("u1", "s1", 1500, JSON.stringify({ role: "user" }));
    f.msg("bad", "s1", 1501, "{not json");
    f.msg("orphan", "ghost", 1502, asst({ created: 1502 }));
    const clk = clockNow();
    const cache = createLedgerRowCache({ pageRows: 4, now: clk.now });
    const got = await cache.fetchRows(f.db, 0);
    const legacy = await legacyFetchLedgerRows(f.db, 0);
    assert.equal(got.length, 32);
    assert.deepEqual(sortRows(got), sortRows(legacy));
  });

  test("ledger cache: sinceMs filters on message time_created like the old query", async (t) => {
    if (skip(t)) return;
    const f = memDb();
    f.session("s1");
    f.msg("m1", "s1", 100, asst({ created: 5000 })); // data.time.created deliberately unrelated
    f.msg("m2", "s1", 200, asst({ created: 1 }));
    f.msg("m3", "s1", 300, asst({ created: 2 }));
    const cache = createLedgerRowCache({ now: clockNow().now });
    for (const since of [0, 100, 101, 200, 300, 301]) {
      assert.deepEqual(sortRows(await cache.fetchRows(f.db, since)), sortRows(await legacyFetchLedgerRows(f.db, since)), `since=${since}`);
    }
  });

  test("ledger cache: TTL prevents re-querying inside the window; refresh after it picks up new + completed rows", async (t) => {
    if (skip(t)) return;
    const f = memDb();
    const clk = clockNow();
    f.session("s1", { updated: 10 });
    f.msg("m1", "s1", clk.t - 5000, asst({ created: clk.t - 5000, completed: clk.t - 4000 }));
    f.msg("m2", "s1", clk.t - 100, asst({ created: clk.t - 100 })); // still running
    const counts = spy(f.db);
    const cache = createLedgerRowCache({ ttlMs: 25_000, now: clk.now });
    let rows = await cache.fetchRows(f.db, 0);
    assert.equal(rows.length, 2);
    assert.equal(rows.find((r) => r.startedMs === clk.t - 100).completedMs, null);
    const warmPages = counts.pages;
    const warmSessions = counts.sessions;
    assert.ok(warmPages >= 1);

    // Data changes, but inside the TTL nothing is re-read.
    f.msg("m2", "s1", clk.t - 100, asst({ created: clk.t - 100, completed: clk.t + 500 }));
    f.msg("m3", "s1", clk.t + 10, asst({ created: clk.t + 10, completed: clk.t + 20 }));
    clk.t += 10_000;
    rows = await cache.fetchRows(f.db, 0);
    assert.equal(rows.length, 2);
    assert.equal(counts.pages, warmPages);
    assert.equal(counts.sessions, warmSessions);

    // Past the TTL the session (still holding an unfinished row) is re-scanned.
    clk.t += 20_000;
    rows = await cache.fetchRows(f.db, 0);
    assert.equal(rows.length, 3);
    assert.ok(rows.every((r) => typeof r.completedMs === "number"), "the previously-incomplete row picked up its completion");
    assert.ok(counts.pages > warmPages);
  });

  test("ledger cache: refresh only re-reads sessions whose time_updated moved (no unfinished rows)", async (t) => {
    if (skip(t)) return;
    const f = memDb();
    const clk = clockNow();
    f.session("s1", { updated: 10 });
    f.session("s2", { updated: 10 });
    f.msg("a", "s1", clk.t - 1000, asst({ created: 1, completed: 2 }));
    f.msg("b", "s2", clk.t - 1000, asst({ created: 1, completed: 2 }));
    const counts = spy(f.db);
    const cache = createLedgerRowCache({ ttlMs: 1000, now: clk.now });
    await cache.fetchRows(f.db, 0);
    const afterWarm = counts.pages;
    assert.equal(afterWarm, 2, "one page per session on warm");

    clk.t += 5000;
    await cache.fetchRows(f.db, 0);
    assert.equal(counts.pages, afterWarm, "nothing moved → no message queries");

    f.msg("c", "s2", clk.t - 10, asst({ created: 3, completed: 4 }));
    f.touch("s2", 20);
    clk.t += 5000;
    const rows = await cache.fetchRows(f.db, 0);
    assert.equal(rows.length, 3);
    assert.equal(counts.pages, afterWarm + 1, "only s2 re-scanned");
  });

  test("ledger cache: single-flight — concurrent callers during warm-up share one load", async (t) => {
    if (skip(t)) return;
    const f = memDb();
    f.session("s1");
    f.session("s2");
    f.msg("a", "s1", 10, asst({ created: 1, completed: 2 }));
    f.msg("b", "s2", 10, asst({ created: 1, completed: 2 }));
    const counts = spy(f.db);
    const cache = createLedgerRowCache({ now: clockNow().now });
    const [r1, r2, r3] = await Promise.all([cache.fetchRows(f.db, 0), cache.fetchRows(f.db, 0), cache.latestBySession(f.db, ["s1"])]);
    assert.equal(r1.length, 2);
    assert.equal(r2.length, 2);
    assert.equal(r3.size, 1);
    assert.equal(counts.pages, 3, "each session paged once for the two fetchRows callers (not once per caller), plus latestBySession's own seek");
  });

  test("ledger cache: warm load yields to the event loop between pages", async (t) => {
    if (skip(t)) return;
    const f = memDb();
    f.session("s1");
    for (let i = 0; i < 40; i++) f.msg(`a${i}`, "s1", 100 + i, asst({ created: i, completed: i + 1 }));
    let yields = 0;
    let tick = 0;
    const cache = createLedgerRowCache({
      pageRows: 5,
      yieldBudgetMs: 0,
      now: clockNow().now,
      clock: () => ++tick,
      yieldFn: async () => {
        yields++;
      },
    });
    const rows = await cache.fetchRows(f.db, 0);
    assert.equal(rows.length, 40);
    assert.ok(yields >= 7, `expected a yield per page, got ${yields}`);
  });

  test("ledger cache: deleted session and deleted message drop out after refresh; failed cold load throws then retries", async (t) => {
    if (skip(t)) return;
    const f = memDb();
    const clk = clockNow();
    f.session("s1", { updated: 1 });
    f.session("s2", { updated: 1 });
    f.msg("a", "s1", clk.t - 10, asst({ created: 1, completed: 2 }));
    f.msg("b", "s1", clk.t - 5, asst({ created: 1, completed: 2 }));
    f.msg("c", "s2", clk.t - 10, asst({ created: 1, completed: 2 }));
    const cache = createLedgerRowCache({ ttlMs: 1000, now: clk.now });
    assert.equal((await cache.fetchRows(f.db, 0)).length, 3);
    f.db.prepare("DELETE FROM session_v2 WHERE id='s2'").run();
    f.db.prepare("DELETE FROM session_message WHERE id='b'").run();
    f.touch("s1", 5);
    clk.t += 5000;
    assert.deepEqual((await cache.fetchRows(f.db, 0)).map((r) => r.sessionID), ["s1"]);

    // Failed cold load: throws (callers' degrade path), leaves nothing half-loaded.
    const g = memDb();
    g.session("s1");
    g.msg("a", "s1", 10, asst({ created: 1, completed: 2 }));
    const origPrepare = g.db.prepare.bind(g.db);
    let fail = true;
    g.db.prepare = (sql) => {
      if (fail && /FROM session_message/.test(sql)) throw new Error("boom");
      return origPrepare(sql);
    };
    const c2 = createLedgerRowCache({ now: clockNow().now });
    await assert.rejects(() => c2.fetchRows(g.db, 0), /boom/);
    fail = false;
    assert.equal((await c2.fetchRows(g.db, 0)).length, 1);
  });

  test("ledger cache: a failed refresh keeps serving the cache", async (t) => {
    if (skip(t)) return;
    const f = memDb();
    const clk = clockNow();
    f.session("s1", { updated: 1 });
    f.msg("a", "s1", 10, asst({ created: 1, completed: 2 }));
    const cache = createLedgerRowCache({ ttlMs: 1000, now: clk.now });
    assert.equal((await cache.fetchRows(f.db, 0)).length, 1);
    const orig = f.db.prepare.bind(f.db);
    f.db.prepare = () => {
      throw new Error("db gone");
    };
    clk.t += 5000;
    const warn = console.warn;
    console.warn = () => {};
    try {
      assert.equal((await cache.fetchRows(f.db, 0)).length, 1);
    } finally {
      console.warn = warn;
      f.db.prepare = orig;
    }
  });

  test("ledger cache: the cache holds a HORIZON, not the whole history — a cold read touches only sessions that can hold rows in the window", async (t) => {
    if (skip(t)) return;
    const f = memDb();
    const DAY = 86_400_000;
    const T = 100 * DAY;
    f.session("recent", { updated: T - 1000 });
    f.session("old", { updated: T - 40 * DAY });
    f.msg("r1", "recent", T - 2000, asst({ created: 1, completed: 2 }));
    f.msg("r0", "recent", T - 30 * DAY, asst({ created: 1, completed: 2 }));
    f.msg("o1", "old", T - 40 * DAY, asst({ created: 1, completed: 2 }));
    const legacy = { day: await legacyFetchLedgerRows(f.db, T - DAY), d35: await legacyFetchLedgerRows(f.db, T - 35 * DAY), all: await legacyFetchLedgerRows(f.db, 0) };
    const counts = spy(f.db);
    const cache = createLedgerRowCache({ now: () => T });
    // 1-day window: only `recent` is read, and only from the horizon forward (r0 is older)
    let rows = await cache.fetchRows(f.db, T - DAY);
    assert.deepEqual(rows.map((r) => r.sessionID), ["recent"]);
    assert.equal(counts.pages, 1, "the old session was never paged");
    assert.deepEqual(sortRows(rows), sortRows(legacy.day));

    // a window inside the horizon is served from memory
    await cache.fetchRows(f.db, T - 100);
    assert.equal(counts.pages, 1);

    // an OLDER window extends the horizon: only the gap is read, results match the legacy query
    rows = await cache.fetchRows(f.db, T - 35 * DAY);
    assert.deepEqual(sortRows(rows), sortRows(legacy.d35));
    assert.equal(rows.length, 2, "recent's two rows; `old` (40d) is still outside");
    // and the all-history read finally reaches the old session
    rows = await cache.fetchRows(f.db, 0);
    assert.deepEqual(sortRows(rows), sortRows(legacy.all));
    assert.equal(rows.length, 3);
    // already complete down to 0: a repeat read inside the TTL touches nothing
    const before = counts.pages;
    await cache.fetchRows(f.db, 0);
    assert.equal(counts.pages, before);
  });

  test("ledger cache: an extension keeps the rows already read (no duplicates, no drops) and a later refresh still sees new rows", async (t) => {
    if (skip(t)) return;
    const f = memDb();
    const clk = clockNow();
    clk.t = 50_000_000;
    f.session("s1", { updated: clk.t - 100 });
    for (let i = 0; i < 6; i++) f.msg(`a${i}`, "s1", clk.t - 6000 + i * 1000, asst({ created: i, completed: i + 1 }));
    const cache = createLedgerRowCache({ ttlMs: 1000, now: clk.now, pageRows: 2 });
    assert.equal((await cache.fetchRows(f.db, clk.t - 2500)).length, 2);
    assert.equal((await cache.fetchRows(f.db, clk.t - 10_000)).length, 6, "extended over the gap, nothing double counted");
    f.msg("a9", "s1", clk.t - 5, asst({ created: 9, completed: 10 }));
    f.touch("s1", clk.t);
    clk.t += 5000;
    assert.equal((await cache.fetchRows(f.db, clk.t - 20_000)).length, 7);
  });

  test("ledger cache: a cold WIDE read publishes the recent tier first — a narrow read does not wait for the long extension", async (t) => {
    if (skip(t)) return;
    const f = memDb();
    const DAY = 86_400_000;
    const T = 100 * DAY;
    f.session("recent", { updated: T - 3_600_000 });
    f.msg("r1", "recent", T - 3_600_000, asst({ created: 1, completed: 2 }));
    for (let i = 0; i < 150; i++) {
      f.session(`old${i}`, { updated: T - 10 * DAY });
      f.msg(`o${i}`, `old${i}`, T - 10 * DAY, asst({ created: 1, completed: 2 }));
    }
    let tick = 0;
    const cache = createLedgerRowCache({ now: () => T, yieldBudgetMs: 0, clock: () => ++tick, yieldFn: () => new Promise((r) => setImmediate(r)) });
    let wideDone = false;
    const wide = cache.fetchRows(f.db, T - 30 * DAY).then((rows) => {
      wideDone = true;
      return rows;
    });
    const narrow = await cache.fetchRows(f.db, T - DAY);
    assert.equal(narrow.length, 1);
    assert.equal(wideDone, false, "the narrow read returned while the 30-day extension was still running");
    assert.equal((await wide).length, 151);
  });

  test("ledger cache: pure helpers honour the horizon (select skips sessions older than it; merge only drops inside [floor, ceil))", () => {
    const sel = selectSessionsToScan({
      sessionList: [{ id: "new", timeUpdated: 9_000_000 }, { id: "stale", timeUpdated: 10 }, { id: "unknown", timeUpdated: null }],
      cached: new Map(),
      lastRefreshMs: 0,
      nowMs: 9_100_000,
      horizonMs: 8_000_000,
    });
    assert.deepEqual(sel.map((x) => x.id).sort(), ["new", "unknown"]);
    assert.ok(sel.every((x) => x.floor === 8_000_000), "new sessions are read from the horizon, not from 0");
    const rows = new Map([["x", { createdMs: 5, row: { completedMs: 1 } }], ["y", { createdMs: 50, row: { completedMs: 1 } }]]);
    mergeLedgerEntries(rows, [], 0, 10);
    assert.deepEqual([...rows.keys()], ["y"], "x is inside [0,10) and gone; y (50) is outside the re-read range and kept");
  });

  test("ledger cache: through the db worker (shared handle) gives the same rows as inline, and latestBySession works off-thread", async (t) => {
    if (skip(t)) return;
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { getDb } = await import("./opencodeDb.mjs");
    const { _shutdownOffload } = await import("./dbOffload.mjs");
    const dir = mkdtempSync(join(tmpdir(), "manta-ledger-worker-"));
    const dbPath = join(dir, "opencode.db");
    const seed = new SqliteMod.DatabaseSync(dbPath);
    seed.exec(V2_LEDGER_SCHEMA);
    seed.prepare("INSERT INTO session_v2 VALUES (?,?,?,?,?)").run("s1", null, "build", "/w", 5000);
    for (let i = 0; i < 9; i++) {
      const created = 1000 + i;
      seed
        .prepare("INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?,?,?,?,?,?,?)")
        .run(`m${i}`, "s1", "assistant", i + 1, created, created, JSON.stringify({ model: { providerID: "p", id: "m" }, tokens: { input: 1, output: 1, cache: { read: 0, write: 0 } }, time: { created, completed: created + i } }));
    }
    seed.close();
    const prev = process.env.MANTA_OPENCODE_DB;
    process.env.MANTA_OPENCODE_DB = dbPath;
    _resetDbHandle();
    try {
      const shared = await getDb();
      const viaWorker = createLedgerRowCache({ offload: true, pageRows: 2, now: clockNow().now });
      const inline = createLedgerRowCache({ pageRows: 2, now: clockNow().now });
      // The main thread's own handle is never used for it: the session list (every session of a 34 GB history) and the rows are read in the worker.
      const seen = [];
      const prepare = shared.prepare.bind(shared);
      const offMainThread = async (read) => {
        seen.length = 0;
        shared.prepare = (sql) => (seen.push(sql), prepare(sql));
        try {
          return await read();
        } finally {
          shared.prepare = prepare;
          assert.deepEqual(seen.filter((q) => /session_v2|session_message/.test(q)), [], "nothing is read on the main thread");
        }
      };
      const clk = clockNow();
      const offloaded = createLedgerRowCache({ offload: true, pageRows: 2, now: clk.now });
      assert.equal((await offMainThread(() => offloaded.fetchRows(shared, 0))).length, 9, "cold load");
      clk.t += 60_000; // past the TTL: the next read is a refresh
      assert.equal((await offMainThread(() => offloaded.fetchRows(shared, 0))).length, 9, "refresh");
      const w = await viaWorker.fetchRows(shared, 0);
      assert.equal(w.length, 9);
      assert.deepEqual(sortRows(w), sortRows(await inline.fetchRows(shared, 0)));
      const latest = await offMainThread(() => viaWorker.latestBySession(shared, ["s1", "nope"]));
      assert.equal(latest.size, 1);
      assert.equal(latest.get("s1").completedMs, 1008 + 8, "highest completedMs wins");
    } finally {
      await _shutdownOffload();
      if (prev === undefined) delete process.env.MANTA_OPENCODE_DB;
      else process.env.MANTA_OPENCODE_DB = prev;
      _resetDbHandle();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("readSessionMetaFor reads just the sessions asked about (not the whole history), in chunks", async (t) => {
    if (skip(t)) return;
    const f = memDb();
    for (let i = 0; i < 1000; i++) f.session(`s${i}`);
    const asked = [];
    const prepare = f.db.prepare.bind(f.db);
    f.db.prepare = (sql) => {
      const stmt = prepare(sql);
      return { all: (...a) => (asked.push(a.length), stmt.all(...a)) };
    };
    const ids = Array.from({ length: 450 }, (_, i) => `s${i * 2}`);
    const meta = readSessionMetaFor(f.db, [...ids, "ghost", "s0"]);
    assert.equal(meta.size, 450, "the ghost is not a session, the repeat counts once");
    assert.deepEqual(asked, [400, 51], "two chunked queries of the ids asked about");
    assert.deepEqual(meta.get("s2"), { parentId: null, agent: "build", directory: "/w" });
  });

  test("ledger cache: latestBySession picks the newest completed row per session at any age", async (t) => {
    if (skip(t)) return;
    const f = memDb();
    f.session("s1");
    f.session("s2");
    f.msg("a", "s1", 10, asst({ created: 1, completed: 500, extra: { modelID: "old" } }));
    f.msg("b", "s1", 20, asst({ created: 2, completed: 900, extra: { modelID: "new" } }));
    f.msg("c", "s1", 30, asst({ created: 3, completed: 700, extra: { modelID: "mid" } }));
    f.msg("d", "s2", 40, asst({ created: 4, completed: 10 }));
    const cache = createLedgerRowCache({ now: clockNow().now });
    const m = await cache.latestBySession(f.db, ["s1", "nope"]);
    assert.equal(m.size, 1);
    assert.equal(m.get("s1").modelID, "new");
    assert.equal(m.get("s1").completedMs, 900);
  });

  test("ledger cache pure helpers: floor, selection, merge", () => {
    assert.equal(ledgerRescanFloor({ known: false, lastRefreshMs: 9e9 }), 0);
    assert.equal(ledgerRescanFloor({ known: true, lastRefreshMs: 10_000_000, overlapMs: 1000 }), 9_999_000);
    assert.equal(ledgerRescanFloor({ known: true, lastRefreshMs: 10_000_000, overlapMs: 1000, incompleteFromMs: 5 }), 5);
    assert.equal(ledgerRescanFloor({ known: true, lastRefreshMs: 100, overlapMs: 1000 }), 0);

    const cached = new Map([
      ["still", { timeUpdated: 5, incompleteFromMs: undefined }],
      ["moved", { timeUpdated: 5, incompleteFromMs: undefined }],
      ["live", { timeUpdated: 5, incompleteFromMs: 90_000 }],
      ["stale", { timeUpdated: 5, incompleteFromMs: 1 }],
    ]);
    const sel = selectSessionsToScan({
      sessionList: [
        { id: "still", timeUpdated: 5 },
        { id: "moved", timeUpdated: 6 },
        { id: "live", timeUpdated: 5 },
        { id: "stale", timeUpdated: 5 },
        { id: "new", timeUpdated: 1 },
      ],
      cached,
      lastRefreshMs: 100_000,
      nowMs: 100_000,
      overlapMs: 1000,
      abandonedMs: 50_000,
    });
    assert.deepEqual(sel.map((s) => s.id).sort(), ["live", "moved", "new"]);
    assert.equal(sel.find((s) => s.id === "new").floor, 0);
    assert.equal(sel.find((s) => s.id === "moved").floor, 99_000);
    assert.equal(sel.find((s) => s.id === "live").floor, 90_000);

    const rows = new Map([
      ["old", { createdMs: 1, row: { completedMs: 5 } }],
      ["gone", { createdMs: 50, row: { completedMs: 5 } }],
      ["run", { createdMs: 60, row: { completedMs: undefined } }],
    ]);
    const inc = mergeLedgerEntries(rows, [{ id: "run", createdMs: 60, row: { completedMs: 70 } }, { id: "new", createdMs: 80, row: {} }], 40);
    assert.deepEqual([...rows.keys()].sort(), ["new", "old", "run"], "deleted row in re-read range dropped; older row kept");
    assert.equal(inc, 80, "the only unfinished row is `new`");
  });
}

// ---- endpointSummary memo + single-flight (2026-10-19 wedge incident) -------

async function withLedgerDb(t, fn) {
  let DatabaseSync;
  try {
    ({ DatabaseSync } = await import("node:sqlite"));
  } catch {
    t.skip("node:sqlite unavailable on this runtime");
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "manta-ledger-memo-"));
  const dbPath = join(dir, "opencode.db");
  const prev = process.env.MANTA_OPENCODE_DB;
  try {
    const seed = new DatabaseSync(dbPath);
    seed.exec(V2_LEDGER_SCHEMA);
    seed.prepare("INSERT INTO session_v2 (id, parent_id, agent, directory) VALUES (?,?,?,?)").run("s1", null, "build", "/w");
    const addTurn = (id) => {
      const now = Date.now();
      const turn = {
        role: "assistant",
        providerID: "anthropic",
        modelID: "claude-sonnet",
        tokens: { input: 10, output: 20, cache: { read: 0, write: 0 } },
        time: { created: now - 2000, completed: now - 1000 },
        content: [{ type: "text", text: "hi" }],
      };
      insertV2Message(seed, id, "s1", now, JSON.stringify(turn));
    };
    process.env.MANTA_OPENCODE_DB = dbPath;
    _resetDbHandle();
    _resetEndpointSummaryCache();
    await fn({ dbPath, addTurn });
    seed.close();
  } finally {
    if (prev === undefined) delete process.env.MANTA_OPENCODE_DB;
    else process.env.MANTA_OPENCODE_DB = prev;
    _resetDbHandle();
    _resetEndpointSummaryCache();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("endpointSummary memoizes a good reading: a second call in the window does not rescan", async (t) => {
  await withLedgerDb(t, async ({ addTurn }) => {
    const since = Date.now() - 60 * 60_000;
    addTurn("m1");
    const first = await endpointSummary({ sinceMs: since });
    assert.equal(first.supported, true);
    const before = JSON.stringify(first);
    addTurn("m2"); // a rescan would now see a second turn
    const second = await endpointSummary({ sinceMs: since });
    assert.equal(second, first, "served from the memo (same object)");
    assert.equal(JSON.stringify(second), before);
    // Dropping the memo proves the DB really did change underneath it.
    _resetEndpointSummaryCache();
    const third = await endpointSummary({ sinceMs: since });
    assert.notEqual(JSON.stringify(third), before);
  });
});

test("endpointSummary single-flights concurrent calls onto one scan", async (t) => {
  await withLedgerDb(t, async ({ addTurn }) => {
    addTurn("m1");
    const since = Date.now() - 60 * 60_000;
    const [a, b, c] = await Promise.all([endpointSummary({ sinceMs: since }), endpointSummary({ sinceMs: since }), endpointSummary({ sinceMs: since })]);
    assert.equal(a.supported, true);
    assert.equal(b, a, "the second caller shares the first scan's result object");
    assert.equal(c, a);
  });
});

test("endpointSummary never memoizes a degraded result: the next call retries", async (t) => {
  await withLedgerDb(t, async ({ dbPath, addTurn }) => {
    addTurn("m1");
    const since = Date.now() - 60 * 60_000;
    process.env.MANTA_OPENCODE_DB = "/nonexistent/opencode.db";
    _resetDbHandle();
    assert.deepEqual(await endpointSummary({ sinceMs: since }), { supported: false });
    process.env.MANTA_OPENCODE_DB = dbPath;
    _resetDbHandle();
    const recovered = await endpointSummary({ sinceMs: since });
    assert.equal(recovered.supported, true, "the unsupported reading was not served from the memo");
  });
});

/** Real database workers, each request handed to `onRequest` with the function that sends it on. */
function interceptScans(onRequest) {
  _setWorkerFactory(() => {
    const real = new Worker(new URL("./dbWorker.mjs", import.meta.url));
    return {
      on: (...a) => real.on(...a),
      unref: () => real.unref(),
      ref: () => real.ref(),
      terminate: () => real.terminate(),
      postMessage: (m) => onRequest(() => real.postMessage(m)),
    };
  });
}

test("endpointSummary: stale-while-revalidate — a caller never waits past its budget, and a stale reading is served while one refresh runs", async (t) => {
  await withLedgerDb(t, async ({ addTurn }) => {
    addTurn("m1");
    const since = Date.now() - 60 * 60_000;
    // Every scan takes at least SCAN_DELAY_MS: a warm worker answers a tiny database in about a millisecond,
    // which races a zero-wait caller's timer. Delaying the request makes "the scan is still running" certain.
    const SCAN_DELAY_MS = 150;
    await _shutdownOffload();
    interceptScans((send) => setTimeout(send, SCAN_DELAY_MS));
    t.after(async () => {
      await _shutdownOffload();
      _setWorkerFactory(null);
    });
    // No reading yet and the caller will not wait: degraded NOW, the scan keeps going and fills the memo.
    const none = await endpointSummary({ sinceMs: since, callerWaitMs: 0 });
    assert.deepEqual(none, { supported: false });
    const first = await endpointSummary({ sinceMs: since });
    assert.equal(first.supported, true, "the background scan finished and was memoized (or is awaited)");
    // Age the entry past its freshness window but inside the stale window: served instantly.
    const realNow = Date.now;
    Date.now = () => realNow() + 5 * 60_000;
    try {
      addTurn("m2");
      const stale = await endpointSummary({ sinceMs: since, callerWaitMs: 0 });
      assert.equal(stale, first, "the stale reading is returned without waiting");
      // Wait for the single background refresh to land (poll, don't guess a delay: a loaded box takes longer).
      let refreshed = stale;
      for (let i = 0; i < 400 && refreshed === first; i++) {
        await new Promise((r) => setTimeout(r, 25));
        refreshed = await endpointSummary({ sinceMs: since, callerWaitMs: 0 });
      }
      assert.notEqual(refreshed, first, "the background refresh replaced the reading");
    } finally {
      Date.now = realNow;
    }
  });
});

test("endpointSummary: two asks either side of a quarter-hour mark start one scan, and the second gets the earlier answer", async (t) => {
  await withLedgerDb(t, async ({ addTurn }) => {
    addTurn("m1");
    await _shutdownOffload();
    // Counts the scans started; a held one is not sent to the real worker until released.
    let scans = 0;
    let hold = false;
    const held = [];
    interceptScans((send) => {
      scans++;
      if (hold) held.push(send);
      else send();
    });
    const realNow = Date.now;
    t.after(async () => {
      Date.now = realNow;
      await _shutdownOffload();
      _setWorkerFactory(null);
    });
    // The router's ask: the last 14 days from now, so the window's start moves with the clock.
    let now = Date.parse("2026-12-22T08:44:50Z");
    Date.now = () => now;
    const ask = () => endpointSummary({ sinceMs: now - ROUTING_LEDGER_WINDOW_MS, callerWaitMs: 0 });
    const tick = () => new Promise((r) => setTimeout(r, 20));

    // Nothing to answer with yet: one scan, however many ask and whichever side of the mark.
    hold = true;
    assert.deepEqual(await ask(), { supported: false });
    await tick();
    now = Date.parse("2026-12-22T08:45:05Z");
    assert.deepEqual(await ask(), { supported: false });
    await tick();
    assert.equal(scans, 1, "the ask past the mark joined the running scan");
    held.shift()();
    let first = await ask();
    for (let i = 0; i < 400 && first.supported !== true; i++) {
      await tick();
      first = await ask();
    }
    assert.equal(first.supported, true);
    assert.equal(scans, 1);

    // With an answer: past the next mark and past its freshness, it is returned at once while one scan renews it.
    now = Date.parse("2026-12-22T09:00:05Z");
    assert.equal(await ask(), first);
    now += 1_000;
    assert.equal(await ask(), first);
    await tick();
    assert.equal(scans, 2, "one renewing scan");
    held.shift()();
  });
});

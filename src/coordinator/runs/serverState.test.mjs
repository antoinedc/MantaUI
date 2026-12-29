// "What state is this server in" (the list and placement both ask it), FR-11's ranking, and the two-failed-starts rest (#486, PR 3).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createStartTracker, rankServers, serverState } from "./serverState.mjs";

const NOW = 10_000_000;
const GB = 1e9;
const readings = (over = {}) => ({ memoryTotal: 16 * GB, memoryAvailable: 10 * GB, load: 2, cores: 8, diskFree: 200 * GB, running: 2, max: 10, walls: true, ...over });
const server = (over = {}) => ({ contact: "heard", readings: readings(), ...over });
const state = (s, facts = {}) => serverState(s, { now: NOW, ...facts });

test("each state from its own input", () => {
  assert.deepEqual(state(server()), { state: "ready" });
  assert.deepEqual(state(server({ removing: true })), { state: "removing" });
  assert.deepEqual(state(server({ cleanFailed: true })), { state: "unused", reason: "clean_failed" });
  assert.deepEqual(state(server({ contact: "reconnecting" })), { state: "reconnecting" });
  assert.deepEqual(state(server({ contact: "silent", silentSince: 500 })), { state: "unreachable", since: 500 });
  assert.deepEqual(state(server({ updating: true })), { state: "updating" });
  assert.deepEqual(state(server({ readings: readings({ walls: false }), wallsFailedSince: NOW - 59_999 })), { state: "updating" });
  assert.deepEqual(state(server({ readings: readings({ walls: false }), wallsFailedSince: NOW - 60_000 })), { state: "unused", reason: "not_isolated" });
  assert.deepEqual(state(server({ readings: readings({ diskFree: 10 * GB - 1 }) })), { state: "unused", reason: "low_disk" });
  assert.deepEqual(state(server({ readings: readings({ memoryAvailable: GB - 1 }) })), { state: "unused", reason: "low_memory" });
  assert.deepEqual(state(server(), { startsUntil: NOW + 5 }), { state: "unused", reason: "starts_failed", until: NOW + 5 });
  assert.deepEqual(state(server({ readings: readings({ running: 10 }) }), { copies: 1 }), { state: "preparing" });
  assert.deepEqual(state(server({ readings: readings({ running: 10 }) })), { state: "full" });
  assert.deepEqual(state(server({ readings: readings({ running: 11 }) }), { copies: 1 }), { state: "full" }, "full also without the copy");
  assert.deepEqual(state(server({ updateFailed: true })), { state: "ready", reason: "update_failed" });
  assert.deepEqual(state(server({ readings: null })), { state: "ready" }, "no readings yet");
});

test("an unreachable server says when its running tasks go elsewhere, and only then", () => {
  const silent = server({ contact: "silent", silentSince: 500 });
  assert.deepEqual(state(silent, { lostAt: NOW + 7, running: 1 }), { state: "unreachable", since: 500, until: NOW + 7 });
  assert.deepEqual(state(silent, { lostAt: NOW + 7, running: 0 }), { state: "unreachable", since: 500 });
});

test("a removal that is silent says since when", () => {
  assert.deepEqual(state(server({ removing: true, contact: "silent", silentSince: 500 })), { state: "removing", since: 500 });
});

test("two at once: the earlier row of the table wins", () => {
  // in the table's order: each entry is given together with every later one, and must be what comes out
  const rows = [
    ["removing", { removing: true }, {}],
    ["clean_failed", { cleanFailed: true }, {}],
    ["reconnecting", { contact: "reconnecting" }, {}],
    ["updating", { updating: true }, {}],
    ["not_isolated", { readings: { walls: false }, wallsFailedSince: 0 }, {}],
    ["low_disk", { readings: { diskFree: 1 } }, {}],
    ["low_memory", { readings: { memoryAvailable: 1 } }, {}],
    ["starts_failed", {}, { startsUntil: NOW + 1 }],
    ["preparing", { readings: { running: 10 } }, { copies: 1 }],
  ];
  for (let i = 0; i < rows.length; i++) {
    let s = {};
    let r = {};
    let facts = {};
    for (const [, over, more] of rows.slice(i).reverse()) {
      const { readings: rd, ...rest } = over;
      s = { ...s, ...rest };
      r = { ...r, ...rd };
      facts = { ...facts, ...more };
    }
    const got = state(server({ ...s, readings: readings(r) }), facts);
    assert.equal(got.reason ?? got.state, rows[i][0], `row ${rows[i][0]}`);
  }
});

// The spec's FR-11 table: A 5 places/2 running, 10 of 16 GB, load 2 of 8 → 0.40; B 2/0, 4 of 8 GB, 0.1 of 2 → 0.31; C 5/0, 14 of 16, 8 of 8 → 0.
const entry = (id, over, more = {}) => ({ id, addedAt: 1, readings: readings(over), placing: 0, ...more });
const A = entry("A", { max: 5, running: 2, memoryAvailable: 10 * GB, memoryTotal: 16 * GB, load: 2, cores: 8 });
const B = entry("B", { max: 2, running: 0, memoryAvailable: 4 * GB, memoryTotal: 8 * GB, load: 0.1, cores: 2 });
const C = entry("C", { max: 5, running: 0, memoryAvailable: 14 * GB, memoryTotal: 16 * GB, load: 8, cores: 8 });

test("FR-11's table: A, then B, then C", () => {
  const ranked = rankServers([C, B, A]);
  assert.deepEqual(ranked.map((s) => s.id), ["A", "B", "C"]);
  assert.deepEqual(ranked.map((s) => Math.round(s.score * 100) / 100), [0.4, 0.31, 0]);
});

test("tasks being placed count as running", () => {
  const busy = { ...A, placing: 1 }; // (5 - 3 - 1) / 5 = 0.2
  assert.deepEqual(rankServers([busy, B]).map((s) => s.id), ["B", "A"]);
});

test("a tie: fewer running tasks, then the server added first", () => {
  const same = (id, over, addedAt) => entry(id, { max: 10, running: 4, load: 8, cores: 8, ...over }, { addedAt });
  assert.deepEqual(rankServers([same("more", { running: 5 }, 1), same("later", {}, 3), same("first", {}, 2)]).map((s) => s.id), ["first", "later", "more"]);
});

test("a server without readings ranks last", () => {
  assert.deepEqual(rankServers([{ id: "new", addedAt: 0, readings: null, placing: 0 }, C]).map((s) => s.id), ["C", "new"]);
});

test("two failed starts in a row rest a server for 15 minutes; a start between them does not count", () => {
  let now = 1000;
  const starts = createStartTracker(() => now);
  starts.started("s", false);
  starts.started("s", true);
  starts.started("s", false);
  assert.equal(starts.restingUntil("s"), undefined);
  starts.started("s", false);
  assert.equal(starts.restingUntil("s"), 1000 + 15 * 60_000);
  assert.equal(starts.restingUntil("other"), undefined);
  now += 15 * 60_000;
  assert.equal(starts.restingUntil("s"), undefined);
  starts.started("s", false); // the one task that tries it again fails: rested again
  assert.equal(starts.restingUntil("s"), now + 15 * 60_000);
});

test("a server set to 2 takes no third task; fewer is ready; an unedited one is as before; memory's count still applies above the number", () => {
  assert.deepEqual(state(server({ maxTasks: 2 }), { running: 2 }), { state: "full" });
  assert.deepEqual(state(server({ maxTasks: 2 }), { running: 1 }), { state: "ready" });
  assert.deepEqual(state(server({ maxTasks: null }), { running: 2 }), { state: "ready" });
  assert.deepEqual(state(server({ maxTasks: 20, readings: readings({ running: 10 }) }), { running: 10 }), { state: "full" });
  assert.equal(state(server({ maxTasks: 20, readings: readings({ memoryAvailable: 0.5 * GB }) }), { running: 0 }).reason, "low_memory");
});

// The prompt-cache TTL on the rpc surface (spec docs/specs/token-optimisation.md, Brief R1):
//  - `config:get` never turns "never chosen" into a stored "5m" (opencode's unset state also reads "5m");
//  - `config:update` with `cacheTtl: null` goes back to "never chosen" (removes opencode's key, no restart);
//  - `opencode:cache` (the context pill's stale-cache prediction) uses the TTL the session's requests really carry.
import { test } from "node:test";
import assert from "node:assert/strict";
import { stubRpcDeps } from "./fixtures/rpcStubDeps.mjs";
import { dispatch, buildHandlers } from "./rpc.mjs";

function rig({ stored = {}, live = "5m", sessions = {}, steps = null } = {}) {
  const updates = [];
  const synced = [];
  const labels = [];
  let config = { projects: [], ...stored };
  const deps = stubRpcDeps({
    local: {
      configGet: async () => config,
      configUpdate: async (p) => (updates.push(p), (config = { ...config, ...p })),
    },
    oc: {
      listMessages: async () => steps ?? [
        { info: { role: "assistant", time: { completed: 1_000 }, tokens: { input: 1, cache: { read: 6_000, write: 0 } }, providerID: "a", modelID: "m" } },
      ],
      readSession: async (id) => (sessions[id] ? { state: "found", session: sessions[id] } : { state: "missing" }),
    },
    readCacheTtl: async () => live,
    syncCacheTtl: async (a) => (synced.push(a), { ok: true, ttl: a.ttl, changed: true, restarted: false }),
    streamInterp: { getState: () => ({ running: false }), setCacheTtlLabel: (l) => labels.push(l) },
  });
  return { handlers: buildHandlers(deps), updates, synced, labels };
}

test("config:get: a never-chosen cacheTtl stays never chosen (opencode's unset 5m is not copied into the store)", async () => {
  const { handlers, updates, synced } = rig({ stored: {}, live: "5m" });
  const cfg = await dispatch(handlers, "config:get", []);
  assert.equal("cacheTtl" in cfg, false);
  assert.deepEqual(updates, []);
  assert.deepEqual(synced, []);
});

test("config:get: reconciliation is otherwise as before (stored 1h is applied; opencode's 1h is adopted into an empty store)", async () => {
  const applied = rig({ stored: { cacheTtl: "1h" }, live: "5m" });
  await dispatch(applied.handlers, "config:get", []);
  assert.deepEqual(applied.synced, [{ ttl: "1h" }]);

  const adopted = rig({ stored: {}, live: "1h" });
  const cfg = await dispatch(adopted.handlers, "config:get", []);
  assert.deepEqual(adopted.updates, [{ cacheTtl: "1h" }]);
  assert.equal(cfg.cacheTtl, "1h");

  const explicit5 = rig({ stored: { cacheTtl: "5m" }, live: "5m" });
  const kept = await dispatch(explicit5.handlers, "config:get", []);
  assert.equal(kept.cacheTtl, "5m");
  assert.deepEqual(explicit5.updates, []);
});

test("config:update: cacheTtl null returns to never chosen — opencode's key is removed (5m write path) and the label reset", async () => {
  const { handlers, updates, synced, labels } = rig({ stored: { cacheTtl: "1h" } });
  await dispatch(handlers, "config:update", [{ cacheTtl: null }]);
  assert.deepEqual(synced, [{ ttl: "5m" }]);
  assert.equal(updates[0].cacheTtl, null);
  assert.deepEqual(labels, [null]);
});

test("config:update: an explicit pick still goes to opencode and is stored as the choice", async () => {
  const { handlers, updates, synced, labels } = rig({});
  await dispatch(handlers, "config:update", [{ cacheTtl: "5m" }]);
  assert.deepEqual(synced, [{ ttl: "5m" }]);
  assert.equal(updates[0].cacheTtl, "5m");
  assert.deepEqual(labels, ["5m"]);
});

const stale = async (r, sid) => (await dispatch(r.handlers, "opencode:cache", [sid])).staleAt;
const MIN = 60_000;

test("opencode:cache, never chosen: a conversation's cache goes stale after 1 hour, a job's / subagent's / routine's after 5 minutes", async () => {
  const r = rig({
    sessions: {
      chat: { id: "chat" },
      job: { id: "job", parentID: "chat" },
      routine: { id: "routine", metadata: { manta: { internal: true, routineId: "r" } } },
    },
  });
  assert.equal(await stale(r, "chat"), 1_000 + 60 * MIN);
  assert.equal(await stale(r, "job"), 1_000 + 5 * MIN);
  assert.equal(await stale(r, "routine"), 1_000 + 5 * MIN);
});

test("opencode:cache: an explicit choice applies to every session; an unreadable session reads as 5 minutes", async () => {
  const sessions = { chat: { id: "chat" }, job: { id: "job", parentID: "chat" } };
  const five = rig({ stored: { cacheTtl: "5m" }, sessions });
  assert.equal(await stale(five, "chat"), 1_000 + 5 * MIN);
  const hour = rig({ stored: { cacheTtl: "1h" }, sessions });
  assert.equal(await stale(hour, "job"), 1_000 + 60 * MIN);
  const unknown = rig({ sessions });
  assert.equal(await stale(unknown, "gone"), 1_000 + 5 * MIN);
});

test("opencode:cache, never chosen: a job whose transcript shows a gap of more than 5 minutes between two steps predicts 1h; a conversation / a choice are unchanged", async () => {
  const step = (created, completed) => ({
    info: { role: "assistant", time: { created, completed }, tokens: { input: 1, cache: { read: 6_000, write: 0 } }, providerID: "a", modelID: "m" },
  });
  const sessions = { chat: { id: "chat" }, job: { id: "job", parentID: "chat" } };
  const paused = [step(0, 1_000), step(11 * MIN, 11 * MIN + 1_000)];
  const quick = [step(0, 1_000), step(4 * MIN, 4 * MIN + 1_000)];

  const never = rig({ sessions, steps: paused });
  assert.equal(await stale(never, "job"), 11 * MIN + 1_000 + 60 * MIN, "a paused job reads 1 hour");
  assert.equal(await stale(never, "chat"), 11 * MIN + 1_000 + 60 * MIN);

  const fast = rig({ sessions, steps: quick });
  assert.equal(await stale(fast, "job"), 4 * MIN + 1_000 + 5 * MIN, "a job that never paused reads 5 minutes");

  const chosen = rig({ stored: { cacheTtl: "5m" }, sessions, steps: paused });
  assert.equal(await stale(chosen, "job"), 11 * MIN + 1_000 + 5 * MIN, "an explicit 5m wins");

  const unknown = rig({ sessions, steps: paused });
  assert.equal(await stale(unknown, "gone"), 11 * MIN + 1_000 + 5 * MIN, "a session that can't be read stays 5 minutes");
});

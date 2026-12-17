import test from "node:test";
import assert from "node:assert/strict";
import { connectKimiKey, disconnectKimi, KIMI_REGIONS, KIMI_ROW_ID, isKimiId } from "./kimiRegion.mjs";

const GLOBAL = "kimi-code-plan-global";
const CN = "kimi-code-plan-cn";
const GLOBAL_URL = "https://api.kimi.ai/coding/v1/usages";
const CN_URL = "https://api.kimi.com/coding/v1/usages";

// `status` per URL; a number is a response status, an Error is a network failure.
function fakeKimi(byUrl) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, auth: init.headers.Authorization });
    const r = byUrl[url];
    if (r instanceof Error) throw r;
    return { ok: r >= 200 && r < 300, status: r };
  };
  return { fetchImpl, calls };
}

function fakeStore({ authed = [], setResult = { ok: true } } = {}) {
  const sets = [];
  const removes = [];
  return {
    sets,
    removes,
    deps: {
      setKey: async (id, key) => {
        sets.push([id, key]);
        return setResult;
      },
      removeAuth: async (id) => {
        removes.push(id);
        return { ok: true };
      },
      authedIds: async () => authed,
    },
  };
}

test("the Kimi row id is the one wire id; region ids are recognised as Kimi", () => {
  assert.equal(KIMI_ROW_ID, "kimi-for-coding");
  assert.deepEqual(KIMI_REGIONS.map((r) => r.providerID), [GLOBAL, CN], "kimi.ai is tried first");
  for (const id of [KIMI_ROW_ID, GLOBAL, CN]) assert.equal(isKimiId(id), true, id);
  assert.equal(isKimiId("openai"), false);
});

test("a kimi.ai key is accepted by kimi.ai on the first try and stored under the global integration; kimi.com is never asked", async () => {
  const kimi = fakeKimi({ [GLOBAL_URL]: 200, [CN_URL]: 401 });
  const store = fakeStore();
  const r = await connectKimiKey("sk-global", { ...store.deps, fetchImpl: kimi.fetchImpl });
  assert.deepEqual(r, { ok: true, providerID: GLOBAL });
  assert.deepEqual(store.sets, [[GLOBAL, "sk-global"]]);
  assert.deepEqual(kimi.calls.map((c) => c.url), [GLOBAL_URL], "a key already accepted is not sent to the other site");
  assert.equal(kimi.calls[0].auth, "Bearer sk-global");
});

test("a kimi.com key is rejected by kimi.ai (401), then accepted by kimi.com and stored under the cn integration", async () => {
  const kimi = fakeKimi({ [GLOBAL_URL]: 401, [CN_URL]: 200 });
  const store = fakeStore();
  const r = await connectKimiKey("sk-cn", { ...store.deps, fetchImpl: kimi.fetchImpl });
  assert.deepEqual(r, { ok: true, providerID: CN });
  assert.deepEqual(store.sets, [[CN, "sk-cn"]]);
  assert.deepEqual(kimi.calls.map((c) => c.url), [GLOBAL_URL, CN_URL]);
});

test("a 403 from the first region also means 'not mine' and the next region is tried", async () => {
  const kimi = fakeKimi({ [GLOBAL_URL]: 403, [CN_URL]: 200 });
  const store = fakeStore();
  assert.deepEqual(await connectKimiKey("k", { ...store.deps, fetchImpl: kimi.fetchImpl }), { ok: true, providerID: CN });
});

test("both regions reject the key → one 'unauthorized' failure and nothing is stored", async () => {
  const kimi = fakeKimi({ [GLOBAL_URL]: 401, [CN_URL]: 401 });
  const store = fakeStore();
  const r = await connectKimiKey("sk-bad", { ...store.deps, fetchImpl: kimi.fetchImpl });
  assert.equal(r.ok, false);
  assert.equal(r.error, "unauthorized");
  assert.deepEqual(store.sets, []);
  assert.deepEqual(store.removes, []);
});

test("an outage is not reported as a wrong key: first region down, second rejects → 'unreachable', nothing stored", async () => {
  const kimi = fakeKimi({ [GLOBAL_URL]: 503, [CN_URL]: 401 });
  const store = fakeStore();
  const r = await connectKimiKey("sk", { ...store.deps, fetchImpl: kimi.fetchImpl });
  assert.equal(r.ok, false);
  assert.equal(r.error, "unreachable");
  assert.deepEqual(store.sets, []);
});

test("a network failure on kimi.ai falls through to kimi.com, and kimi.com accepting wins", async () => {
  const kimi = fakeKimi({ [GLOBAL_URL]: new Error("ECONNRESET"), [CN_URL]: 200 });
  const store = fakeStore();
  const warn = console.warn;
  console.warn = () => {};
  try {
    assert.deepEqual(await connectKimiKey("sk", { ...store.deps, fetchImpl: kimi.fetchImpl }), { ok: true, providerID: CN });
  } finally {
    console.warn = warn;
  }
});

test("opencode refusing the store is reported as the failure, not as success", async () => {
  const kimi = fakeKimi({ [GLOBAL_URL]: 200 });
  const store = fakeStore({ setResult: { ok: false, error: "unreachable", detail: "x" } });
  const r = await connectKimiKey("sk", { ...store.deps, fetchImpl: kimi.fetchImpl });
  assert.deepEqual(r, { ok: false, error: "unreachable", detail: "x" });
  assert.deepEqual(store.removes, [], "the old credential is kept when the new one could not be stored");
});

test("moving a key to the other region leaves exactly one credential: the old region's is removed", async () => {
  const kimi = fakeKimi({ [GLOBAL_URL]: 401, [CN_URL]: 200 });
  const store = fakeStore({ authed: ["anthropic", GLOBAL] });
  const r = await connectKimiKey("sk-cn", { ...store.deps, fetchImpl: kimi.fetchImpl });
  assert.deepEqual(r, { ok: true, providerID: CN });
  assert.deepEqual(store.removes, [GLOBAL]);
});

test("re-pasting a key into the region that already holds one removes nothing", async () => {
  const kimi = fakeKimi({ [GLOBAL_URL]: 200 });
  const store = fakeStore({ authed: [GLOBAL] });
  await connectKimiKey("sk", { ...store.deps, fetchImpl: kimi.fetchImpl });
  assert.deepEqual(store.removes, []);
});

test("a failed removal of the old region's credential fails the connect", async () => {
  const kimi = fakeKimi({ [GLOBAL_URL]: 401, [CN_URL]: 200 });
  const store = fakeStore({ authed: [GLOBAL] });
  store.deps.removeAuth = async () => ({ ok: false, error: "bad_response" });
  const r = await connectKimiKey("sk", { ...store.deps, fetchImpl: kimi.fetchImpl });
  assert.deepEqual(r, { ok: false, error: "bad_response" });
});

test("disconnect removes the credential from both regions and stops at the first failure", async () => {
  const removed = [];
  assert.deepEqual(await disconnectKimi(async (id) => (removed.push(id), { ok: true })), { ok: true });
  assert.deepEqual(removed, [GLOBAL, CN]);

  const seen = [];
  const r = await disconnectKimi(async (id) => (seen.push(id), { ok: false, error: "unreachable" }));
  assert.deepEqual(r, { ok: false, error: "unreachable" });
  assert.deepEqual(seen, [GLOBAL]);
});

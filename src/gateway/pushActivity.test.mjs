// pushActivity.test.mjs — POST /push-activity (iPhone app spec, contract C7):
// the lock screen card's updates, through the real HTTP server.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createGatewayServer } from "./index.mjs";
import { BOX_ID, BOX_BEARER, BOXES, deviceToken, apnsConfigFor, fakeApns } from "./testHelpers.mjs";

const CARD = deviceToken("c");
const STATE = { v: 1, at: 1_798_000_000_000, needs: 1, projects: [{ name: "secret-project", mark: "needs" }] };
const STALE_AT = 1_798_001_800;
const UPDATE = { box_id: BOX_ID, tokens: [CARD], event: "update", state: STATE, priority: 10, staleAt: STALE_AT };

async function gateway(t, { apns = fakeApns(), apnsConfig } = {}) {
  const warnings = [];
  const config = apnsConfig === undefined ? await apnsConfigFor(t) : apnsConfig;
  const svc = createGatewayServer({
    port: 0,
    load: async () => BOXES,
    save: async () => {},
    createDnsRecord: async () => ({ recordId: 1 }),
    apnsConfig: config,
    apnsSender: apns.send,
    log: (m) => warnings.push(m),
    warn: (m) => warnings.push(m),
  });
  const { port } = await svc.start();
  t.after(() => svc.stop());
  const post = async (body, { bearer = BOX_BEARER } = {}) => {
    const res = await fetch(`http://127.0.0.1:${port}/push-activity`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() };
  };
  return { post, apns, warnings };
}

test("an update reaches Apple with the Live Activity headers and body, and no alert", async (t) => {
  const { post, apns } = await gateway(t);
  const before = Math.floor(Date.now() / 1000);
  const res = await post(UPDATE);
  assert.equal(res.status, 200);
  assert.deepEqual(res.json, { results: [{ token: CARD, ok: true, prune: false }] });

  const [req] = apns.calls;
  assert.equal(req.host, "api.push.apple.com");
  assert.equal(req.method, "POST");
  assert.equal(req.path, `/3/device/${CARD}`);
  assert.equal(req.headers["apns-push-type"], "liveactivity");
  assert.equal(req.headers["apns-topic"], "com.antoinedc.mantaui.push-type.liveactivity");
  assert.equal(req.headers["apns-priority"], "10");
  assert.equal("apns-expiration" in req.headers, false);
  assert.match(req.headers.authorization, /^bearer [\w-]+\.[\w-]+\.[\w-]+$/);

  const { aps, ...rest } = JSON.parse(req.body);
  assert.deepEqual(rest, {});
  const { timestamp, ...card } = aps;
  assert.ok(timestamp >= before && timestamp <= Math.floor(Date.now() / 1000), "seconds, now");
  assert.deepEqual(card, { event: "update", "content-state": STATE, "stale-date": STALE_AT });
});

test("an end carries its dismissal date and priority 5", async (t) => {
  const { post, apns } = await gateway(t);
  await post({ ...UPDATE, event: "end", priority: 5, dismissAt: STALE_AT + 60 });
  assert.equal(apns.calls[0].headers["apns-priority"], "5");
  const { aps } = JSON.parse(apns.calls[0].body);
  assert.equal(aps.event, "end");
  assert.equal(aps["dismissal-date"], STALE_AT + 60);
});

test("an alert slipped into the request never becomes a card alert", async (t) => {
  const { post, apns } = await gateway(t);
  await post({ ...UPDATE, alert: { title: "x" }, payload: { title: "x", body: "y" } });
  assert.equal(JSON.parse(apns.calls[0].body).aps.alert, undefined);
});

test("each card token gets its own result; a dead one is marked for pruning", async (t) => {
  // "sandbox" stands for a development-build token: the production APNs host
  // the gateway talks to answers it with BadDeviceToken.
  const answers = {
    [deviceToken("1")]: { status: 200, body: null },
    [deviceToken("2")]: { status: 410, body: { reason: "Unregistered" } },
    [deviceToken("3")]: { status: 400, body: { reason: "BadDeviceToken" } },
    [deviceToken("4")]: { status: 500, body: { reason: "InternalServerError" } },
  };
  const tokens = [...Object.keys(answers), deviceToken("5")];
  const apns = fakeApns((req) => {
    const reply = answers[req.path.slice("/3/device/".length)];
    if (!reply) throw new Error("socket reset");
    return reply;
  });
  const { post } = await gateway(t, { apns });
  const res = await post({ ...UPDATE, tokens });
  assert.equal(res.status, 200);
  assert.deepEqual(
    res.json.results,
    [
      { token: tokens[0], ok: true, prune: false },
      { token: tokens[1], ok: false, prune: true, reason: "Unregistered" },
      { token: tokens[2], ok: false, prune: true, reason: "BadDeviceToken" },
      { token: tokens[3], ok: false, prune: false, reason: "InternalServerError" },
      { token: tokens[4], ok: false, prune: false, reason: "transport" },
    ],
  );
});

test("neither card tokens nor card text reach the logs", async (t) => {
  const printed = [];
  t.mock.method(console, "warn", (...args) => printed.push(args.join(" ")));
  t.mock.method(console, "log", (...args) => printed.push(args.join(" ")));
  const apns = fakeApns(() => {
    throw new Error("socket reset");
  });
  const { post, warnings } = await gateway(t, { apns });
  await post(UPDATE);
  await post({ ...UPDATE, state: { ...STATE, pad: "p".repeat(5000) } });
  const all = [...printed, ...warnings].join("\n");
  assert.match(all, /socket reset/);
  assert.ok(!all.includes(CARD));
  assert.ok(!all.includes("secret-project"));
});

for (const [name, change, error] of [
  ["a malformed box id", { box_id: "nope" }, "invalid_box_id"],
  ["tokens that are not a list", { tokens: CARD }, "tokens_must_be_array"],
  ["more than 20 tokens", { tokens: Array(21).fill(CARD) }, "too_many_tokens (max 20)"],
  ["a token that is not hex", { tokens: ["xyz"] }, "invalid_token"],
  ["an unknown event", { event: "start" }, "invalid_event"],
  ["a missing state", { state: undefined }, "invalid_state"],
  ["a state that is a list", { state: [1] }, "invalid_state"],
  ["a priority other than 5 or 10", { priority: 1 }, "invalid_priority"],
  ["a priority sent as text", { priority: "10" }, "invalid_priority"],
  ["a missing staleAt", { staleAt: undefined }, "invalid_stale_at"],
  ["a staleAt in milliseconds", { staleAt: STALE_AT * 1000 }, "invalid_stale_at"],
  ["a dismissAt that is not a time", { event: "end", dismissAt: "soon" }, "invalid_dismiss_at"],
  ["a dismissAt in milliseconds", { event: "end", dismissAt: STALE_AT * 1000 }, "invalid_dismiss_at"],
]) {
  test(`400 for ${name}, and nothing is sent`, async (t) => {
    const { post, apns } = await gateway(t);
    const res = await post({ ...UPDATE, ...change });
    assert.equal(res.status, 400);
    assert.equal(res.json.error, error);
    assert.equal(apns.calls.length, 0);
  });
}

for (const [name, change, options] of [
  ["no bearer", {}, { bearer: null }],
  ["a wrong bearer", {}, { bearer: "1".repeat(32) }],
  ["an unregistered box", { box_id: "1".repeat(32) }, {}],
]) {
  test(`401 for ${name}, and nothing is sent`, async (t) => {
    const { post, apns } = await gateway(t);
    const res = await post({ ...UPDATE, ...change }, options);
    assert.equal(res.status, 401);
    assert.equal(apns.calls.length, 0);
  });
}

test("413 when the card is over Apple's 4,096 bytes, and nothing is sent", async (t) => {
  const { post, apns } = await gateway(t);
  const res = await post({ ...UPDATE, state: { pad: "p".repeat(4096) } });
  assert.equal(res.status, 413);
  assert.equal(res.json.error, "payload_too_large");
  assert.equal(apns.calls.length, 0);
});

test("503 when the gateway has no Apple key", async (t) => {
  const { post } = await gateway(t, { apnsConfig: null });
  const res = await post(UPDATE);
  assert.equal(res.status, 503);
  assert.equal(res.json.error, "apns_disabled");
});

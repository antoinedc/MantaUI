// Box saturation 2026-12-19, F3 + F4: a person's send/answer/Stop/ask reads have their own lane to opencode, and a sweep skips its tick
// while the MAIN pool has a queue. Real sockets against a local server that holds requests, so the pools are really full.

import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import * as oc from "./opencode.mjs";
import { currentLane, INTERACTIVE_CHANNELS, isInteractiveCall, runInteractive } from "./ocLane.mjs";
import { dispatch } from "./rpc.mjs";
import { backoffWhileOcQueued } from "./ocBackoff.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Resolves to "answered" or "waiting" once `ms` have passed. */
const settles = (p, ms = 250) => Promise.race([p.then(() => "answered", () => "answered"), sleep(ms).then(() => "waiting")]);

/** A local opencode: every request under /hold waits until `release()`; anything else answers at once. */
async function holdingServer() {
  const held = [];
  const server = createServer((req, res) => {
    if (req.url.startsWith("/hold")) {
      held.push(res);
      return;
    }
    res.setHeader("content-type", "application/json");
    res.end("{}");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base,
    held,
    release: () => held.splice(0).forEach((res) => res.end("{}")),
    close: async () => {
      held.splice(0).forEach((res) => res.end("{}"));
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    },
  };
}

/** Release held requests until every promise in `all` has settled (the queued ones are held in their turn once a socket frees up). */
async function drain(srv, all) {
  let done = false;
  const finished = Promise.allSettled(all).then(() => (done = true));
  for (let i = 0; i < 40 && !done; i++) {
    srv.release();
    await sleep(25);
  }
  await finished;
}

/** Fill the main pool (every socket held) and queue `extra` more behind it. Returns the held requests. */
function saturateMain(base, extra = 4) {
  const max = oc._getOcAgent().maxSockets;
  return Array.from({ length: max + extra }, (_, i) => oc._pooledOcRequest(`${base}/hold/${i}`).then((r) => r.text()));
}

test("the interactive lane is its own small pool, separate from the main one", () => {
  const main = oc._getOcAgent();
  const lane = oc._getInteractiveAgent();
  assert.notEqual(lane, main);
  assert.equal(lane.keepAlive, true);
  assert.equal(lane.maxSockets, 8);
  assert.equal(main.maxSockets, 16, "the main pool is unchanged");
});

test("an interactive call answers while the main pool is saturated; the same call on the main pool waits in its queue", async () => {
  const srv = await holdingServer();
  oc._setApiBase(srv.base);
  try {
    const fillers = saturateMain(srv.base);
    await sleep(100);
    assert.equal(oc.mainPoolQueued(), 4, "16 sockets held, 4 requests queued behind them");

    // a person's permission answer, through the real opencode function
    const answer = runInteractive(() => oc.replyPermission({ requestId: "per_1", reply: "once", sessionId: "ses_1" }));
    assert.equal(await settles(answer), "answered");

    // the very same call from a sweep (outside the lane) is stuck behind the queue
    const sweepCall = oc.replyPermission({ requestId: "per_1", reply: "once", sessionId: "ses_1" });
    assert.equal(await settles(sweepCall), "waiting");

    await drain(srv, [...fillers, sweepCall]);
    await sweepCall;
  } finally {
    oc._setApiBase(null);
    await srv.close();
  }
});

test("the interactive lane's own socket cap holds: a ninth interactive request queues in the lane, not in the main pool", async () => {
  const srv = await holdingServer();
  try {
    const lane = oc._getInteractiveAgent();
    const calls = Array.from({ length: lane.maxSockets + 2 }, (_, i) => runInteractive(() => oc._pooledOcRequest(`${srv.base}/hold/${i}`).then((r) => r.text())));
    await sleep(100);
    const stats = oc.ocPoolStats();
    assert.equal(stats.interactive.queued, 2);
    assert.equal(stats.interactive.busy, 8);
    assert.equal(stats.main.queued, 0);
    await drain(srv, calls);
  } finally {
    await srv.close();
  }
});

test("a sweep skips its tick while the main pool has a queue, logging one line; it runs again once the queue is gone", async () => {
  const srv = await holdingServer();
  try {
    const lines = [];
    const skip = backoffWhileOcQueued("missed-question-sweep", { log: (l) => lines.push(l) });
    assert.equal(skip(), false, "an idle pool: the sweep runs");
    assert.deepEqual(lines, []);

    const fillers = saturateMain(srv.base, 3);
    await sleep(100);
    assert.equal(skip(), true);
    assert.deepEqual(lines, ["[backoff] missed-question-sweep: skipped this tick (1 in a row), 3 opencode requests queued in the main pool"]);

    // interactive traffic is not what a sweep waits for: a queue in the LANE alone does not skip it
    await drain(srv, fillers);
    await sleep(20);
    assert.equal(skip(), false);
    assert.equal(lines.length, 1);
  } finally {
    await srv.close();
  }
});

test("the rpc dispatcher puts exactly a person's send, answer, Stop and ask reads on the interactive lane", async () => {
  const seen = {};
  const handlers = {};
  for (const channel of [...INTERACTIVE_CHANNELS, "opencode:list-sessions", "agents:conversations"]) handlers[channel] = async () => (seen[channel] = currentLane());
  for (const channel of Object.keys(handlers)) await dispatch(handlers, channel, []);
  assert.deepEqual(
    [...INTERACTIVE_CHANNELS].sort(),
    ["opencode:abort", "opencode:permission-reply", "opencode:permissions", "opencode:prompt", "opencode:question-reject", "opencode:question-reply", "opencode:questions"],
  );
  for (const channel of INTERACTIVE_CHANNELS) assert.equal(seen[channel], "interactive", channel);
  assert.equal(seen["opencode:list-sessions"], "main");
  assert.equal(seen["agents:conversations"], "main");
  assert.equal(currentLane(), "main", "the lane does not leak out of the handler");
});

test("the app's background sync reads permissions and questions on the main pool: only a call without `background` takes the lane", async () => {
  const seen = [];
  const handlers = {
    "opencode:permissions": async () => seen.push(currentLane()),
    "opencode:questions": async () => seen.push(currentLane()),
  };
  for (const channel of Object.keys(handlers)) {
    await dispatch(handlers, channel, ["ses_1"]); // a person looking at the chat
    await dispatch(handlers, channel, ["ses_1", { background: true }]); // the start-up sync over every session
    await dispatch(handlers, channel, ["ses_1", {}]);
  }
  assert.deepEqual(seen, ["interactive", "main", "interactive", "interactive", "main", "interactive"]);
  // the flag means nothing on a channel that is always a person's action
  assert.equal(isInteractiveCall("opencode:prompt", [{ sessionId: "s" }, { background: true }]), true);
  assert.equal(isInteractiveCall("opencode:list-sessions", ["/x"]), false);
});

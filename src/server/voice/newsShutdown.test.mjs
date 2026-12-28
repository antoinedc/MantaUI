// A box restart during a call: the real shutdown (shutdownFlush, drain, the events socket) with a faked gateway, window and call.
// Made-up names only.
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createDrain } from "../drain.mjs";
import { attachEventsWs, createBus } from "../events.mjs";
import * as push from "../push.mjs";
import { installShutdownFlush } from "../shutdownFlush.mjs";
import { createDesk } from "./desk.mjs";
import { fakeCall } from "./testKit.mjs";

afterEach(() => {
  push._resetPushState();
  push._resetFanoutFakesForTest();
});

/** Raises a notification a second before a SIGTERM; returns what reached the computer and the phone before the process ended. */
async function restart({ live, presence }) {
  push._resetPushState();
  const bus = createBus();
  const desktop = [];
  const ws = Object.assign(new EventEmitter(), {
    readyState: 1,
    send: (s) => {
      const e = JSON.parse(s);
      if (e.kind === "desktopNotify") desktop.push(e.payload.body);
    },
    ping() {},
    close() {
      this.readyState = 2;
      setTimeout(() => {
        this.readyState = 3;
        this.emit("close");
      }, 5);
    },
  });
  attachEventsWs(bus, ws);
  push.setDesktopSink((payload) => bus.publish({ kind: "desktopNotify", payload }));
  push.setDesktopPresence({ idleSeconds: presence === "away" ? 900 : 0, lockedSeconds: null });
  const phone = [];
  let exited = false;
  push._setFanoutFakesForTest({
    loadApnsTokens: async () => [{ token: "ab" }],
    readBoxGatewayIdentity: async () => ({ box_id: "b", gateway_token: "g" }),
    gatewayBase: "http://gateway.invalid",
    fetchImpl: async (_url, init) => {
      await new Promise((r) => setTimeout(r, 150));
      if (!exited) phone.push(JSON.parse(init.body).payload.body);
      return { ok: true, json: async () => ({ results: [] }) };
    },
  });
  const drain = createDrain({ wsClients: () => [ws], log() {} });
  const proc = new EventEmitter();
  let exit;
  const ended = new Promise((r) => (exit = r));
  // wired as index.mjs does
  installShutdownFlush({ drain: () => push.drainAfterNews(() => drain.drain()), flush: async () => {} }, { proc, exit: () => ((exited = true), exit()) });
  const desk = createDesk();
  if (live) {
    const call = fakeCall();
    desk.start(() => call.call);
    await call.hello();
    call.on().speechStart();
    push.setNewsOffer(desk.offer);
  }
  proc.prependListener("SIGTERM", () => void desk.close());
  push.fireNotify({ title: "Provider needs attention", message: "Signed out.", source: "provider" });
  await new Promise((r) => setTimeout(r, 1000));
  proc.emit("SIGTERM");
  await ended;
  return { desktop: [...desktop], phone: [...phone] };
}

for (const presence of ["present", "away"]) {
  test(`a notification raised a second before a restart reaches the same devices with and without a call (${presence})`, async () => {
    const without = await restart({ live: false, presence });
    assert.deepEqual(without, { desktop: ["Signed out."], phone: presence === "away" ? ["Signed out."] : [] });
    assert.deepEqual(await restart({ live: true, presence }), without);
  });
}

test("a send that hangs holds the shutdown for the limit, not longer; with nothing waiting it isn't held", async () => {
  let drained = false;
  const drain = () => (drained = true);
  const idle = push.drainAfterNews(drain, { maxMs: 60_000 });
  assert.equal(drained, true);
  await idle;
  drained = false;
  push.setNewsOffer(() => new Promise(() => {}));
  push.fireNotify({ message: "Stuck." });
  await new Promise((r) => setImmediate(r));
  const held = push.drainAfterNews(drain, { maxMs: 20 });
  assert.equal(drained, false);
  await held;
  assert.equal(drained, true);
});

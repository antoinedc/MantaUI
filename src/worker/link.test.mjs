// The link's own clocks: ping when quiet, give up when nothing is heard, dial at once after the machine slept. A scripted socket and clock.
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createUlid, decode } from "../shared/workerProtocol/index.mjs";
import { createLink } from "./link.mjs";

function setup(t) {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1000 });
  const sockets = [];
  class Socket extends EventEmitter {
    constructor(url, protocol, options) {
      super();
      Object.assign(this, { url, protocol, options, readyState: 0, sent: [] });
      sockets.push(this);
    }
    open() {
      this.readyState = 1;
      this.emit("open");
    }
    send(text) {
      this.sent.push(decode(text).frame.type);
    }
    terminate() {
      this.readyState = 3;
    }
    close(code) {
      this.readyState = 3;
      this.emit("close", code);
    }
  }
  const core = { offline() {}, settled: () => Promise.resolve(), hello: () => ({ v: 1, type: "ping", id: "0".repeat(26), body: {} }), onFrame: () => Promise.resolve() };
  const refused = [];
  const link = createLink({ url: "https://box.example", credential: "c", core, ulid: createUlid(), onRefused: (r) => refused.push(r), random: () => 1, Socket });
  t.after(() => link.stop());
  link.start();
  const tick = async (ms) => {
    for (let i = 0; i < ms; i += 500) t.mock.timers.tick(500);
    await new Promise((r) => setImmediate(r));
  };
  return { sockets, refused, link, tick };
}

test("dials with the credential in the header, the protocol's subprotocol and no compression", (t) => {
  const { sockets } = setup(t);
  const [s] = sockets;
  assert.equal(s.url, "wss://box.example/worker/v1");
  assert.equal(s.protocol, "manta-worker.1");
  assert.equal(s.options.headers.authorization, "Worker c");
  assert.equal(s.options.perMessageDeflate, false);
});

test("pings after 15 s of silence and drops the socket after 45 s of hearing nothing", async (t) => {
  const { sockets, tick } = setup(t);
  sockets[0].open();
  await tick(0);
  await tick(14000);
  assert.equal(sockets[0].sent.length, 1, "only the hello");
  await tick(1500);
  assert.equal(sockets[0].sent.at(-1), "ping");
  await tick(28000);
  assert.equal(sockets[0].readyState, 1);
  await tick(2000);
  assert.equal(sockets[0].readyState, 3);
  await tick(1500);
  assert.equal(sockets.length, 2);
});

test("reconnects 1, 2, 4 … s later, never more than 30 s", async (t) => {
  const { sockets, tick } = setup(t);
  const waits = [];
  for (let i = 0; i < 7; i++) {
    const before = sockets.length;
    sockets.at(-1).close(1006);
    let waited = 0;
    while (sockets.length === before) {
      await tick(500);
      waited += 500;
    }
    waits.push(waited);
  }
  assert.deepEqual(waits, [1000, 2000, 4000, 8000, 16000, 30000, 30000]);
});

test("a clock that jumped (the machine slept) is dialled anew at once", async (t) => {
  const { sockets, tick } = setup(t);
  sockets[0].open();
  await tick(0);
  t.mock.timers.setTime(Date.now() + 3600000);
  await tick(1000); // one beat: no back-off is waited
  assert.equal(sockets.length, 2);
  assert.equal(sockets[0].readyState, 3);
});

test("refused by the close code: no further dial", async (t) => {
  for (const [code, why] of [[4401, "revoked"], [4403, "revoked"], [4426, "version"]]) {
    await t.test(String(code), async (t) => {
      const { sockets, refused, tick } = setup(t);
      sockets[0].close(code);
      await tick(120000);
      assert.equal(sockets.length, 1);
      assert.deepEqual(refused, [why]);
    });
  }
});

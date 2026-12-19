import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { handleRpcRequest } from "./rpc.mjs";
import { latency } from "./latencyStats.mjs";

function call(handlers, channel, args) {
  return new Promise((resolve) => {
    const req = new EventEmitter();
    req.headers = {};
    const res = {
      writeHead(status) { this.status = status; },
      end(body) { resolve({ status: this.status, body: JSON.parse(Buffer.from(body).toString("utf8")) }); },
    };
    handleRpcRequest(handlers, channel, req, res);
    req.emit("data", JSON.stringify({ args }));
    req.emit("end");
  });
}

test("every rpc call is timed under its channel (handler entry to response), failures too, and an unknown channel is one (unknown) name", async () => {
  latency.drain();
  const handlers = {
    "unit:slow": async () => { await new Promise((r) => setTimeout(r, 40)); return "ok"; },
    "unit:fails": async () => { throw new Error("handler broke"); },
  };
  const SECRET = "sk-live-do-not-log";
  assert.equal((await call(handlers, "unit:slow", [{ text: SECRET }])).status, 200);
  assert.equal((await call(handlers, "unit:fails", [])).status, 500);
  assert.equal((await call(handlers, "made:up:by:a-client", [])).status, 500);
  assert.equal((await call(handlers, "another:made:up", [])).status, 500);
  const window = latency.drain();
  const rows = Object.fromEntries(window.rpc.map((r) => [r.name, r]));
  assert.deepEqual(Object.keys(rows).sort(), ["(unknown)", "unit:fails", "unit:slow"]);
  assert.equal(rows["(unknown)"].n, 2);
  assert.ok(rows["unit:slow"].max >= 35, `recorded ${rows["unit:slow"].max}ms for a 40ms handler`);
  assert.equal(rows["unit:fails"].n, 1);
  assert.equal(JSON.stringify(window).includes(SECRET), false, "a request argument never reaches the statistics");
});

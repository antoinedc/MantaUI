import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { buildHandlers, handleRpcRequest } from "./rpc.mjs";
import { stubRpcDeps } from "./fixtures/rpcStubDeps.mjs";

test("an unregistered request backend advertises unsupported rather than fake empty pilot data", async () => {
  const handlers = buildHandlers(stubRpcDeps({ oc: {} }));
  const result = await handlers["requests:capabilities"]?.({}) ?? null;
  assert.deepEqual(result, { v: 1, supported: false, enabled: false, features: { answers: false, delivery: false, work: false }, reason: "Request tracking is unavailable on this box" });
});

async function rpc(handlers, channel, body) {
  const req = new EventEmitter(); req.headers = {};
  let status;
  const response = new Promise((resolve) => {
    handleRpcRequest(handlers, channel, req, { writeHead: (s) => { status = s; }, end: (data) => resolve({ status, body: JSON.parse(String(data)) }) });
  });
  req.emit("data", body); req.emit("end");
  return response;
}
test("the actual request RPC rejects unknown fields and malformed JSON with safe v1 failures", async () => {
  let invoked = false;
  const h = buildHandlers(stubRpcDeps({ oc: {}, requests: { list: () => { invoked = true; return {}; } } }));
  for (const body of [JSON.stringify({ args: [{ projectSlug: null, foreign: "hidden" }] }), "{broken"]) {
    const r = await rpc(h, "requests:list", body);
    assert.equal(r.status, 400);
    assert.equal(r.body.v, 1);
    assert.equal(r.body.ok, false);
    assert.equal(r.body.code, "invalid_input");
    assert.equal(r.body.retryable, false);
  }
  assert.equal(invoked, false);
});

test("the actual request RPC preserves a failure rather than returning an empty snapshot or raw exception", async () => {
  const h = buildHandlers(stubRpcDeps({ oc: {}, requests: { list: () => { throw new Error("EACCES /home/private/secret.sqlite"); } } }));
  const r = await rpc(h, "requests:list", JSON.stringify({ args: [{ projectSlug: null }] }));
  assert.equal(r.status, 503);
  assert.deepEqual(r.body, { v: 1, ok: false, code: "tracking_unavailable", error: "Couldn't load requests. Try again", retryable: true });
  assert.ok(!JSON.stringify(r.body).includes("secret.sqlite"));
});

// The add-ons' server address by itself: a stand-in core.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createLoopback } from "./loopback.mjs";

async function setup(t, result, deliver = async () => {}) {
  const sent = [];
  const loopback = createLoopback({
    core: { toolCall: async (call) => (sent.push(call), result()) },
    ready: Promise.resolve(),
    ulid: () => `call-${sent.length + 1}`,
    conversationOf: async (sessionId) => (sessionId === "ses-1" ? "conv-1" : null),
    flush: async () => {},
    deliver,
    rootConversation: () => "conv-1",
  });
  const url = await loopback.listen(0);
  t.after(() => loopback.close());
  const ask = async (path, method = "GET", body = { sessionID: "ses-1" }) => {
    const res = await fetch(`${url}${path}`, { method, ...(method === "POST" ? { body: JSON.stringify(body) } : {}) });
    return [res.status, await res.json()];
  };
  return { sent, ask };
}

test("with a token, every call needs it, reads and the machine's own answers included", async (t) => {
  const sent = [];
  const loopback = createLoopback({
    token: "tok-1",
    core: { toolCall: async (call) => (sent.push(call), { status: 200, body: {} }) },
    ready: Promise.resolve(),
    ulid: () => "call-1",
    conversationOf: async () => "conv-1",
    flush: async () => {},
    rootConversation: () => "conv-1",
  });
  const url = await loopback.listen(0);
  t.after(() => loopback.close());
  const status = async (authorization, path = "/api/progress?sessionID=ses-1") =>
    (await fetch(`${url}${path}`, authorization ? { headers: { authorization } } : {})).status;
  for (const bad of [undefined, "Bearer tok-2", "Bearer ", "tok-1"]) assert.equal(await status(bad), 401, String(bad));
  assert.equal(await status(undefined, "/api/agents/tool-set"), 401);
  assert.equal(sent.length, 0);
  assert.equal(await status("Bearer tok-1"), 200);
  assert.equal(sent.length, 1);
});

test("the Architect's session keeps its own tools; every other task's keeps none", async (t) => {
  for (const [architect, keep] of [[undefined, []], [() => false, []], [() => true, ["architect"]]]) {
    const loopback = createLoopback({ core: { toolCall: () => assert.fail("sent") }, ready: Promise.resolve(), ulid: () => "c", conversationOf: async () => "conv-1", flush: async () => {}, rootConversation: () => "conv-1", ...(architect ? { architect } : {}) });
    const url = await loopback.listen(0);
    t.after(() => loopback.close());
    assert.deepEqual(await (await fetch(`${url}/api/agents/tool-set?sessionID=ses-1`)).json(), { keep });
  }
});

test("the Claude add-on's seat questions are answered on the machine: no seat, the login is live", async (t) => {
  const { sent, ask } = await setup(t, () => assert.fail("sent"));
  const none = [200, { seatId: null, live: true }];
  assert.deepEqual(await ask("/api/accounts/resolve?sessionID=ses-1&provider=anthropic"), none);
  assert.deepEqual(await ask("/api/accounts/limit", "POST"), none);
  assert.deepEqual(await ask("/api/accounts/refresh", "POST"), none);
  assert.equal(sent.length, 0);
});

test("a file write is allowed on the machine itself, also with the link down", async (t) => {
  const { sent, ask } = await setup(t, () => ({ error: "unreachable" }));
  assert.deepEqual(await ask("/api/agent/write-check", "POST", { sessionID: "ses-1", paths: ["/home/manta-worker/work/a.mjs"] }), [200, { refuse: null }]);
  assert.equal(sent.length, 0);
});

test("an answer without a body passes; a refusal shows the server's own message", async (t) => {
  let next = { status: 200, body: null };
  const { sent, ask } = await setup(t, () => next);
  assert.deepEqual(await ask("/api/progress", "POST"), [200, null]);
  for (const [error, status] of [["denied", 403], ["too_large", 413], ["failed", 502]]) {
    next = { error, message: `why ${error}` };
    assert.deepEqual(await ask("/api/progress", "POST"), [status, { error: `why ${error}` }]);
  }
  assert.equal(new Set(sent.map((c) => c.callId)).size, sent.length, "a new callId for every request");
});

test("a session nobody knows has no conversation, and only a GET may go without one: it goes under the task's root", async (t) => {
  const { sent, ask } = await setup(t, () => ({ status: 200, body: {} }));
  assert.equal((await ask("/api/progress?sessionID=ses-2"))[0], 409);
  for (const method of ["POST", "DELETE"]) assert.equal((await ask("/api/progress", method, {}))[0], 409, method);
  assert.equal(sent.length, 0);
  assert.equal((await ask("/api/optimizer/prices"))[0], 200);
  assert.deepEqual(sent.map((c) => [c.method, c.path, c.convId]), [["GET", "/api/optimizer/prices", "conv-1"]]);
});

test("publishing waits for the machine's commits to be on the box before the call is sent", async (t) => {
  const order = [];
  let delivered;
  const { ask, sent } = await setup(t, () => (order.push("sent"), { status: 200, body: { ok: true } }), async (convId) => {
    order.push(`delivering ${convId}`);
    await new Promise((r) => (delivered = r));
    order.push("delivered");
  });
  const answer = ask("/api/agent/publish", "POST");
  for (let i = 0; i < 400 && !delivered; i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(delivered, "no delivery was asked for");
  assert.equal(sent.length, 0);
  delivered();
  assert.deepEqual(await answer, [200, { ok: true }]);
  assert.deepEqual(order, ["delivering conv-1", "delivered", "sent"]);
});

test("a delivery that fails publishes nothing and tells the task why", async (t) => {
  const { ask, sent } = await setup(t, () => assert.fail("sent"), async () => {
    throw new Error("the upload to the box failed");
  });
  const [status, body] = await ask("/api/agent/publish", "POST");
  assert.equal(status, 200);
  assert.equal(body.ok, false);
  assert.equal(body.error, "delivery_failed");
  assert.match(body.message, /Nothing was published.*the upload to the box failed/);
  assert.equal(sent.length, 0);
});

test("a delivery the box refuses says the server's words and gives no merge advice", async (t) => {
  const { ask, sent } = await setup(t, () => assert.fail("sent"), async () => {
    throw Object.assign(new Error("The task's branch has commits these don't contain."), { code: "rewritten" }); // no code gets advice of its own
  });
  const [, body] = await ask("/api/agent/publish", "POST");
  assert.equal(body.ok, false);
  assert.match(body.message, /Nothing was published.*The task's branch has commits these don't contain\./);
  assert.doesNotMatch(body.message, /merge -s ours/);
  assert.equal(sent.length, 0);
});

test("no other call waits for a delivery", async (t) => {
  const { ask, sent } = await setup(t, () => ({ status: 200, body: {} }), async () => assert.fail("delivered"));
  await ask("/api/progress", "POST");
  assert.equal(sent.length, 1);
});

test("resource_snapshot is answered with this machine's own figures, also with the link down", async (t) => {
  const { sent, ask } = await setup(t, () => ({ error: "unreachable" }));
  const [status, body] = await ask(`/api/resource-snapshot?directory=${encodeURIComponent(process.cwd())}`);
  assert.equal(status, 200);
  assert.equal(body.disk.path, process.cwd());
  assert.ok(body.memory.totalBytes > 0);
  assert.equal(sent.length, 0);
});

test("a secret is answered only once its file is on the machine", async (t) => {
  const brought = [];
  let fail = false;
  const loopback = createLoopback({
    core: { toolCall: async () => ({ status: 200, body: { path: "/s/TOKEN" } }) },
    ready: Promise.resolve(),
    ulid: () => "call-1",
    conversationOf: async () => "conv-1",
    flush: async () => {},
    rootConversation: () => "conv-1",
    secretFile: async (convId, name) => {
      brought.push([convId, name]);
      if (fail) throw new Error("this task's secrets could not be fetched (HTTP 502)");
    },
  });
  const url = await loopback.listen(0);
  t.after(() => loopback.close());
  const provide = async () => {
    const res = await fetch(`${url}/api/secrets/provide`, { method: "POST", body: JSON.stringify({ sessionID: "ses-1", key: "TOKEN" }) });
    return [res.status, await res.json()];
  };
  assert.deepEqual(await provide(), [200, { path: "/s/TOKEN" }]);
  assert.deepEqual(brought, [["conv-1", "TOKEN"]]);
  fail = true;
  const [status, body] = await provide();
  assert.equal(status, 502);
  assert.match(body.error, /could not be brought to this machine/);
  assert.equal("path" in body, false);
});

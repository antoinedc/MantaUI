// opencode:prompt / run-command `delivery` (K1), opencode:abort resume (K5) and
// the opencode:inbox / inbox-cancel channels (K4) at the RPC seam.
import { test } from "node:test";
import assert from "node:assert/strict";
import { stubRpcDeps } from "./fixtures/rpcStubDeps.mjs";
import { dispatch, buildHandlers } from "./rpc.mjs";

function rig({ withInterp = true } = {}) {
  const log = [];
  const oc = {
    sendPrompt: async (i) => log.push(["sendPrompt", i]),
    runCommand: async (i) => log.push(["runCommand", i]),
    interruptSession: async (sid, o) => log.push(["interrupt", sid, o]),
    cancelInboxItem: async (sid, id) => log.push(["cancelInboxItem", sid, id]),
    setInboxDelivery: async (sid, id, d) => log.push(["setInboxDelivery", sid, id, d]),
    getMessage: async (sid, id) => (log.push(["getMessage", sid, id]), null),
  };
  const streamInterp = withInterp
    ? {
        getInbox: async (sid) => (log.push(["getInbox", sid]), { epoch: "e", rev: 3, items: [] }),
        cancelInbox: async (sid, id, deps) => {
          await deps.deleteItem();
          await deps.getMessage();
          log.push(["cancelInbox", sid, id]);
          return { outcome: "cancelled" };
        },
        setInboxDelivery: async (sid, id, delivery, deps) => {
          await deps.patchItem();
          await deps.getMessage();
          log.push(["interpSetDelivery", sid, id, delivery]);
          return { outcome: "changed" };
        },
      }
    : null;
  const handlers = buildHandlers({ oc, streamInterp, ...stubRpcDeps() });
  return { handlers, log };
}

test("opencode:prompt forwards a valid delivery on an ordinary session and refuses an invalid one", async () => {
  const { handlers, log } = rig();
  await dispatch(handlers, "opencode:prompt", [{ sessionId: "ses_a", text: "x", delivery: "steer" }]);
  assert.deepEqual(log[0], ["sendPrompt", { sessionId: "ses_a", text: "x", delivery: "steer", origin: "user" }]);
  await assert.rejects(dispatch(handlers, "opencode:prompt", [{ sessionId: "ses_a", text: "x", delivery: "now" }]), /invalid delivery/);
  await dispatch(handlers, "opencode:prompt", [{ sessionId: "ses_a", text: "x" }]);
  assert.equal(log.length, 2, "an absent delivery is an ordinary idle send");
});

test("opencode:run-command forwards delivery on an ordinary session", async () => {
  const { handlers, log } = rig();
  await dispatch(handlers, "opencode:run-command", [{ sessionId: "ses_a", command: "review", arguments: "x", delivery: "steer" }]);
  assert.deepEqual(log[0], ["runCommand", { sessionId: "ses_a", command: "review", arguments: "x", delivery: "steer", userTyped: true }]); // (userTyped: Ask counts it as their message)
});

test("opencode:abort is the user's Stop: it resumes the pending steering input (resume=true)", async () => {
  const { handlers, log } = rig();
  await dispatch(handlers, "opencode:abort", ["ses_a"]);
  assert.deepEqual(log, [["interrupt", "ses_a", { resume: true }]]);
});

test("opencode:abort records the user's Stop (durably: it waits for the write) BEFORE the interrupt is sent (the chat supervisor never wakes it)", async () => {
  const log = [];
  const oc = { interruptSession: async (sid, o) => log.push(["interrupt", sid, o]) };
  const handlers = buildHandlers({ oc, noteUserStop: async (sid) => {
    await new Promise((r) => setImmediate(r)); // the file write takes a moment
    log.push(["stop", sid]);
  }, ...stubRpcDeps() });
  await dispatch(handlers, "opencode:abort", ["ses_a"]);
  assert.deepEqual(log, [["stop", "ses_a"], ["interrupt", "ses_a", { resume: true }]]);
});

test("opencode:inbox answers the interpreter snapshot", async () => {
  const { handlers, log } = rig();
  assert.deepEqual(await dispatch(handlers, "opencode:inbox", ["ses_a"]), { epoch: "e", rev: 3, items: [] });
  assert.deepEqual(log, [["getInbox", "ses_a"]]);
  await assert.rejects(dispatch(handlers, "opencode:inbox", [""]), /sessionId is required/);
});

test("opencode:inbox-cancel wires DELETE + message lookup into the interpreter; refuses a missing id", async () => {
  const { handlers, log } = rig();
  assert.deepEqual(await dispatch(handlers, "opencode:inbox-cancel", [{ sessionId: "ses_a", id: "msg_1" }]), {
    outcome: "cancelled",
    notice: null,
    error: null,
    restoreText: null,
  });
  assert.deepEqual(log, [["cancelInboxItem", "ses_a", "msg_1"], ["getMessage", "ses_a", "msg_1"], ["cancelInbox", "ses_a", "msg_1"]]);
  await assert.rejects(dispatch(handlers, "opencode:inbox-cancel", [{ sessionId: "ses_a" }]), /id is required/);
});

test("opencode:inbox-set-delivery wires PATCH + message lookup into the interpreter; validates input", async () => {
  const { handlers, log } = rig();
  assert.deepEqual(await dispatch(handlers, "opencode:inbox-set-delivery", [{ sessionId: "ses_a", id: "msg_1", delivery: "steer" }]), {
    outcome: "changed",
    notice: null,
    error: null,
  });
  assert.deepEqual(log, [["setInboxDelivery", "ses_a", "msg_1", "steer"], ["getMessage", "ses_a", "msg_1"], ["interpSetDelivery", "ses_a", "msg_1", "steer"]]);
  await dispatch(handlers, "opencode:inbox-set-delivery", [{ sessionId: "ses_a", id: "msg_1", delivery: "queue" }]);
  assert.deepEqual(log.at(-1), ["interpSetDelivery", "ses_a", "msg_1", "queue"]);
  const n = log.length;
  await assert.rejects(dispatch(handlers, "opencode:inbox-set-delivery", [{ sessionId: "ses_a", id: "msg_1", delivery: "now" }]), /delivery must be "steer" or "queue"/);
  await assert.rejects(dispatch(handlers, "opencode:inbox-set-delivery", [{ sessionId: "ses_a", id: "msg_1" }]), /delivery must be "steer" or "queue"/);
  await assert.rejects(dispatch(handlers, "opencode:inbox-set-delivery", [{ sessionId: "ses_a", delivery: "steer" }]), /id is required/);
  await assert.rejects(dispatch(handlers, "opencode:inbox-set-delivery", [{ sessionId: "ses_a", id: "", delivery: "steer" }]), /id is required/);
  await assert.rejects(dispatch(handlers, "opencode:inbox-set-delivery", [{ sessionId: "", id: "msg_1", delivery: "steer" }]), /sessionId is required/);
  assert.equal(log.length, n, "a refused request never reaches V2");
});

test("without the interpreter wired the inbox channels fail clearly (never an empty list)", async () => {
  const { handlers } = rig({ withInterp: false });
  await assert.rejects(dispatch(handlers, "opencode:inbox", ["ses_a"]), /not available on this box/);
  await assert.rejects(dispatch(handlers, "opencode:inbox-cancel", [{ sessionId: "ses_a", id: "x" }]), /not available on this box/);
  await assert.rejects(dispatch(handlers, "opencode:inbox-set-delivery", [{ sessionId: "ses_a", id: "x", delivery: "steer" }]), /not available on this box/);
});

// WS05 (M-05-srv-1): forge:inbox joins each repo to its local checkout on the box,
// so the registration must hand forgeInbox the (60s-cached) repo probe. Pinned at
// the source because a live call would resolve a real forge token.
test("forge:inbox is registered with probeRepos wired to local.forgeProbe", async () => {
  const { readFile } = await import("node:fs/promises");
  const src = await readFile(new URL("./rpc.mjs", import.meta.url), "utf8");
  assert.match(src, /"forge:inbox":\s*\(\)\s*=>\s*forgeInbox\(\{\s*probeRepos:\s*\(\)\s*=>\s*local\.forgeProbe\(\)\s*\}\)/);
});

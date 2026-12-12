import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerDeliverables } from "./deliverableCapture.mjs";
import { createDeliverables } from "./deliverables.mjs";
import { pushArtifact } from "../outbox.mjs";
import { registerPage, unregisterPage } from "../servePage.mjs";

async function world(t) {
  const root = await mkdtemp(join(tmpdir(), "delivery-capture-"));
  const receipts = [];
  const calls = [];
  const store = createDeliverables({ root: join(root, "store") });
  const registration = registerDeliverables({ store,
    authenticate: () => ({ epoch: "one" }), getAuthEpoch: () => "one", getBaseUrl: () => "https://box.example", authorizeReceipt: () => { throw new Error("Not used"); },
    verifyInvocation: async (call) => {
      calls.push(call);
      return { producer: { sessionId: call.sessionID, messageId: call.messageID, callId: call.callID, attemptId: null, executionId: null }, request: null, requestRevision: null };
    }, onReceipt: (receipt) => { receipts.push(receipt); },
  });
  t.after(async () => { registration.dispose(); await rm(root, { recursive: true, force: true }); });
  const path = join(root, "report.csv");
  await writeFile(path, "category,total\nAlpha,2\nBeta,1\n");
  return { root, path, store, receipts, calls, ...registration };
}
test("real file push snapshots before mutable registration, preserves original name and retries the same verified call", async (t) => {
  const w = await world(t);
  const opts = { root: join(w.root, "outbox"), ttlHours: 24, messageID: "msg_one", callID: "call_one", deliveryCapture: w.captureHooks };
  const first = await pushArtifact(w.path, "ses_one", opts);
  assert.equal(first.ok, true);
  assert.equal(first.row.name, "report.csv");
  assert.equal(w.receipts.length, 1);
  assert.equal(w.calls[0].tool, "send_file");
  assert.deepEqual(w.calls[0].input, { path: w.path, ttlHours: 24, notify: false });
  const id = w.receipts[0].id;
  await writeFile(w.path, "changed");
  const retry = await pushArtifact(w.path, "ses_one", opts);
  assert.equal(w.receipts[1].id, id);
  assert.equal((await readFile(retry.row.path)).toString(), "category,total\nAlpha,2\nBeta,1\n");
  const next = await pushArtifact(w.path, "ses_one", { ...opts, callID: "call_two" });
  assert.equal((await readFile(next.row.path)).toString(), "changed");
  assert.equal((await w.store.read(id)).bytes.toString(), "category,total\nAlpha,2\nBeta,1\n");
});
test("real page publication captures each version and stop invalidates the entire publication identity", async (t) => {
  const w = await world(t);
  const path = join(w.root, "table.html");
  await writeFile(path, "<button>First</button>");
  let pages = [];
  const deps = { load: () => pages, save: async (next) => { pages = next; }, baseUrl: "https://box.example", deliveryCapture: w.captureHooks };
  const input = { filePath: path, subdomain: "delivery-test", ttlHours: 24, sessionID: "ses_one", messageID: "msg_one", callID: "call_one" };
  assert.equal((await registerPage(input, deps)).ok, true);
  await writeFile(path, "<button>Second</button>");
  assert.equal((await registerPage({ ...input, callID: "call_two" }, deps)).ok, true);
  assert.equal(w.receipts.length, 2);
  assert.equal((await w.store.read(w.receipts[0].id)).bytes.toString(), "<button>First</button>");
  assert.equal((await w.store.read(w.receipts[1].id)).bytes.toString(), "<button>Second</button>");
  await unregisterPage(input.subdomain, deps);
  assert.ok(w.receipts.some((r) => r.state === "stopped"), "central receipt collector is told to invalidate its owner views");
  for (const r of w.receipts) await assert.rejects(w.store.read(r.id), { code: "stopped" });
});
test("stop invalidates a page even when registry acknowledgement was lost before receipt completion", async (t) => {
  const w = await world(t);
  const path = join(w.root, "page.html");
  await writeFile(path, "<button>Pending</button>");
  let pages = [], fail = true;
  const deps = { load: () => pages, save: async (next) => { pages = next; if (fail) throw new Error("lost registry acknowledgement"); }, baseUrl: "https://box.example", deliveryCapture: w.captureHooks };
  const input = { filePath: path, subdomain: "delivery-split-test", sessionID: "ses_one", messageID: "msg_one", callID: "call_one" };
  await assert.rejects(registerPage(input, deps), /lost registry acknowledgement/);
  fail = false;
  await unregisterPage(input.subdomain, deps);
  await assert.rejects(registerPage(input, deps), { code: "stopped" });
});

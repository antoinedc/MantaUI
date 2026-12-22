// What the history-file rebuild (historyShrink.mjs) needs from the rest of the server while it runs: Manta's readers let go of the file and
// pick the NEW file up afterwards, requests that need opencode get the one class-1 sentence, a restart of opencode is refused, and the
// "is anything waiting" fact exists.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { getDb, getDbOpenFailure, suspendDb, resumeDb, _resetDbHandle, _getDbHandle } from "./opencodeDb.mjs";
import { closeDbWorkers, _setWorkerFactory, _setOffloadMode, runDbTask, DbOffloadError } from "./dbOffload.mjs";
import { holdOpencodeRequests, listActiveSessionIds, _setOcTransport, MaintenanceError } from "./opencode.mjs";
import { holdOpencodeRestarts, restartOpencode } from "./opencodeAdmin.mjs";
import { handleRpcRequest } from "./rpc.mjs";
import { createPromptDelivery } from "./promptDelivery.mjs";
import { COMPACTING_MESSAGE } from "./historyShrink.mjs";
import { createFixtureDb, withFixtureDb, sqliteAvailable } from "./fixtures/opencodeV2DbFixture.mjs";

test("while suspended no reader gets a handle and the shared handle is closed; after resume the readers open whatever is at the path now", async (t) => {
  if (!(await sqliteAvailable())) return t.skip("node:sqlite unavailable on this runtime");
  const old = await createFixtureDb({ sessions: [{ id: "s_old", projectId: "p", directory: "/old" }] });
  try {
    await withFixtureDb(old, async () => {
      const first = await getDb();
      assert.ok(first, "a handle on the old file");
      suspendDb();
      assert.equal(first.isOpen, false, "the shared handle was closed");
      assert.equal(_getDbHandle(), null);
      assert.equal(await getDb(), null);
      assert.equal(getDbOpenFailure()?.reason, "source_unavailable");
      assert.match(getDbOpenFailure()?.detail ?? "", /being compacted/);

      // the file at the same path is replaced meanwhile (the rebuild's swap)
      const dir = mkdtempSync(join(tmpdir(), "shrink-swap-"));
      try {
        const fresh = new DatabaseSync(join(dir, "new.db"));
        fresh.exec(`CREATE TABLE session_v2 (id TEXT PRIMARY KEY); CREATE TABLE session_message (id TEXT PRIMARY KEY);
                    INSERT INTO session_v2 VALUES ('s_new_file');`);
        fresh.close();
        renameSync(join(dir, "new.db"), process.env.MANTA_OPENCODE_DB);
        resumeDb();
        const reopened = await getDb();
        assert.ok(reopened);
        assert.notEqual(reopened, first);
        assert.deepEqual(reopened.prepare("SELECT id FROM session_v2").all().map((r) => r.id), ["s_new_file"]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  } finally {
    resumeDb();
    _resetDbHandle();
    old.close();
  }
});

test("closeDbWorkers terminates every worker, so no worker keeps its own handle on the old file", async () => {
  let terminated = 0;
  const made = [];
  const fakeWorker = () => {
    const w = new EventEmitter();
    w.postMessage = () => {};
    w.terminate = async () => {
      terminated++;
      w.emit("exit", 1); // a real worker announces its end, which releases the job it was running
    };
    w.unref = () => {};
    w.ref = () => {};
    made.push(w);
    return w;
  };
  _setWorkerFactory(fakeWorker);
  _setOffloadMode("worker");
  const dir = mkdtempSync(join(tmpdir(), "shrink-workers-"));
  const fixture = await createFixtureDb({});
  try {
    await withFixtureDb(fixture, async () => {
      const job = runDbTask("sessionsById", { ids: ["s"] }, { timeoutMs: 60_000 }).catch((e) => e);
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(made.length, 1, "a worker was started for the job");
      await closeDbWorkers();
      assert.equal(terminated, 1);
      assert.ok((await Promise.race([job, new Promise((r) => setTimeout(() => r("pending"), 500))])) !== "pending", "the in-flight job is released");
    });
  } finally {
    _setWorkerFactory(null);
    fixture.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("FR-007: while held, a request that needs opencode answers 503 with the fixed sentence and nothing else", async () => {
  let reached = 0;
  _setOcTransport(async () => {
    reached++;
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  });
  try {
    holdOpencodeRequests(COMPACTING_MESSAGE);
    await assert.rejects(
      () => listActiveSessionIds(),
      (e) => e instanceof MaintenanceError && e.rpcStatus === 503 && e.message === "Your box is compacting its conversation history. Try again in a few minutes.",
    );
    assert.equal(reached, 0, "nothing was sent to opencode");

    // what the client reads: the rpc answer
    const res = fakeRes();
    const req = new EventEmitter();
    req.headers = {};
    const done = new Promise((r) => (res.onEnd = r));
    await handleRpcRequest({ "opencode:active": () => listActiveSessionIds() }, "opencode:active", req, res);
    req.emit("data", "{}");
    req.emit("end");
    await done;
    assert.equal(res.status, 503);
    assert.deepEqual(JSON.parse(res.body), { error: COMPACTING_MESSAGE, code: "history_compacting" });

    holdOpencodeRequests(null);
    await listActiveSessionIds();
    assert.equal(reached, 1, "after the hold, requests go through again");
  } finally {
    holdOpencodeRequests(null);
    _setOcTransport(null);
  }
});

test("a restart of opencode is refused with the same sentence while the rebuild holds it stopped", async () => {
  let ran = 0;
  holdOpencodeRestarts(COMPACTING_MESSAGE);
  try {
    assert.deepEqual(await restartOpencode(async () => void ran++), { ok: false, error: COMPACTING_MESSAGE });
    assert.equal(ran, 0);
  } finally {
    holdOpencodeRestarts(null);
  }
  assert.deepEqual(await restartOpencode(async () => void ran++), { ok: true });
  assert.equal(ran, 1);
});

test("the prompt-delivery engine says how many prompts wait for a busy session", async () => {
  const engine = createPromptDelivery({ sendPrompt: async () => {} });
  assert.equal(engine.queuedCount(), 0);
  engine.observeEvent({ type: "session.status", properties: { sessionID: "s1", status: { type: "busy" } } });
  await engine.deliver({ sessionId: "s1", text: "one", origin: "schedule" });
  await engine.deliver({ sessionId: "s1", text: "two", origin: "schedule" });
  assert.equal(engine.queuedCount(), 2);
});

function fakeRes() {
  return {
    status: 0,
    body: "",
    onEnd: () => {},
    writeHead(status) {
      this.status = status;
    },
    end(b) {
      this.body = String(b);
      this.onEnd();
    },
  };
}

void DbOffloadError;

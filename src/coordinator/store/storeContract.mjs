// One test body for the coordinator's store contract (src/shared/workerProtocol/memStore.mjs), run against every implementation.
import assert from "node:assert/strict";
import test from "node:test";
import { createCoordinatorCore } from "../../shared/workerProtocol/coordinatorCore.mjs";
import { BadPart, joinRecords } from "../../shared/workerProtocol/records.mjs";
import { OFFER_PARAMS } from "../../shared/workerProtocol/testkit.mjs";

const writer = { workerId: "w1", seq: 1, records: "opencode-2.0", era: 0 };
const part = (partId, rev, text, extra = {}) => ({ convId: "c1", sessionId: "s1", messageId: "m1", messageSeq: 0, partId, ordinal: 1, rev, final: true, part: { type: "text", text }, ...extra });
const run = (key, status, workerId = null) => ({ key, run: { jobId: key, status, holders: {} }, params: { convId: "c1" }, convId: "c1", workerId, startedAt: null });
const conv = (id, workerId, runKey = null) => ({ id, runKey, conv: { convId: id, workerId, holders: workerId ? [workerId] : [], open: { convId: id, sessionId: `ses_${id}`, projectId: "p", workdir: {}, agent: "dev", model: "m" }, prompts: [], asks: [] } });

/** `reopen(store)` → the same content, as a restarted process reads it. */
export function storeContract(name, make, reopen) {
  const t = (title, body) => test(`${name}: ${title}`, async () => {
    const s = make();
    try {
      await body(s);
    } finally {
      s.close?.();
    }
  });
  const tx = (s, fn) => s.tx(() => fn(s));

  t("a write outside tx throws, and a tx that throws changes nothing", (s) => {
    assert.throws(() => s.putWorker({ id: "w1", link: {}, applied: 0 }), /outside tx/);
    assert.throws(() => tx(s, () => { s.putWorker({ id: "w1", link: {}, applied: 0 }); throw new Error("no"); }), /no/);
    assert.equal(s.getWorker("w1"), null);
    assert.deepEqual(s.workers(), []);
  });

  t("a nested tx is part of the outer one", (s) => {
    assert.throws(() => s.tx(() => { s.tx(() => s.putWorker({ id: "w1", link: {}, applied: 0 })); throw new Error("no"); }), /no/);
    assert.equal(s.getWorker("w1"), null);
  });

  t("workers, runs and conversations read back as written", (s) => {
    const w = { id: "w1", link: { status: "online", timers: [] }, applied: 3, records: null, build: "1.0.0" };
    tx(s, () => {
      s.putWorker(w);
      s.putRun(run("a:1", "queued"));
      s.putRun(run("b:1", "running", "w1"));
      s.putRun(run("c:1", "terminal", "w1"));
      s.putConv(conv("c1", "w1", "b:1"));
      s.putConv(conv("c2", null));
    });
    assert.deepEqual(s.getWorker("w1"), w);
    assert.deepEqual(s.workers(), [w]);
    assert.deepEqual(s.getRun("b:1"), run("b:1", "running", "w1"));
    assert.equal(s.getRun("zz"), null);
    assert.deepEqual(s.liveRuns().map((r) => r.key), ["a:1", "b:1"]);
    assert.deepEqual(s.runsOf("w1").map((r) => r.key), ["b:1"]);
    assert.deepEqual(s.getConv("c1"), conv("c1", "w1", "b:1"));
    assert.deepEqual(s.convsOf("w1").map((c) => c.id), ["c1"]);
    s.getRun("b:1").run.status = "mutated";
    assert.equal(s.getRun("b:1").run.status, "running", "a read is a copy");
  });

  t("runBrief() follows the run's row, also through a tx that throws", (s) => {
    const row = { ...run("a:1", "running"), params: { session: { parentId: "ses_p", title: "Fix it" } } };
    assert.equal(s.runBrief("a:1"), null);
    tx(s, () => s.putRun(row));
    assert.deepEqual(s.runBrief("a:1"), { status: "running", abandoned: false, parentId: "ses_p", title: "Fix it", folder: false });
    s.runBrief("a:1").status = "mutated";
    const ended = { ...row, run: { ...row.run, status: "terminal" }, abandoned: true };
    assert.throws(() => tx(s, () => { s.putRun(ended); assert.equal(s.runBrief("a:1").status, "terminal"); throw new Error("no"); }), /no/);
    assert.equal(s.runBrief("a:1").status, "running");
    tx(s, () => s.putRun(ended));
    assert.deepEqual(s.runBrief("a:1"), { status: "terminal", abandoned: true, parentId: "ses_p", title: "Fix it", folder: false });
  });

  t("convs() lists every conversation, also after a restart one whose task was stopped before it had a machine", async (s) => {
    const core = createCoordinatorCore({
      store: s, transmit() {}, close() {}, host: { pick: () => [], async onResult() {} }, setTimer() {}, clearTimer() {}, kinds: ["local"],
      accept: { min: "1.0.0", max: "1.0.0" }, desired: { build: "1.0.0", sha256: "", url: "" },
    });
    core.submit({ jobId: "j", attempt: 1, params: { ...OFFER_PARAMS, convId: "stopped" } });
    core.command("j:1", "stop");
    await new Promise((r) => setImmediate(r)); // the result is delivered
    tx(s, () => {
      s.putConv(conv("live", "w1"));
      s.putConv({ ...conv("live/ses_x", "w1", "a:1"), parent: "live", title: "look around" });
    });
    assert.equal(s.getRun("j:1").run.status, "terminal");
    assert.deepEqual(s.undelivered(), []);
    const after = reopen(s);
    try {
      assert.deepEqual(after.convs(), [
        { id: "stopped", runKey: "j:1", parent: null, sessionId: OFFER_PARAMS.session.id },
        { id: "live", runKey: null, parent: null, sessionId: "ses_live" },
        { id: "live/ses_x", runKey: "a:1", parent: "live", sessionId: "ses_live/ses_x" },
      ]);
    } finally {
      if (after !== s) after.close?.();
    }
  });

  t("convIdsOfSession() names the conversations of one session, as their rows now read", (s) => {
    const of = (id, sessionId) => ({ ...conv(id, "w1"), conv: { ...conv(id, "w1").conv, open: { convId: id, sessionId } } });
    tx(s, () => {
      s.putConv(of("a", "ses_1"));
      s.putConv(of("b", "ses_2"));
      s.putConv(of("c", "ses_1"));
    });
    assert.deepEqual(s.convIdsOfSession("ses_1"), ["a", "c"]);
    assert.deepEqual(s.convIdsOfSession("ses_3"), []);
    tx(s, () => s.putConv(of("a", "ses_3")));
    assert.deepEqual(s.convIdsOfSession("ses_1"), ["c"]);
    assert.deepEqual(s.convIdsOfSession("ses_3"), ["a"]);
  });

  t("the newest revision of a part wins, and putPart says whether something visible changed", (s) => {
    assert.equal(tx(s, () => s.putPart(part("p", 2, "two"), writer)), true);
    assert.equal(tx(s, () => s.putPart(part("p", 1, "one"), writer)), false);
    assert.equal(tx(s, () => s.putPart(part("p", 3, "three"), { ...writer, seq: 9 })), true);
    const [p] = s.parts("c1");
    assert.equal(p.part.text, "three");
    assert.deepEqual(p.writer, { workerId: "w1", seq: 9, records: "opencode-2.0", era: 0 });
    assert.equal(s.parts("c1").length, 1);
    assert.deepEqual(s.parts("other"), []);
  });

  t("parts are keyed by conversation and part, and come back by message then ordinal", (s) => {
    tx(s, () => {
      s.putPart(part("b", 1, "b", { messageSeq: 1, ordinal: 0 }), writer);
      s.putPart(part("a2", 1, "a2", { ordinal: 2 }), writer);
      s.putPart(part("a1", 1, "a1"), writer);
      s.putPart(part("a1", 1, "elsewhere", { convId: "c2" }), writer);
    });
    assert.deepEqual(s.parts("c1").map((p) => p.partId), ["a1", "a2", "b"]);
    assert.equal(s.parts("c2")[0].part.text, "elsewhere");
  });

  t("a chunked part appears only when every chunk is there", (s) => {
    const json = JSON.stringify({ type: "text", text: "héllo 😀 \u0000 end" });
    const pieces = [json.slice(0, 5), json.slice(5, 12), json.slice(12)];
    const chunk = (i, rev = 1) => part("p", rev, "", { part: pieces[i], chunk: i, of: 3 });
    assert.equal(tx(s, () => s.putPart(chunk(2), writer)), false);
    assert.equal(tx(s, () => s.putPart(chunk(0), writer)), false);
    assert.deepEqual(s.parts("c1"), []);
    assert.equal(tx(s, () => s.putPart(chunk(1), writer)), true);
    const [p] = s.parts("c1");
    assert.equal(p.part.text, "héllo 😀 \u0000 end");
    assert.ok(!("chunk" in p) && !("of" in p));
  });

  t("chunks of another revision don't mix", (s) => {
    const c = (i, rev, piece) => part("p", rev, "", { part: piece, chunk: i, of: 2 });
    tx(s, () => {
      s.putPart(c(0, 1, '{"text":"ol'), writer);
      s.putPart(c(0, 2, '{"text":"ne'), writer);
    });
    assert.equal(tx(s, () => s.putPart(c(1, 2, 'w"}'), writer)), true);
    assert.equal(s.parts("c1")[0].part.text, "new");
  });

  t("usage and late reports are kept in order", (s) => {
    tx(s, () => {
      s.putUsage({ jobId: "a", usageSeq: 1 });
      s.putUsage({ jobId: "a", usageSeq: 2 });
      s.putLate({ key: "a:1" });
    });
    assert.deepEqual(s.usage().map((u) => u.usageSeq), [1, 2]);
    assert.deepEqual(s.late(), [{ key: "a:1" }]);
  });

  t("a result is owed until the parent took it", (s) => {
    tx(s, () => {
      s.putResult("a:1", { outcome: "done" });
      s.putResult("b:1", { outcome: "failed" });
    });
    tx(s, () => {
      s.markDelivered("a:1");
      s.markDelivered("nope");
    });
    assert.deepEqual(s.undelivered(), [{ key: "b:1", delivered: false, row: { outcome: "failed" } }]);
  });

  t("tool calls are read back and forgotten by age", (s) => {
    tx(s, () => {
      s.putCall({ callId: "old", convId: "c1", at: 10, response: null });
      s.putCall({ callId: "new", convId: "c1", at: 20, response: { status: 200 } });
    });
    assert.deepEqual(s.getCall("new"), { callId: "new", convId: "c1", at: 20, response: { status: 200 } });
    tx(s, () => s.dropCalls(20));
    assert.equal(s.getCall("old"), null);
    assert.ok(s.getCall("new"));
  });

  t("a dump loaded back restores exactly that content", (s) => {
    tx(s, () => {
      s.putWorker({ id: "w1", link: {}, applied: 1, records: null, build: null });
      s.putRun(run("a:1", "queued"));
      s.putConv(conv("c1", "w1", "a:1"));
      s.putPart(part("p", 1, "x"), writer);
      s.putResult("a:1", { outcome: "done" });
    });
    const copy = s.dump();
    tx(s, () => {
      s.putPart(part("p", 2, "y"), writer);
      s.putRun(run("b:1", "queued"));
      s.markDelivered("a:1");
    });
    s.load(copy);
    assert.equal(s.parts("c1")[0].part.text, "x");
    assert.equal(s.getRun("b:1"), null);
    assert.equal(s.undelivered().length, 1);
    assert.deepEqual(s.dump(), copy);
  });

  // ---- the cases of memStore.test.mjs: eras, two machines, broken chunks ----
  /** A one-part record `id` at position `seq`, and its writer. */
  const era = (id, messageSeq, rev, text, extra = {}) => ({ convId: "c", sessionId: "s", messageId: id, messageSeq, partId: id, ordinal: 0, rev, final: true, part: { id, text }, ...extra });
  const by = (workerId, n) => ({ ...writer, workerId, era: n });
  const texts = (s) => s.parts("c").map((p) => p.part.text);
  /** Puts `[part arguments, worker, era]` rows in one transaction. → what each put answered */
  const putAll = (s, rows) => tx(s, () => rows.map(([args, workerId, n]) => s.putPart(era(...args), by(workerId, n))));

  t("history is ordered by era first; between machines the later era wins, whatever the revision", (s) => {
    const seen = putAll(s, [
      [["a", 0, 5, "a"], "w1", 0],
      [["b", 7, 9, "b"], "w1", 0],
      [["c", 0, 1, "c"], "w2", 1],
      [["b", 1, 1, "b on w2"], "w2", 1],
      [["b", 7, 99, "b, late"], "w1", 0],
    ]);
    assert.deepEqual(seen.slice(3), [true, false]);
    assert.deepEqual(texts(s), ["a", "c", "b on w2"]);
    assert.deepEqual(joinRecords(s.parts("c")).map((r) => r.id), ["a", "c", "b"]);
  });

  t("a machine that comes back in a later era doesn't move the history it sends again", (s) => {
    putAll(s, [
      [["a", 0, 1, "a"], "w1", 0],
      [["b", 0, 1, "b"], "w2", 1],
      [["a", 0, 2, "a again"], "w1", 2],
      [["d", 1, 3, "d"], "w1", 2],
    ]);
    assert.deepEqual(texts(s), ["a again", "b", "d"]);
  });

  t("chunks of two machines never make one part; chunks that aren't JSON throw BadPart and leave nothing", (s) => {
    const half = (chunk, piece, workerId, n) => [["p", 0, 1, "", { part: piece, chunk, of: 2 }], workerId, n];
    putAll(s, [half(0, '{"text":"on', "w1", 0)]);
    assert.deepEqual(putAll(s, [half(1, 'e"}', "w2", 1)]), [false]);
    const before = s.dump();
    assert.throws(() => putAll(s, [half(0, "nonsense", "w2", 1)]), BadPart);
    assert.deepEqual(s.dump(), before);
  });

  t("a later stay comes after an earlier one even where its positions are smaller", (s) => {
    tx(s, () => {
      s.putPart(era("x", 9, 1, "first stay"), by("w1", 0));
      s.putPart(era("y", 0, 1, "second stay"), by("w2", 1));
    });
    assert.deepEqual(texts(s), ["first stay", "second stay"]);
  });

  t("a worker's jobId and a subagent's parent and title read back", (s) => {
    const row = { ...conv("c1/ses_x", "w1", "a:1"), parent: "c1", title: "look around" };
    tx(s, () => {
      s.putWorker({ id: "w1", jobId: "j1", link: {}, applied: 0 });
      s.putConv(row);
    });
    assert.equal(s.getWorker("w1").jobId, "j1");
    assert.deepEqual(s.getConv("c1/ses_x"), row);
  });

}

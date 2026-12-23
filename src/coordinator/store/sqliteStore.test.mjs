import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createCoordinatorCore, splitRecord } from "../../shared/workerProtocol/index.mjs";
import { createSqliteStore } from "./sqliteStore.mjs";

const writer = { workerId: "w1", seq: 1, records: "opencode-2.0", era: 0 };
const conv = (id, runKey = null) => ({ id, runKey, conv: { convId: id, workerId: "w1", holders: ["w1"], open: { convId: id, sessionId: `ses_${id}`, projectId: "proj", workdir: { source: "bundle" }, agent: "dev", model: { providerID: "anthropic", modelID: "m" } }, prompts: [], asks: [] } });
const temp = (t) => {
  const dir = mkdtempSync(join(tmpdir(), "manta-store-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const putRecord = (s, convId, record, seq) => {
  for (const p of splitRecord(record, seq)) s.putPart({ convId, sessionId: "x", rev: 1, final: true, ...p }, writer);
};

test("the file is private, in WAL with full sync, and a newer schema is refused", (t) => {
  const path = join(temp(t), "sub", "coordinator.sqlite");
  const s = createSqliteStore(path);
  s.tx(() => s.putWorker({ id: "w1", link: {}, applied: 0 }));
  for (const f of [path, `${path}-wal`]) assert.equal(statSync(f).mode & 0o777, 0o600, f);
  assert.equal(s.db.prepare("PRAGMA journal_mode").get().journal_mode, "wal");
  assert.equal(s.db.prepare("PRAGMA synchronous").get().synchronous, 2);
  s.db.exec("PRAGMA user_version = 99");
  s.close();
  assert.throws(() => createSqliteStore(path), /newer version/);
});

test("session_v2 and session_message show a conversation in the engine's own columns", () => {
  const s = createSqliteStore(":memory:");
  const user = { id: "msg_1", type: "user", time: { created: 1000 }, text: "do it", files: [] };
  const assistant = { id: "msg_2", type: "assistant", time: { created: 2000, completed: 3000 }, agent: "dev", content: [{ type: "text", text: "ok 😀" }, { type: "tool", id: "c1", name: "shell", state: { status: "completed", input: { command: "ls" } } }] };
  s.tx(() => {
    s.putRun({ key: "j:1", run: { status: "running" }, params: { session: { id: "ses_c1", title: "Fix it", parentId: "ses_parent" } }, convId: "c1", workerId: "w1", startedAt: 0 });
    s.putConv(conv("c1", "j:1"));
    putRecord(s, "c1", user, 1);
    putRecord(s, "c1", assistant, 2);
  });
  const session = s.db.prepare("SELECT * FROM session_v2 WHERE id = ?").get("ses_c1");
  assert.equal(session.project_id, "proj");
  assert.equal(session.parent_id, "ses_parent");
  assert.equal(session.title, "Fix it");
  assert.equal(session.agent, "dev");
  assert.equal(JSON.parse(session.model).modelID, "m");
  assert.equal(session.cost, 0);
  assert.equal(session.time_archived, null);
  const rows = s.db.prepare("SELECT * FROM session_message WHERE session_id = ? ORDER BY seq").all("ses_c1");
  assert.deepEqual(rows.map((r) => [r.id, r.type, r.seq, r.time_created]), [["msg_1", "user", 1, 1000], ["msg_2", "assistant", 2, 2000]]);
  for (const [row, record] of [[rows[0], user], [rows[1], assistant]]) {
    const { id: _i, type: _t, ...data } = record;
    assert.deepEqual(JSON.parse(row.data), data);
  }
  // a query the box runs today, unchanged
  assert.equal(s.db.prepare("SELECT substr(json_extract(data, '$.text'), 1, ?) AS text FROM session_message WHERE session_id = ? AND type = 'user' ORDER BY seq").get(100, "ses_c1").text, "do it");
  s.close();
});

test("a record still streaming shows the blocks that arrived, and one without a head is not listed", () => {
  const s = createSqliteStore(":memory:");
  s.tx(() => {
    s.putConv(conv("c1"));
    s.putPart({ convId: "c1", sessionId: "x", messageId: "m", messageSeq: 0, partId: "m:1", ordinal: 1, rev: 1, final: false, part: { type: "text", text: "a" } }, writer);
  });
  const read = () => s.db.prepare("SELECT data FROM session_message WHERE session_id = ?").all("ses_c1").map((r) => JSON.parse(r.data));
  assert.deepEqual(read(), []);
  s.tx(() => s.putPart({ convId: "c1", sessionId: "x", messageId: "m", messageSeq: 0, partId: "m:0", ordinal: 0, rev: 2, final: false, part: { id: "m", type: "assistant", time: { created: 1 }, content: 2 } }, writer));
  assert.deepEqual(read(), [{ time: { created: 1 }, content: [{ type: "text", text: "a" }] }]);
  s.close();
});

test("the views order a conversation by era, and a subagent's session points at its parent's", () => {
  const s = createSqliteStore(":memory:");
  const child = { ...conv("c1/ses_x", "j:1"), parent: "c1", title: "look around" };
  child.conv.open = { ...child.conv.open, sessionId: "ses_x", agent: "explore" };
  s.tx(() => {
    s.putRun({ key: "j:1", run: { status: "running" }, params: { session: { id: "ses_c1", title: "Fix it" } }, convId: "c1", workerId: "w1" });
    s.putConv(conv("c1", "j:1"));
    s.putConv(child);
    for (const [id, seq, by] of [["m1", 0, writer], ["m2", 5, writer], ["m3", 0, { ...writer, workerId: "w2", era: 1 }]]) {
      s.putPart({ convId: "c1", sessionId: "ses_c1", messageId: id, messageSeq: seq, partId: `${id}:0`, ordinal: 0, rev: 1, final: true, part: { id, type: "user", text: id } }, by);
    }
  });
  const rows = s.db.prepare("SELECT id, seq FROM session_message WHERE session_id = ? ORDER BY seq").all("ses_c1");
  assert.deepEqual(rows.map((r) => r.id), ["m1", "m2", "m3"]);
  assert.deepEqual(rows.slice(0, 2).map((r) => r.seq), [0, 5], "a first stay keeps the engine's own numbers");
  assert.ok(rows[2].seq > rows[1].seq);
  const session = s.db.prepare("SELECT parent_id, title, agent FROM session_v2 WHERE id = ?").get("ses_x");
  assert.deepEqual({ ...session }, { parent_id: "ses_c1", title: "look around", agent: "explore" });
  assert.equal(s.db.prepare("SELECT parent_id FROM session_v2 WHERE id = 'ses_c1'").get().parent_id, null);
  s.close();
});

test("the quota counts survive a restart: bytes, tool calls, questions and subagents, per attempt", (t) => {
  const path = join(temp(t), "q.sqlite");
  let s = createSqliteStore(path);
  s.tx(() => {
    s.putRun({ key: "j:1", run: { status: "running" }, params: {}, convId: "c1", workerId: "w1" });
    s.putConv(conv("c1", "j:1"));
  });
  s.spend("j:1", 100);
  assert.equal(s.quota("j:1").bytes, 100, "counted before it is on disk");
  s.tx(() => s.putCall({ callId: "a", convId: "c1", at: 1 }));
  s.tx(() => s.putCall({ callId: "a", convId: "c1", at: 2 }));
  s.tx(() => s.putCall({ callId: "b", convId: "c1", at: 2 }));
  const asked = conv("c1", "j:1");
  asked.conv.asks = [{ askId: "q1" }, { askId: "q2" }];
  s.tx(() => s.putConv(asked));
  asked.conv.asks = [{ askId: "q2" }, { askId: "q3" }];
  s.tx(() => (s.putConv(asked), s.putConv({ ...conv("c1/s2", "j:1"), parent: "c1" })));
  s.tx(() => s.dropCalls(100));
  s.close();
  s = createSqliteStore(path);
  assert.deepEqual(s.quota("j:1"), { bytes: 100, calls: 2, asks: 3, children: 1 });
  assert.equal(s.hasAsk("c1", "q1"), true);
  assert.equal(s.hasAsk("c1", "zz"), false);
  assert.equal(s.attemptOf("w1"), "j:1");
  assert.equal(s.attemptOf("w2"), null);
  assert.deepEqual(s.quota("other"), { bytes: 0, calls: 0, asks: 0, children: 0 });
  s.close();
});

test("bytes counted in a transaction that rolls back are still owed to the next one", () => {
  const s = createSqliteStore(":memory:");
  s.spend("j:1", 5);
  assert.throws(() => s.tx(() => { throw new Error("no"); }), /no/);
  assert.equal(s.quota("j:1").bytes, 5);
  const written = () => s.db.prepare("SELECT bytes FROM quota WHERE run_key = 'j:1'").get()?.bytes ?? 0;
  s.tx(() => {});
  assert.equal(written(), 0, "a transaction that writes nothing is not made to write");
  s.tx(() => s.putWorker({ id: "w1", link: {}, applied: 0 }));
  assert.equal(written(), 5);
  s.spend("j:1", 2);
  s.flush();
  assert.equal(s.quota("j:1").bytes, 7);
  s.close();
});

test("usage is owed row by row: taking a later one leaves an earlier one owed", () => {
  const s = createSqliteStore(":memory:");
  s.tx(() => (s.putUsage({ usageSeq: 1 }), s.putUsage({ usageSeq: 2 }), s.putUsage({ usageSeq: 3 })));
  const [a, b] = s.usageOwed();
  s.tx(() => s.takeUsage(b.id));
  assert.deepEqual(s.usageOwed().map((u) => u.usageSeq), [1, 3]);
  s.tx(() => s.takeUsage(a.id));
  assert.deepEqual(s.usageOwed().map((u) => u.usageSeq), [3]);
  assert.equal(s.usage().length, 3);
  s.close();
});

// ---- query plans and size ----
const scans = (s, sql, args) => s.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args).map((r) => r.detail).filter((d) => /^SCAN (?!.*\bUSING\b)/.test(d) && !/^SCAN (\(|CONSTANT|b$|b |json)/.test(d));

test("no statement a request runs scans a table", () => {
  const s = createSqliteStore(":memory:");
  const seen = new Set();
  const prepare = s.db.prepare.bind(s.db);
  s.db.prepare = (sql) => (seen.add(sql), prepare(sql));
  s.tx(() => {
    s.putRun({ key: "j:1", run: { status: "running" }, params: {}, convId: "c1", workerId: "w1" });
    s.putConv(conv("c1", "j:1"));
    s.getRun("j:1");
    s.getConv("c1");
    s.runsOf("w1");
    s.liveRuns();
    s.convsOf("w1");
    s.getWorker("w1");
    s.usageOwed();
    s.takeUsage(1);
    s.hasAsk("c1", "q");
    s.quota("j:1");
    s.attemptOf("w1");
    for (const c of [0, 1]) s.putPart({ convId: "c1", sessionId: "x", messageId: "m", messageSeq: 0, partId: "p", ordinal: 1, rev: 1, final: true, part: ['{"a":', "1}"][c], chunk: c, of: 2 }, writer);
    putRecord(s, "c1", { id: "m2", type: "user", text: "t" }, 1);
    s.parts("c1");
    s.undelivered();
    s.markDelivered("j:1");
    s.getCall("x");
    s.dropCalls(1);
    s.takeEnrol("h", 0);
    s.workerByCredential("h");
    s.getDelivered("j:1");
    s.getBlob("h");
  });
  s.db.prepare = prepare;
  seen.delete("SELECT data FROM worker ORDER BY rowid"); // the list of all workers is the whole table by definition
  const views = [
    "SELECT * FROM session_v2 WHERE id = ?",
    "SELECT id FROM session_v2 WHERE directory IN (?, ?)",
    "SELECT id FROM session_v2 WHERE parent_id = ?",
    "SELECT * FROM session_message WHERE session_id = ? ORDER BY seq DESC LIMIT 50",
    "SELECT * FROM session_message WHERE session_id = ? AND id = ?",
    "SELECT data FROM session_message WHERE session_id = ? AND type = 'assistant' AND seq > ? ORDER BY seq LIMIT 1",
    "SELECT id FROM session_message WHERE session_id = ? AND time_created >= ? AND time_created < ?",
  ];
  assert.ok(seen.size >= 15, `only ${seen.size} statements seen`);
  for (const sql of [...seen, ...views]) {
    if (/^(BEGIN|COMMIT|INSERT)/.test(sql)) continue;
    assert.deepEqual(scans(s, sql, Array(sql.split("?").length - 1).fill("x")), [], sql);
  }
  s.close();
});

test("100,000 parts: a page of one conversation is read in under 50 ms", (t) => {
  const s = createSqliteStore(join(temp(t), "big.sqlite"));
  s.tx(() => {
    s.putConv(conv("big"));
    for (let m = 0; m < 25_000; m++) {
      putRecord(s, "big", { id: `msg_${String(m).padStart(6, "0")}`, type: "assistant", time: { created: m }, content: [1, 2, 3].map((n) => ({ type: "text", text: `block ${n} of ${m} ${"x".repeat(200)}` })) }, m);
    }
  });
  assert.equal(s.db.prepare("SELECT count(*) AS n FROM part").get().n, 100_000);
  for (const [name, sql] of [
    ["newest page", "SELECT * FROM session_message WHERE session_id = 'ses_big' ORDER BY seq DESC LIMIT 50"],
    ["a middle page", "SELECT * FROM session_message WHERE session_id = 'ses_big' AND seq < 12000 ORDER BY seq DESC LIMIT 50"],
  ]) {
    const started = performance.now();
    const page = s.db.prepare(sql).all();
    const ms = performance.now() - started;
    t.diagnostic(`${name}: ${ms.toFixed(1)} ms`);
    assert.equal(page.length, 50);
    assert.equal(JSON.parse(page[0].data).content.length, 3);
    assert.ok(ms < 50, `${name} took ${ms} ms`);
  }
  s.close();
});

test("kill -9 during writes: restore() finds every acknowledged frame", async (t) => {
  const dir = temp(t);
  for (const [round, after] of [1, 7, 40, 111].entries()) {
    const path = join(dir, `kill${round}.sqlite`);
    const child = spawn(process.execPath, [fileURLToPath(new URL("./killedWriter.fixture.mjs", import.meta.url)), path], { stdio: ["ignore", "pipe", "inherit"] });
    let out = "";
    let acked = 0;
    await new Promise((resolve) => {
      child.stdout.on("data", (d) => {
        out += d;
        for (const line of out.split("\n").slice(0, -1)) acked = Math.max(acked, Number(line));
        if (acked >= after) child.kill("SIGKILL");
      });
      child.on("close", resolve);
    });
    assert.ok(acked >= after, `the writer stopped at ${acked}`);
    const store = createSqliteStore(path);
    const core = createCoordinatorCore({ store, transmit: () => {}, close: () => {}, host: {}, accept: { min: "1.0.0", max: "1.0.0" }, desired: {}, kinds: ["local"], setTimer: () => {}, clearTimer: () => {} });
    core.restore();
    assert.ok(store.getWorker("w1").applied >= acked, `applied ${store.getWorker("w1").applied} < acked ${acked}`);
    const stored = new Set(store.parts("chat").map((p) => p.writer.seq));
    for (let seq = 1; seq <= acked; seq++) assert.ok(stored.has(seq), `frame ${seq} was acknowledged and is gone`);
    store.close();
  }
});

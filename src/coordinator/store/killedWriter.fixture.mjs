// Test fixture: a coordinator core on the SQLite store that applies frames until it is killed, printing every ack it sends.
import { writeSync } from "node:fs";
import { createCoordinatorCore, createUlid, draft, stamp } from "../../shared/workerProtocol/index.mjs";
import { createSqliteStore } from "./sqliteStore.mjs";

const store = createSqliteStore(process.argv[2]);
const core = createCoordinatorCore({
  store, host: { pick: () => [] }, accept: { min: "1.0.0", max: "1.0.0" }, desired: { build: "1.0.0", sha256: "a".repeat(64), url: "x" }, kinds: ["local"],
  setTimer: () => {}, clearTimer: () => {}, close: () => {},
  transmit: (_w, f) => f.ack > 0 && writeSync(1, `${f.ack}\n`),
});
const ulid = createUlid();
core.addWorker({ id: "w1", kind: "local" });
core.openConv({ convId: "chat", workerId: "w1", sessionId: "ses", projectId: "p", workdir: { source: "local", localPath: "/w" }, agent: "dev", model: "m", ruleset: [] });
const conn = core.connected("w1");
core.onFrame(conn, stamp(draft("hello", { protocol: 1, build: "1.0.0", workerId: "w1", kind: "local", credMode: "local", os: "linux", arch: "x64", capacity: { slots: 1, ptys: 0 }, opencode: { version: "2", records: "opencode-2.0" }, lastAck: 0, runs: [], convs: [], ptys: [] }), { id: ulid() }));
for (let seq = 1; ; seq++) {
  core.onFrame(conn, stamp(draft("conv.part", { convId: "chat", sessionId: "ses", messageId: `m${seq}`, messageSeq: seq, partId: `m${seq}:0`, ordinal: 0, rev: 1, final: true, part: { type: "user", text: "x".repeat(2000) } }), { id: ulid(), seq }));
  core.onFrame(conn, stamp(draft("ping", {}), { id: ulid() })); // the pong carries the ack
  if (seq % 20 === 0) await new Promise((r) => setImmediate(r));
}

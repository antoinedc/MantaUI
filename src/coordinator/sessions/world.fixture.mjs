// Test support: the recording (record.e2e.mjs) loaded back into a store, with the coordinator's real core and the session host on it.
import { readFileSync } from "node:fs";
import { createCoordinatorCore } from "../../shared/workerProtocol/coordinatorCore.mjs";
import { memStore } from "../../shared/workerProtocol/memStore.mjs";
import { createRemoteHost } from "./remoteHost.mjs";

export const recording = JSON.parse(readFileSync(new URL("./recording.json", import.meta.url), "utf8"));

/** `moment`: asking | over | permission. `frames` and `emitted`: what went to a machine and to the server. `asked`: requests to it. */
export function world(moment = "over") {
  const store = memStore();
  const { convs, runs, parts } = structuredClone(recording.stored[moment]);
  store.tx(() => {
    store.putWorker({ id: "w1", link: {}, applied: 0 });
    for (const run of runs) store.putRun(run);
    for (const conv of convs) store.putConv(conv);
    for (const { writer, ...part } of parts) store.putPart(part, writer);
  });
  // (the in-memory store holds no blobs; the SQLite one does)
  const blobs = new Map();
  store.putBlob = (sha, data) => void blobs.set(sha, data);
  store.getBlob = (sha) => blobs.get(sha) ?? null;
  const frames = [];
  const emitted = [];
  const sent = [];
  const core = createCoordinatorCore({ store, accept: { min: "1.0.0", max: "1.0.0" }, desired: {}, kinds: [], host: {}, transmit: (workerId, frame) => frames.push(frame), close: () => {}, setTimer: () => {}, clearTimer: () => {} });
  // the core only says whether it could send; a test decides whether the machine is there
  const machine = { there: true };
  const asked = []; // requests to the machine, answered when the test calls `answer`
  const seam = {
    conv: (...args) => core.conv(...args),
    waitingMessages: (id) => core.waitingMessages(id),
    watch: (workerId, convIds) => (machine.there ? (sent.push(["watch", workerId, convIds]), true) : false),
    request: (workerId, type, body) => new Promise((answer) => asked.push({ workerId, type, body, answer })),
  };
  const server = { there: true }; // is the server's event stream open?
  const events = { emit: (type, body) => (server.there ? (emitted.push({ type, ...body }), true) : false) };
  let clock = 1000;
  const host = createRemoteHost({ store, core: seam, events, now: () => ++clock, tickMs: 3600000 });
  const call = async (method, url, body) => {
    const res = await host.respond(method, url, body);
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  const conv = (id) => store.getConv(id);
  return { store, core, host, call, conv, frames, emitted, sent, machine, asked, server };
}

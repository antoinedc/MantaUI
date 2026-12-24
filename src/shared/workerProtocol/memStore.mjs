// The coordinator's store contract, and its in-memory implementation (tests, simulation). U3's SQLite store implements the same
// methods and must pass the same checks (storeContract.mjs). All methods are synchronous; writes happen inside `tx`.
//
//   tx(fn)                                    all of fn's writes land, or none (fn threw)
//   workers() getWorker(id) putWorker(row)    { id, jobId, link, applied, records, build }      `link` = reduceWorker state
//   getRun(key) putRun(row) liveRuns() runsOf(workerId)   { key, run, params, convId, workerId, startedAt }   `run` = reduceRun state
//   runBrief(key)                             { status, abandoned, parentId, title } of a run, or null: the box-wide lists ask it for every run
//                                             there ever was, and a run's whole row is large (its instructions are in it)
//   getConv(id) putConv(row) convsOf(workerId)            { id, conv, runKey, parent?, title? }  `conv` = reduceConv state
//   convIdsOfSession(sessionId)                           → the ids of the conversations whose `conv.open.sessionId` it is
//   putPart(body, { workerId, seq, records, era })  → visible change? A chunked part appears when all its chunks are there (chunks of two
//                                             workers never mix); chunks that aren't JSON throw BadPart. A part keeps the era it was first stored
//                                             in while the same worker sends it, and its newest revision wins; between workers the later era wins
//                                             (revisions of two machines can't be compared).
//   parts(convId)                             the visible parts, by (writer.era, messageSeq, ordinal)
//   putUsage(row) · putLate(row)
//   putResult(key, row) · undelivered() · markDelivered(key)        the outbox: a result is delivered until the parent took it
//   getCall(id) putCall(row) dropCalls(before)
//
// Every row that comes from a worker names its writer (worker, seq): after an unknown outcome a read-back says whose write it was.
import { briefOf, joinChunks } from "./records.mjs";

const clone = (v) => (v === undefined ? null : structuredClone(v));

export function memStore() {
  let d = { workers: {}, runs: {}, convs: {}, parts: {}, chunks: {}, usage: [], late: [], results: {}, calls: {} };
  let inTx = false;
  const must = () => {
    if (!inTx) throw new Error("store: write outside tx");
  };
  const put = (table, id, row) => {
    must();
    d[table][id] = clone(row);
  };
  return {
    tx(fn) {
      if (inTx) return fn();
      const before = structuredClone(d);
      inTx = true;
      try {
        return fn();
      } catch (e) {
        d = before;
        throw e;
      } finally {
        inTx = false;
      }
    },
    workers: () => clone(Object.values(d.workers)),
    getWorker: (id) => clone(d.workers[id]),
    putWorker: (row) => put("workers", row.id, row),
    getRun: (key) => clone(d.runs[key]),
    putRun: (row) => put("runs", row.key, row),
    runBrief: (key) => (d.runs[key] ? briefOf(d.runs[key]) : null),
    liveRuns: () => clone(Object.values(d.runs).filter((r) => r.run.status !== "terminal")),
    runsOf: (workerId) => clone(Object.values(d.runs).filter((r) => r.workerId === workerId && r.run.status !== "terminal")),
    getConv: (id) => clone(d.convs[id]),
    putConv: (row) => put("convs", row.id, row),
    convs: () => Object.values(d.convs).map((r) => ({ id: r.id, runKey: r.runKey ?? null, parent: r.parent ?? null, sessionId: r.conv.open?.sessionId ?? null })),
    convIdsOfSession: (sessionId) => Object.values(d.convs).filter((r) => r.conv.open?.sessionId === sessionId).map((r) => r.id),
    convsOf: (workerId) => clone(Object.values(d.convs).filter((c) => c.conv.workerId === workerId)),
    putPart(body, writer) {
      must();
      const id = `${body.convId}|${body.partId}`;
      const cur = d.parts[id];
      const same = cur?.writer.workerId === writer.workerId;
      if (cur && (same ? cur.rev > body.rev : cur.writer.era > writer.era)) return false;
      let part = body.part;
      if (body.of > 1) {
        const known = d.chunks[id];
        const c = known?.rev === body.rev && known.workerId === writer.workerId ? known : (d.chunks[id] = { rev: body.rev, workerId: writer.workerId, pieces: {} });
        c.pieces[body.chunk] = body.part;
        if (Object.keys(c.pieces).length < body.of) return false;
        part = joinChunks(Array.from({ length: body.of }, (_, i) => c.pieces[i]));
      }
      delete d.chunks[id];
      const { chunk: _c, of: _o, ...rest } = body;
      d.parts[id] = clone({ ...rest, part, writer: { ...writer, era: same ? cur.writer.era : (writer.era ?? 0) } });
      return true;
    },
    parts: (convId) => clone(Object.values(d.parts).filter((p) => p.convId === convId).sort((a, b) => a.writer.era - b.writer.era || a.messageSeq - b.messageSeq || a.ordinal - b.ordinal)),
    putUsage(row) {
      must();
      d.usage.push(clone(row));
    },
    usage: () => clone(d.usage),
    putLate(row) {
      must();
      d.late.push(clone(row));
    },
    late: () => clone(d.late),
    putResult: (key, row) => put("results", key, { key, delivered: false, row }),
    undelivered: () => clone(Object.values(d.results).filter((r) => !r.delivered)),
    markDelivered(key) {
      must();
      if (d.results[key]) d.results[key].delivered = true;
    },
    getCall: (id) => clone(d.calls[id]),
    putCall: (row) => put("calls", row.callId, row),
    dropCalls(before) {
      must();
      for (const [id, c] of Object.entries(d.calls)) if (c.at < before) delete d.calls[id];
    },
    /** Tests: the whole content, to compare or to restore an older copy. */
    dump: () => structuredClone(d),
    load: (x) => void (d = structuredClone(x)),
  };
}

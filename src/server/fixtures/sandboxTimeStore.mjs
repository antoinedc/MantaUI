// A synthetic coordinator store for the sandbox time report's tests, written with the store's own code. Times are milliseconds.
import { createSqliteStore } from "../../coordinator/store/sqliteStore.mjs";
import { statePath } from "../../shared/paths.mjs";

export function sandboxTimeStore(path = statePath("coordinator.sqlite")) {
  let at = 0;
  const store = createSqliteStore(path, { now: () => at });
  const write = (fn) => store.tx(fn);
  let seq = 0;

  /** A worker of `kind` (`acme-task`: a sandbox of an invented provider; `local`, `byo`: not one). */
  const worker = (kind) => {
    const id = `w-${kind}`;
    write(() => store.putWorker({ id, link: { kind }, applied: 0 }));
    return id;
  };

  /**
   * One conversation of attempt `attempt` of `job`. `parts`: `{ reply: [from, to] }`, `{ shell: command, at: [from, to], shellID?, output?, error? }`,
   * `{ tool: name, at: [from, to] }` or `{ ended: shellID, at }`; `to` null: not finished.
   */
  function conv(job, { attempt = 1, id = `${job}-${attempt}`, parent = null, title = `Task ${job}`, project = "atlas-0123456789", created = 0, updated = created, kind = "acme-task", live = false, closed = false, parts = [] } = {}) {
    const workerId = worker(kind);
    const runKey = `${job}:${attempt}`;
    at = created;
    write(() => {
      store.putRun({ key: runKey, run: { status: live ? "running" : "terminal" }, workerId, params: {} });
      store.putConv({ id, runKey, parent, title, closed, conv: { convId: id, workerId, open: { sessionId: `ses_${id}`, projectId: project, workdir: { source: "bundle" } }, asks: [] } });
    });
    add(id, parts, { workerId });
    at = updated;
    write(() => store.putConv({ ...store.getConv(id) }));
    return id;
  }

  function add(convId, parts, { workerId = "w-acme-task" } = {}) {
    for (const p of parts) {
      const n = ++seq;
      const time = (from, to) => ({ created: from, ran: from, ...(to === null ? {} : { completed: to }) });
      const messageId = `msg_${n}`;
      const header = p.ended
        ? { id: messageId, type: "synthetic", metadata: { source: "shell", shellID: p.ended }, time: { created: p.at }, text: p.output ?? "done" }
        : { id: messageId, type: "assistant", content: p.reply ? 0 : 1, time: p.reply ? { created: p.reply[0], ...(p.reply[1] === null ? {} : { streamed: p.reply[1] }) } : {} };
      const tool = p.shell !== undefined || p.tool
        ? { type: "tool", id: `call_${n}`, name: p.tool ?? "shell", time: time(...p.at), state: { status: "completed", input: { command: p.shell }, content: [{ type: "text", text: p.output ?? "" }], ...(p.error ? { error: { message: p.error } } : {}), metadata: p.shellID ? { status: "running", shellID: p.shellID } : {} } }
        : null;
      // (a message of a tool call alone has no reply time of its own to count)
      if (tool) header.time = { created: p.at[0], streamed: p.at[0] };
      write(() => {
        for (const [ordinal, part] of [header, tool].entries()) {
          if (part) store.putPart({ convId, partId: `${messageId}:${ordinal}`, messageId, messageSeq: n, ordinal, rev: 1, part }, { workerId, seq: n, era: 0 });
        }
      });
    }
  }

  return { store, conv, add, close: () => store.close() };
}

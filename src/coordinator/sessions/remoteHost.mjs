// Unit M1-E, coordinator side: a session that runs on a machine, answered by the coordinator's process in the engine's own API (2.6.7).
// The server sends its engine request to `/engine` + path of the link. Reads come from the store, so they work while the machine is out of
// reach; writes are stored and wait. Also the two box-wide lists: `/_remote/sessions` and `/_remote/pending`.
//
// What it keeps beside a conversation's row: `running` (commands, from its last status), `sent` (when and how a message was taken),
// `over` (questions a finished turn left unanswered), `closed` (deleted), `seen` (a status arrived).
import { BadInput } from "../../shared/workerProtocol/frames.mjs";
import { createUlid } from "../../shared/workerProtocol/ids.mjs";
import { joinRecords } from "../../shared/workerProtocol/records.mjs";
import { MAX_SUBMIT_BYTES, readJson } from "../link/common.mjs";
import { engineFiles, packFiles } from "./files.mjs";
import { cursors, inboxItem, messagePage, modelOf, sessionShape, shellShape } from "./shapes.mjs";

const TICK_MS = 5000;
const json = (status, body) => (body === undefined ? new Response(null, { status }) : new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));
const refuse = (message) => json(409, { _tag: "ConflictError", message });
const notFound = (message, tag = "NotFoundError") => json(404, { _tag: tag, message });
const CANT = "This can't be done for a task that runs on a machine.";

export function createRemoteHost({ store, core, events, now = Date.now, tickMs = TICK_MS, log = () => {} }) {
  const ulid = createUlid({ now });
  /** sessionId → convId; neither ever changes for a task */
  const known = new Map();
  const announced = new Set();

  // ---- the conversations ----
  const rows = () => store.convs().map((c) => store.getConv(c.id));
  /** The conversations of runs that haven't ended. Asked for all the time: those of ended runs, more every day, aren't even read. */
  const liveRows = () => store.convs().filter(live).map((c) => store.getConv(c.id));
  const sidOf = (row) => row.conv.open.sessionId;
  function bySession(sessionId) {
    if (!known.has(sessionId)) for (const c of store.convs()) known.set(c.sessionId, c.id); // also after a restart
    const row = known.has(sessionId) ? store.getConv(known.get(sessionId)) : null;
    return row && sidOf(row) === sessionId ? row : null;
  }
  const save = (id, change) => store.tx(() => {
    const row = store.getConv(id);
    if (row) store.putConv({ ...row, ...change(row) });
  });

  const runOf = (row) => (row.runKey ? store.runBrief(row.runKey) : null);
  const live = (row) => runOf(row)?.status !== "terminal";
  const running = (row) => !row.closed && row.conv.status === "busy" && live(row);
  const parentOf = (row) => (row.parent ? sidOf(store.getConv(row.parent)) : (runOf(row)?.parentId ?? null));
  const childrenOf = (row) => rows().filter((r) => r.parent === row.id);
  const directoryOf = (row) => row.conv.open.workdir?.localPath ?? "";

  /** A conversation and its subagents. */
  const taskOf = (convId) => convId.split("/")[0];
  const ofTask = (convId, root) => convId === root || convId.startsWith(`${root}/`);

  /** A stored tool call is the machine's own writing: a session it names that is not the task's loses the name. */
  function ownSessionsOnly(row, record) {
    if (!Array.isArray(record.content)) return record;
    const root = taskOf(row.id);
    const foreign = (id) => id !== undefined && (typeof id !== "string" || !store.convIdsOfSession(id).some((c) => ofTask(c, root)));
    const content = record.content.map((c) => {
      const md = c?.state?.metadata;
      if (!md || (!foreign(md.sessionID) && !foreign(md.sessionId))) return c;
      const { sessionID, sessionId, ...rest } = md;
      return { ...c, state: { ...c.state, metadata: rest } };
    });
    return { ...record, content };
  }

  /** Records whose head has arrived, oldest first (era, then place). A note sent as a prompt reads as the note it is. */
  function records(row) {
    return joinRecords(store.parts(row.id))
      .filter((r) => r.type)
      .map((r) => {
        const note = row.sent?.[r.id];
        return note?.type === "synthetic" && r.type === "user" ? { id: r.id, type: "synthetic", time: r.time, text: r.text, description: note.description, ...(note.metadata ? { metadata: note.metadata } : {}) } : ownSessionsOnly(row, r);
      });
  }

  const session = (row) =>
    sessionShape({
      id: sidOf(row),
      parentID: parentOf(row),
      open: row.conv.open,
      title: (row.parent ? row.title : runOf(row)?.title) ?? "",
      records: records(row),
      busy: running(row),
    });

  /** Messages no machine has put into the conversation yet. */
  function inbox(row) {
    const have = new Set(records(row).map((r) => r.id));
    return row.conv.prompts
      .filter((p) => !p.reported && !have.has(p.messageId))
      .map((p) => {
        const meta = row.sent?.[p.messageId];
        const text = p.parts.filter((x) => x.type === "text").map((x) => x.text).join("\n");
        return inboxItem({ ...meta, sessionID: sidOf(row), id: p.messageId, at: meta?.at ?? 0, text, files: engineFiles(p, (sha) => store.getBlob(sha)) });
      });
  }

  /** What `row` is waiting on a person for. */
  function asks(row, kind) {
    if (row.closed || row.conv.status === "detached" || !live(row)) return [];
    return row.conv.asks.filter((a) => a.kind === kind && !a.answered && !row.over?.includes(a.askId)).map((a) => a.body);
  }
  const commands = (row) => (!row.closed && live(row) && row.conv.status !== "detached" ? (row.running ?? []) : []).map((c) => shellShape(c, sidOf(row), directoryOf(row)));

  // ---- writes ----
  /** Stores the message and leaves it to the coordinator's core: sent now, or when the machine is back. → the engine's answer */
  async function prompt(row, { id = `msg_${ulid()}`, text = "", files = [], delivery }, note) {
    if (row.parent) return refuse("A subagent of a task on a machine takes no messages.");
    const sessionID = sidOf(row);
    const done = records(row).find((r) => r.id === id);
    if (done) return json(200, { data: inboxItem({ sessionID, id, at: done.time?.created ?? 0, text: done.text, files: done.files, ...note }) });
    const packed = await packFiles(files);
    const parts = [{ type: "text", text }, ...packed.parts];
    // the machine's engine takes every message into the running turn: "queue" is not carried
    const meta = { at: row.sent?.[id]?.at ?? now(), ...note };
    if (!row.conv.prompts.some((p) => p.messageId === id)) {
      // bytes and note first: the core sends the message as soon as it has stored it
      store.tx(() => {
        for (const [sha, bytes] of packed.blobs) store.putBlob(sha, bytes);
      });
      save(row.id, (r) => ({ sent: { ...r.sent, [id]: meta } }));
      core.conv(row.id, "prompt", { messageId: id, parts, ...(packed.attachments.length ? { attachments: packed.attachments } : {}) });
      // a task that has ended: whoever runs tasks starts the next round with what waits
      if (!live(row)) events.emit("waiting", { key: row.runKey, convId: row.id, messageIds: core.waitingMessages(row.id) });
    }
    return json(200, { data: inboxItem({ ...meta, sessionID, id, text, files: engineFiles({ parts, attachments: packed.attachments }, (sha) => store.getBlob(sha)) }) });
  }

  /** The core keeps a stop until the turn is reported over. */
  function interrupt(row) {
    const busy = running(row);
    core.conv(row.id, "abort");
    return json(200, { interrupted: busy });
  }

  function answer(row, askId, kind, value) {
    const ask = row.conv.asks.find((a) => a.askId === askId && a.kind === kind);
    if (!ask) return notFound("There is no such request.", kind === "question" ? "FormNotFoundError" : "PermissionNotFoundError");
    if (ask.answered) return json(409, { _tag: "FormAlreadySettledError", id: askId, message: `Form already settled: ${askId}` });
    core.conv(row.id, "answer", { askId, answer: value });
    return json(204);
  }

  /** Only marked: the task's history stays in the store. */
  function remove(row) {
    for (const child of childrenOf(row)) remove(child);
    if (running(row)) interrupt(row);
    save(row.id, () => ({ closed: true }));
    return json(204);
  }

  async function write(method, row, rest, query, body) {
    if (method === "DELETE" && !rest) return remove(row);
    if (method === "POST" && rest === "/prompt") {
      if (body.agents?.length || body.skills?.length) return refuse(CANT);
      return prompt(row, body);
    }
    if (method === "POST" && rest === "/synthetic") return prompt(row, body, { type: "synthetic", description: body.description ?? "", ...(body.metadata ? { metadata: body.metadata } : {}) });
    if (method === "POST" && rest === "/interrupt") return interrupt(row);
    // the client's `form.cancel`; its message, when it has one, is what lets the turn go on
    const dismiss = /^\/form\/([^/]+)$/.exec(rest);
    if (method === "DELETE" && dismiss) {
      const message = query.get("message");
      return answer(row, decodeURIComponent(dismiss[1]), "question", { dismissed: true, ...(message === null ? {} : { message }) });
    }
    const reply = /^\/(form|permission)\/([^/]+)\/reply$/.exec(rest);
    if (method === "POST" && reply) return answer(row, decodeURIComponent(reply[2]), reply[1] === "form" ? "question" : "permission", body);
    // the server sets the model and the agent before a message: what is already set is done
    if (method === "POST" && rest === "/agent" && body.agent === row.conv.open.agent) return json(204);
    if (method === "POST" && rest === "/model") {
      const [want, have] = [body.model, modelOf(row.conv.open.model)];
      if (want?.id === have?.id && want?.providerID === have?.providerID && (want?.variant ?? "default") === have?.variant) return json(204);
    }
    return refuse(CANT);
  }

  function read(row, rest, query) {
    if (!rest) return json(200, { data: session(row) });
    if (rest === "/message") return json(200, messagePage(records(row), query));
    if (rest === "/inbox") return json(200, { data: inbox(row) });
    if (rest === "/form") return json(200, { data: asks(row, "question") });
    if (rest === "/permission") return json(200, { data: asks(row, "permission") });
    const one = /^\/(message|form|permission)\/([^/]+)$/.exec(rest);
    if (one) {
      const [, what, raw] = one;
      const id = decodeURIComponent(raw);
      const list = what === "message" ? records(row) : asks(row, what === "form" ? "question" : "permission");
      const found = list.find((r) => r.id === id);
      if (found) return json(200, { data: found });
      if (what === "message") return json(404, { _tag: "MessageNotFoundError", sessionID: sidOf(row), messageID: id, message: `Message not found: ${id}` });
    }
    return notFound("Not available for a task that runs on a machine.");
  }

  // ---- the engine's API ----
  /** The box-wide reads, and the two lists the server's own side of this asks for. */
  function lists(pathname, query) {
    if (pathname === "/_remote/sessions") return json(200, { sessions: rows().map((r) => ({ id: sidOf(r), parentID: parentOf(r), running: running(r), closed: Boolean(r.closed) })) });
    if (pathname === "/_remote/pending") {
      const open = liveRows();
      return json(200, { questions: open.flatMap((r) => asks(r, "question")), permissions: open.flatMap((r) => asks(r, "permission")), commands: open.flatMap(commands) });
    }
    if (pathname === "/api/session/active") return json(200, { data: Object.fromEntries(liveRows().filter(running).map((r) => [sidOf(r), { type: "running" }])) });
    if (pathname === "/api/session") {
      const parentID = query.get("parentID");
      const data = query.get("cursor") ? [] : rows().filter((r) => !r.closed && r.parent && parentOf(r) === parentID).map(session);
      return json(200, { data, cursor: cursors(data, { parentID }) });
    }
    if (pathname === "/api/shell") {
      const directory = query.get("location[directory]");
      return json(200, { location: { directory }, data: liveRows().filter((r) => directoryOf(r) === directory).flatMap(commands) });
    }
    return null;
  }

  async function respond(method, url, body = {}) {
    const { pathname, searchParams } = new URL(url, "http://engine");
    if (method === "GET") {
      const answered = lists(pathname, searchParams);
      if (answered) return answered;
    }
    if (pathname.startsWith("/api/shell/")) return method === "GET" ? notFound("The command's output stays on its machine.", "ShellNotFoundError") : refuse(CANT);
    const [, raw, rest = ""] = /^\/api\/session\/([^/]+)(\/.*)?$/.exec(pathname) ?? [];
    if (!raw) return notFound("Not available for a task that runs on a machine.");
    const id = decodeURIComponent(raw);
    const row = bySession(id);
    if (!row || row.closed) return json(404, { _tag: "SessionNotFoundError", sessionID: id, message: `Session not found: ${id}` });
    if (method === "GET") return read(row, rest, searchParams);
    try {
      return await write(method, row, rest, searchParams, body ?? {});
    } catch (e) {
      if (!(e instanceof BadInput)) throw e;
      if (e.code === "too_large") return json(413, { _tag: "PayloadTooLargeError", message: "The message is too large to send to the machine." });
      return json(400, { _tag: "InvalidRequestError", message: e.message });
    }
  }

  /** `/engine/*` of the link. */
  async function engine(req, res) {
    let body;
    let answered;
    if (req.method !== "GET" && req.method !== "DELETE") {
      try {
        body = await readJson(req, MAX_SUBMIT_BYTES);
      } catch (e) {
        answered = e.message === "body too large" ? json(413, { _tag: "PayloadTooLargeError", message: "The message is too large to send to the machine." }) : json(400, { _tag: "InvalidRequestError", message: "The request is not JSON." });
      }
    }
    answered ??= await respond(req.method, req.url.slice("/engine".length), body);
    res.writeHead(answered.status, Object.fromEntries(answered.headers));
    res.end(Buffer.from(await answered.arrayBuffer()));
  }

  // ---- what the core tells ----
  const stateOf = (row) => (row.conv.status === "busy" || !row.seen ? "busy" : "idle");
  const named = (row) => ({ id: sidOf(row), parentID: parentOf(row) });
  /** A session the server hears of for the first time: its status, then (and only then) its live events. */
  function announce(row) {
    if (!announced.has(row.id) && events.emit("conv", { kind: "status", status: { convId: row.id, state: stateOf(row), at: now(), ...named(row) } })) announced.add(row.id);
    return announced.has(row.id);
  }
  /** Ask for the live events of every task that runs: a machine forgets who watches when its link drops. */
  function watch(list) {
    const byWorker = new Map();
    for (const row of list) {
      if (row.closed || row.conv.status === "detached" || runOf(row)?.status !== "running" || !announce(row)) continue;
      if (!byWorker.has(row.conv.workerId)) byWorker.set(row.conv.workerId, []);
      byWorker.get(row.conv.workerId).push(row.id);
    }
    for (const [workerId, convIds] of byWorker) core.watch(workerId, convIds);
  }

  /** A machine writes the ids of its commands: one that another task is running is not taken. */
  function ownCommandIds(row, listed) {
    if (!listed.length) return listed;
    const root = taskOf(row.id);
    const taken = new Set(liveRows().filter((r) => !ofTask(r.id, root)).flatMap((r) => (r.running ?? []).map((c) => c.id)));
    return listed.filter((c) => !taken.has(c.id));
  }

  /** A `conv.status` frame. → the same with the session's id and parent, for the server. */
  function status(frame) {
    const row = store.getConv(frame.convId);
    if (!row) return frame;
    const ended = frame.state !== "busy" && frame.state !== "retry";
    const running = frame.running && ownCommandIds(row, frame.running);
    save(row.id, (r) => ({
      seen: true,
      ...(running ? { running } : {}),
      ...(ended ? { over: r.conv.asks.filter((a) => !a.answered).map((a) => a.askId) } : {}),
    }));
    announced.add(row.id);
    return { ...frame, ...named(row) };
  }
  /** A subagent's session is new. */
  function child(frame) {
    const row = store.getConv(frame.convId);
    if (row) watch([row]);
  }
  /** A run changed its state. */
  function run(key) {
    const convId = store.getRun(key)?.convId;
    const row = convId && store.getConv(convId);
    if (row) watch([row]);
  }

  // ---- a machine's link returns ----
  /** workerId → { keys: the runs to read again, owed: until what the machine still owed is stored } */
  const returns = new Map();
  /**
   * The server is told to read a returned machine's tasks again. Every hello is a return, the first one after a restart of this process
   * too. What the machine owed is in once it answers a request: it sends all of that before it reads one, and frames are stored in the
   * order they come. Which request doesn't matter; a refusal is an answer.
   */
  function returned(workerId) {
    const open = rows().filter((r) => r.conv.workerId === workerId && r.runKey && !r.closed && r.conv.status !== "detached");
    const keys = new Set([...(returns.get(workerId)?.keys ?? []), ...open.map((r) => r.runKey)]);
    if (!keys.size) return;
    const entry = { keys, owed: true };
    returns.set(workerId, entry);
    ask(workerId, entry);
  }
  function ask(workerId, entry) {
    void core.request(workerId, "fs.list", { path: ".", maxEntries: 1 }).then(({ error }) => {
      if (returns.get(workerId) !== entry) return; // a newer return asks for itself
      if (error === "timeout") return ask(workerId, entry);
      // the link is gone again: a task still under way is read at the next return, one that has ended may have no next return
      if (error === "unreachable" && [...entry.keys].some((key) => store.getRun(key)?.run.status !== "terminal")) return;
      entry.owed = false;
      reread(workerId);
    });
  }
  function reread(workerId) {
    const entry = returns.get(workerId);
    if (!entry || entry.owed) return;
    const tasks = rows().filter((r) => !r.closed && entry.keys.has(r.runKey));
    watch(tasks); // live events first; also of a subagent that is new in what was owed
    // not listening yet (just restarted): the next tick
    if (!tasks.length || events.emit("conv", { kind: "resync", sessions: tasks.map(sidOf) })) returns.delete(workerId);
  }
  /** The endpoint's news of a worker (`host.onWorker`). */
  const worker = (name, workerId) => void (name === "online" && returned(workerId));

  const tick = () => {
    watch(liveRows());
    for (const workerId of returns.keys()) reread(workerId);
  };
  const timer = setInterval(() => {
    try {
      tick();
    } catch (e) {
      log("error", `sessions: live events not asked for: ${e.stack ?? e}`);
    }
  }, tickMs);
  timer.unref?.();

  return { owns: (sessionId) => Boolean(bySession(sessionId)), respond, engine, status, child, run, worker, tick, close: () => clearInterval(timer) };
}

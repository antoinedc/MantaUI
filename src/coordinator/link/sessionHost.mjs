// The server's side of a session that runs on a machine: which session ids are remote, the engine's own request sent on to the
// coordinator, its live events handed to the server's handler, and the box-wide lists it adds to. Given to opencode.mjs with
// `setSessionHost`. Importing or creating this does nothing: it reads the coordinator only once `connected` is called.
import { LINK_HEADER } from "./common.mjs";

const READ_TIMEOUT_MS = 8000;
const COMMANDS_KEPT = 2000;
const LIST_AGAIN_MS = [250, 1000, 2000, 5000, 15000, 30000]; // then every 30 s

/**
 * `engine()`: the link client's, `{ port, headers }` of the running coordinator or null. `onEvent(evt)`: the handler of the engine's own
 * event stream. `onResync(sessionIds)`: what the server does after the engine's stream reconnects, for these sessions.
 */
export function createSessionHost({ engine, onEvent, onResync, log = console }) {
  const ids = new Set();
  const commands = new Set(); // ids of commands that run on a machine, the newest COMMANDS_KEPT
  let running = new Set();
  let during = null; // statuses that arrive while the list is being read: they are newer than it
  let pendingRead = null; // the last answer of /_remote/pending
  let failing = false;
  let connection = 0; // the newest `connected` call reads the list; an older one gives up

  async function send(path, init = {}) {
    const to = engine();
    if (!to) throw new Error("the coordinator is not reachable");
    return fetch(`http://127.0.0.1:${to.port}/engine${path}`, { ...init, headers: { ...init.headers, [LINK_HEADER]: to.headers[LINK_HEADER] } });
  }

  async function get(path, signal = AbortSignal.timeout(READ_TIMEOUT_MS)) {
    const res = await send(path, { signal });
    if (!res.ok) throw new Error(`coordinator ${path} ${res.status}`);
    return res.json();
  }

  function note(id, isRunning) {
    ids.add(id);
    during?.set(id, isRunning);
    isRunning ? running.add(id) : running.delete(id);
  }

  function noteCommand(id) {
    commands.add(id);
    if (commands.size > COMMANDS_KEPT) commands.delete(commands.values().next().value);
  }

  return {
    owns: (id) => ids.has(id),
    /** Is the command of this id one that runs on a machine? Known from the pending list and from `noteCommand`. */
    ownsCommand: (id) => commands.has(id),
    noteCommand,

    /** The engine request `url` + `init`, answered by the coordinator. */
    fetch(url, init) {
      const { pathname, search } = new URL(url);
      return send(pathname + search, init);
    },

    /** Remote sessions with a turn in flight, as last heard: a machine or a link out of reach does not stop a turn. */
    running: () => [...running],

    /**
     * The open questions, permission requests and running commands of every remote session. When the coordinator can't be read: the last
     * answer; with none yet, `strict` throws and anyone else gets nothing.
     */
    async pending({ strict = false, signal } = {}) {
      if (ids.size === 0) return { questions: [], permissions: [], commands: [] };
      try {
        const body = await get("/_remote/pending", signal);
        if (![body.questions, body.permissions, body.commands].every(Array.isArray)) throw new Error("coordinator /_remote/pending: unexpected answer");
        failing = false;
        for (const c of body.commands) noteCommand(c.id);
        return (pendingRead = body);
      } catch (e) {
        if (!failing) log.warn(`[session-host] couldn't read what remote sessions wait on: ${e?.message ?? e}`);
        failing = true;
        if (pendingRead) return pendingRead;
        if (strict) throw e;
        return { questions: [], permissions: [], commands: [] };
      }
    },

    /** The link's `conv` events (`startCoordinator`'s `handlers.conv`). */
    conv({ kind, event, status, sessions }) {
      if (kind === "resync") {
        // a machine's link is back: what its tasks did meanwhile is read again
        for (const id of sessions) ids.add(id);
        return onResync(sessions);
      }
      if (kind === "status") {
        if (typeof status.id !== "string") throw new Error(`conv.status of ${status.convId} carries no session id`);
        note(status.id, status.state === "busy" || status.state === "retry");
      } else if (kind === "event") {
        const d = event.event.data;
        const id = d?.sessionID ?? d?.form?.sessionID ?? d?.info?.metadata?.sessionID;
        if (id) ids.add(id);
        onEvent(event.event);
      }
    },

    /**
     * The link is up: at start, and again (`reconnect`) after every drop, when what was missed is read again. A list that can't be read is
     * tried again, with growing pauses, until it is or a newer connection takes over.
     */
    async connected({ reconnect = false } = {}) {
      const mine = ++connection;
      for (let attempt = 0; ; attempt++) {
        const heard = (during = new Map());
        try {
          const { sessions } = await get("/_remote/sessions");
          if (mine !== connection) return;
          running = new Set();
          for (const s of sessions) {
            ids.add(s.id);
            if (s.running && !s.closed) running.add(s.id);
          }
          for (const [id, isRunning] of heard) isRunning ? running.add(id) : running.delete(id);
          break;
        } catch (e) {
          if (mine !== connection) return;
          if (attempt === 0) log.warn(`[session-host] couldn't read the remote sessions, trying again: ${e?.message ?? e}`);
        } finally {
          if (during === heard) during = null;
        }
        await new Promise((resolve) => setTimeout(resolve, LIST_AGAIN_MS[Math.min(attempt, LIST_AGAIN_MS.length - 1)]).unref());
        if (mine !== connection) return;
      }
      if (reconnect) await onResync([...ids]);
    },
  };
}

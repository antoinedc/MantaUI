// The ONLY file of the worker that knows OpenCode's API, event names and record shape (2.6.7). Another version is another adapter.
//
// `createEngine({ binary, env, cwd, logFile })`. `env` is the whole environment of the engine and must carry the worker's own HOME (the
// engine's state, config and login live under it): nothing of the daemon's own environment is added.
//
// The engine runs as `serve --service`: in its own process group (a daemon restart does not stop a running agent), with a password it
// makes itself and keeps in a 0600 file, so the password is in no argument list and in no environment an agent's command can print.
// Its whole log (`--print-logs`) is appended to `logFile`.
import { spawn, spawnSync } from "node:child_process";
import { openSync, closeSync, mkdirSync } from "node:fs";
import { readdir, readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { ownCommands } from "../shared/jobEnd.mjs";

export const RECORDS = "opencode-2.0";

const CALL_TIMEOUT_MS = 30_000;
const END_WAIT_MS = 10_000; // how long a killed engine may take to be gone
const AGENT_WAIT_MS = 15_000;
const PLACEHOLDER = "placeholder-replaced-at-the-edge";
/** A ChatGPT plan's address, or the login proxy of a server of the user's own that stands for it. */
const CHATGPT = /^(https:\/\/chatgpt\.com|http:\/\/127\.0\.0\.1:\d+)\/backend-api\/codex(\/|$)/;
const PLACEHOLDER_LOGIN = "manta-placeholder";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const enc = encodeURIComponent;

export function createEngine({ binary, env, cwd, logFile, startTimeoutMs = 60_000, callTimeoutMs = CALL_TIMEOUT_MS, pageSize = 200, log = () => {} }) {
  if (!env?.HOME) throw new Error("engine: env.HOME is required (the worker's own)");
  const configHome = env.XDG_CONFIG_HOME || join(env.HOME, ".config");
  const stateHome = env.XDG_STATE_HOME || join(env.HOME, ".local", "state");
  const stateFile = join(stateHome, "opencode", "service.json");
  const passwordFile = join(configHome, "opencode", "service.json");

  let at = null; // { url, pid, password }
  const directories = new Map(); // command id → the folder the engine lists it under
  const owners = new Map(); // command id → its session: the events that end a command name none
  /** What `hello.opencode` needs; the version is known once the binary has been asked. */
  const info = { version: "", records: RECORDS };

  class Refused extends Error {
    constructor(method, path, status, text) {
      super(`engine ${method} ${path.split("?")[0]} → ${status} ${text.slice(0, 200)}`);
      this.status = status;
    }
  }

  async function call(method, path, { body, signal, timeoutMs = callTimeoutMs } = {}) {
    if (!at) throw new Error("engine: not started");
    const res = await fetch(`${at.url}${path}`, {
      method,
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
      headers: { authorization: `Basic ${Buffer.from(`opencode:${at.password}`).toString("base64")}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    if (!res.ok) throw new Refused(method, path, res.status, text);
    return text ? JSON.parse(text) : null;
  }

  async function readState() {
    try {
      const s = JSON.parse(await readFile(stateFile, "utf8"));
      return typeof s.url === "string" && typeof s.password === "string" ? { url: s.url, pid: s.pid, password: s.password } : null;
    } catch (e) {
      if (e.code === "ENOENT" || e instanceof SyntaxError) return null; // not written yet, or being written
      throw e;
    }
  }

  /** Is its process there, whether or not it answers? */
  function running() {
    if (!at) return false;
    try {
      process.kill(at.pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  async function alive() {
    if (!running()) return false;
    try {
      await call("GET", "/api/plugin", { timeoutMs: 5000 });
      return true;
    } catch (e) {
      log(`engine: not answering: ${e.message}`);
      return false;
    }
  }

  function readVersion() {
    const r = spawnSync(binary, ["--version"], { env, encoding: "utf8", timeout: 20_000 });
    const version = /\d+\.\d+\.\d+[\w.-]*/.exec(r.stdout ?? "")?.[0];
    if (!version) throw new Error(`engine: ${binary} --version gave no version`);
    info.version = version;
  }

  /** Find the engine an earlier daemon started. true: it answers, and everything below talks to it. */
  async function attach() {
    at = await readState();
    if (at && (await alive())) {
      readVersion();
      return true;
    }
    at = null;
    return false;
  }

  async function start() {
    readVersion();
    at = null;
    // a new password for this start, and no address of an earlier engine to mistake for this one
    await rm(passwordFile, { force: true });
    await rm(stateFile, { force: true });
    mkdirSync(cwd, { recursive: true });
    mkdirSync(dirname(logFile), { recursive: true });
    const out = openSync(logFile, "a", 0o600);
    const childEnv = { ...env, OPENCODE_DISABLE_AUTOUPDATE: "1" };
    delete childEnv.OPENCODE_PASSWORD;
    const child = spawn(binary, ["serve", "--service", "--print-logs", "--hostname", "127.0.0.1", "--port", "0"], { cwd, env: childEnv, stdio: ["ignore", out, out], detached: true });
    closeSync(out);
    let failed = null;
    child.on("error", (e) => (failed = e.message));
    child.on("exit", (code, signal) => (failed = `exited (${signal ?? code})`));
    child.unref();
    for (const end = Date.now() + startTimeoutMs; Date.now() < end && !failed; await sleep(100)) {
      const s = await readState();
      if (s?.pid !== child.pid) continue;
      at = s;
      if (await alive()) return { pid: s.pid, url: s.url };
    }
    stop();
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      /* it is gone */
    }
    throw new Error(`engine did not start: ${failed ?? `no answer in ${startTimeoutMs} ms`}; its log is ${logFile}`);
  }

  function stop() {
    if (!at) return;
    try {
      process.kill(-at.pid, "SIGTERM");
    } catch (e) {
      if (e.code !== "ESRCH") throw e;
    }
    at = null;
  }

  /** Ends the process group of an engine that no longer answers, and returns once nothing of the group is left. */
  async function kill() {
    if (!at) return;
    const { pid } = at;
    for (const end = Date.now() + END_WAIT_MS; ; await sleep(50)) {
      try {
        process.kill(-pid, "SIGKILL");
      } catch (e) {
        if (e.code !== "ESRCH") throw e;
        break;
      }
      if (Date.now() > end) throw new Error(`engine: its process group ${pid} is still there ${END_WAIT_MS} ms after it was killed`);
    }
    at = null;
  }

  const modelRef = (model) => {
    if (!model) return undefined;
    if (typeof model === "string") {
      const [ref, variant] = model.split("#");
      const slash = ref.indexOf("/");
      if (slash < 1) throw new Error(`engine: model "${model}" is not provider/model`);
      return { providerID: ref.slice(0, slash), id: ref.slice(slash + 1), ...(variant ? { variant } : {}) };
    }
    return { providerID: model.providerID, id: model.id ?? model.modelID, ...(model.variant ? { variant: model.variant } : {}) };
  };

  /**
   * The engine reads a definition that arrived with the pack a moment after its file is written, and a turn started before that fails
   * `Agent not found`.
   */
  async function knowsAgent(agent, directory, signal) {
    for (const end = Date.now() + AGENT_WAIT_MS; ; await sleep(100)) {
      const { data } = await call("GET", `/api/agent?location%5Bdirectory%5D=${enc(directory)}`, { signal });
      if (data.some((a) => a.id === agent)) return;
      if (Date.now() > end) throw new Error(`engine: it has no agent "${agent}"`);
    }
  }

  /** A model other than Claude is defined by a config file that arrived with the pack, read a moment later like a definition. */
  async function knowsModel({ providerID, id }, directory, signal) {
    for (const end = Date.now() + AGENT_WAIT_MS; ; await sleep(100)) {
      const { data } = await call("GET", `/api/model?location%5Bdirectory%5D=${enc(directory)}`, { signal });
      const model = data.find((m) => m.providerID === providerID && m.id === id);
      if (model) return model;
      if (Date.now() > end) throw new Error(`engine: it has no model "${providerID}/${id}"`);
    }
  }

  /**
   * A ChatGPT plan's model is served only to a ChatGPT login, so the engine is given one of placeholders (the edge puts the real one
   * on each request; the login proxy knows a workspace by its own placeholder, which is the configured key there). Only for such a task: a stored login would take the place of an OpenAI API key's route.
   */
  async function chatgptLogin({ providerID }, model, signal) {
    if (providerID !== "openai") return;
    const wanted = CHATGPT.test(model.settings?.baseURL ?? "");
    const { data } = await call("GET", "/api/credential", { signal });
    const ours = data.filter((c) => c.integrationID === "openai" && c.label === PLACEHOLDER_LOGIN);
    if (!wanted) {
      for (const c of ours) await call("DELETE", `/api/credential/${enc(c.id)}`, { signal });
    } else if (!ours.length) {
      const value = { type: "oauth", methodID: "chatgpt-browser", refresh: "placeholder", access: model.settings.apiKey ?? PLACEHOLDER, expires: 4102444800000, metadata: { accountID: PLACEHOLDER } };
      await call("POST", "/api/credential", { signal, body: { integrationID: "openai", label: PLACEHOLDER_LOGIN, activate: true, value } });
    }
  }

  /**
   * A session that already has this id keeps its conversation, and the engine keeps its model too: a follow-up that names another one
   * is switched to it, or does not start.
   */
  async function createSession({ id, directory, model, agent, ruleset, title }, { signal } = {}) {
    if (agent) await knowsAgent(agent, directory, signal);
    const ref = modelRef(model);
    // (Claude is built into the engine: its start waits for nothing more)
    if (ref && ref.providerID !== "anthropic") await chatgptLogin(ref, await knowsModel(ref, directory, signal), signal);
    await call("POST", "/api/session", {
      signal,
      body: { id, location: { directory }, model: ref, ...(agent ? { agent } : {}), ...(ruleset ? { permissions: ruleset } : {}), ...(title ? { title } : {}) },
    });
    if (ref) {
      const path = `/api/session/${enc(id)}`;
      const { data } = await call("GET", path, { signal });
      const has = data.model;
      // (no variant and "default" are the same one)
      if (has?.providerID !== ref.providerID || has.id !== ref.id || (has.variant || "default") !== (ref.variant || "default")) await call("POST", `${path}/model`, { signal, body: { model: ref } });
    }
    return id;
  }

  /** A message id the session already has changes nothing. A running turn takes it at its next step. */
  async function prompt(sid, { id, parts }, { signal } = {}) {
    const text = [];
    const files = [];
    for (const p of parts) {
      if (p?.type === "text") text.push(p.text);
      else if (p?.type === "file" && (p.uri || p.url)) files.push({ uri: p.uri ?? p.url, ...(p.name || p.filename ? { name: p.name ?? p.filename } : {}) });
      else throw new Error(`engine: a message part of type "${p?.type}" can't be sent`);
    }
    await call("POST", `/api/session/${enc(sid)}/prompt`, { signal, body: { id, text: text.join("\n"), ...(files.length ? { files } : {}) } });
  }

  async function answer(sid, askId, value, { signal } = {}) {
    const permission = askId.startsWith("per_");
    // a dismissed question is cancelled with the box's call (`session.form.cancel`): without a message the engine interrupts the turn,
    // with one the turn goes on. The caller's message is passed on, none is added. A dismissed permission is refused.
    if (value?.dismissed && !permission) {
      const query = value.message === undefined ? "" : `?message=${enc(value.message)}`;
      try {
        await call("DELETE", `/api/session/${enc(sid)}/form/${enc(askId)}${query}`, { signal });
      } catch (e) {
        if (e.status !== 409 && e.status !== 404) throw e; // already closed: nothing is waiting on it
      }
      return;
    }
    const given = value?.dismissed ? "reject" : value;
    const path = permission ? `permission/${enc(askId)}/reply` : `form/${enc(askId)}/reply`;
    const body = permission ? (typeof given === "string" ? { decision: given } : given) : { answer: given?.answer ?? given };
    try {
      await call("POST", `/api/session/${enc(sid)}/${path}`, { signal, body });
    } catch (e) {
      if (e.status !== 409) throw e; // already answered: the engine has it
    }
  }

  async function abort(sid, { signal } = {}) {
    await call("POST", `/api/session/${enc(sid)}/interrupt?resume=false`, { signal });
  }

  /** Talk to an engine somebody else runs (attached.mjs): where it is and its password. */
  function use(connection) {
    at = connection;
  }
  const ping = async () => void (await call("GET", "/api/plugin", { timeoutMs: 5000 }));

  async function pages(path, signal) {
    const all = [];
    let cursor = null;
    do {
      // (the cursor carries the order and the filter of the first page, which may not be repeated)
      const query = cursor ? `${path.split("?")[0]}?limit=${pageSize}&cursor=${enc(cursor)}` : `${path}&limit=${pageSize}`;
      const res = await call("GET", query, { signal });
      if (!Array.isArray(res?.data)) throw new Error(`engine GET ${path}: unexpected answer`);
      all.push(...res.data);
      cursor = res.data.length === pageSize ? (res.cursor?.next ?? null) : null;
    } while (cursor);
    return all;
  }

  /** The records newer than the record `id`, oldest first, read newest-first down to it; null: it is not in the conversation. */
  async function newerThan(sid, id, signal) {
    const path = `/api/session/${enc(sid)}/message`;
    const newer = [];
    // (a small first page: nearly always only a record or two are new)
    for (let limit = Math.min(20, pageSize), query = `order=desc`; ; ) {
      const res = await call("GET", `${path}?limit=${limit}&${query}`, { signal });
      if (!Array.isArray(res?.data)) throw new Error(`engine GET ${path}: unexpected answer`);
      for (const record of res.data) {
        if (record.id === id) return newer.reverse();
        newer.push(record);
      }
      if (res.data.length < limit || !res.cursor?.next) return null;
      query = `cursor=${enc(res.cursor.next)}`;
      limit = pageSize;
    }
  }

  /**
   * The conversation's records with a place > `after`, oldest first. A record's place never changes: the history only grows.
   * `afterId`: the id of the record at `after`; with it only what is newer is read.
   */
  async function records(sid, { after = -1, afterId, signal } = {}) {
    if (afterId) {
      const newer = await newerThan(sid, afterId, signal);
      if (newer) return newer.map((record, i) => ({ seq: after + 1 + i, record }));
    }
    const all = await pages(`/api/session/${enc(sid)}/message?order=asc`, signal);
    return all.map((record, seq) => ({ seq, record })).slice(after + 1);
  }

  /** The session and every session below it (its subagents). */
  async function tree(sid, signal) {
    const ids = [sid];
    for (let i = 0; i < ids.length; i++) {
      for (const child of await pages(`/api/session?parentID=${enc(ids[i])}`, signal)) if (!ids.includes(child.id)) ids.push(child.id);
    }
    return ids;
  }

  /** How the conversation stands now. Throws when anything can't be read: a failed read is never "nothing there". */
  async function state(sid, { signal } = {}) {
    const [{ data: session }, sessions, active] = await Promise.all([
      call("GET", `/api/session/${enc(sid)}`, { signal }),
      tree(sid, signal),
      call("GET", "/api/session/active", { signal }),
    ]);
    if (!active?.data || typeof active.data !== "object") throw new Error("engine: unexpected list of running sessions");
    const inboxes = await Promise.all(sessions.map((id) => call("GET", `/api/session/${enc(id)}/inbox`, { signal })));
    return {
      sessions,
      active: sessions.some((id) => id in active.data),
      turnEnd: session.outcome ?? null,
      idleSince: session.time?.idle ?? null,
      inbox: inboxes.reduce((n, r) => n + r.data.filter((i) => i.type !== "move").length, 0),
      directory: session.location.directory,
    };
  }

  /** The running commands of the session and its subagents. */
  async function commands(sid, { signal } = {}) {
    const [{ data: session }, sessions] = await Promise.all([call("GET", `/api/session/${enc(sid)}`, { signal }), tree(sid, signal)]);
    const directory = session.location.directory;
    const res = await call("GET", `/api/shell?location%5Bdirectory%5D=${enc(directory)}`, { signal });
    if (!Array.isArray(res?.data)) throw new Error("engine: unexpected list of commands");
    const own = ownCommands(
      res.data.map((s) => ({ id: s.id, status: s.status, command: s.command, sessionID: s.metadata?.sessionID, startedAt: s.time?.started })),
      sessions,
    );
    for (const c of own) directories.set(c.id, directory);
    for (const c of res.data) if (c.metadata?.sessionID) owners.set(c.id, c.metadata.sessionID);
    return own;
  }

  /** Ends the command's whole process group. One that is already gone is fine. */
  async function stopCommand(id, { signal } = {}) {
    const directory = directories.get(id);
    if (!directory) throw new Error(`engine: command ${id} was never listed`);
    await call("DELETE", `/api/shell/${enc(id)}?location%5Bdirectory%5D=${enc(directory)}`, { signal });
  }

  /** What this session (not its subagents) is waiting on a person for. */
  async function asks(sid, { signal } = {}) {
    const out = [];
    for (const kind of ["permission", "question"]) {
      const res = await call("GET", `/api/session/${enc(sid)}/${kind === "permission" ? "permission" : "form"}`, { signal });
      for (const body of res.data) out.push({ askId: body.id, kind, body });
    }
    return out;
  }

  /** Whose subagent a session is, what it is called and where it works. */
  async function session(sid, { signal } = {}) {
    const { data } = await call("GET", `/api/session/${enc(sid)}`, { signal });
    return { parentId: data.parentID ?? null, title: data.title ?? null, agent: data.agent ?? null, directory: data.location?.directory ?? null };
  }

  /**
   * The commands of these sessions that a dead engine left running: nothing lists them any more, but the engine marks every command's
   * environment with its session. Their process groups are killed. Linux only (`/proc`). → how many groups.
   */
  async function reapOrphans(sessionIds) {
    if (process.platform !== "linux") return 0;
    const wanted = new Set(sessionIds.map((id) => `OPENCODE_SESSION_ID=${id}`));
    const groupOf = async (pid) => {
      const stat = await readFile(`/proc/${pid}/stat`, "utf8");
      return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[2]);
    };
    const own = await groupOf("self");
    const groups = new Set();
    for (const pid of await readdir("/proc")) {
      if (!/^\d+$/.test(pid)) continue;
      try {
        if (!(await readFile(`/proc/${pid}/environ`, "utf8")).split("\0").some((v) => wanted.has(v))) continue;
        const group = await groupOf(pid);
        if (group > 1 && group !== own) groups.add(group);
      } catch (e) {
        if (!["ENOENT", "ESRCH", "EACCES", "EPERM"].includes(e.code)) throw e; // gone, or another user's
      }
    }
    for (const group of groups) {
      try {
        process.kill(-group, "SIGKILL");
      } catch (e) {
        if (e.code !== "ESRCH") throw e;
      }
    }
    return groups.size;
  }

  /** What the runner needs to know about one record, so it never reads the engine's shapes itself. */
  function facts(record) {
    const assistant = record.type === "assistant";
    const complete = !assistant || record.time?.completed != null;
    const t = record.tokens;
    return {
      final: complete,
      /** Is block `n` (1-based) of the content settled? */
      blockFinal: (n) => {
        const b = record.content?.[n - 1];
        return complete || (b?.type === "tool" ? b.state?.status === "completed" || b.state?.status === "error" : n < (record.content?.length ?? 0));
      },
      /** A finished model step: its model and what it used. */
      step:
        assistant && complete && t
          ? {
              at: record.time?.created,
              model: record.model ? `${record.model.providerID}/${record.model.id}` : "unknown",
              tokens: { input: t.input ?? 0, output: t.output ?? 0, reasoning: t.reasoning ?? 0, cacheRead: t.cache?.read ?? 0, cacheWrite: t.cache?.write ?? 0 },
              usd: typeof record.cost === "number" ? record.cost : null,
            }
          : null,
      text: assistant ? (record.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("\n") : "",
      error: record.error ? `${record.error.type}: ${record.error.message}` : null,
    };
  }

  /** One engine event in the runner's words; null: nothing it acts on. */
  function normalise(raw) {
    const d = raw.data ?? {};
    const type = raw.type ?? "";
    const base = { sessionId: d.sessionID ?? d.form?.sessionID ?? d.info?.metadata?.sessionID ?? null, at: raw.created ?? null, raw };
    const messageId = d.assistantMessageID;
    if (type === "session.created" && d.parentID) return { ...base, kind: "child", parentId: d.parentID };
    if (type.startsWith("shell.")) {
      const id = d.info?.id ?? d.id;
      if (id && base.sessionId) owners.set(id, base.sessionId);
      return { ...base, sessionId: base.sessionId ?? owners.get(id) ?? null, kind: "shell" };
    }
    if (!base.sessionId) return null;
    // `waits`: from here the engine waits for the model (a step is announced only when the model's first token is in)
    if (type === "session.execution.started") return { ...base, kind: "status", state: "busy", waits: true };
    if (type === "session.inbox.delivered" || type === "session.step.ended") return { ...base, kind: "other", waits: true };
    const end = /^session\.execution\.(succeeded|failed|interrupted)$/.exec(type)?.[1];
    if (end) return { ...base, kind: "status", state: end === "failed" ? "error" : "idle", outcome: end };
    if (type === "session.retry.scheduled") return { ...base, kind: "retry", messageId, attempt: d.attempt, error: d.error ? { type: d.error.type, status: d.error.status, message: d.error.message } : null };
    if (type === "session.step.started") return { ...base, kind: "step", messageId };
    if (type === "session.text.delta" || type === "session.reasoning.delta" || type === "session.tool.input.started") return { ...base, kind: "output", messageId, callId: d.id };
    if (type === "session.tool.called") return { ...base, kind: "toolStarted", callId: d.id, input: d.input };
    if (type === "session.tool.progress") return { ...base, kind: "toolOutput", callId: d.id };
    if (type === "session.tool.success" || type === "session.tool.failed") return { ...base, kind: "toolEnded", callId: d.id };
    if (type === "permission.asked" || type === "form.created") return { ...base, kind: "ask" };
    return { ...base, kind: "other" };
  }

  /**
   * Every event of the engine, normalised, until `stop()`. A dropped stream is opened again and announced as `reconnected`: events may
   * have been missed. `ready` resolves when the first stream is open.
   */
  function events(fn) {
    const controller = new AbortController();
    let opened;
    const ready = new Promise((r) => (opened = r));
    let connects = 0;
    void (async () => {
      while (!controller.signal.aborted) {
        try {
          if (!at) throw new Error("not started");
          const res = await fetch(`${at.url}/api/event`, {
            signal: controller.signal,
            headers: { authorization: `Basic ${Buffer.from(`opencode:${at.password}`).toString("base64")}`, accept: "text/event-stream" },
          });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          if (connects++) fn({ kind: "reconnected", sessionId: null, raw: null });
          opened();
          const dec = new TextDecoder();
          let buf = "";
          for await (const chunk of res.body) {
            buf += dec.decode(chunk, { stream: true });
            let i;
            while ((i = buf.indexOf("\n\n")) >= 0) {
              const data = buf.slice(0, i).split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trimStart()).join("\n");
              buf = buf.slice(i + 2);
              if (!data) continue;
              const e = normalise(JSON.parse(data));
              if (e) fn(e);
            }
          }
        } catch (e) {
          if (!controller.signal.aborted) log(`engine events: ${e.message}`);
        }
        if (!controller.signal.aborted) await sleep(500);
      }
    })();
    return { ready, stop: () => controller.abort() };
  }

  return { info, logFile, use, ping, start, attach, alive, running, stop, kill, createSession, session, prompt, answer, abort, records, state, commands, stopCommand, reapOrphans, asks, facts, normalise, events };
}

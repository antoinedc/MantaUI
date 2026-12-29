// The Manta tools a task on a machine may use (decision D5: they run here, for that task only). Deny by default: a route is listed or it
// is refused. From the request only the listed arguments are taken; who is asking (session, folder) is written in from the run,
// never read from what the machine sent. A refusal is an ordinary answer with a sentence the model can act on.
import { stat } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { outboxRoot } from "../../shared/paths.mjs";
import { isArchitectRun } from "../../shared/workerProtocol/knows.mjs";
import { fileArg } from "../../worker/toolFileArgs.mjs";
import { ATTEMPT_BYTES, bucket } from "./limits.mjs";

const CALL = ["messageID", "callID"]; // the running tool call: the server checks it against the stored conversation
const SESSION = { identity: ["sessionID"] };

const get = (args, extra = SESSION) => ({ method: "GET", args, ...extra });
const post = (args, extra = SESSION) => ({ method: "POST", args, ...extra });
const tracker = (args) => post([...CALL, ...args]);
const research = (args) => post([...CALL, ...args]);
/** Only a run of the Architect: the agent the box started it as (a routine's rules allow every tool by name). The server checks its task again. */
const architect = (args, more) => ({ ...post([...CALL, ...args]), architect: true, ...more });

export const ALLOWED = Object.freeze({
  "/api/progress": post(["label", "step", "total", "state", "detail", "milestone"]), // no `sinks`: the card only, never a notification
  "/api/requests/context": get([...CALL, "cursor"]),
  "/api/requests/report": post([...CALL, "text", "label", "codeVersionId", "refersTo"]), // no requestId: a task reports on its own
  "/api/tracker/file": tracker(["title", "why", "parent", "notBefore", "dedupeKey", "suggestLabels", "suggestPriority", "serious", "ask"]), // no `project`: the box takes it from the task, and refuses an argument the call didn't have
  "/api/tracker/read": tracker(["item", "state", "includeHidden", "cursor"]),
  "/api/tracker/suggest": tracker(["item", "labels", "priority", "note"]),
  "/api/tracker/comment": tracker(["item", "text"]),
  "/api/tracker/label": tracker(["item", "note", "add", "remove", "next"]),
  "/api/tracker/set": tracker(["item", "priority", "owner", "state", "reason", "mergeInto", "ask", "undoSettle"]), // no `project`: no moving
  "/api/knowledge/search": get(["query", "scope", "sources", "limit"]),
  "/api/knowledge/page": get(["ref"]),
  "/api/knowledge/briefing": get(["assistantMessages"], { identity: ["sessionID", "directory"] }),
  "/api/knowledge/briefing/ack": post(["token"]),
  "/api/knowledge/briefing/reset": post([]),
  "/api/research/fetch": research(["url", "question", "startSeconds", "endSeconds"]),
  "/api/research/read": research(["sourceId", "offset"]),
  "/api/research/search": research(["source", "query", "days"]),
  "/api/research-library/find": research(["query"]),
  "/api/research-library/save": research(["topic", "summary", "findings", "shelfLifeDays", "shelfLifeWhy", "shelfLifeVerified", "scope", "keep"]),
  "/api/research/outside-check": post(["tool", "input"]),
  "/api/artifacts/deliver": post([...CALL, "kind", "title", "body", "url", "path", "for_user", "changes"]),
  "/api/outbox/push": post([...CALL, "filePath", "ttlHours", "notify"]),
  "/api/media": post(["messageID", "action", "data", "sourcePath", "filename", "kind", "width", "height", "aspectRatio", "count", "title", "path", "handle"]),
  "/api/widgets": post(["messageID", "html", "title", "width", "height", "aspectRatio", "ttlHours"]),
  "/api/serve-page": [post([...CALL, "subdomain", "filePath", "ttlHours"]), get([], { identity: [] }), { method: "DELETE", args: ["subdomain"], identity: [] }],
  "/api/plan-render": post(["file"]),
  "/api/agent/publish": post([...CALL, "title", "body"]),
  "/api/agent/fetch": post(CALL),
  "/api/agent/merge": post([...CALL, "number", "commit", "whenChecksPass", "method"]),
  "/api/agent/merge-command": post(["command"]),
  "/api/agent/command-check": post(["tool", "command"]),
  "/api/agent/question-withdraw": post([...CALL, "id", "reason", "note", "replacedBy", "restore"]),
  "/api/routines/report": post(["outcome", "title", "summary", "body", "memory", "items", "escalate", "needsBox"]), // the run's own routine: its session says which
  "/api/secrets": { ...get([]), tool: "secrets_list" },
  "/api/secrets/provide": { ...post(["key"]), tool: "secrets_provide" },
  "/api/agents/tool-set": get([]),
  "/api/agents/read": architect(["agent"]),
  "/api/agents/skills-installed": architect([]),
  "/api/agents/propose": architect(["action", "draft", "summary", "evidence", "admission", "fitCheck", "problem", "trial", "agent", "baseHash", "skillSearch"]),
  "/api/agents/trial": architect(["action", "agent", "baseHash", "draft", "cases"]),
  "/api/agents/trial-wait": architect(["trialId"], { fixed: { mostMs: 45_000 } }), // (answers before the call here is given up)
  "/api/agents/trial-read": architect(["trialId", "case", "offset"]),
  "/api/model-list": { ...get([], { identity: [] }), architect: true }, // the models a draft may name (read-only)
  "/api/optimizer/policy": get([], { identity: ["sessionID", "directory"] }),
  "/api/optimizer/constraints": get([]),
  "/api/optimizer/prices": get([], { identity: [] }),
});

/** The allowed route for this method and path, or null. */
export const routeOf = (path, method) => (Object.hasOwn(ALLOWED, path) ? ([ALLOWED[path]].flat().find((r) => r.method === method) ?? null) : null);

/** Questions the add-ons ask on their own that have one answer for a task, so the server isn't asked. */
const FIXED = Object.freeze({
  "/api/agents/lead-brief": { text: "" },
  "/api/agents/running-work": { text: "" },
  "/api/topics/lead/turn-context": { text: "" },
  "/api/tracker/notes": { text: "" },
  "/api/handoff/result-wake": { verdict: "run" },
});

const REFUSALS = [
  [/^\/api\/delegate(\/|$)/, "A task on its own machine can't start other tasks."],
  [/^\/api\/routines(\/|$)/, "A task on its own machine can't manage routines."],
];
const BOX = "That controls the box, which a task on its own machine can't do.";
const NOT_ITS_TOOL = "This task has no tool for that.";
const NO_SECRET_FILES = "This task's machine runs an older version of Manta that can't receive secret files, so no secret can be given to it there.";
/** Do the run's rules (the machine's form, last match wins) let it call `tool`? */
const allows = (run, tool) => (run.params.session?.ruleset ?? []).findLast((r) => [tool, "*"].includes(r.action) && ["*", "**"].includes(r.resource))?.effect === "allow";


const answer = (status, body) => ({ status, body });
const refusal = (sentence, status = 403) => answer(status, { ok: false, error: sentence, message: sentence });
const refuseRoute = (path) => refusal(REFUSALS.find(([re]) => re.test(path))?.[1] ?? BOX);

/** The routes that write or list hosted pages: the server is told whose pages the call covers. */
const HOSTS_PAGES = ["/api/serve-page", "/api/plan-render"];

const TOOL_LIMITS = Object.freeze({ perSecond: 5, burst: 30, atOnce: 8, timeoutMs: 55_000, perAttempt: 5000 });

/**
 * `forward({ method, path, payload, signal, runKey }) → { status, body }` runs an allowed call on the server (unit F wires it to the
 * server's own routes). `directoryOf(run)` is the run's folder on the box. `attemptBytes`: what an attempt may send, the files its calls
 * use included. → { callTool }, the coordinator core's `host.callTool`.
 */
export function createToolHost({ store, forward, directoryOf = (run) => run.params.workdir?.localPath ?? "", limits = TOOL_LIMITS, now = Date.now, files, attemptBytes = ATTEMPT_BYTES }) {
  const busy = new Map();
  const usage = (key) => {
    if (!busy.has(key)) busy.set(key, { rate: bucket({ rate: limits.perSecond, burst: limits.burst, now }), open: 0 });
    return busy.get(key);
  };

  /** The sessions of the run's conversations: its own and its subagents'. */
  function sessionsOf(convId) {
    const [root] = convId.split("/");
    return store.convs().filter((c) => c.id === root || c.id.startsWith(`${root}/`)).map((c) => c.sessionId);
  }

  async function callTool({ workerId, runKey, convId, method, path, payload }) {
    const run = runKey ? store.getRun(runKey) : null;
    const conv = store.getConv(convId);
    const holds = run && conv?.runKey === runKey && ["assigned", "running"].includes(run.run.status) && (workerId === undefined || run.workerId === workerId);
    if (!holds) return refusal("This machine no longer holds a running task, so it can't use Manta's tools.");

    const [pathname, query = ""] = String(path).split(/\?(.*)/s);
    // the check before a shell command is neither counted (sqliteStore.mjs) nor refused for the task's number of calls
    if (pathname !== "/api/agent/command-check" && store.quota(runKey).calls > limits.perAttempt) return refusal(`This task has used all ${limits.perAttempt} of its tool calls; finish with what you have.`, 429);

    if (method === "GET" && Object.hasOwn(FIXED, pathname)) return answer(200, FIXED[pathname]);
    const route = routeOf(pathname, method);
    if (!route) return refuseRoute(pathname);
    if (route.tool && !allows(run, route.tool)) return refusal(NOT_ITS_TOOL);
    if (route.architect && !isArchitectRun(run.params)) return refusal(NOT_ITS_TOOL);
    // the answer would name a file only a worker that knows `secrets` brings to its machine (knows.mjs)
    if (route.tool === "secrets_provide" && !store.getWorker(run.workerId)?.knows?.includes("secrets")) return refusal(NO_SECRET_FILES);

    const sent = method !== "POST" ? Object.fromEntries(new URLSearchParams(query)) : payload;
    if (!sent || typeof sent !== "object" || Array.isArray(sent)) return refusal("That call has no usable arguments.", 400);
    const args = {};
    for (const name of route.args) {
      if (!Object.hasOwn(sent, name)) continue;
      if (CALL.includes(name) && !(typeof sent[name] === "string" && sent[name].length <= 256)) continue;
      args[name] = sent[name];
    }
    const own = { sessionID: conv.conv.open.sessionId, directory: directoryOf(run) };
    for (const name of route.identity) args[name] = own[name];
    Object.assign(args, route.fixed);

    // (a copy the box itself made for this conversation, as `media_save` answers with, is the box's own to read again)
    const inOwnOutbox = (p) => typeof p === "string" && isAbsolute(p) && dirname(resolve(p)) === join(outboxRoot(), own.sessionID);
    let file;
    const arg = method === "POST" ? fileArg(pathname, args) : null;
    if (arg && args[arg] !== undefined && args[arg] !== "" && !(sent.mantaFile === undefined && inOwnOutbox(args[arg]))) {
      if (pathname === "/api/media" && args.action === "save" && args.data) return refusal('Pass exactly one of "data" (base64) or "sourcePath", not both.', 400);
      file = await files?.take(runKey, sent.mantaFile, args[arg]);
      if (!file) return refusal(sent.mantaFile === undefined ? `No file at "${args[arg]}".` : "That file didn't arrive from this task's machine; nothing was done. Try again.", 400);
    }

    // each use of a file may make the server keep a copy of it
    const used = file ?? (arg && inOwnOutbox(args[arg]) ? args[arg] : null);
    const size = used ? await stat(used).then((s) => s.size, () => 0) : 0; // gone: the server says so

    const u = usage(runKey);
    if (u.open >= limits.atOnce || !u.rate.take(1)) return refusal("Too many tool calls at once from this task; wait a moment.", 429);
    if (size) {
      if (store.quota(runKey).bytes + size > attemptBytes) return refusal("With this file the task would send more than a task can; nothing was done.", 429);
      store.spend(runKey, size);
      store.flush();
    }
    u.open += 1;
    const stop = new AbortController();
    const timer = setTimeout(() => stop.abort(), limits.timeoutMs);
    try {
      const call =
        method === "POST"
          ? { method, path: pathname, payload: args, ...(file ? { file } : {}) }
          : { method, path: `${pathname}?${new URLSearchParams(Object.entries(args).map(([k, v]) => [k, String(v)]))}`, payload: undefined };
      const r = await Promise.race([
        forward({ ...call, signal: stop.signal, runKey, ...(HOSTS_PAGES.includes(pathname) ? { sessions: sessionsOf(convId) } : {}) }),
        new Promise((resolve) => stop.signal.addEventListener("abort", () => resolve(refusal("Manta didn't answer in time; check whether it took effect before doing it again.", 504)))),
      ]);
      return r;
    } finally {
      clearTimeout(timer);
      u.open -= 1;
    }
  }

  return { callTool };
}

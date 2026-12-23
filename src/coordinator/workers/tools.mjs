// The Manta tools a task on a machine may use (decision D5: they run here, for that task only). Deny by default: a route is listed or it
// is refused. From the request only the listed arguments are taken; who is asking (session, project, folder) is written in from the run,
// never read from what the machine sent. A refusal is an ordinary answer with a sentence the model can act on.
import { bucket } from "./limits.mjs";

const CALL = ["messageID", "callID"]; // the running tool call: the server checks it against the stored conversation
const SESSION = { identity: ["sessionID"] };
const PROJECT = { identity: ["sessionID", "project"] };

const get = (args, extra = SESSION) => ({ method: "GET", args, ...extra });
const post = (args, extra = SESSION) => ({ method: "POST", args, ...extra });
const tracker = (args, extra) => post([...CALL, ...args], extra);
const research = (args) => post([...CALL, ...args]);

export const ALLOWED = Object.freeze({
  "/api/progress": post(["label", "step", "total", "state", "detail", "milestone"]), // no `sinks`: the card only, never a notification
  "/api/requests/context": get([...CALL, "cursor"]),
  "/api/requests/report": post([...CALL, "text", "label", "codeVersionId", "refersTo"]), // no requestId: a task reports on its own
  "/api/tracker/file": tracker(["title", "why", "parent", "notBefore", "dedupeKey", "suggestLabels", "suggestPriority"], PROJECT),
  "/api/tracker/read": tracker(["item", "state", "includeHidden", "cursor"], PROJECT),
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
  "/api/artifacts/deliver": post([...CALL, "kind", "title", "body", "url", "for_user"]),
  "/api/agent/publish": post([...CALL, "title", "body"]),
  "/api/agent/fetch": post(CALL),
  "/api/agent/merge": post([...CALL, "number", "commit", "whenChecksPass", "method"]),
  "/api/agent/merge-command": post(["command"]),
  "/api/agents/tool-set": get([]),
  "/api/optimizer/policy": get([], { identity: ["sessionID", "directory"] }),
  "/api/optimizer/constraints": get([]),
  "/api/optimizer/prices": get([], { identity: [] }),
});

/** Questions the add-ons ask on their own that have one answer for a task, so the server isn't asked. */
const FIXED = Object.freeze({
  "/api/agents/lead-brief": { text: "" },
  "/api/agents/running-work": { text: "" },
  "/api/topics/lead/turn-context": { text: "" },
  "/api/tracker/notes": { text: "" },
  "/api/handoff/result-wake": { verdict: "run" },
});

const REFUSALS = [
  [/^\/api\/secrets(\/|$)/, "Secrets stay on the box: a task on its own machine can't read them."],
  [/^\/api\/(outbox|media)(\/|$)/, "Sending files to the user isn't possible from a task's machine yet. Put the result in your final message, or deliver it as text or a report."],
  [/^\/api\/(serve-page|widgets|plan-render)(\/|$)/, "Pages can't be hosted from a task's machine. Deliver a report instead."],
  [/^\/api\/delegate(\/|$)/, "A task on its own machine can't start other tasks."],
  [/^\/api\/routines(\/|$)/, "A task on its own machine can't manage routines."],
  [/^\/api\/resource-snapshot$/, "The box's resources are not this machine's: use `free -h` and `df -h` here."],
];
const BOX = "That controls the box, which a task on its own machine can't do.";

const DELIVERABLE = ["text", "report", "link"];
const answer = (status, body) => ({ status, body });
const refusal = (sentence, status = 403) => answer(status, { ok: false, error: sentence, message: sentence });
const refuseRoute = (path) => refusal(REFUSALS.find(([re]) => re.test(path))?.[1] ?? BOX);

const TOOL_LIMITS = Object.freeze({ perSecond: 5, burst: 30, atOnce: 8, timeoutMs: 55_000, perAttempt: 5000 });

/**
 * `forward({ method, path, payload, signal, runKey }) → { status, body }` runs an allowed call on the server (unit F wires it to the
 * server's own routes). `directoryOf(run)` is the run's folder on the box. → { callTool }, the coordinator core's `host.callTool`.
 */
export function createToolHost({ store, forward, directoryOf = (run) => run.params.workdir?.localPath ?? "", limits = TOOL_LIMITS, now = Date.now }) {
  const busy = new Map();
  const usage = (key) => {
    if (!busy.has(key)) busy.set(key, { rate: bucket({ rate: limits.perSecond, burst: limits.burst, now }), open: 0 });
    return busy.get(key);
  };

  async function callTool({ workerId, runKey, convId, method, path, payload }) {
    const run = runKey ? store.getRun(runKey) : null;
    const conv = store.getConv(convId);
    const holds = run && conv?.runKey === runKey && ["assigned", "running"].includes(run.run.status) && (workerId === undefined || run.workerId === workerId);
    if (!holds) return refusal("This machine no longer holds a running task, so it can't use Manta's tools.");

    if (store.quota(runKey).calls > limits.perAttempt) return refusal(`This task has used all ${limits.perAttempt} of its tool calls; finish with what you have.`, 429);

    const [pathname, query = ""] = String(path).split(/\?(.*)/s);
    if (method === "GET" && Object.hasOwn(FIXED, pathname)) return answer(200, FIXED[pathname]);
    const route = Object.hasOwn(ALLOWED, pathname) ? ALLOWED[pathname] : null;
    if (!route || route.method !== method) return refuseRoute(pathname);

    const sent = method === "GET" ? Object.fromEntries(new URLSearchParams(query)) : payload;
    if (!sent || typeof sent !== "object" || Array.isArray(sent)) return refusal("That call has no usable arguments.", 400);
    const args = {};
    for (const name of route.args) {
      if (!Object.hasOwn(sent, name)) continue;
      if (CALL.includes(name) && !(typeof sent[name] === "string" && sent[name].length <= 256)) continue;
      args[name] = sent[name];
    }
    if (pathname === "/api/artifacts/deliver" && (!DELIVERABLE.includes(args.kind) || sent.path !== undefined))
      return refusal("From a task's machine only text, a report or a link can be delivered; files and pages can't.");
    const own = { sessionID: conv.conv.open.sessionId, project: run.params.projectId, directory: directoryOf(run) };
    for (const name of route.identity) args[name] = own[name];

    const u = usage(runKey);
    if (u.open >= limits.atOnce || !u.rate.take(1)) return refusal("Too many tool calls at once from this task; wait a moment.", 429);
    u.open += 1;
    const stop = new AbortController();
    const timer = setTimeout(() => stop.abort(), limits.timeoutMs);
    try {
      const call =
        method === "GET"
          ? { method, path: `${pathname}?${new URLSearchParams(Object.entries(args).map(([k, v]) => [k, String(v)]))}`, payload: undefined }
          : { method, path: pathname, payload: args };
      const r = await Promise.race([
        forward({ ...call, signal: stop.signal, runKey }),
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

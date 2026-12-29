// Small, additive boot seam. The core owns intake/routes; artifact registration
// remains independently owned and is never replaced by this.
import { createRequestDelivery, currentRequestLaunch, currentUntrackedLaunch, TRACKING_FIELDS } from "./delivery.mjs";
import { RequestError } from "./errors.mjs";
import { modelOfKey } from "../modelGone.mjs";

export function createDeliveryBridge(read) {
  return new Proxy({}, { get: (_target, method) => (...args) => {
    const adapter = read();
    if (!adapter) {
      // Tracking still starting never holds a launch: the work starts untracked.
      if (method === "dispatch") { const plain = { ...args[0].input }; for (const key of TRACKING_FIELDS) delete plain[key]; return args[0].launch(plain); }
      throw new RequestError("unavailable", "Request tracking is still starting. Try again", 503);
    }
    return adapter.delivery[method](...args);
  } });
}

/** The user message the calling turn answers, from the proof the delivery adapter holds for this exact call (a live tracked launch, or a retried one); null when there is none. */
function turnMessageOf(tool, body) {
  const tracked = currentRequestLaunch();
  const resumed = currentUntrackedLaunch()?.resumed;
  const proof = [tracked && { tool: tracked.tool, input: tracked.input, verified: tracked.verified }, resumed].find((p) => p?.tool === tool && p.input?.sessionID === body.sessionID && p.input.messageID === body.messageID && p.input.callID === body.callID);
  return proof?.verified?.turnMessageId ?? null;
}

export function registerRequestDelivery({ core, path, oc, delegate, agents, repositoryOf, snapshotRoot, hint = () => {}, configGet = async () => ({}), topicInChat = null, requireModel = null, now = Date.now }) {
  const delivery = createRequestDelivery({ store: core.store, path, isLed: (sessionId) => core.isLed(sessionId),
    listMessages: (id, opts) => oc.listMessages(id, opts), readJobs: () => delegate.loadRecordsStrict(),
    readChild: (sid) => oc.readSession(sid), readPrompt: (sid, mid) => oc.readMessageStrict(sid, mid), moveSession: (sid, directory) => oc.moveSession(sid, directory), repositoryOf, snapshotRoot, now });
  delivery.setOnChanged(() => hint());
  const launch = {
    agent_handoff: (body) => agents.handoff(body), agent_start_task: (body) => agents.chatStart(body),
    delegate: async (body) => {
      const moved = await agents.delegateScopeRefusal(body.sessionID);
      if (moved) return { ok: false, error: moved };
      // a job that names the topic it continues: it must be a topic of the calling chat, checked before anything starts
      let topicId;
      if (typeof body.topic === "string" && body.topic.trim()) {
        const named = topicInChat ? await topicInChat(body.sessionID, body.topic.trim()) : { ok: false, error: "Topics exist only in a project's chat with Manta." };
        if (!named.ok) return { ok: false, error: named.error };
        topicId = named.topicId;
      }
      // the model is named by the caller and checked here (spec no-auto-model §2): a refusal starts and records nothing
      const named = requireModel ? await requireModel(body.model) : null;
      if (named?.code) return { ok: false, code: named.code, error: named.error };
      const turnMessageId = turnMessageOf("delegate", body);
      const item = typeof body.item === "string" ? body.item.trim() : ""; // the item the work is for; its project is the one the job runs in (checked when the run is bound)
      return delegate.startJobWithApproval({ ...(topicId ? { topicId } : {}), ...(turnMessageId ? { turnMessageId } : {}), ...(item ? { itemRef: { item, project: null } } : {}), askRef: { ask: body.ask, now: body.now }, prompt: body.prompt, parentSessionID: body.sessionID, parentDirectory: body.directory, model: named ? modelOfKey(named.model) : body.model, effort: body.effort, subagent_type: body.subagent_type, tools: body.tools, maxDurationMinutes: body.maxDurationMinutes, ...(body.onBox === true ? { onBox: true } : {}), ...(typeof body.base === "string" && body.base.trim() ? { base: body.base.trim() } : {}), trustMode: !!(await configGet())?.chatAutoAllow, queueIfFull: true });
    },
    delegate_send: (body) => delegate.continueJob(body.id, { prompt: body.prompt, sessionID: body.sessionID, askRef: { ask: body.ask, now: body.now }, queueIfFull: true, ...(body.onBox === true ? { onBox: true } : {}) }), // (full box: in line, like a handoff's round)
  };
  // Saved code versions: temporary checkouts removed when their work is over, the one-time pinning of older snapshot directories, and
  // retention. A failure is logged and retried on the next pass; it never blocks the reconcile.
  const maintain = () => delivery.maintain().catch((e) => console.warn("[requests] code-version housekeeping failed; it will retry:", e?.message ?? e));
  let running = null;
  // Repairs launches whose outcome a restart left unknown; never starts new work on its own.
  async function reconnect() {
    if (running) return running;
    running = Promise.resolve().then(async () => {
      await delivery.reconcile({ launch });
      await maintain();
      hint();
    }).finally(() => { running = null; });
    return running;
  }
  const adapter = { supported: true, report: (body) => delivery.report(body), reconnect };
  core.registerAdapters({ delivery: adapter });
  return { delivery, adapter, reconnect, maintain, launch,
    dispatch: (tool, input) => delivery.dispatch({ tool, input, launch: launch[tool] }),
    /** A failed hand-off started again for the person (`work:run-again`): the brief it started from, as a new tracked run on `item`. */
    redispatch: ({ jobId, item }) => delivery.redispatch({ jobId, item, launch: launch.agent_handoff }),
    canRedispatch: (jobId) => delivery.canRedispatch(jobId),
    close() { delivery.close(); },
  };
}

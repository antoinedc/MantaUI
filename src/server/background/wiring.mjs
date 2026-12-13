// background/wiring.mjs — the production dependencies of the background engine, in one place so index.mjs stays a list of
// calls: the handoff admission seam for sending, opencode's strict message read for confirming, the agents engine's
// classification for "is this conversation led?", the topics engine for membership, and the existing urgent notification
// path for a delivery that failed for good. Nothing here decides anything; it only connects.

const ORIGIN_LABELS = {
  schedule: "A scheduled check",
  routine: "A scheduled routine",
  peer: "A message from another chat",
  webhook: "A webhook",
  plugin: "A plugin job's result",
  tracker: "A question from Manta",
  job: "A task's result",
};

/**
 * @param {object} d
 * @param {ReturnType<import("./store.mjs").createBackgroundStore>} d.store
 * @param {any} d.oc  opencode.mjs (readMessageFact, readSession)
 * @param {any} d.handoff  the handoff engine
 * @param {any} d.promptDelivery
 * @param {(sessionId:string)=>Promise<"led"|"not-led"|"unknown">} d.classify
 * @param {()=>any} d.topics  the topics engine the contract names (`projectChatOf`, `topicOfScheduleJob`, `topicOfJob`, `topicOfMessage`, `live`)
 * @param {(evt:object)=>void} d.publish
 * @param {(args:object)=>Promise<any>} d.fireNotify
 */
export function createBackgroundWiring({ store, oc, handoff, promptDelivery, classify, topics, publish, fireNotify }) {
  return {
    store,
    classify,
    resolveTarget: (sid) => handoff.resolveAdmissionTarget(sid),
    rootOf: (sid) => handoff.rootOf(sid),
    chainOf: (sid) => handoff.chainOf(sid),
    send: (args) => handoff.admitPrompt(args),
    sendSynthetic: (sid, body) => handoff.admitSynthetic(sid, body),
    readMessage: (sid, id) => oc.readMessageFact(sid, id),
    heldHas: (id) => handoff.hasHeldMessage(id),
    isBusy: (sid) => promptDelivery.isBusy(sid),
    noteSent: (sid) => promptDelivery.noteExternalSend(sid),
    legacyDeliver: (args) => promptDelivery.deliver(args),
    publish,
    sessionAccess: async (sid) => {
      const r = await oc.readSession(sid);
      return r.state === "found" ? "yes" : r.state === "missing" ? "no" : "unknown";
    },
    topics: {
      /** The chat's project, and the topic this input belongs to: the schedule's or the job's own topic, else the verified topic of its message, else none. */
      resolve: async ({ sessionId, schedule, synthetic, messageId }) => {
        const t = topics();
        if (!t) return null;
        const chat = await t.projectChatOf(sessionId);
        let topicId = null;
        if (schedule?.id) topicId = await t.topicOfScheduleJob(schedule.id);
        else if (synthetic?.metadata?.manta?.jobId) topicId = await t.topicOfJob(synthetic.metadata.manta.jobId);
        else if (messageId) topicId = await t.topicOfMessage(sessionId, messageId);
        if (topicId && chat) {
          // a stale or foreign match is no match: the topic must belong to THIS project chat
          const topic = t.live?.topic?.(topicId);
          const thread = topic && t.live?.threadByKey?.(topic.threadKey);
          if (!thread || thread.project !== chat.slug) topicId = null;
        } else topicId = null;
        return { topicId, project: chat?.slug ?? null };
      },
      /** Membership is recorded BEFORE the message is posted, through the one assignment seam the topics engine has. */
      assign: ({ sessionId, messageId, topicId }) => {
        const t = topics();
        if (!t?.live?.setRow) return;
        t.live.setRow({ sessionId, messageId, topicId, reason: "background" });
      },
      topicOf: (sessionId, messageId) => topics()?.topicOfMessage?.(sessionId, messageId) ?? null,
    },
    /** One urgent notification, safe text only (never the body, a path or a URL): the existing notification path, the existing session deep link. */
    notifyFailure: async (row) => {
      await fireNotify({
        message: `${ORIGIN_LABELS[row.origin] ?? "A background message"} could not be delivered to this conversation. It is kept under Background.`,
        title: "Background message not delivered",
        urgent: true,
        ...(row.orphan ? {} : { sessionID: row.session_id }),
        tag: `background-${row.id}`,
      });
    },
  };
}

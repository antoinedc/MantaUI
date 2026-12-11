// background/router.mjs — the single decision at the delivery engine's entry: is this background prompt read by a hidden session first
// (routed), or does it go into its chat as it always did?
//
// Routed: origin schedule / webhook / plugin / peer / tracker, aimed at a chat that Manta leads, in a registered project's folder.
// Not routed (they keep today's path untouched): origin routine / user / job / unknown, a target that is an agent's conversation, a job, a
// subagent, or a chat outside any project, and anything while the store is switched off.
//
// Never lose a message: a routed delivery is written to the durable queue BEFORE `route` answers. Every other case answers `null` and
// the caller sends the old way. A queue that is full, a text too large to keep, or any failure here answers `null` too (recorded as a
// fallback where it is a routed delivery that couldn't be kept).

import { randomUUID } from "node:crypto";

export const ROUTED_ORIGINS = Object.freeze(["schedule", "webhook", "plugin", "peer", "tracker"]);
export const QUEUE_MAX_PER_PROJECT = 50;
export const TEXT_MAX = 256 * 1024;

export const mintQueueId = () => `bq_${randomUUID().replaceAll("-", "")}`;

/**
 * @param {object} deps
 * @param {ReturnType<import("./store.mjs").createBackgroundStore>} deps.store
 * @param {(sessionId: string) => Promise<{ routable: boolean, project?: { slug: string, name?: string }, reason?: string }>} deps.classifyTarget
 *        The one place that decides "a chat Manta leads, in a registered project's folder". Throws / `routable:false` = not routed.
 * @param {(scheduleJobId: string) => string|null} [deps.topicOfScheduleJob]  optional (phase 3a)
 * @param {() => void} [deps.onQueued]  wakes the triage runner
 * @param {() => number} [deps.now]
 * @param {(...a: any[]) => void} [deps.warn]
 * @param {() => string} [deps.mintId]
 */
export function createBackgroundRouter({ store, classifyTarget, topicOfScheduleJob = null, onQueued = () => {}, now = Date.now, warn = console.warn, mintId = mintQueueId }) {
  /**
   * @param {{ sessionId: string, text: string, model?: object, coalesceKey?: string, origin?: string, sourceRef?: string }} args
   * @returns {Promise<null | { delivered: false, queued: true, routed: true }>}  null = not routed, send the old way
   */
  async function route({ sessionId, text, model, coalesceKey, origin, sourceRef }) {
    if (!ROUTED_ORIGINS.includes(origin)) return null;
    if (typeof sessionId !== "string" || !sessionId || typeof text !== "string") return null;
    if (store.isOff() || store.isDegraded?.()) return null;
    let target;
    try {
      target = await classifyTarget(sessionId);
    } catch (e) {
      warn("[background] couldn't classify a delivery's target; sending it the usual way:", e?.message ?? e);
      return null;
    }
    if (!target?.routable || !target.project?.slug) return null;
    const slug = target.project.slug;
    if (Buffer.byteLength(text) > TEXT_MAX) return null; // too large to keep a durable copy of: the old path, untouched

    // A repeating sender's newer firing replaces its own waiting one (same rule as the delivery engine's coalescing); the replaced firing
    // still ends in one recorded outcome, so one item per firing holds.
    const same = coalesceKey ? store.findQueuedByKey(sessionId, coalesceKey) : null;
    if (same) {
      const id = mintId();
      if (!store.enqueue({ id, projectSlug: slug, targetSessionId: sessionId, origin, sourceRef, text, model, coalesceKey, topicId: topicOf(origin, sourceRef), enqueuedAt: now() })) return null;
      // the newer firing takes the older one's place; the older one is closed as superseded
      store.updateQueue(same.id, { state: "running" }); // keep the runner away while it is closed
      store.recordItem({ queueId: same.id, action: "quiet", summary: "replaced by a newer check-in before it was read", reason: "superseded" });
      onQueued();
      return { delivered: false, queued: true, routed: true, coalesced: true };
    }

    if (store.countOpen(slug) >= QUEUE_MAX_PER_PROJECT) {
      warn(`[background] ${slug}: ${QUEUE_MAX_PER_PROJECT} messages already wait for reading; delivering this one into its chat`);
      recordFallbackNow({ slug, sessionId, origin, sourceRef, text, model, coalesceKey, reason: "queue full" });
      return null;
    }
    const id = mintId();
    if (!store.enqueue({ id, projectSlug: slug, targetSessionId: sessionId, origin, sourceRef, text, model, coalesceKey, topicId: topicOf(origin, sourceRef), enqueuedAt: now() })) return null;
    onQueued();
    return { delivered: false, queued: true, routed: true };
  }

  function topicOf(origin, sourceRef) {
    if (origin !== "schedule" || !sourceRef || typeof topicOfScheduleJob !== "function") return null;
    try {
      return topicOfScheduleJob(sourceRef) ?? null;
    } catch {
      return null;
    }
  }

  /** The delivery goes the old way, and the record says why. */
  function recordFallbackNow({ slug, sessionId, origin, sourceRef, text, model, coalesceKey, reason }) {
    try {
      const id = mintId();
      if (store.enqueue({ id, projectSlug: slug, targetSessionId: sessionId, origin, sourceRef, text: text.slice(0, 2000), model, coalesceKey, topicId: null, enqueuedAt: now() })) {
        store.recordItem({ queueId: id, action: "fallback", reason, summary: null });
      }
    } catch (e) {
      warn("[background] couldn't record a fallback:", e?.message ?? e);
    }
  }

  return { route };
}

// background/triage.mjs — the hidden-session reader of one background message, and the durable queue that feeds it.
//
// One queue row at a time per project, two box-wide. For each: a fresh hidden session in the project's folder (internal marker, the target
// chat's agent / model / permission rules with `question` denied) is sent ONE prompt, and exactly one `bg_*` tool call decides the outcome
// (decisions.mjs). The session is deleted afterwards (kept 24 h when the run ended in a fallback). Any failure of this path falls back to
// today's delivery into the chat, recorded with the reason; a restart re-queues a run once, then falls back.

import { randomUUID } from "node:crypto";
import { permissionKeyToV2 } from "../../shared/opencodeV2.mjs";
import { isPlanAgent } from "../../shared/planMode.mjs";
import { withInternalMarker } from "../internalSessionMarker.mjs";
import { clip, stableMessageId } from "./liveCard.mjs";

export const MAX_PER_PROJECT = 1;
export const MAX_BOX = 2;
export const MAX_ATTEMPTS = 2;
export const TRIAGE_TIMEOUT_MS = 10 * 60 * 1000;
export const DECIDED_GRACE_MS = 20_000;
export const KEEP_FALLBACK_SESSION_MS = 24 * 60 * 60 * 1000;
export const BRIEF_MAX_BYTES = 2048;
const POLL_MS = 15_000;

export const mintTriageSessionId = () => `ses_${randomUUID().replaceAll("-", "")}`;

const TRIAGE_INSTRUCTION = [
  "You are reading a background message for the founder's project. The founder did not write it and is not waiting on you right now.",
  "If the message asks for a check, do the check. Then decide with exactly ONE tool call. Quiet is the default: the founder is interrupted only for what they need to know or decide.",
  "- bg_quiet: nothing here needs the founder. A routine run that finished normally, a check that found no change, and a log with nothing failed are all quiet.",
  "- bg_card: progress on a repeating check-in (set news to true only when the status changed since the last check).",
  "- bg_tell: something the founder would want to know: a finished outcome they asked for, a failure that changes their plans, a reminder they asked for, or a check that cannot run here because a tool is missing or denied (say which, in one sentence).",
  "- bg_ask: a decision only the founder can make.",
  "Never paste the raw message; say it in one or two plain sentences. Do not ask the founder anything yourself.",
].join("\n");

/** What the message is, in plain words. */
export function describeSource({ origin, sourceRef, scheduleJob }) {
  switch (origin) {
    case "schedule":
      return scheduleJob?.cron ? `Scheduled check-in (cron ${scheduleJob.cron}${scheduleJob.recurring === false ? ", one time" : ", repeating"})` : "Scheduled check-in";
    case "webhook":
      return "Webhook delivery";
    case "plugin":
      return "A plugin job finished";
    case "peer":
      return "A message from another session";
    case "tracker":
      return "A message from the tracker";
    default:
      return "Background message";
  }
}

/** The topic brief as plain lines, at most BRIEF_MAX_BYTES. */
export function formatBrief(brief) {
  if (!brief || typeof brief !== "object") return "";
  const lines = [];
  if (brief.title) lines.push(`Topic: ${brief.title}${brief.status ? ` (${brief.status})` : ""}`);
  if (brief.asked) lines.push(`Asked: ${brief.asked}`);
  if (brief.whereItStood) lines.push(`Where it stands: ${brief.whereItStood}`);
  if (Array.isArray(brief.openWork) && brief.openWork.length) lines.push(`Open work: ${brief.openWork.join("; ")}`);
  if (Array.isArray(brief.links) && brief.links.length) lines.push(`Links: ${brief.links.map((l) => l?.url ?? l?.label ?? "").filter(Boolean).join(", ")}`);
  let text = lines.join("\n");
  while (Buffer.byteLength(text) > BRIEF_MAX_BYTES) text = text.slice(0, Math.floor(text.length * 0.9));
  return text;
}

/** The one prompt a triage session gets. */
export function buildTriagePrompt({ row, scheduleJob, brief, card }) {
  const parts = [TRIAGE_INSTRUCTION, "", `Source: ${describeSource({ origin: row.origin, sourceRef: row.sourceRef, scheduleJob })}`, "", "Message:", row.text];
  const b = formatBrief(brief);
  if (b) parts.push("", b);
  if (card && card.endedAt == null) {
    parts.push("", `Live card: watching "${card.watched}". Last status: "${card.status}" (checked ${new Date(card.checkedAt).toISOString()}).`);
  }
  return parts.join("\n");
}

export const REPROMPT_TEXT = "Decide now with one of the four tools: bg_quiet, bg_card, bg_tell or bg_ask.";

/**
 * @param {object} deps
 * @param {ReturnType<import("./store.mjs").createBackgroundStore>} deps.store
 * @param {{ createSession: Function, sendPrompt: Function, deleteSessionRaw: Function, abortSession?: Function }} deps.oc
 * @param {(sessionId: string) => Promise<{ routable: boolean, project?: {slug:string,name?:string}, directory?: string, agent?: string|null, model?: {providerID:string, id:string, variant?:string}|null, permissions?: object[] }>} deps.classifyTarget
 * @param {(args: object) => Promise<any>} deps.deliverFallback  today's delivery (with `noRoute`)
 * @param {(topicId: string) => object|null} [deps.topicBrief]
 * @param {(scheduleJobId: string) => Promise<{cron?:string, recurring?:boolean, disabled?:boolean}|null>|{cron?:string, recurring?:boolean}|null} [deps.scheduleJob]
 * @param {(sessionId: string) => Promise<{input:number, output:number}|null>} [deps.readUsage]
 * @param {(sessionId: string) => Promise<boolean>} [deps.isSessionActive]
 */
export function createTriageRunner({
  store,
  oc,
  classifyTarget,
  deliverFallback,
  topicBrief = null,
  scheduleJob = null,
  readUsage = null,
  isSessionActive = null,
  now = Date.now,
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (h) => clearTimeout(h),
  mintSessionId = mintTriageSessionId,
  timeoutMs = TRIAGE_TIMEOUT_MS,
  maxPerProject = MAX_PER_PROJECT,
  maxBox = MAX_BOX,
  maxAttempts = MAX_ATTEMPTS,
  log = console,
  onSettled = () => {},
}) {
  /** queueId → { projectSlug, sessionId, waiter, timer, poll, effectError } */
  const active = new Map();
  const bySession = new Map();
  const tracked = new Set();
  let pumping = false;

  const warn = (...a) => log.warn?.(...a);

  function ownsSession(sessionId) {
    return bySession.has(sessionId);
  }

  // ---- waiting for a turn to end --------------------------------------------------------------------------------
  function endWait(entry, outcome) {
    const w = entry.waiter;
    if (!w) return;
    entry.waiter = null;
    if (entry.timer) clearTimer(entry.timer);
    if (entry.poll) clearTimer(entry.poll);
    if (entry.grace) clearTimer(entry.grace);
    entry.timer = entry.poll = entry.grace = null;
    w(outcome);
  }
  function startWait(entry) {
    return new Promise((resolve) => {
      entry.waiter = resolve;
      entry.timer = setTimer(() => endWait(entry, "timeout"), timeoutMs);
      entry.timer?.unref?.();
      if (typeof isSessionActive === "function") {
        const sentAt = now();
        const tick = () => {
          if (!entry.waiter) return;
          Promise.resolve(isSessionActive(entry.sessionId))
            .then((activeNow) => {
              if (entry.waiter && activeNow === false && now() - sentAt > POLL_MS) endWait(entry, "idle");
            })
            .catch(() => {})
            .finally(() => {
              if (entry.waiter) {
                entry.poll = setTimer(tick, POLL_MS);
                entry.poll?.unref?.();
              }
            });
        };
        entry.poll = setTimer(tick, POLL_MS);
        entry.poll?.unref?.();
      }
    });
  }

  /** The pump feeds every raw opencode event here. */
  function observeRaw(raw) {
    const type = raw?.type;
    // only the three ends of a turn: `session.execution.started` (and any future progress event) must not end the wait
    if (type !== "session.execution.succeeded" && type !== "session.execution.failed" && type !== "session.execution.interrupted") return;
    const sid = raw.data?.sessionID;
    const queueId = typeof sid === "string" ? bySession.get(sid) : null;
    if (!queueId) return;
    const entry = active.get(queueId);
    if (entry) endWait(entry, type.slice("session.execution.".length));
  }

  /**
   * A decision tool recorded this item. The model's closing words after the tool result cost almost nothing and are what writes the run's
   * token usage onto its last message, so the run gets a short grace to end by itself, then is stopped.
   */
  function notifyDecided(queueId) {
    const entry = active.get(queueId);
    if (!entry || !entry.waiter || entry.grace) return;
    entry.grace = setTimer(() => endWait(entry, "decided"), DECIDED_GRACE_MS);
    entry.grace?.unref?.();
  }
  /** A decision tool's effect failed (couldn't post): if nothing else decides, the run falls back instead of reading as "quiet". */
  function noteEffectError(queueId, message) {
    const entry = active.get(queueId);
    if (entry) entry.effectError = message;
  }

  // ---- the run --------------------------------------------------------------------------------------------------
  async function cleanupSession(row, sessionId, { keepMs = 0 } = {}) {
    if (!sessionId) return;
    try {
      await oc.abortSession?.(sessionId);
    } catch {
      /* it may already be idle or gone */
    }
    if (keepMs > 0) {
      store.updateQueue(row.id, { sessionDeleteAfter: now() + keepMs });
      return;
    }
    try {
      await oc.deleteSessionRaw(sessionId);
      store.updateQueue(row.id, { sessionDeleted: true, sessionDeleteAfter: now() });
    } catch (e) {
      if (e?.status === 404) {
        store.updateQueue(row.id, { sessionDeleted: true, sessionDeleteAfter: now() });
        return;
      }
      warn(`[background] couldn't delete triage session ${sessionId} (will retry):`, e?.message ?? e);
      store.updateQueue(row.id, { sessionDeleteAfter: now() + 60_000 });
    }
  }

  async function recordUsage(row, sessionId) {
    if (!readUsage || !sessionId) return;
    try {
      const u = await readUsage(sessionId);
      if (u) store.setItemUsage(row.id, u.input, u.output);
    } catch {
      /* usage is bookkeeping */
    }
  }

  /** Today's delivery, with the reason on record. Delivers first, records after: a crash in between repeats the delivery, never loses it. */
  async function fallback(row, reason, sessionId = row.triageSessionId) {
    store.updateQueue(row.id, { fallbackReason: reason });
    if (store.hasItem(row.id)) {
      // a decision was recorded meanwhile: that is the outcome
      await cleanupSession(row, sessionId);
      return;
    }
    let res = null;
    try {
      res = await deliverFallback({
        sessionId: row.targetSessionId,
        text: row.text,
        ...(row.model ? { model: row.model } : {}),
        ...(row.coalesceKey ? { coalesceKey: row.coalesceKey } : {}),
        origin: row.origin,
        ...(row.sourceRef ? { sourceRef: row.sourceRef } : {}),
        noRoute: true,
      });
    } catch (e) {
      // the delivery engine never rejects; if it did, the row stays `running` with its reason and the next recovery delivers it again
      warn(`[background] fallback delivery for ${row.id} threw:`, e?.message ?? e);
      throw e;
    }
    const why = res?.rejected ? `${reason}; the chat's own queue was full` : reason;
    store.recordItem({ queueId: row.id, action: "fallback", reason: clip(why, 300), triageSessionId: sessionId ?? null });
    await recordUsage(row, sessionId);
    await cleanupSession(row, sessionId, { keepMs: KEEP_FALLBACK_SESSION_MS });
    onSettled(row);
  }

  async function run(row) {
    const entry = active.get(row.id);
    let sessionId = null;
    try {
      const target = await classifyTarget(row.targetSessionId);
      if (!target?.routable) return await fallback(row, "the chat is no longer one background messages are read for");
      sessionId = mintSessionId();
      entry.sessionId = sessionId;
      bySession.set(sessionId, row.id);
      store.updateQueue(row.id, { triageSessionId: sessionId });

      const permissions = [...(Array.isArray(target.permissions) ? target.permissions : []), { action: permissionKeyToV2("question"), resource: "*", effect: "deny" }];
      const model = target.model?.providerID && target.model?.id ? { providerID: target.model.providerID, modelID: target.model.id, ...(target.model.variant ? { variant: target.model.variant } : {}) } : undefined;
      const agent = typeof target.agent === "string" && target.agent && !isPlanAgent(target.agent) ? target.agent : undefined;
      await oc.createSession({
        id: sessionId,
        directory: target.directory,
        title: "Background check-in",
        ...(agent ? { agent } : {}),
        ...(target.model?.providerID && target.model?.id ? { model: { providerID: target.model.providerID, modelID: target.model.id, ...(target.model.variant ? { variant: target.model.variant } : {}) } } : {}),
        permissions,
        metadata: withInternalMarker({ manta: { triage: { queueId: row.id, project: row.projectSlug, origin: row.origin, sourceRef: row.sourceRef ?? null } } }),
      });

      const job = row.origin === "schedule" && row.sourceRef && scheduleJob ? await Promise.resolve(scheduleJob(row.sourceRef)).catch(() => null) : null;
      let brief = null;
      if (row.topicId && typeof topicBrief === "function") {
        try {
          brief = topicBrief(row.topicId);
        } catch {
          brief = null;
        }
      }
      const card = row.origin === "schedule" && row.sourceRef ? store.getCardByJob(row.sourceRef) : null;
      const text = buildTriagePrompt({ row, scheduleJob: job, brief, card });

      const send = async (body, purpose) => {
        const waiting = startWait(entry);
        try {
          await oc.sendPrompt({ sessionId, text: body, messageID: stableMessageId(row.id, `${purpose}:${row.attempts}`), ...(model ? { model } : {}), ...(agent ? { agent } : {}) });
        } catch (e) {
          endWait(entry, "send-failed");
          await waiting;
          throw e;
        }
        return waiting;
      };

      let outcome = await send(text, "triage");
      if (!store.hasItem(row.id) && (outcome === "succeeded" || outcome === "idle")) outcome = await send(REPROMPT_TEXT, "reprompt");

      if (store.hasItem(row.id)) {
        await recordUsage(row, sessionId);
        await cleanupSession(row, sessionId);
        onSettled(row);
        return;
      }
      if (outcome === "succeeded" || outcome === "idle") {
        if (entry.effectError) return await fallback(row, `the decision couldn't be carried out (${entry.effectError})`, sessionId);
        store.recordItem({ queueId: row.id, action: "quiet", summary: "no decision recorded", reason: "no-decision", triageSessionId: sessionId });
        await recordUsage(row, sessionId);
        await cleanupSession(row, sessionId);
        onSettled(row);
        return;
      }
      const reason = outcome === "timeout" ? "reading it took longer than 10 minutes" : entry.effectError ? `the decision couldn't be carried out (${entry.effectError})` : `the model run ${outcome}`;
      return await fallback(row, reason, sessionId);
    } catch (e) {
      warn(`[background] reading ${row.id} failed:`, e?.message ?? e);
      return await fallback(row, `reading it failed (${clip(e?.message ?? e, 160)})`, sessionId);
    } finally {
      if (entry) {
        if (entry.timer) clearTimer(entry.timer);
        if (entry.poll) clearTimer(entry.poll);
        if (entry.grace) clearTimer(entry.grace);
      }
      if (sessionId) bySession.delete(sessionId);
    }
  }

  // ---- the queue ------------------------------------------------------------------------------------------------
  /** Start as many queued rows as the limits allow. Never throws. */
  async function pump() {
    if (pumping) return;
    pumping = true;
    try {
      if (!store.ready()) return;
      for (;;) {
        if (active.size >= maxBox) return;
        const perProject = new Map();
        for (const a of active.values()) perProject.set(a.projectSlug, (perProject.get(a.projectSlug) ?? 0) + 1);
        const row = store.listQueue(["queued"]).find((r) => (perProject.get(r.projectSlug) ?? 0) < maxPerProject);
        if (!row) return;
        store.updateQueue(row.id, { state: "running", attempts: row.attempts + 1 });
        const entry = { projectSlug: row.projectSlug, sessionId: null, waiter: null, timer: null, poll: null, grace: null, effectError: null };
        active.set(row.id, entry);
        const p = run({ ...row, attempts: row.attempts + 1 })
          .catch((e) => warn(`[background] ${row.id}: ${e?.message ?? e}`))
          .finally(() => {
            active.delete(row.id);
            tracked.delete(p);
            void pump();
          });
        tracked.add(p);
      }
    } catch (e) {
      warn("[background] pump failed:", e?.message ?? e);
    } finally {
      pumping = false;
    }
  }

  /**
   * Rows left `running` by a process that is gone (boot) or that nothing in this process is running (sweep): a delivery already on its way to
   * the chat is finished; a run that has been tried `maxAttempts` times falls back; any other is queued to be read again.
   */
  async function recover() {
    if (!store.ready()) return;
    for (const row of store.listQueue(["running"])) {
      if (active.has(row.id)) continue;
      try {
        if (store.hasItem(row.id)) continue;
        if (row.fallbackReason) {
          await fallback(row, row.fallbackReason);
        } else if (row.attempts >= maxAttempts) {
          await fallback(row, "the box restarted while it was being read");
        } else {
          if (row.triageSessionId) await oc.deleteSessionRaw(row.triageSessionId).catch(() => {});
          store.updateQueue(row.id, { state: "queued", triageSessionId: null, sessionDeleted: false, sessionDeleteAfter: null });
        }
      } catch (e) {
        warn(`[background] couldn't recover ${row.id}:`, e?.message ?? e);
      }
    }
    void pump();
  }

  /** Delete triage sessions whose time has come (a fallback's, kept 24 h; a delete that failed). */
  async function sweepSessions() {
    if (!store.ready()) return;
    for (const row of store.sessionsToDelete(now())) {
      if (active.has(row.id)) continue;
      try {
        await oc.deleteSessionRaw(row.triageSessionId);
        store.updateQueue(row.id, { sessionDeleted: true });
      } catch (e) {
        if (e?.status === 404) store.updateQueue(row.id, { sessionDeleted: true });
        else warn(`[background] couldn't delete triage session ${row.triageSessionId}:`, e?.message ?? e);
      }
    }
  }

  async function idle() {
    while (tracked.size > 0) await Promise.allSettled([...tracked]);
  }

  return { pump, recover, sweepSessions, observeRaw, notifyDecided, noteEffectError, ownsSession, idle, activeCount: () => active.size };
}

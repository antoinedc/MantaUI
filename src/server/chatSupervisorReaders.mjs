// chatSupervisorReaders.mjs — what the chat supervisor (chatSupervisor.mjs) reads from the box's own stores, as small injected readers
// (unattended-work spec step 5, §4.C "the chat has work in flight"). Nothing here reads a transcript or calls a model.
//
//   pendingWork(sessionId, { kind, project, since })  the work a chat still has in flight:
//     - tasks it launched that are running or queued (the job store, by `parentSessionID`, across the chat's handoff chain);
//     - results delivered or still being delivered that finished after the chat's last normal turn (`completionDelivery` pending / delivered /
//       deferred): a result the chat has not seen a normal turn since;
//     - scheduled check-ins of that chat;
//     - the open side-chat line it is the working conversation of (none of its work counts while that line has a question for the user);
//     - for a project's lead chat, the tracker items waiting on a step only Manta handles.
//   candidates()  the chats worth reading the last turn end of without having seen them end (boot, a reconnect, every 10 minutes);
//   limitFor(sessionId, error)  the chat's own plan, when this failure is a plan limit with a known reset (the shared fact, providerLimits.mjs).
//
// Pure + dependency-injected. Tests: chatSupervisorReaders.test.mjs.

const HOUR = 60 * 60_000;
/** A finished result older than this is never "waiting": whoever cared has long read it or given up. */
const RESULT_MAX_AGE_MS = 24 * HOUR;
const DELIVERY_PENDING = new Set(["pending", "delivered", "deferred"]);
const TERMINAL = new Set(["done", "failed", "stopped"]);

/**
 * @param {object} deps
 * @param {() => Promise<object[]>} deps.loadJobs  the job store (throws when it can't be read)
 * @param {(sessionIds: string[]) => Promise<object[]>} deps.listSchedules  scheduled prompts of these sessions
 * @param {(sessionId: string) => string[]} deps.chainOf  the session and every part of its handoff chain
 * @param {(job: object) => string} deps.completionOwnerOf
 * @param {(job: object) => string} deps.titleOf
 * @param {(project: string, sessionId: string) => Promise<number>} [deps.trackerItems]  items on a Manta-only step this chat owns
 * @param {(sessionId: string) => Promise<{title: string, asking: boolean}|null>} [deps.openLine]  the unfinished line of a side chat
 * @param {() => number} [deps.now]
 */
export function createPendingWork({ loadJobs, listSchedules, chainOf, completionOwnerOf, titleOf, trackerItems = async () => 0, openLine = async () => null, now = () => Date.now() }) {
  return async function pendingWork(sessionId, { kind, project, since }) {
    const ids = [...new Set([sessionId, ...(chainOf(sessionId) ?? [])])];
    const mine = new Set(ids);
    const jobs = ((await loadJobs()) ?? []).filter((j) => mine.has(j?.parentSessionID) && !j.supersededBy && j.origin !== "observed" && completionOwnerOf(j) === "manta");
    const t = now();
    const out = { running: [], queued: [], results: [], schedules: 0, items: 0 };
    const line = await openLine(sessionId);
    if (line?.asking) return { ...out, asking: true }; // it waits for the user's answer: never woken
    if (line) out.lines = [line.title];
    for (const j of jobs) {
      if (j.status === "running") out.running.push(titleOf(j));
      else if (j.status === "queued") out.queued.push(titleOf(j));
      else if (TERMINAL.has(j.status) && DELIVERY_PENDING.has(j.completionDelivery) && Number.isFinite(j.finishedAt) && j.finishedAt >= since && t - j.finishedAt <= RESULT_MAX_AGE_MS) out.results.push(titleOf(j));
    }
    out.schedules = (await listSchedules(ids)).filter((s) => s && !s.disabled).length;
    if (kind === "project" && project) out.items = await trackerItems(project, sessionId);
    return out;
  };
}

/**
 * The supervisor's "is this a chat Manta leads?", with the sessions of tasks and routine runs taken out: a "Keep going" there could send a
 * second time what already went out. Throws when a store can't be read (the supervisor then does nothing and asks again).
 */
export function createIsSupervised({ isSupervised, loadJobs, isRunSession }) {
  return async function supervised(sessionId) {
    if (((await loadJobs()) ?? []).some((j) => j?.childSessionID === sessionId && j.origin !== "observed")) return null;
    if (await isRunSession(sessionId)) return null;
    return isSupervised(sessionId);
  };
}

/**
 * The chats to read the last turn end of: parents of work in flight or just finished, chats with check-ins, the user's Manta conversation, and the
 * lead chat of each project with a tracker item on a step only Manta handles. Each followed to its live end.
 * @param {object} deps
 * @param {() => Promise<object[]>} deps.loadJobs
 * @param {() => Promise<object[]>} deps.listSchedules  every scheduled prompt
 * @param {(job: object) => string} deps.completionOwnerOf
 * @param {() => Promise<string|null>} deps.mantaConversation
 * @param {() => Promise<Record<string, string>>} deps.mantaItemChats  `{ project: lead chat's session id }` for projects with such items
 * @param {(sessionId: string) => string} deps.liveEnd
 * @param {() => number} [deps.now]
 */
export function createCandidates({ loadJobs, listSchedules, completionOwnerOf, mantaConversation, mantaItemChats, liveEnd, now = () => Date.now() }) {
  return async function candidates() {
    const t = now();
    const ids = new Set();
    for (const j of (await loadJobs()) ?? []) {
      if (!j?.parentSessionID || j.supersededBy || j.origin === "observed" || completionOwnerOf(j) !== "manta") continue;
      const open = j.status === "running" || j.status === "queued";
      const unread = TERMINAL.has(j.status) && DELIVERY_PENDING.has(j.completionDelivery) && Number.isFinite(j.finishedAt) && t - j.finishedAt <= RESULT_MAX_AGE_MS;
      if (open || unread) ids.add(j.parentSessionID);
    }
    for (const s of (await listSchedules()) ?? []) if (s?.sessionID && !s.disabled) ids.add(s.sessionID);
    const manta = await mantaConversation();
    if (manta) ids.add(manta);
    for (const sid of Object.values((await mantaItemChats()) ?? {})) if (sid) ids.add(sid);
    return [...new Set([...ids].map((sid) => liveEnd(sid)))];
  };
}

/**
 * The chat's own plan, when this failure is a plan limit AND the shared fact knows when it resets. A stall or an auth failure on a limited provider is
 * never blamed on the plan (the error itself must read as a plan limit).
 * @param {object} deps
 * @param {(sessionId: string) => ({ adapterId?: string|null, model?: string }|null)} deps.modelOfSession  what the session's steps showed
 * @param {(sessionId: string) => string|null} deps.seatOf
 * @param {(a: { provider: string, errorName?: string, errorMessage?: string, error?: object }) => object|null} deps.classifyLimit  usageStopper.classifyLimitSignal
 * @param {(adapterId: string, seatId: string|null, modelID: string|null) => ({ limited: boolean, label?: string, resetsAt?: number })} deps.limitOf  providerLimits.limitOf
 */
export function createLimitFor({ modelOfSession, seatOf, classifyLimit, limitOf }) {
  return function limitFor(sessionId, error) {
    const m = modelOfSession(sessionId);
    if (!m?.adapterId) return null;
    if (!classifyLimit({ provider: m.adapterId, errorName: error?.name, errorMessage: error?.data?.message, error })) return null;
    const l = limitOf(m.adapterId, seatOf(sessionId) ?? null, m.model ?? null);
    return l.limited ? l : null;
  };
}

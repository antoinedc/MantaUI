// goPinWork.mjs — the work-specific halves of goPinAsk.mjs (spec docs/superpowers/specs/2026-12-18-pinned-go-model-at-limit-ask.md):
//   - `createGoPinWork`: how a stopped task (a handoff, a routine run, any background task) or a limit-parked tracker row is continued on a model the user
//     chose, and whether it is still stopped on the limit;
//   - `endedJobAsker`: the check made when a background task ends — did it stop on Go's limit while on a model somebody picked by hand?
// Dependency-injected; nothing here reads a store itself.

import { isGoModel, GO_PROVIDER } from "./goPinAsk.mjs";

const KEEP_GOING = "Keep going. The model you were running on has hit its plan's usage limit, so you now run on another model: carry on with the task from where it stopped.";
const GONE = "That task no longer exists; ask in a chat instead.";
const RAN_AGAIN = "This task is already running again; nothing was started.";

const sentence = (text) => {
  const t = String(text ?? "").replace(/\s+/g, " ").trim();
  if (!t) return "The task couldn't be started on that model.";
  const up = t[0].toUpperCase() + t.slice(1);
  return /[.!?]$/.test(up) ? up : `${up}.`;
};

/**
 * @param {object} deps
 * @param {() => Promise<object[]>} deps.loadRecords  the task records, read strictly (throws when unreadable)
 * @param {(job: object) => string} deps.rootOf
 * @param {(id: string, input: object) => Promise<{ok: boolean, status?: number, error?: string}>} deps.continueJob  the delegate's continuation (takes `model`)
 * @param {{ launchOn(dispatchId: string, model: string): ({ok: true} | {ok: false, state: string}), limitWorkState(dispatchId: string): string }} deps.rows  the tracker engine
 */
export function createGoPinWork({ loadRecords, rootOf, continueJob, rows }) {
  /** A task is "stopped" while its failed round is the newest one; a newer round (anyone's) or a round that is no longer failed means it moved on. */
  async function jobState(id) {
    const records = (await loadRecords()) ?? [];
    const job = records.find((r) => r?.id === id);
    if (!job) return "gone";
    const root = rootOf(job);
    const newer = job.supersededBy || records.some((r) => r?.id !== job.id && rootOf(r) === root && (r.createdAt ?? 0) > (job.createdAt ?? 0));
    return newer || job.status !== "failed" ? "moved-on" : "stopped";
  }

  const workState = async (work) => (work.kind === "row" ? rows.limitWorkState(work.id) : jobState(work.id));

  const switchers = {
    // a task continues on the same session and branch (a new round of the same task), sent on the chosen model
    job: async (id, model) => {
      const state = await jobState(id);
      if (state === "gone") return { ok: false, error: GONE };
      if (state === "moved-on") return { ok: false, error: RAN_AGAIN };
      const job = ((await loadRecords()) ?? []).find((r) => r?.id === id);
      const res = await continueJob(id, { prompt: KEEP_GOING, sessionID: job.parentSessionID, requestedBy: "manta", queueIfFull: true, model });
      if (res?.ok) return { ok: true };
      return { ok: false, error: res?.status === 404 ? GONE : sentence(res?.error) };
    },
    row: async (id, model) => {
      const out = rows.launchOn(id, model);
      if (out.ok) return { ok: true };
      return { ok: false, error: out.state === "gone" ? GONE : RAN_AGAIN };
    },
  };
  return { workState, switchers };
}

/**
 * The check made when a background task ends. A task that failed on OpenCode Go's plan limit while its model had been chosen by hand (a model named on the
 * handoff, routine or task, or the agent's own setting: `requestedModel`; Auto routing leaves it empty) is put to the user. A tracker task is the tracker's
 * (its row is parked and asked about there). Never throws.
 * @param {object} deps
 * @param {(w: object) => Promise<object>} deps.ask  `goPinAsk.ask`
 * @param {(job: object) => (object|null)} deps.limitOfJob  `providerLimits.limitOfJob`
 * @param {(job: object) => Promise<string|null>} deps.projectOf
 * @param {(job: object) => string} deps.rootOf
 * @param {(job: object) => string} deps.titleOf
 * @param {(jobId: string) => Promise<unknown>} [deps.noteAsked]  marks the task's record so its result tells the lead the user is being asked
 * @param {{ warn?: Function }} [deps.log]
 */
export function endedJobAsker({ ask, limitOfJob, projectOf, rootOf, titleOf, noteAsked = async () => {}, log = console }) {
  return async function onJobEnded(job) {
    try {
      if (!job || job.status !== "failed" || job.tracker || !isGoModel(job.requestedModel)) return { asked: false };
      const limit = limitOfJob(job);
      if (!limit || limit.provider !== GO_PROVIDER) return { asked: false };
      const slug = typeof job.agent === "string" && job.agent.startsWith("agent-") ? job.agent.slice("agent-".length) : null;
      let project = null;
      try {
        project = (await projectOf(job)) ?? null;
      } catch {
        project = null; // (a task with no known project is still asked about)
      }
      const out = await ask({
        work: { kind: "job", id: job.id },
        model: job.requestedModel,
        handPicked: true,
        limit,
        who: slug ? `@${slug}` : null,
        agentSlug: slug,
        agentName: (typeof job.agentName === "string" && job.agentName) || slug || "Agent",
        taskTitle: titleOf(job),
        project,
        owner: { kind: "job", jobId: job.id },
        rootJobId: rootOf(job),
        jobId: job.id,
        parentSessionID: job.parentSessionID,
      });
      if (out?.asked || out?.exists) {
        try {
          await noteAsked(job.id);
        } catch (e) {
          log.warn?.(`[go-pin-ask] couldn't mark ${job.id} as asked (its result won't say so): ${e?.message ?? e}`);
        }
      }
      return out;
    } catch (e) {
      log.warn?.(`[go-pin-ask] couldn't look at the end of ${job?.id}: ${e?.message ?? e}`);
      return { asked: false };
    }
  };
}

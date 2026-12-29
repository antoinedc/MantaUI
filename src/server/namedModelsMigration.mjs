// namedModelsMigration.mjs — everything saved before a launch had to name a model gets one (spec 2026-12-29-no-auto-model §6).
// It fills only empty values, so a chosen model is never touched and running it again changes nothing. What a user has
// already run something on wins over the default, which may cost far more. What is picked FOR the user (a default, what
// another routine or task ran on) comes only from a provider they set up: OpenCode's free models answer with nobody signed
// in, and saving one would send their text to a provider they never chose. All I/O is injected.

import { listRoutableModels } from "./opencode.mjs";
import { jobModelOf } from "./jobModel.mjs";
import { modelOfKey } from "./modelGone.mjs";
import { CHECKUP_KIND, REFRESH_KIND } from "./routines.mjs";

const SESSION_CHUNK = 400;
const ENDED_RUN = new Set(["done", "failed", "timed_out", "cancelled"]);
const ENDED_JOB = new Set(["done", "failed", "stopped"]);
// (a history read that didn't answer: the item waits, rather than get a costlier model because a read was slow)
const UNREAD = Symbol("unread");

/** A task's agent, null for a plain one: the box stores those under OpenCode's own `build`. */
const agentOf = (job) => (job.agent && job.agent !== "build" ? job.agent : null);
const keyOf = (m) => (m?.providerID && m?.modelID ? `${m.providerID}/${m.modelID}` : null);
const newestFirst = (field) => (a, b) => (b[field] ?? 0) - (a[field] ?? 0);
const usesNoModel = (routine) => routine.kind === REFRESH_KIND || routine.kind === CHECKUP_KIND;
const needsModel = (job) => job.status === "queued" && !job.queued?.continuation && !job.queued?.input?.model && !job.requestedModel && !job.model;

/**
 * @param {object} deps
 * @param {() => Promise<void>} deps.whenListSettled           resolves once the model list is complete
 * @param {() => number} deps.settlesInMs                      ms until it is, 0 when it is
 * @param {() => Promise<Array<any>>} deps.listModels          strict: rejects when the list can't be read
 * @param {() => Promise<string[]>} deps.userProviderIds      providers the user set up; rejects when they can't be read
 * @param {() => Promise<any>} deps.configGet
 * @param {() => Promise<any>} deps.ensureDefault              sets `config.defaultModel` when it is empty (defaultModel.mjs)
 * @param {() => any} deps.storedRouting                       `modelRouting` as config.json holds it
 * @param {(patch: object) => Promise<any>} deps.configUpdate
 * @param {object} deps.agents    `{ unnamed() → [{slug, key}], modelOf(key) → "p/m"|null, set(slug, "p/m") → false when it must wait }`
 * @param {object} deps.routines  `{ facts() → {routines, runs}, setModel(id, {providerID, modelID}) }`
 * @param {object} deps.jobs      `{ list() → jobs, setModels(Map<id, "p/m">) }`
 * @param {(ids: string[]) => Promise<Record<string, {model?: object}>>} deps.sessionModels  rejects when the history read times out
 * @param {object} deps.chats     `{ list() → [sessionId], saved() → {sessionId: model}, lastReply(sid), seed({sessions}) }`
 * @param {object} deps.marker    `{ load() → object, save(object) }`
 */
export function createNamedModelsMigration(deps) {
  const approvedKeys = async (config, listed) => (await listRoutableModels("sub", config, async () => listed)).map((m) => `${m.providerID}/${m.id}`);
  const providerOf = (key) => key.slice(0, key.indexOf("/"));

  /** What the rules read. `approved` is null while the list isn't complete: a past model can't be judged then, so it is taken. */
  async function gather() {
    const config = (await deps.configGet()) ?? {};
    let approved = null;
    let listed = null;
    if (!(deps.settlesInMs() > 0)) {
      listed = await deps.listModels();
      if (listed.length === 0) throw new Error("no model is listed yet");
      approved = new Set(await approvedKeys(config, listed));
    }
    let setUp = new Set();
    let sure = !!approved;
    try {
      setUp = new Set(await deps.userProviderIds());
    } catch (e) {
      // nothing is picked for the user while it isn't known what they set up; what something of theirs ran on still is
      sure = false;
      console.warn(`[named-models] couldn't read the providers: ${e?.message ?? e}`);
    }
    const { routines, runs } = await deps.routines.facts();
    const mark = (await deps.marker.load()) ?? {};
    const ctx = { approved, setUp, sure, routines, runs, jobs: await deps.jobs.list(), read: new Map(), agentRoutinesDone: mark.agentRoutines === true };
    ctx.defaultKey = past(ctx, keyOf(config.defaultModel));
    ctx.fallback = theirs(ctx, ctx.defaultKey) ?? insteadOfDefault(ctx, listed, keyOf(config.defaultModel));
    return ctx;
  }

  /**
   * With no default, or one turned off for background work: the first model that is on, from the default's provider when it can be.
   * Null for a default that isn't listed at all: its provider may be back in a minute, and what is saved here stays.
   */
  function insteadOfDefault(ctx, listed, key) {
    if (!ctx.approved || (key && !listed.some((m) => `${m.providerID}/${m.id}` === key))) return null;
    const usable = [...ctx.approved].filter((k) => theirs(ctx, k));
    return (key && usable.find((k) => providerOf(k) === providerOf(key))) ?? usable[0] ?? null;
  }

  const past = (ctx, key) => (key && (!ctx.approved || ctx.approved.has(key)) ? key : null);
  /** `key` when it is from a provider the user set up: the only kind that may be picked for them. */
  const theirs = (ctx, key) => (key && ctx.setUp.has(providerOf(key)) ? key : null);

  const endedRuns = (ctx, routine) => ctx.runs.filter((r) => r.routineId === routine.id && ENDED_RUN.has(r.status)).sort(newestFirst("endedAt"));

  /** The headless runs' models, from the sessions of each routine's newest ended run (no message is read). */
  async function readHeadless(ctx, routines) {
    const ids = routines
      .map((routine) => endedRuns(ctx, routine)[0])
      .filter((run) => run && !run.model && run.via !== "job" && run.sessionID)
      .map((run) => run.sessionID);
    for (let i = 0; i < ids.length; i += SESSION_CHUNK) {
      const chunk = ids.slice(i, i + SESSION_CHUNK);
      let records;
      try {
        records = await deps.sessionModels(chunk);
      } catch (e) {
        console.warn(`[named-models] couldn't read the models of ${chunk.length} runs, leaving those for later: ${e?.message ?? e}`);
        for (const id of chunk) ctx.read.set(id, UNREAD);
        continue;
      }
      for (const id of chunk) ctx.read.set(id, keyOf(records[id]?.model));
    }
  }

  function ownLastRun(ctx, routine) {
    const [newest, ...older] = endedRuns(ctx, routine);
    if (!newest) return null;
    const read = newest.model ? null : ctx.read.get(newest.sessionID);
    if (read === UNREAD) return UNREAD;
    for (const key of [newest.model ?? read, ...older.map((r) => r.model)]) if (past(ctx, key)) return key;
    return null;
  }

  /** The newest run on the box whose model nobody named and whose routine has no agent: what unassigned routines run on. */
  function boxLastUnassignedRun(ctx) {
    const unassigned = new Set(ctx.routines.filter((r) => !r.agent).map((r) => r.id));
    const runs = ctx.runs.filter((r) => r.modelAuto === true && unassigned.has(r.routineId)).sort(newestFirst("endedAt"));
    return runs.find((r) => theirs(ctx, past(ctx, r.model)))?.model ?? null;
  }

  /** "p/m" for a routine with no model; null to leave it empty (it runs on its agent's); UNREAD to try again. */
  function routinePick(ctx, routine) {
    // (once the agent routines were seen to, one with no model means its agent's: its later runs must not pin it)
    if (routine.agent && ctx.agentRoutinesDone) return null;
    const own = ownLastRun(ctx, routine);
    if (routine.agent || own === UNREAD) return own;
    return own ?? boxLastUnassignedRun(ctx) ?? ctx.fallback;
  }

  const lastJobModel = (ctx, key, pick = () => true) =>
    ctx.jobs
      .filter((j) => ENDED_JOB.has(j.status) && agentOf(j) === key && pick(j))
      .sort(newestFirst("finishedAt"))
      .map(jobModelOf)
      // (a plain task's history is other tasks': a pick for the user; an agent's is what that agent really ran on)
      .find((m) => past(ctx, m) && (key !== null || theirs(ctx, m))) ?? null;

  const agentPick = (ctx, key) => lastJobModel(ctx, key) ?? ctx.fallback;

  async function jobPick(ctx, job) {
    const sent = theirs(ctx, past(ctx, keyOf(job.launch?.model)));
    if (sent) return sent;
    const routine = job.routine && ctx.routines.find((r) => r.id === job.routine.routineId);
    if (routine) {
      let key = keyOf(routine.model);
      if (!key) {
        await readHeadless(ctx, [routine]);
        key = routinePick(ctx, routine);
      }
      if (key) return key;
    }
    const key = agentOf(job);
    const agent = key ? await deps.agents.modelOf(key) : null;
    return agent ?? lastJobModel(ctx, key, (j) => !j.requestedModel) ?? ctx.fallback;
  }

  // ---- the run ----------------------------------------------------------------

  /** One item: a failure is logged and leaves the run unfinished, without stopping the others. */
  async function item(state, what, fill) {
    try {
      if (!(await fill())) state.left++;
    } catch (e) {
      state.left++;
      console.warn(`[named-models] couldn't give ${what} a model, trying again later: ${e?.message ?? e}`);
    }
  }

  async function fillAgents(ctx, state) {
    for (const { slug, key } of await deps.agents.unnamed()) {
      await item(state, `@${slug}`, async () => {
        const model = agentPick(ctx, key);
        return !!model && (await deps.agents.set(slug, model)) !== false;
      });
    }
  }

  async function fillRoutines(ctx, state) {
    const empty = ctx.routines.filter((r) => !r.model && !usesNoModel(r) && !(r.agent && ctx.agentRoutinesDone));
    let waiting = 0;
    await readHeadless(ctx, empty);
    for (const routine of empty) {
      await item(state, `the routine ${routine.id}`, async () => {
        const model = routinePick(ctx, routine);
        if (model === UNREAD) {
          if (routine.agent) waiting++;
          return false;
        }
        if (model && routine.agent) {
          waiting++; // until the write lands
          await deps.routines.setModel(routine.id, modelOfKey(model));
          waiting--;
        } else if (model) await deps.routines.setModel(routine.id, modelOfKey(model));
        // (an agent's routine with no run of its own stays empty: it runs on its agent's model)
        return !!model || !!routine.agent;
      });
    }
    if (!ctx.agentRoutinesDone && waiting === 0) await mark({ agentRoutines: true });
  }

  /** What is done once and never again. */
  const mark = async (patch) => deps.marker.save({ ...((await deps.marker.load()) ?? {}), ...patch });

  async function fillQueued(state) {
    const ctx = await gather(); // the routines and agents as just filled
    const models = new Map();
    for (const job of ctx.jobs.filter(needsModel)) {
      await item(state, `the queued task ${job.id}`, async () => {
        const model = await jobPick(ctx, job);
        if (model && model !== UNREAD) models.set(job.id, model);
        return models.has(job.id);
      });
    }
    if (models.size) await item(state, "the queued tasks", async () => (await deps.jobs.setModels(models), true));
  }

  /**
   * An open chat with no saved model stays on the model that last answered it. Once per chat: a choice the user clears
   * later is not filled again by a later start.
   */
  async function fillChats(state) {
    const before = (await deps.marker.load()) ?? {};
    if (before.chats === true) return;
    const done = new Set(before.chatIds ?? []);
    const saved = await deps.chats.saved();
    const listed = await deps.listModels();
    const left = state.left;
    for (const sessionId of await deps.chats.list()) {
      if (done.has(sessionId)) continue;
      await item(state, `the chat ${sessionId}`, async () => {
        const last = saved[sessionId] ? null : await deps.chats.lastReply(sessionId);
        if (last && listed.some((m) => m.providerID === last.providerID && m.id === last.modelID)) await deps.chats.seed({ sessions: { [sessionId]: last } });
        done.add(sessionId);
        return true;
      });
    }
    await mark(state.left === left ? { chats: true } : { chatIds: [...done] });
  }

  /** The preset of the old automatic choice goes, once nothing is left that it could explain. */
  async function dropRouting() {
    const stored = deps.storedRouting();
    if (stored === undefined || JSON.stringify(stored) === JSON.stringify({ preset: "balanced" })) return;
    await deps.configUpdate({ modelRouting: undefined });
  }

  async function runNow() {
    await deps.whenListSettled();
    const listed = await deps.listModels();
    if (listed.length === 0) throw new Error("no model is listed yet");
    // (rejects when unreadable) with no model of a provider of theirs, nothing is saved or marked done: a sign-in comes later
    const setUp = new Set(await deps.userProviderIds());
    const usable = await approvedKeys((await deps.configGet()) ?? {}, listed);
    if (!usable.some((key) => setUp.has(providerOf(key)))) throw new Error("no provider you set up has a model yet");
    await deps.ensureDefault();
    const state = { left: 0 };
    await fillChats(state);
    const ctx = await gather();
    await fillAgents(ctx, state);
    await fillRoutines(ctx, state);
    await fillQueued(state);
    if (state.left === 0) await dropRouting();
    return { left: state.left };
  }

  let running = null;

  /** The model a not-yet-filled item would get, saving nothing: what a launch that can't wait runs on. */
  async function pick(what, choose) {
    try {
      const model = await choose(await gather());
      return model === UNREAD ? null : model;
    } catch (e) {
      console.warn(`[named-models] couldn't tell the model of ${what}: ${e?.message ?? e}`);
      return null;
    }
  }

  return {
    /** Resolves `{ left }`, the items still without a model; rejects when the model list can't be read or is empty. */
    run() {
      running ??= runNow().finally(() => {
        running = null;
      });
      return running;
    },
    forAgent: (slug, key) => pick(`@${slug}`, (ctx) => agentPick(ctx, key)),
    forRoutine: (routine) =>
      pick(`the routine ${routine.id}`, async (ctx) => {
        await readHeadless(ctx, [routine]);
        return routinePick(ctx, routine);
      }),
    /** Rejects while it can't be told yet: a queued task can wait. */
    async forJob(job) {
      const ctx = await gather();
      const model = await jobPick(ctx, job);
      if (model === UNREAD || (!model && !ctx.sure)) throw new Error("the models aren't all loaded yet");
      return model;
    },
    /** What something new that names no model is given (an older client's routine): the default while it is on, else its stand-in. */
    forNew: () => pick("a new routine", (ctx) => ctx.defaultKey ?? ctx.fallback),
  };
}

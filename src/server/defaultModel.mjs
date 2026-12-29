// defaultModel.mjs — the box's default model is always set once a model can be used, and a message that reaches the box
// with no model is given the chat's own (spec 2026-12-29-no-auto-model §4). All I/O is injected.

import { listRoutableModels } from "./opencode.mjs";

// The agents every chat starts on: an agent block under one of these names is not a chat's "own" model.
const BUILT_IN_AGENTS = new Set(["build", "plan"]);

const validModel = (m) =>
  typeof m?.providerID === "string" && m.providerID !== "" && typeof m.modelID === "string" && m.modelID !== "";

const listed = (models, m) => models.some((x) => x.providerID === m.providerID && x.id === m.modelID);

/** A recent choice carries the fast flavour as a flag; a saved model names it in the id. */
function fromRecent(recent, models) {
  if (!validModel(recent)) return null;
  const fast = { providerID: recent.providerID, modelID: `${recent.modelID}-fast` };
  if (recent.fast === true && listed(models, fast)) return fast;
  const base = { providerID: recent.providerID, modelID: recent.modelID };
  return listed(models, base) ? base : null;
}

/**
 * Keeps `config.defaultModel` set: written only when it is empty, never moved afterwards.
 *
 * Clients send the default for a chat they hold no choice for, so before the first write every open chat that has no saved
 * model gets the one its last reply ran on: a default appearing must not move a chat that already runs on something else.
 *
 * @param {object} deps
 * @param {() => Promise<void>} deps.whenListSettled           resolves once the list is complete: a partial one would be saved for good
 * @param {() => Promise<Array<any>>} deps.listModels          strict: rejects when the list can't be read
 * @param {() => Promise<string[]>} deps.userProviderIds     providers the user set up; rejects when they can't be read
 * @param {() => Promise<any>} deps.configGet
 * @param {(patch: object) => Promise<any>} deps.configUpdate
 * @param {() => Promise<{providerID: string, modelID: string}|null>} deps.opencodeDefault
 * @param {() => Promise<{sessions: object, recents: any[]}>} deps.getModelPrefs
 * @param {(input: {sessions: object}) => Promise<void>} deps.seedModelPrefs  never overwrites a saved choice
 * @param {() => Promise<string[]>} deps.listChatSessions
 * @param {(sessionId: string) => Promise<{providerID: string, modelID: string}|null>} deps.lastReplyModel  strict
 */
export function createDefaultModelKeeper(deps) {
  let chain = Promise.resolve();

  async function ensureNow() {
    if (validModel((await deps.configGet())?.defaultModel)) return null;
    await deps.whenListSettled();
    const config = await deps.configGet();
    if (validModel(config?.defaultModel)) return null;
    const models = await deps.listModels();
    if (models.length === 0) throw new Error("no model is listed yet");
    // OpenCode's free models answer with nobody signed in: a default saved from them would stay after a sign-in.
    const setUp = new Set(await deps.userProviderIds());
    const approved = (await listRoutableModels("main", config, async () => models)).filter((m) => setUp.has(m.providerID));
    if (approved.length === 0) return null;
    const prefs = await deps.getModelPrefs();
    let pick = null;
    for (const recent of prefs?.recents ?? []) {
      pick = fromRecent(recent, approved);
      if (pick) break;
    }
    if (!pick) {
      const own = await deps.opencodeDefault();
      pick = own && listed(approved, own) ? own : { providerID: approved[0].providerID, modelID: approved[0].id };
    }
    for (const sessionId of await deps.listChatSessions()) {
      if (prefs?.sessions?.[sessionId]) continue;
      let last = null;
      try {
        last = await deps.lastReplyModel(sessionId);
      } catch (e) {
        console.warn(`[default-model] couldn't read the last reply of ${sessionId}: ${e?.message ?? e}`);
        continue;
      }
      if (last && listed(models, last)) await deps.seedModelPrefs({ sessions: { [sessionId]: last } });
    }
    // someone may have picked one while the chats were read
    if (validModel((await deps.configGet())?.defaultModel)) return null;
    await deps.configUpdate({ defaultModel: { providerID: pick.providerID, modelID: pick.modelID } });
    return pick;
  }

  return {
    /** Resolves the model it saved, or null when there was nothing to do; rejects when the model list can't be read or is empty. */
    ensure() {
      const run = chain.then(ensureNow);
      chain = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },
  };
}

/**
 * The model for a message that names none: the chat's saved choice, else the model of its last reply, else the one set on the
 * session, else its agent's, else the default.
 *
 * `resolve` answers `{ model, save }`, or null to send the message as it came: nothing is known, the model isn't in the list,
 * or something couldn't be read. `save` is true when the choice isn't saved yet.
 *
 * @param {object} deps
 * @param {() => Promise<Array<any>>} deps.listModels   strict
 * @param {() => Promise<any>} deps.configGet
 * @param {() => Promise<{sessions: object}>} deps.getModelPrefs
 * @param {(sessionId: string) => Promise<{providerID: string, modelID: string}|null>} deps.lastReplyModel  strict
 * @param {(sessionId: string) => Promise<{state: string, session?: any}>} deps.readSession
 * @param {(directory: string, agent: string) => Promise<{providerID: string, modelID: string}|null>} deps.agentModel
 */
export function createSessionModelResolver(deps) {
  async function candidate(sessionId) {
    const read = await deps.readSession(sessionId);
    if (read?.state !== "found") return null;
    const { model: set, agent, directory } = read.session ?? {};
    const own = set?.providerID && set?.id ? { providerID: set.providerID, modelID: set.id, ...(set.variant ? { variant: set.variant } : {}) } : null;
    const last = await deps.lastReplyModel(sessionId);
    if (last) {
      // the reply doesn't say which effort level it ran on: the session does, while it is still on that model
      const same = own && own.providerID === last.providerID && own.modelID === last.modelID;
      return same ? own : { providerID: last.providerID, modelID: last.modelID };
    }
    if (own) return own;
    if (agent && !BUILT_IN_AGENTS.has(agent)) {
      const named = await deps.agentModel(directory, agent);
      if (named) return named;
    }
    const def = (await deps.configGet())?.defaultModel;
    return validModel(def) ? { providerID: def.providerID, modelID: def.modelID } : null;
  }

  return {
    async resolve(sessionId) {
      try {
        const record = (await deps.getModelPrefs())?.sessions?.[sessionId];
        if (validModel(record)) {
          const { providerID, modelID, variant } = record;
          return { model: { providerID, modelID, ...(variant ? { variant } : {}) }, save: false };
        }
        const model = await candidate(sessionId);
        if (!model) return null;
        if (!listed(await deps.listModels(), model)) return null;
        return { model, save: true };
      } catch (e) {
        // the message still goes, on the model the session already has
        console.warn(`[default-model] couldn't tell the model of ${sessionId}, sending as it came: ${e?.message ?? e}`);
        return null;
      }
    },
  };
}

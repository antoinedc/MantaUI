// modelGone.mjs — whether a model saved earlier can still be used (spec 2026-12-29-no-auto-model §3).
// All I/O is injected.

import { listRoutableModels } from "./opencode.mjs";
import { accountsFromSnapshots, healthFor } from "./routingServices.mjs";
import { modelUsability } from "../shared/modelUsability.mjs";

/**
 * @param {object} deps
 * @param {(overrides: object) => Promise<Array<any>>} deps.listModels  strict: rejects when the list can't be read
 * @param {() => Promise<any>} deps.configGet
 * @param {() => any[]} [deps.listSnapshots]                usage snapshots (signed-out accounts)
 * @param {(providerID: string) => string} [deps.providerHealthState]
 * @param {() => number} [deps.settlesInMs]                 ms until the model list is complete (modelListSettlesInMs)
 * @param {() => number} [deps.now]
 */
export function createModelGone(deps) {
  const now = deps.now ?? Date.now;

  /**
   * The model's name when it is gone, unticked or signed out, else null. A model at its limit is still there (the limit
   * handling takes it). A list that can't be read, or isn't complete yet, says nothing: the run goes on on the saved model.
   * `surface`: the ticks it is held to, "sub" for background work or "main" for chats.
   */
  async function unavailable(input, surface = "sub") {
    if (deps.settlesInMs?.() > 0) return null;
    const key = typeof input === "object" && input ? `${input.providerID}/${input.modelID}` : String(input ?? "");
    let models;
    try {
      const config = await deps.configGet();
      const listed = await deps.listModels(config?.modelOverrides ?? {});
      models = await listRoutableModels(surface, config, async () => listed);
    } catch (e) {
      console.warn(`[model-gone] couldn't check that ${key} is still there: ${e?.message ?? e}`);
      return null;
    }
    const model = models.find((m) => `${m.providerID}/${m.id}` === key);
    if (!model) return key;
    const services = {
      accounts: accountsFromSnapshots(deps.listSnapshots?.()),
      health: healthFor([model.providerID], deps.providerHealthState),
    };
    return modelUsability(model, services, now()).reason === "account unauthorized" ? model.name || key : null;
  }

  return { unavailable };
}

/** The one sentence for a saved model that can't be used any more; `forWhat` names whose model it is. */
export const goneModel = (name, forWhat) => `${name} isn't available any more. Pick another model for ${forWhat}.`;

/** "provider/model" → `{ providerID, modelID }`; null for anything else. */
export function modelOfKey(key) {
  const at = typeof key === "string" ? key.indexOf("/") : -1;
  return at > 0 && at < key.length - 1 ? { providerID: key.slice(0, at), modelID: key.slice(at + 1) } : null;
}

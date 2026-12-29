// providerOrder.mjs — the user's order of providers, which Manta's hidden work follows (spec 2026-12-29-no-auto-model §5).
// Stored as `config.providerOrder`, written ONLY by `save` here (`config:update` strips it). The preview (`list`) and a real
// run (`inputs`) read the same things and use the same pure rule (hiddenWorkModel.mjs). All I/O is injected.

import { createHash } from "node:crypto";
import { TASK_CLASSES } from "./backgroundModelRunner.mjs";
import { chooseHiddenModel, providerState, STRENGTH } from "./hiddenWorkModel.mjs";
import { describeModel, readModalities } from "../shared/modelGuide.mjs";
import { blendedPrice } from "../shared/summaryModel.mjs";

export const INCOMPLETE = "The list of providers is incomplete. Reload and try again.";
export const CHANGED = "The providers changed since you opened this. Reload and try again.";
export const UNREADABLE = "Couldn't read your providers. Try again.";

/** The kinds of hidden work the screen lists. `upgrade-verify` runs once in an upgrade and has no row. */
export const HIDDEN_WORK = Object.freeze([
  { id: "notes", name: "Learning from finished work", classes: ["knowledge-capture", "knowledge-corrections", "agent-learning", "knowledge-actions"] },
  { id: "curation", name: "Tidying project notes", classes: ["curator-notes"] },
  { id: "rules", name: "Writing rules and skills", classes: ["curator-rules", "curator-skills"] },
  { id: "agent-checks", name: "Checking changes to agents", classes: ["agent-script-review", "agent-change-review"] },
  { id: "rule-checks", name: "Checking learned preferences", classes: ["agent-rule-check"] },
  { id: "grading", name: "Grading test runs", classes: ["agent-trial-grade", "knowledge-trial"] },
  { id: "outside", name: "Checking what a failed task already did", classes: ["outside-check"] },
]);

const needOf = (classes) => {
  const metas = classes.map((c) => TASK_CLASSES[c]);
  return {
    tier: metas[0].tier,
    contextBudget: Math.max(0, ...metas.map((m) => m.contextBudget ?? 0)) || undefined,
    strict: metas.every((m) => m.strict === true),
  };
};

const storedOrder = (config) =>
  Array.isArray(config?.providerOrder) ? config.providerOrder.filter((id) => typeof id === "string" && id) : [];

/**
 * PURE. The connected providers, in effective order. Never set: subscriptions first, then the others; in each group the
 * default model's provider first, then by id. Saved: that order, disconnected ids left out, newly connected ones last.
 */
export function effectiveOrder({ connected, stored = [], subscriptions = new Set(), defaultProvider = null }) {
  const here = new Set(connected);
  const byId = [...here].sort();
  if (stored.length) {
    const kept = [...new Set(stored)].filter((id) => here.has(id));
    return [...kept, ...byId.filter((id) => !kept.includes(id))];
  }
  const rank = (id) => (subscriptions.has(id) ? 0 : 2) + (id === defaultProvider ? 0 : 1);
  return byId.sort((a, b) => rank(a) - rank(b));
}

const versionOf = (ids) => createHash("sha256").update(JSON.stringify(ids)).digest("hex").slice(0, 16);

/** A modelChoice row as the pure rule reads it. */
function candidateOf(row) {
  const { model } = row;
  const output = readModalities(model.capabilities?.output);
  return {
    key: row.key,
    providerID: row.providerID,
    modelID: row.modelID,
    model,
    tier: describeModel(row.providerID, row.modelID)?.tier ?? null,
    context: model.limit?.context || null,
    writesText: output.length === 0 || output.includes("text"),
    usable: row.usable,
    atLimit: row.atLimit,
    reason: row.reason,
    resetsAt: row.resetsAt,
    price: blendedPrice(row.price),
  };
}

/**
 * @param {object} deps
 * @param {() => Promise<{all: any[], connected: string[], unavailable?: boolean}>} deps.getProviders
 * @param {() => Promise<string[]>} deps.userProviderIds  the connected providers the user set up; rejects when unreadable
 * @param {() => Promise<any[]>} deps.readRows  modelChoice.mjs `readRows`: the ticked models with usability and list price
 * @param {() => Promise<any>} deps.configGet
 * @param {(patch: object) => Promise<any>} deps.configUpdate
 * @param {() => Promise<Set<string>>} deps.subscriptionIds  connected subscription provider ids
 * @param {() => any[]} [deps.listSnapshots]  usage snapshots (a credit account is pay-per-token)
 * @param {(providerID: string) => string|null} [deps.adapterForProviderID]  null: a pay-per-token key
 * @param {(event: object) => void} [deps.publish]
 */
export function createProviderOrder(deps) {
  let chain = Promise.resolve();

  /** What every reader of the order starts from. Rejects when the providers can't be read. */
  async function read(config) {
    const providers = await deps.getProviders();
    if (providers.unavailable) throw new Error("provider list unavailable");
    const subscriptions = await deps.subscriptionIds();
    const order = effectiveOrder({
      connected: await deps.userProviderIds(),
      stored: storedOrder(config),
      subscriptions,
      defaultProvider: config?.defaultModel?.providerID ?? null,
    });
    return { providers, subscriptions, order };
  }

  /** The connected provider ids in effective order. */
  async function ids() {
    return (await read(await deps.configGet())).order;
  }

  /** The ticked models of the providers in the order: one nobody set up (OpenCode's free models) isn't in it and gets no work. */
  const candidatesIn = async (order) => (await deps.readRows()).filter((row) => order.includes(row.providerID)).map(candidateOf);

  /** What the pure rule needs, for a real run. */
  async function inputs() {
    const { order } = await read(await deps.configGet());
    return { order, candidates: await candidatesIn(order) };
  }

  function billingOf(id, subscriptions) {
    const snapshot = (deps.listSnapshots?.() ?? []).find((s) => s?.providerIDs?.includes(id));
    if (snapshot?.kind === "credit") return "pay-per-token";
    if (subscriptions.has(id)) return "subscription";
    return deps.adapterForProviderID?.(id) ? "unknown" : "pay-per-token";
  }

  async function list() {
    let custom = false;
    try {
      const config = await deps.configGet();
      custom = storedOrder(config).length > 0;
      const { providers, subscriptions, order } = await read(config);
      const candidates = await candidatesIn(order);
      const rows = order.map((id) => {
        const own = candidates.filter((c) => c.providerID === id);
        const state = providerState(own);
        const resets = own.filter((c) => c.atLimit && typeof c.resetsAt === "number").map((c) => c.resetsAt);
        return {
          id,
          name: providers.all?.find((p) => p.id === id)?.name || id,
          billing: billingOf(id, subscriptions),
          state,
          ...(state === "at-limit" && resets.length ? { resetsAt: Math.min(...resets) } : {}),
        };
      });
      const work = HIDDEN_WORK.map(({ id, name, classes }) => {
        const need = needOf(classes);
        const { model, weaker, passedOver } = chooseHiddenModel({ candidates, order, need });
        return {
          id,
          name,
          strength: STRENGTH[need.tier],
          model: model ? { key: model.key, name: model.model.name || model.modelID, providerID: model.providerID } : null,
          ...(weaker ? { weaker: true } : {}),
          passedOver,
        };
      });
      return { providers: rows, work, custom, version: versionOf(order) };
    } catch (e) {
      console.warn(`[provider-order] couldn't read the providers: ${e?.message ?? e}`);
      return { providers: [], work: [], custom, error: UNREADABLE };
    }
  }

  async function saveNow(input) {
    const config = await deps.configGet();
    let order;
    try {
      ({ order } = await read(config));
    } catch (e) {
      console.warn(`[provider-order] couldn't read the providers: ${e?.message ?? e}`);
      return { ok: false, error: UNREADABLE };
    }
    if (input?.version !== undefined && input.version !== versionOf(order)) return { ok: false, error: CHANGED, stale: true };
    const next = input?.order;
    const complete =
      Array.isArray(next) && next.length === order.length && new Set(next).size === next.length && next.every((id) => order.includes(id));
    if (!complete) return { ok: false, error: INCOMPLETE };
    // a disconnected provider keeps its place in the file, at the end
    await deps.configUpdate({ providerOrder: [...next, ...storedOrder(config).filter((id) => !order.includes(id))] });
    deps.publish?.({ kind: "models.updated", payload: {} });
    return { ok: true, version: versionOf(next) };
  }

  /** The whole list, array order = priority. Writes nothing on a refusal. One save at a time. */
  function save(input) {
    const run = chain.then(() => saveNow(input));
    chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  return { ids, inputs, list, save };
}

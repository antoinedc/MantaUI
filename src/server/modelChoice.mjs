// modelChoice.mjs — the models something new may run on, and the only check that a named one is among them
// (spec 2026-12-29-no-auto-model §2). A fact that isn't known is left out of a row, never guessed. All I/O is injected.

import { listRoutableModels } from "./opencode.mjs";
import { accountsFromSnapshots, healthFor, endpointHealthFor } from "./routingServices.mjs";
import { contextLabel } from "./modelsTable.mjs";
import { describeModel, fuzzyMatchModel, readModalities, suggestModels } from "../shared/modelGuide.mjs";
import { modelUsability } from "../shared/modelUsability.mjs";

export const LIST_CAP = 25;
// so the first provider in the order can't fill the whole list
const PER_PROVIDER_CAP = 8;
const REFUSAL_ROWS = 8;
const DAY_MS = 24 * 60 * 60 * 1000;
export const NO_MODEL_CONNECTED = "No model is connected yet.";
export const MODELS_UNAVAILABLE = "Couldn't read the model list. Try again.";

// modelUsability's reasons in plain words. A plan or rate limit passes by itself; the rest need someone to act.
const AT_LIMIT = new Set(["plan usage limit reached", "account rate-limited", "endpoint rate-limited"]);
const REASONS = { "account out-of-credit": "out of credit", "account unauthorized": "signed out" };

function reasonOf(row) {
  if (row.usable) return null;
  return row.atLimit ? "at its limit" : (REASONS[row.reason] ?? "not working right now");
}

function until(resetsAt, now) {
  if (typeof resetsAt !== "number" || !Number.isFinite(resetsAt)) return "";
  const at = new Date(resetsAt);
  const time = at.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  return resetsAt - now < DAY_MS ? ` until ${time}` : ` until ${at.toLocaleDateString("en-GB", { day: "numeric", month: "short" })} ${time}`;
}

function lineFor(model, row, price, now) {
  const info = describeModel(model.providerID, model.id);
  const context = contextLabel(model.limit?.context);
  const inputs = readModalities(model.capabilities?.input).filter((m) => m === "image" || m === "pdf");
  const efforts = (model.variants ?? []).map((v) => v.id);
  return [
    row.key,
    info?.tier,
    context && `${context} context`,
    price && `$${price.input} in / $${price.output} out`,
    inputs.map((m) => (m === "image" ? "images" : m)).join(", "),
    efforts.length && `effort ${efforts.join("|")}`,
    info?.goodFor?.length && `good for: ${info.goodFor.join(", ")}`,
    row.usable ? "usable" : `${reasonOf(row)}${until(row.resetsAt, now)}`,
  ]
    .filter(Boolean)
    .join(" · ");
}

/** The closest names for a query that matched nothing; a whole "provider/model" rarely sits inside an id, so its words are tried too. */
function closest(query, models) {
  const plain = suggestModels(query, models, 3);
  return plain.length ? plain : suggestModels(query.split(/[^A-Za-z0-9]+/).filter(Boolean).join(" "), models, 3);
}

/** The one row `query` names: its exact key, a model id only one provider has, or a fuzzy match that nothing else also matches. */
function find(query, rows) {
  const q = query.toLowerCase();
  const byKey = rows.find((r) => r.key.toLowerCase() === q);
  if (byKey) return byKey;
  const byId = rows.filter((r) => r.modelID.toLowerCase() === q);
  if (byId.length === 1) return byId[0];
  const models = rows.map((r) => r.model);
  const hit = fuzzyMatchModel(query, models);
  if (!hit || fuzzyMatchModel(query, models.filter((m) => m !== hit))) return null;
  return rows.find((r) => r.model === hit);
}

/**
 * @param {object} deps
 * @param {(overrides: object) => Promise<Array<any>>} deps.listModels  strict: rejects when the list can't be read
 * @param {() => Promise<any>} deps.configGet
 * @param {() => any[]} [deps.listSnapshots]                usage snapshots (plan limits)
 * @param {(providerID: string) => string} [deps.providerHealthState]
 * @param {() => Record<string, string>} [deps.endpointHealthSnapshot]
 * @param {() => Promise<(m: any) => ({input: number, output: number}|null)>} [deps.priceReader]  list price in $ per million tokens
 * @param {() => Promise<string[]>} [deps.providerOrder]     the user's provider order; rows follow it
 * @param {() => number} [deps.now]
 */
export function createModelChoice(deps) {
  const now = deps.now ?? Date.now;

  /** The models the user left ticked for background work, each with whether it can run now. Rejects when they can't be read. */
  async function readRows() {
    const config = await deps.configGet();
    const listed = await deps.listModels(config?.modelOverrides ?? {});
    const models = await listRoutableModels("sub", config, async () => listed);
    const services = {
      accounts: accountsFromSnapshots(deps.listSnapshots?.()),
      health: healthFor(models.map((m) => m.providerID), deps.providerHealthState),
      endpointHealth: endpointHealthFor(models, deps.endpointHealthSnapshot),
    };
    const priceOf = await deps.priceReader?.();
    const at = now();
    return models.map((model) => {
      const usability = modelUsability(model, services, at);
      const row = {
        key: `${model.providerID}/${model.id}`,
        providerID: model.providerID,
        modelID: model.id,
        model,
        usable: usability.usable,
        atLimit: AT_LIMIT.has(usability.reason),
        reason: usability.reason,
        resetsAt: usability.resetsAt,
      };
      row.price = priceOf?.(model) ?? null;
      row.line = lineFor(model, row, row.price, at);
      return row;
    });
  }

  /** `readRows`, in the user's provider order (a provider's own rows keep their order). */
  async function listChoices() {
    const rows = await readRows();
    const order = await deps.providerOrder?.();
    if (!order) return rows;
    const position = (r) => (order.includes(r.providerID) ? order.indexOf(r.providerID) : order.length);
    return rows.sort((a, b) => position(a) - position(b));
  }

  const lines = (rows, cap) => {
    const taken = new Map();
    // the cap keeps the first provider from filling the list; with one provider there is nothing to make room for
    const perProvider = new Set(rows.map((r) => r.providerID)).size > 1 ? PER_PROVIDER_CAP : cap;
    const shown = rows
      .filter((r) => {
        taken.set(r.providerID, (taken.get(r.providerID) ?? 0) + 1);
        return taken.get(r.providerID) <= perProvider;
      })
      .slice(0, cap)
      .map((r) => r.line);
    if (rows.length > shown.length) shown.push(`+${rows.length - shown.length} more`);
    return shown.join("\n");
  };

  /** The `model_list` tool's text. */
  async function describeChoices() {
    const rows = await listChoices();
    return rows.length ? lines(rows, LIST_CAP) : NO_MODEL_CONNECTED;
  }

  /**
   * The check every "run this on a model" goes through: `{ model: "provider/model" }`, or `{ ok: false, code, error }`.
   * `acceptAtLimit` is for something that runs later (a routine, an agent).
   * @param {string|{providerID: string, modelID: string}|null|undefined} input
   * @param {{ acceptAtLimit?: boolean }} [opts]
   */
  async function requireModel(input, { acceptAtLimit = false } = {}) {
    const refuse = (code, error) => ({ ok: false, code, error });
    let rows;
    try {
      rows = await listChoices();
    } catch (e) {
      console.warn(`[model-choice] couldn't read the model list: ${e?.message ?? e}`);
      return refuse("models_unavailable", MODELS_UNAVAILABLE);
    }
    if (rows.length === 0) return refuse("model_required", NO_MODEL_CONNECTED);
    const runs = (r) => r.usable || (acceptAtLimit && r.atLimit);
    const usable = rows.filter(runs);
    const offer = (lead) => (usable.length ? `${lead}:\n${lines(usable, REFUSAL_ROWS)}` : "No model can run right now.");
    const query = (typeof input === "object" && input ? `${input.providerID}/${input.modelID}` : String(input ?? "")).trim();
    if (!query) return refuse("model_required", `Name the model this should run on. ${offer("You can use")}`);
    const hit = find(query, rows);
    if (!hit) {
      const near = closest(query, rows.map((r) => r.model)).map((m) => `${m.providerID}/${m.id}`);
      return refuse("model_unknown", `${query} isn't a model you can use here. ${near.length ? `Closest: ${near.join(", ")}. ` : ""}${offer("You can use")}`);
    }
    if (!runs(hit)) return refuse("model_unusable", `${hit.key} can't run now: ${reasonOf(hit)}${until(hit.resetsAt, now())}. ${offer("Pick another")}`);
    return { model: hit.key };
  }

  return { readRows, listChoices, describeChoices, requireModel };
}

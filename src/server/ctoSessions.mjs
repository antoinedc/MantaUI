// src/server/ctoSessions.mjs
// The Adaptive CTO's side of the background model runner (backgroundModelRunner.mjs): the CTO model task
// classes (§12.3), the `cto:` session titles and reaper, the activity-ledger rows of every model attempt, the
// CTO budget runner and the CTO conversation's turn routing. Everything generic is re-exported from the
// neutral runner. Removed with the CTO.

import { engineStateStore, ledgerStore } from "./ctoStores.mjs";
import * as runner from "./backgroundModelRunner.mjs";
import { buildLiveRouting, parseModelRef, describeUnusable } from "./backgroundModelRunner.mjs";
import { chooseSubagentModel } from "./delegate.mjs";
import { endpointKey } from "../shared/endpointKey.mjs";
import { modelUsability } from "../shared/modelRouter.mjs";

export * from "./backgroundModelRunner.mjs";

export const CTO_TITLE_PREFIX = "cto:";

// ---------------------------------------------------------------------------
// Task classes (§12.3)
//
//   nano tier  : ambient-summarize (≤4k ctx), gatekeeper, worthiness
//   mid tier   : digest-compose (≤12k ctx), suggest, triage (≤6k ctx, §12.3)
//   spawn      : context-assembly budget ≤8k (a delegate job, not a tier)
//
// The CTO classes plus the knowledge classes of the neutral runner.
// ---------------------------------------------------------------------------
export const TASK_CLASSES = Object.freeze({
  "ambient-summarize": Object.freeze({ tier: "nano", contextBudget: 4000 }),
  gatekeeper: Object.freeze({ tier: "nano" }),
  worthiness: Object.freeze({ tier: "nano" }),
  "digest-compose": Object.freeze({ tier: "mid", contextBudget: 12000 }),
  suggest: Object.freeze({ tier: "mid" }),
  // BET-1517 (§9.1/§12.3): the resolution-plan triage — mid tier, ≤ 6k ctx.
  triage: Object.freeze({ tier: "mid", contextBudget: 6000 }),
  spawn: Object.freeze({ contextBudget: 8000 }),
  ...runner.TASK_CLASSES,
});

export function getTaskClass(taskClass) {
  return runner.getTaskClass(taskClass, TASK_CLASSES);
}

export function assembleContext(context = [], { taskClass } = {}) {
  return runner.assembleContext(context, { taskClass, classes: TASK_CLASSES });
}

// The runner's seams as the CTO wires them: its task classes, the engine-state active set (the CTO reaper reads it)
// and the activity-ledger rows of every model attempt and outcome. A caller's own deps win.
function ctoDeps(deps = {}) {
  const ledger = deps.ledger ?? ledgerStore;
  return {
    taskClasses: TASK_CLASSES,
    titlePrefix: CTO_TITLE_PREFIX,
    activeStore: deps.engineState ?? engineStateStore,
    onOperation: async ({ phase, operation, taskClass, code, reason }) => {
      await ledger.append({ actor: "cto", ts: Date.now(), kind: `cto.operation_${phase}`, operation, taskClass, code, ...(reason ? { reason } : {}) });
    },
    ...deps,
  };
}

export function runEphemeral(args = {}) {
  return runner.runEphemeral({ ...args, deps: ctoDeps(args.deps) });
}

export function selectReapCandidates({ prefix = CTO_TITLE_PREFIX, ...rest } = {}) {
  return runner.selectReapCandidates({ prefix, ...rest });
}

export function createEphemeralReaper({ engineState = engineStateStore, prefix = CTO_TITLE_PREFIX, ...rest } = {}) {
  return runner.createEphemeralReaper({ activeStore: engineState, prefix, ...rest });
}

/** Convenience: build + start the CTO reaper; returns the poller handle ({ stop }). */
export function startEphemeralReaper(deps) {
  return createEphemeralReaper(deps).start();
}

// Human-readable age label for a fact, used in the spawn-context seed.
export function factAgeLabel(created, nowMs = Date.now()) {
  const ms = Math.max(0, (nowMs ?? Date.now()) - Number(created) || 0);
  const hours = Math.floor(ms / 3_600_000);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d`;
  const months = Math.floor(days / 30);
  if (months < 12) return `${months}mo`;
  return `${Math.floor(months / 12)}y`;
}

// Pure formatter for the spawn-context facts block (BET-1390 / §6.9). Takes
// the top-K facts already ranked by retention and renders a single
// `{ priority, text }` context block: one `- [kind] statement (age)` line per
// fact under a short header. Returns `null` when there is nothing to seed, so
// callers can omit the block entirely. `cap` is a defensive upper bound — the
// caller's top-K provider is expected to rank, this still slices.
export function formatFactsBlock(facts = [], { cap = 15, nowMs = Date.now() } = {}) {
  const ranked = (Array.isArray(facts) ? facts : [])
    .filter((f) => f && typeof f.statement === "string" && f.statement.length > 0)
    .sort((a, b) => (Number(b?.retention) || -1) - (Number(a?.retention) || -1))
    .slice(0, cap);
  if (ranked.length === 0) return null;
  const lines = ranked.map(
    (f) => `- [${f.kind}] ${f.statement} (${factAgeLabel(f.created, nowMs)})`,
  );
  const text = ["Relevant project facts (from the CTO blackboard):", ...lines].join("\n");
  return { priority: 60, text };
}

/**
 * The CTO's runner (§17.1; the shape of the knowledge runner): every background CTO call site goes through this so the
 * budget gate (`preflight`) and the metering (`reportCost`) are injected in ONE place. The runner's own collaborators sit
 * UNDER the caller's `deps`, so a caller's `validate` (or a test's resolver) still wins. A budget refusal comes back
 * as a GATED outcome (`gated: true`, error `cto_cap_hit` — the code callers already know, §7.2): an expected "not now",
 * never a failure that burns a retry attempt.
 *
 * @param {object} o
 * @param {Function} [o.runEphemeral]  default: this module's runEphemeral
 * @param {object} o.oc  `{runEphemeralSession}`
 * @param {Function} o.configGet
 * @param {Function} [o.resolveDefaultModel]  async () => {providerID, modelID} | null — the box default
 * @param {Function} o.preflight  async ({taskClass, tier, model}) => {ok:true} | {ok:false, reason}
 * @param {Function} [o.reportCost]  async ({taskClass, tier, model, tokens, estimated, usage?, usd?}) => void
 */
export function createCtoRunner({ runEphemeral: run = runEphemeral, oc, configGet, resolveDefaultModel, preflight, reportCost } = {}) {
  return async (args = {}) => {
    const out = await run({
      ...args,
      deps: {
        oc,
        configGet,
        ...(resolveDefaultModel ? { resolveDefaultModel } : {}),
        ...(preflight ? { preflight } : {}),
        ...(reportCost ? { reportCost } : {}),
        ...(args.deps ?? {}),
      },
    });
    return out && out.ok === false && out.code === "budget" ? { ...out, gated: true, error: out.error ?? "cto_cap_hit" } : out;
  };
}

/**
 * The model a CTO conversation turn should run on.
 *  - `pinned` (the user picked it): usable → keep; unusable → {fail} naming
 *    the reason + reset time. Never silently swapped.
 *  - otherwise: the cto agent's configured default if usable, else the
 *    router's pick among usable models; nothing usable → {fail}.
 * Returns { model: {providerID, modelID} } | { fail: string } | { model: null }
 * (routing unavailable → leave the turn exactly as before).
 */
export async function resolveCtoTurnModel({ pinned = null, incumbent = null, configGet, nowMs = Date.now(), live, exclude = [] } = {}) {
  let ctx;
  try {
    ctx = live ?? (await buildLiveRouting(configGet, nowMs));
  } catch {
    return { model: null };
  }
  const { cfg, catalog, services } = ctx;
  const excluded = new Set((Array.isArray(exclude) ? exclude : []).map((e) => {
    const p = parseModelRef(e);
    return p ? `${p.providerID}/${p.id}` : null;
  }).filter(Boolean));
  const pin = parseModelRef(pinned);
  if (pin) {
    const row = modelUsability(pin, services, nowMs);
    return row.usable ? { model: { providerID: pin.providerID, modelID: pin.id } } : { fail: describeUnusable(row) };
  }
  const inc = parseModelRef(incumbent);
  if (inc && !excluded.has(`${inc.providerID}/${inc.id}`) && modelUsability(inc, services, nowMs).usable) {
    return { model: { providerID: inc.providerID, modelID: inc.id } };
  }
  const usable = catalog.filter((m) => !excluded.has(endpointKey(m)) && modelUsability(m, services, nowMs).usable);
  if (usable.length === 0) {
    return { fail: inc ? `no usable model: ${describeUnusable(modelUsability(inc, services, nowMs))}, and no other model is usable` : "no usable model right now" };
  }
  let chosen = null;
  try {
    chosen = chooseSubagentModel({
      incumbent: null,
      catalog: usable,
      policy: { ...(cfg?.modelRouting ?? {}), preset: cfg?.modelRouting?.preset || "balanced" },
      agent: "plan",
      nowMs,
      services,
    });
  } catch {
    chosen = null;
  }
  const pid = chosen?.providerID;
  const mid = chosen?.modelID ?? chosen?.id;
  if (pid && mid && usable.some((m) => m.providerID === pid && m.id === mid)) return { model: { providerID: pid, modelID: mid } };
  return { model: { providerID: usable[0].providerID, modelID: usable[0].id } };
}

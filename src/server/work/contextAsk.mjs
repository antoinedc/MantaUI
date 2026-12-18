// The context writer's model call: ONE call through the box's budgeted background runner (`createKnowledgeRunner`), on the learning class (a
// hidden, tool-less session on the nano tier: the repo's one-shot rule) with the work type `context-text` (backgroundBudget.mjs: continuous, fast
// band). The runner asks the budget before the dispatch and takes `gate` right after; a refusal is `{ok:false, code:"budget"|"allowance"}` and no call.
// Unlike `askThroughRunner` it reports what the call cost, which the engine stores beside the text.
import { estimateTokens } from "../backgroundModelRunner.mjs";

export const WORK_TYPE = "context-text";

/** "provider/model" from whatever the runner resolved (an object, a key, or nothing). */
export function modelKey(model) {
  if (typeof model === "string") return model || null;
  if (model && typeof model.providerID === "string" && typeof model.modelID === "string") return `${model.providerID}/${model.modelID}`;
  return null;
}

/**
 * @param {Function} runner  `createKnowledgeRunner(...)`
 * @param {object} [extraDeps]  runner dependencies a test injects (a fake model resolver, the active-session store)
 * @returns {(prompt: string, gate: {take: Function, remainingMs: Function}) => Promise<{ok: boolean, text?: string, model?: string|null, tokensIn?: number, tokensOut?: number, code?: string, reason?: string}>}
 */
export function makeContextAsk(runner, extraDeps = {}) {
  return async (prompt, gate) => {
    const cost = { model: null, tokensIn: 0, tokensOut: 0, reported: false };
    const reportCost = async (c) => {
      cost.reported = true;
      cost.model = modelKey(c?.model) ?? cost.model;
      const u = c?.tokens && typeof c.tokens === "object" ? c.tokens : null; // real usage when the session recorded it
      if (u) { cost.tokensIn += (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0); cost.tokensOut += (u.output ?? 0) + (u.reasoning ?? 0); }
    };
    const r = await runner({ taskClass: "agent-learning", workType: WORK_TYPE, context: [{ priority: 10, text: prompt }], directory: "~", deps: { ...extraDeps, dispatchGate: gate, reportCost } });
    const model = modelKey(r?.model) ?? cost.model;
    if (r && r.ok !== false) {
      const text = String(r.text ?? "");
      return { ok: true, text, model, tokensIn: cost.tokensIn || estimateTokens(prompt), tokensOut: cost.tokensOut || estimateTokens(text) };
    }
    return { ok: false, code: String(r?.code ?? "run-failed"), ...(r?.reason ? { reason: String(r.reason) } : {}), model, tokensIn: cost.tokensIn, tokensOut: cost.tokensOut };
  };
}

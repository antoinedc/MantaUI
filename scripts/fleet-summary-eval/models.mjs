// Which models the evaluation uses. The WRITER is the box's own Summary model (what really writes the summaries), unless told otherwise. The JUDGE is
// a different, stronger model: the strongest connected one by name, never the writer. Both can be named in the environment.

import { readStoredSummaryModel } from "../../src/server/summaryModel.mjs";

const keyOf = (m) => `${m.providerID}/${m.id ?? m.modelID}`;

/** How strong a model looks by its name (a judgement, not a benchmark — name the judge yourself with SUMMARY_EVAL_JUDGE when it matters). */
export function strengthOf(modelId) {
  const id = String(modelId ?? "").toLowerCase();
  const version = Number((/(\d+(?:[.-]\d+)?)/.exec(id)?.[1] ?? "0").replace("-", ".")) || 0;
  let base = 10;
  if (/opus/.test(id)) base = 100;
  else if (/gpt-?6-(sol|astra)|gpt-?5.*(pro|sol)/.test(id)) base = 90;
  else if (/gpt-?[56]/.test(id)) base = 80;
  else if (/sonnet/.test(id)) base = 70;
  else if (/gemini.*pro/.test(id)) base = 60;
  return base + Math.min(9, version) / 10;
}

/** `"provider/model"` → `{providerID, modelID}` (the model id may contain slashes); null when it isn't one. */
export function parseModelRef(text) {
  const s = String(text ?? "").trim();
  const i = s.indexOf("/");
  return i > 0 && i < s.length - 1 ? { providerID: s.slice(0, i), modelID: s.slice(i + 1) } : null;
}

/**
 * @param {{models: Array<{providerID: string, id: string, status?: string}>, config: object|null, env: Record<string, string|undefined>}} a
 * @returns {{writer: {providerID: string, modelID: string}, judge: {providerID: string, modelID: string}}}
 * @throws with a sentence saying what to set when no writer or no different judge can be found
 */
export function resolveModels({ models, config, env }) {
  const writer = (env.SUMMARY_EVAL_WRITER ? parseModelRef(env.SUMMARY_EVAL_WRITER) : null) ?? (() => {
    const stored = readStoredSummaryModel(config);
    return stored ? { providerID: stored.providerID, modelID: stored.modelID } : null;
  })();
  if (!writer) throw new Error("No writer model: the box has no Summary model set. Name one with SUMMARY_EVAL_WRITER=<provider>/<model>.");
  const writerKey = `${writer.providerID}/${writer.modelID}`;
  const named = env.SUMMARY_EVAL_JUDGE ? parseModelRef(env.SUMMARY_EVAL_JUDGE) : null;
  if (env.SUMMARY_EVAL_JUDGE && !named) throw new Error("SUMMARY_EVAL_JUDGE must look like <provider>/<model>.");
  if (named) {
    if (`${named.providerID}/${named.modelID}` === writerKey) throw new Error("The judge must not be the writer's own model.");
    return { writer, judge: named };
  }
  const candidates = (models ?? []).filter((m) => (m.status == null || m.status === "active") && keyOf(m) !== writerKey).sort((a, b) => strengthOf(b.id) - strengthOf(a.id) || (keyOf(a) < keyOf(b) ? -1 : 1));
  if (candidates.length === 0) throw new Error("No connected model other than the writer to judge with. Name one with SUMMARY_EVAL_JUDGE=<provider>/<model>.");
  return { writer, judge: { providerID: candidates[0].providerID, modelID: candidates[0].id } };
}

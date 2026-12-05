// The model an independent check runs on (the Architect's script and change checks, a learned-rule check). A check names a STRENGTH
// (a task class: `agent-script-review`, `agent-change-review`, `agent-rule-check`), never a model: the router picks from the models the
// user ticked in Settings → Subagents. It first asks for a model other than the one being checked (the Architect's, the learner's) and,
// when that finds none, for any model — one usable model is enough, a check never waits for a click only because there is no second one.
// `null` means no approved model can run right now.

import { endpointKey } from "../shared/endpointKey.mjs";

const refOf = (ref) => {
  if (typeof ref !== "string") return null;
  const i = ref.indexOf("/");
  return i > 0 && i < ref.length - 1 ? { providerID: ref.slice(0, i), modelID: ref.slice(i + 1) } : null;
};

/**
 * @param {{ resolveForClass: (taskClass: string, opts: { excludeEndpointKeys: string[] }) => Promise<object|null> }} deps
 *   `resolveForClass` is `resolveModelForClass` (backgroundModelRunner.mjs) with the box's config reader: a `{ providerID, modelID|id }`,
 *   null, or a verdict `{ ok: false, code }`.
 * @returns {(a: { taskClass: string, excludeModel?: string|null }) => Promise<string|null>} `"provider/model"`, or null
 */
export function createCheckModelResolver({ resolveForClass, log = console }) {
  const attempt = async (taskClass, excludeEndpointKeys) => {
    let r;
    try {
      r = await resolveForClass(taskClass, { excludeEndpointKeys });
    } catch (e) {
      log.warn?.(`[agents] no model for ${taskClass}: ${e?.message ?? e}`);
      return null;
    }
    if (!r || r.ok === false) return null;
    const modelID = r.modelID ?? r.id;
    return typeof r.providerID === "string" && r.providerID && typeof modelID === "string" && modelID ? `${r.providerID}/${modelID}` : null;
  };
  return async function resolveCheckModel({ taskClass, excludeModel = null }) {
    const key = endpointKey(refOf(typeof excludeModel === "string" ? excludeModel.trim() : null));
    if (key) {
      const other = await attempt(taskClass, [key]);
      if (other && other !== key) return other;
    }
    return attempt(taskClass, []);
  };
}

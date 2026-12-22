// The settle check for a question a session asked with the `question` tool (spec 2026-12-15 §5.4, "captured chat or job questions"): right after the
// question is stored and its form answered, so the asking session is already working and the check adds no wait. It runs the same table and the same one
// model call as the tracker's holds (src/server/tracker/settle.mjs) over every question of the card; the settled ones are not shown to the user, the
// asking session gets one "settled" message in place of their answers (`taskQuestions.settle`) and the others stay on the card. Everything not settled
// stays open for the user, whatever the reason: no setting, a refused or failed model call, an unreadable answer.
// Two rules of this path only (a tracker's holds have their own), whatever the model says: only the card's RECOMMENDED option can be settled, so a
// question without one is the user's; and it is never settled as `wait` ("keep it as it is", "not now"), which no setting covers.
import { checkQuestions } from "./tracker/settle.mjs";

const RECOMMENDED = /\(\s*recommended\s*\)\s*$/i;
const labels = (q) => (q.options ?? []).map((o) => o.label).filter(Boolean);

/**
 * @param {object} deps
 * @param {() => Promise<object>} deps.policy  the user's CURRENT autonomy policy `{kind: level}`, read strictly (throws when it can't be read)
 * @param {(project: string) => Promise<string>} [deps.rulesFor]  the project's written rules for agents: "" only when it verifiably has none; throws when they can't be read
 * @param {(prompt: string) => Promise<{ok: boolean, text?: string, code?: string}>} deps.askModel
 * @param {(id: string, decisions: Array<{index: number, option: string, kind: string, level: string, why: string}>) => Promise<{ok: boolean, error?: string}>} deps.settle
 *   the questions of the card that are settled, by their place on it; the others stay the user's
 * @param {{ warn?: Function }} [deps.log]
 * @returns {(question: object) => Promise<{settled: boolean, why?: string}>} `settled`: at least one question of the card was
 */
export function createCapturedSettler({ policy, rulesFor = async () => "", askModel, settle, log = console }) {
  return async function settleCaptured(question) {
    try {
      if (!question || question.state !== "open" || !Array.isArray(question.questions)) return { settled: false, why: "not an open question" };
      const card = question.questions;
      // each question of the card is checked on its own, the others going along as context; one that allows several answers, or recommends none, is the user's
      const single = card.map((q, index) => ({ q, index, options: labels(q) })).filter(({ q }) => q.multiple !== true);
      if (!single.length) return { settled: false, why: "several answers may be chosen" };
      const checked = single.map((c) => ({ ...c, recommended: c.options.find((o) => RECOMMENDED.test(o)) })).filter((c) => c.recommended);
      if (!checked.length) return { settled: false, why: "no answer is recommended" };
      let pol = null;
      try {
        pol = await policy();
      } catch (e) {
        log.warn?.(`[settle] couldn't read the autonomy settings: ${e?.message ?? e}`);
      }
      const project = question.project ?? "";
      // The rules are KNOWN only when they were read (a string, "" for a project that has none). A project that isn't resolved, or a read that failed,
      // leaves them unknown: an action outside the tracker is then the user's (tracker bookkeeping needs no rules).
      let rules = null;
      if (project) {
        try {
          const read = await rulesFor(project);
          rules = typeof read === "string" ? read : null;
        } catch (e) {
          log.warn?.(`[settle] couldn't read the written rules of ${project}: ${e?.message ?? e}`);
        }
      }
      const decisions = await checkQuestions({
        questions: checked.map(({ q, index, options, recommended }) => {
          const onSameCard = card.filter((_, i) => i !== index).map((o) => ({ question: o.question, options: labels(o) }));
          return { text: q.question, options, recommended, project, item: { title: question.taskName ?? "", why: "", events: [] }, ...(onSameCard.length ? { onSameCard } : {}) };
        }),
        policy: pol,
        askModel,
        rules: project && rules !== null ? { [project]: rules } : {},
      });
      const settled = decisions.flatMap((d, i) => (d.settle && d.kind !== "wait" ? [{ index: checked[i].index, option: d.option, kind: d.kind, level: d.level, why: d.why ?? "" }] : []));
      if (!settled.length) return { settled: false, why: decisions[0]?.why || "keeping things as they are is yours to choose" };
      const res = await settle(question.id, settled);
      return res?.ok ? { settled: true } : { settled: false, why: res?.error };
    } catch (e) {
      log.warn?.(`[settle] the check of a captured question failed (it stays open for the user): ${e?.message ?? e}`);
      return { settled: false, why: "the check failed" };
    }
  };
}

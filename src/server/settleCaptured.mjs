// The settle check for a question a session asked with the `question` tool (spec 2026-12-15 §5.4, "captured chat or job questions"): right after the
// question is stored and its form answered, so the asking session is already working and the check adds no wait. It runs the same table and the same one
// model call as the tracker's holds (src/server/tracker/settle.mjs); a settled question is not shown to the user, the asking session gets the pinned
// "settled" message in place of an answer (`taskQuestions.settle`). Everything not settled stays open for the user, whatever the reason: no setting, a
// refused or failed model call, an unreadable answer.
import { checkQuestions } from "./tracker/settle.mjs";

const RECOMMENDED = /\(\s*recommended\s*\)\s*$/i;

/**
 * @param {object} deps
 * @param {() => Promise<object>} deps.policy  the user's CURRENT autonomy policy `{kind: level}`, read strictly (throws when it can't be read)
 * @param {(project: string) => Promise<string>} [deps.rulesFor]  the project's written rules for agents: "" only when it verifiably has none; throws when they can't be read
 * @param {(prompt: string) => Promise<{ok: boolean, text?: string, code?: string}>} deps.askModel
 * @param {(id: string, decision: {option: string, kind: string, level: string, why: string}) => Promise<{ok: boolean, error?: string}>} deps.settle
 * @param {(id: string, kind: string, option?: string) => Promise<void>} [deps.noteKind]  keeps the action the check found, and the answer it judged, on a question that stays the user's
 * @param {(id: string) => Promise<object|null>} [deps.get]  one stored question, for `classifyQuestion`
 * @param {{ warn?: Function }} [deps.log]
 * @returns {((question: object) => Promise<{settled: boolean, why?: string}>) & {classifyQuestion: (id: string) => Promise<void>}}
 *   `classifyQuestion(id)` runs the same check on a stored question and only keeps what it found (kind and judged option): it never answers or settles.
 */
export function createCapturedSettler({ policy, rulesFor = async () => "", askModel, settle, noteKind = async () => {}, get = async () => null, log = console }) {
  async function check(question, classifyOnly) {
    try {
      // a card with several questions has no single answer to give: it is the user's
      if (!question || question.state !== "open" || !Array.isArray(question.questions) || question.questions.length !== 1) return { settled: false, why: "not a single question" };
      const only = question.questions[0];
      if (only.multiple === true) return { settled: false, why: "several answers may be chosen" };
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
      const options = (only.options ?? []).map((o) => o.label).filter(Boolean);
      const recommended = options.find((o) => RECOMMENDED.test(o));
      const [d] = await checkQuestions({
        questions: [{ text: only.question, ...(options.length ? { options } : {}), ...(recommended ? { recommended } : {}), project, item: { title: question.taskName ?? "", why: "", events: [] } }],
        policy: pol,
        askModel,
        rules: project && rules !== null ? { [project]: rules } : {},
      });
      if (classifyOnly) {
        if (d?.kind) await noteKind(question.id, d.kind, d.option);
        return { settled: false, why: d?.why };
      }
      if (!d?.settle) {
        if (d?.kind) await noteKind(question.id, d.kind, d.option);
        return { settled: false, why: d?.why };
      }
      const res = await settle(question.id, { option: d.option, kind: d.kind, level: d.level, why: d.why ?? "" });
      if (res?.ok) return { settled: true };
      await noteKind(question.id, d.kind, d.option); // (the delivery was refused: it stays the user's)
      return { settled: false, why: res?.error };
    } catch (e) {
      log.warn?.(`[settle] the check of a captured question failed (it stays open for the user): ${e?.message ?? e}`);
      return { settled: false, why: "the check failed" };
    }
  }
  const settleCaptured = (question) => check(question, false); // (the capture hands a second argument: it is not read)
  settleCaptured.classifyQuestion = async (id) => {
    let question = null;
    try {
      question = await get(id);
    } catch (e) {
      log.warn?.(`[settle] couldn't read the question ${id} to classify it (it needs a tap): ${e?.message ?? e}`);
    }
    await check(question, true);
  };
  return settleCaptured;
}

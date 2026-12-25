// What a failure asks the person (failed-tasks design "Exact texts", spec §7 and §17). Pure: facts in, a question out.
// An option has a stable `key` (what is stored as tried, and what an answer sends back), the words on the button and what choosing it does.

import { failureKey } from "../contextKeys.mjs";

const PROVIDER_NAMES = Object.freeze({ anthropic: "Claude", openai: "OpenAI", google: "Google", "opencode-go": "OpenCode Go", kimi: "Kimi" });
export const providerName = (id) => PROVIDER_NAMES[id] ?? id ?? "The provider";

const CAUSE_WORDS = Object.freeze({
  restart: "it was cut off by a restart",
  stalled: "it stalled",
  "time-limit": "it ran out of time",
  "never-started": "it never started",
  "sign-in-expired": "its sign-in had expired",
  "folder-missing": "its folder was deleted",
  unknown: "the cause is unknown",
});

const WENT = Object.freeze({ send: "sending", deploy: "deploying", publish: "publishing", delete: "deleting", spend: "spending" });
export const DONE_WORD = Object.freeze({ send: ["went out", "Send", "send"], deploy: ["were deployed", "Deploy", "deploy"], publish: ["were published", "Publish", "publish"], delete: ["were deleted", "Delete", "delete"], spend: ["were paid", "Pay", "pay"] });

const retryOption = { key: "retry", label: "Try again", effect: "It starts again now." };
const dropOption = (tasks) => ({ key: "drop", label: tasks.length > 1 ? "Drop them" : "Drop it", effect: tasks.length === 1 && tasks[0].number != null ? `#${tasks[0].number} closes without a result.` : "They close without a result." });

/**
 * @param {object} facts
 * @param {string} facts.cause a failureCause code; "may-have-sent" and "check-failed" come from the check for what already went out
 * @param {Array<{ title: string, number: number|null, routine: boolean }>} facts.tasks the question's members, oldest first
 * @param {number} facts.tries failed runs of the (one) member
 * @param {string|null} [facts.provider] the provider signed out
 * @param {{ done: number|null, total: number|null, kind: string|null, canResume: boolean }|null} [facts.sent]
 * @param {Array<object>|null} [facts.remedies] the options of `refusals.remediesFor`
 * @param {number} [facts.refusals] how often the provider refused the work
 * @param {string[]} [facts.tried] option keys already tried: never offered again
 * @returns {{ text: string, options: Array<{ key: string, label: string, effect: string, value?: object }>, recommended: string|null }}
 */
export function buildQuestion({ cause, tasks, tries = 1, provider = null, sent = null, remedies = null, refusals = 2, tried = [] }) {
  const n = tasks.length;
  const name = n === 1 ? tasks[0].title : `${n} tasks`;
  let text;
  let options;
  if (cause === "signed-out") {
    text = `${providerName(provider)} is signed out, so ${n} ${n === 1 ? "task" : "tasks"} can't run. Sign in again?`;
    options = [{ key: "sign-in", label: "Sign in again", effect: "The tasks start by themselves after you sign in." }];
  } else if (cause === "folder-missing" && tasks.every((t) => t.routine)) {
    text = `${n} ${n === 1 ? "routine" : "routines"} can't start: the project's folder was deleted. Pause ${n === 1 ? "it" : "them"}?`;
    options = [{ key: "pause", label: n === 1 ? "Pause the routine" : `Pause the ${n} routines`, effect: "Nothing starts until you turn them on again in Routines." }];
  } else if (cause === "refused") {
    const list = (remedies ?? []).map((r) => {
      if (r.kind === "account") return { key: `account:${r.seatId}`, label: `Use the ${r.label} account`, effect: `It starts again on the ${r.label} account.`, value: { kind: "account", provider: r.provider, seatId: r.seatId } };
      if (r.kind === "model") return { key: `model:${r.providerID}/${r.modelID}`, label: `Use ${r.name ?? r.modelID}`, effect: `It starts again on ${providerName(r.providerID)}'s model.`, value: { kind: "model", providerID: r.providerID, modelID: r.modelID } };
      return dropOption(tasks);
    });
    options = list.length ? list : [dropOption(tasks)];
    const first = options.find((o) => !tried.includes(o.key));
    const ask = first?.value?.kind === "account" ? `Run it on the ${first.label.slice("Use the ".length, -" account".length)} account?` : first?.value?.kind === "model" ? "Run it on another provider's model?" : "Drop it?";
    const who = provider && provider !== "anthropic" ? providerName(provider) : "Claude";
    text = `${who}'s safeguards blocked ${name}${refusals > 1 ? " twice" : ""}. ${ask}`;
  } else if (cause === "may-have-sent" || cause === "check-failed") {
    const word = DONE_WORD[sent?.kind] ?? DONE_WORD.send;
    const counted = cause === "may-have-sent" && Number.isInteger(sent?.done) && Number.isInteger(sent?.total) && sent.total > sent.done;
    const left = counted ? sent.total - sent.done : 0;
    const no = { key: "leave", label: `Don't ${word[2]} them`, effect: "Nothing is repeated." };
    if (counted) {
      text = `${name} was cut off while ${WENT[sent.kind] ?? "sending"}. ${sent.done} of ${sent.total} ${word[0]}; the other ${left} may have too. ${word[1]} those ${left}?`;
      options = [no, ...(sent.canResume ? [{ key: "send-rest", label: `${word[1]} the ${left}`, effect: `Up to ${left} may ${word[2] === "send" ? "get the same message" : "happen"} twice.` }] : [])];
    } else {
      text = cause === "check-failed"
        ? `${name} failed, and Manta couldn't check what had already gone out. Run it again?`
        : `${name} was cut off while ${WENT[sent?.kind] ?? "sending"}. Some may have gone out. Run it again?`;
      options = [{ ...no, label: "Don't run it" }, { key: "retry", label: "Run it again", effect: "Something may go out twice." }];
    }
  } else {
    const why = CAUSE_WORDS[cause] ?? CAUSE_WORDS.unknown;
    text = n === 1 ? `${name} didn't finish after ${tries} ${tries === 1 ? "try" : "tries"}: ${why}. Try again?` : `${name} didn't finish: ${why}. Try again?`;
    options = [retryOption, dropOption(tasks)];
  }
  options = options.filter((o) => !tried.includes(o.key));
  return { text, options, recommended: options[0]?.key ?? null };
}

/** The question as Needs you sends it (`NeedsYouItemWait`, reason "failure"). An older desktop draws it as any other question. */
export function wireOf(question, members, since) {
  const projects = [...new Set(members.map((m) => m.project))];
  const one = members.length === 1 ? members[0] : null;
  return {
    itemId: one?.itemId ?? null,
    number: one?.number ?? null,
    project: projects.length === 1 ? projects[0] : null,
    title: one?.number != null ? one.title : question.text,
    reason: "failure",
    text: "",
    since,
    waitId: question.id,
    contextKey: failureKey(question.id),
    holdSeq: question.seq,
    question: question.text,
    options: question.options.map((o) => o.label),
    optionValues: question.options.map((o) => o.key),
    recommended: question.options[0]?.label,
    next: { kind: "apply" },
    ...(question.quiet ? { quiet: true } : {}),
    failure: {
      cause: question.cause,
      tasks: members.slice(0, 3).map(({ itemId, number, title, project }) => ({ itemId, number, title, project })),
      taskCount: members.length,
      projects,
      effects: question.options.map((o) => o.effect),
    },
  };
}

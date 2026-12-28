// Why a failure's question is asked (failed-tasks design: "What led here", "The options", "If it waits"), in the shape `needs:context` answers.
// Pure: what the records hold in, lines a person can read out. Never an error's own text or a path, and no time or count the records don't hold:
// what the check found is said on the line of the run it looked at, because when it looked is not recorded.
import { causeOf } from "../../../shared/failureCause.mjs";
import { LOST_RUN_MESSAGES } from "../../delegate.mjs";
import { formatResetTime as when } from "../../providerLimits.mjs";
import { DONE_WORD, providerName } from "./questions.mjs";

const SENTENCES = Object.freeze({
  refused: (p) => `${providerName(p)}'s safeguards blocked it.`,
  "plan-limit": () => "It reached a plan limit.",
  "signed-out": (p) => `${providerName(p)} was signed out.`,
  "sign-in-expired": () => "Its sign-in had expired.",
  "folder-missing": () => "Its folder had been deleted.",
  restart: () => "A restart cut it off.",
  stalled: () => "It stalled.",
  "time-limit": () => "It ran out of time.",
  "never-started": () => "It never started.",
  unknown: () => "It failed, and the cause isn't known.",
});

const providerOf = (job, model) => job?.failure?.provider ?? (typeof model === "string" && model.includes("/") ? model.slice(0, model.indexOf("/")) : undefined);

/** One run's cause. The newest failure's is the one the ledger confirmed; an earlier run's is read from its own record, when it still has one. */
function causeSentence(row, { run, job }) {
  if (run.status === "lost") return "Manta lost track of it.";
  if (run.status === "stopped") return "It was stopped.";
  const newest = run.job_id === row.latest_job_id;
  const code = newest ? row.cause : causeOf({ error: job?.error, endReason: job?.endReason ?? run.end_reason, failure: job?.failure, lostRun: LOST_RUN_MESSAGES.includes(job?.error) }).code;
  const provider = code === "signed-out" || code === "plan-limit" ? row.subject : providerOf(job, run.model);
  // an earlier run is read again without the facts that confirmed its cause: "isn't known" would not be true of it
  if (!newest && (code === "unknown" || !SENTENCES[code])) return "It failed.";
  return (SENTENCES[code] ?? SENTENCES.unknown)(provider);
}

const WENT = Object.freeze({ send: "gone out", deploy: "been deployed", publish: "been published", delete: "been deleted", spend: "been paid" });

/** What the check found of one run, the finding that says most first; "" when it never looked. */
function checkSentence(findings) {
  const some = findings.filter((f) => f.effect === "some");
  const counted = some.find((f) => Number.isInteger(f.done) && Number.isInteger(f.total) && f.total > f.done);
  if (counted) return ` Manta checked without repeating anything: ${counted.done} of ${counted.total} ${(DONE_WORD[counted.kind] ?? DONE_WORD.send)[0]}. For the other ${counted.total - counted.done} there is no record either way.`;
  if (some.length) return ` Manta checked: something had already ${WENT[some[0].kind] ?? WENT.send}, and more may have.`;
  const all = findings.find((f) => f.effect === "all");
  if (all) return ` Manta checked: what it saw had already ${WENT[all.kind] ?? WENT.send}.`;
  if (findings.some((f) => f.effect === "unknown")) return " Manta couldn't check what had already gone out.";
  if (findings.some((f) => f.effect === "none" && f.how !== "resume")) return " Manta checked: nothing had gone out.";
  return findings.length ? " Manta checked the steps that were cut off: nothing had gone out." : "";
}

function linesOf({ row, history, number, title }, { group, joined }) {
  const about = group ? `${number != null ? `#${number} ` : ""}${title}: ` : "";
  const lines = [];
  let tried = false;
  for (const entry of history) {
    const { run, since, findings } = entry;
    if (since && tried) lines.push({ t: run.created_at, text: `${about}Another try was made.` });
    if (since) tried = true;
    lines.push({ t: run.ended_at ?? run.created_at, text: `${about}${causeSentence(row, entry)}${checkSentence(findings)}` });
  }
  // the run records are gone: the recovery record still holds when the failure began and its cause
  if (!tried) lines.push({ t: row.first_failed_at, text: `${about}${(SENTENCES[row.cause] ?? SENTENCES.unknown)(row.subject)}` });
  if (joined) lines[lines.length - 1].text += " It was added to this question.";
  return lines;
}

const NOTHING_IS = Object.freeze({ send: "sent", deploy: "deployed", publish: "published", delete: "deleted", spend: "paid" });

/** What stays undone while nobody answers; null where the records don't say (a routine's next run may well start). */
function ifItWaits(cause, members, now) {
  const n = members.length;
  const routines = members.filter((m) => m.row.routine_id).length;
  const [first] = members;
  const next = n === 1 && first.schedule?.enabled && first.schedule.nextRunAt > now ? `The next run starts ${when(first.schedule.nextRunAt)} as usual.` : null;
  if (cause === "may-have-sent" || cause === "check-failed") {
    const kind = JSON.parse(first.row.outside_effect ?? "{}").kind;
    const nothing = cause === "may-have-sent" ? `Nothing is ${NOTHING_IS[kind] ?? NOTHING_IS.send}.` : "It doesn't run again.";
    return next ? `${nothing} ${next}` : nothing;
  }
  // a folder that is gone and a lost sign-in stop a routine's next runs too
  if (cause !== "folder-missing" && cause !== "signed-out" && routines) {
    if (n > 1 || !first.schedule) return null;
    if (first.schedule.enabled) return next;
  }
  if (n === 1) return routines ? "The routine doesn't run." : "The task doesn't run.";
  return `The ${n} ${routines === n ? "routines" : "tasks"} don't run.`;
}

/**
 * @param {{ cause: string, options: Array<{ label: string, effect: string }> }} question as stored
 * @param {Array<{ row: object, number: number|null, title: string, schedule: object|null, history: Array<{ run: object, since: boolean, job: object|null, findings: object[] }> }>} members oldest first
 */
export function contextOf(question, members, now) {
  const group = members.length > 1;
  const led = members.flatMap((m, i) => linesOf(m, { group, joined: i > 0 })).sort((a, b) => a.t - b.t);
  const waits = ifItWaits(question.cause, members, now);
  return {
    state: "written",
    text: {
      ledHere: led.map(({ t, text }) => ({ at: when(t), text })),
      options: question.options.map((o, i) => ({ label: o.label, effect: o.effect, recommended: i === 0 })),
      ...(waits ? { ifItWaits: waits } : {}),
    },
    sources: [],
    writtenAt: null,
    stale: false,
  };
}

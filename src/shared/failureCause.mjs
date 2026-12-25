// Why a task failed (failed-tasks design, "every failure has a readable cause"). Pure: the caller reads the facts.
// Error text may SUGGEST a cause; a typed fact must CONFIRM it. What isn't confirmed is `unknown`.

/** The closed list of causes, with the words for each. */
export const CAUSES = Object.freeze({
  "may-have-sent": "May already have sent",
  refused: "Refused by the provider's safeguards",
  "plan-limit": "Plan limit reached",
  "signed-out": "Signed out",
  "sign-in-expired": "Sign-in expired",
  "folder-missing": "Its folder was deleted",
  restart: "Cut off by a restart",
  stalled: "Stalled",
  "time-limit": "Ran out of time",
  "never-started": "Never started",
  unknown: "Cause unknown",
});

const END_REASONS = ["stalled", "time-limit", "never-started"];

/** The folder a launch error says is gone (an absolute path), or null. */
export function missingFolderIn(error) {
  return /session folder:? +['"`]?(\/.+?)['"`]? +(?:no longer exists|does not exist)/i.exec(String(error ?? ""))?.[1] ?? null;
}

/** The typed fact of a refused sign-in. */
const signInRefused = (failure) => failure?.status === 401 || failure?.type === "provider.auth";

/** Does the failure look like a refused sign-in? */
export function signInSuggested({ error, failure } = {}) {
  return signInRefused(failure) || /\b401\b|\brevoked\b/i.test(String(error ?? ""));
}

/**
 * @param {object} facts
 * @param {string|null} [facts.error] the failed end's error text
 * @param {string|null} [facts.endReason]
 * @param {{ type?: string|null, status?: number|null, provider?: string|null }|null} [facts.failure] the record's typed failure
 * @param {"none"|"all"|"some"|"unknown"|null} [facts.outside] the verdict of the check for what already went out
 * @param {number|null} [facts.resetsAt] the stored reset time of a plan limit this failure hit
 * @param {number|null} [facts.usableAccounts] accounts still usable for the provider; null: not known
 * @param {{ exists: boolean, mounted: boolean }|null} [facts.folder] the folder `missingFolderIn` names
 * @param {boolean} [facts.lostRun] the run was lost: opencode stopped before it finished
 * @param {number|null} [facts.processStartedAt] when the running opencode process started
 * @param {number|null} [facts.runStartedAt]
 * @param {number} [facts.now]
 * @returns {{ code: string, subject: string|null, words: string }} `subject`: what failures of one cause share (null: nothing)
 */
export function causeOf(facts = {}) {
  const { error, endReason, failure, outside, resetsAt, usableAccounts, folder, lostRun, processStartedAt, runStartedAt, now = Date.now() } = facts;
  const is = (code, subject = null) => ({ code, subject, words: CAUSES[code] });
  if (outside === "some" || outside === "unknown") return is("may-have-sent");
  if (failure?.type === "provider.content-filter") return is("refused");
  if (Number.isFinite(resetsAt) && resetsAt > now) return is("plan-limit", failure?.provider ?? null);
  if (signInSuggested(facts) && usableAccounts === 0 && failure?.provider) return is("signed-out", failure.provider);
  // a sign-in can run it now: trying again is the remedy, not asking the person to sign in
  if (signInRefused(failure) && usableAccounts > 0 && failure.provider) return is("sign-in-expired", failure.provider);
  const gone = missingFolderIn(error);
  if (gone && folder && !folder.exists && folder.mounted) return is("folder-missing", gone);
  if (lostRun && Number.isFinite(processStartedAt) && Number.isFinite(runStartedAt) && processStartedAt > runStartedAt) return is("restart", String(processStartedAt));
  if (END_REASONS.includes(endReason)) return is(endReason);
  return is("unknown");
}

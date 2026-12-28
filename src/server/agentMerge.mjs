// agentMerge.mjs — merges go through Manta (fix design docs/reviews/2026-12-22-fix-design-settings-and-project-scope.md, brief 3).
//
// A chat Manta leads merges with the `git_merge` tool instead of `gh pr merge`, so the box, not the model, applies the user's merge
// setting and the repository's required checks:
//   - the setting is read at the call AND again just before the merge. Auto / Tell me merge; Ask puts up a question card and merges
//     on the user's yes; Never refuses.
//   - a required check that is pending, failed or not reported is never "passed", and nothing here can skip one. A branch that
//     requires none (a private repository on a free plan can't) goes by the checks reported on that exact commit: one still running
//     is pending, one failed refuses, all passed merges. Nothing merges there until 2 minutes after the pull request last changed
//     (a push changes it), whatever has reported, so checks that haven't appeared yet don't slip through.
//   - a failed check nobody requires never holds a merge back, but the card and the result name it.
//   - a branch rule that is no check (a review, a code scan, …) and isn't met refuses, naming it. ONE exception, the user's choice of
//     22 Dec ("Merge with your rights"): when a missing approval is all that is unmet, Manta merges with the owner's login, which the
//     forge lets past it, and says which rule was passed over; on Ask the card names it before the yes. Checks, changes requested,
//     open conversations and anything the gate can't tell are never passed over.
//   - the repository is the pinned one of a project on this box (agentPublish.mjs), never one the model names: a project chat merges
//     in its own and can name no other, also when its project can't be told; Manta's own conversation names a project by its id.
//   - the merge is SHA-checked: the commit asked for (or approved), or nothing.
//   - the target branch is held too: if it changes while a card or a wait is open, both end and the chat is told.
//   - a wait ends after 6 hours, also when the pull request is only ready after that; a card that is gone is put up again.
// It changes FR-017 of the agent-isolation spec (#73): any pull request of the chat's own repository, not only ones Manta opened.
// A request that can't be done at the call (waiting for checks, or for the user) is kept in a small file, finished by `tick` (also
// after a restart) and reported to the asking chat in ONE message.
//
// Every outcome of `request` is `{ ok, status?, error?, message }`; a refusal never throws.

import { createHash } from "node:crypto";
import { createMutex } from "./jsonStore.mjs";
import { decide } from "./autonomy.mjs";
import { mergeCommands } from "./mergeCommand.mjs";
import { normalizeRemote } from "./knowledge/identity.mjs";

const WAIT_LIMIT_MS = 6 * 3_600_000; // "when checks pass" gives up after this
// two passes are 30 s apart; a little under, so a timer that fires early still counts
const OTHER_RULE_CONFIRM_MS = 25_000;
const ASK_LIMIT_MS = 7 * 24 * 3_600_000; // as long as a question card lives
const NOTIFY_LIMIT_MS = 24 * 3_600_000; // a result that can't be posted is kept this long
const NO_CHECK_WAIT_MS = 2 * 60_000; // how long "no check reported" still counts as pending
const NO_REQUIRED = "this branch has no required checks";
const PARTIAL = "This GitHub sign-in can only read GitHub Actions runs and commit statuses, so a check posted by another app isn't seen.";
const YES = "Merge";
const NO = "Don't merge";

const NEVER = "Merging is turned off in the user's autonomy settings, so nothing was merged. Tell the user; don't merge another way.";
const NO_SETTINGS = "Couldn't read the user's autonomy settings, so nothing was merged. Try again.";
const REPO_MESSAGES = Object.freeze({
  not_a_git_project: "That project's folder isn't a git repository.",
  no_remote: "That project has no remote Manta can merge in.",
  remote_changed: "That project's remote now points at a different repository than the one Manta knows. Manta won't merge there; the owner decides.",
  repository_changed: "That folder's git repository is not the project's own repository. Manta won't merge from it.",
});

const errorText = (e) => String(e?.message ?? e);
const refuse = (error, message) => ({ ok: false, error, message });
/** A check's name as one short line: whoever opens the pull request can choose it. */
const checkName = (name) => String(name).replace(/\s+/g, " ").trim().slice(0, 80);
const list = (checks) => checks.map((c) => `${checkName(c.name)} (${{ pending: "still running", missing: "not reported yet", failed: "failed" }[c.state]})`).join(", ");

/** With no required check: what the checks on the commit say (verdict and why), or null when they let it merge. */
function byReported({ reported = [], updatedAt }, now) {
  const failed = reported.filter((c) => c.state === "failed");
  if (failed.length) return { verdict: "fail", why: `${NO_REQUIRED}, and checks on this commit did not pass: ${list(failed)}` };
  const open = reported.filter((c) => c.state !== "passed");
  if (open.length) return { verdict: "wait", why: `${NO_REQUIRED}, and checks on this commit haven't passed: ${list(open)}` };
  // no time to go by counts as just pushed
  if (!(now - Date.parse(updatedAt) >= NO_CHECK_WAIT_MS)) {
    const seen = reported.length ? "more checks may still be reported on this commit" : "no check has been reported on this commit yet";
    return { verdict: "wait", why: `${NO_REQUIRED}, and ${seen} (the pull request changed less than 2 minutes ago)` };
  }
  return null;
}

/** The failed checks nobody requires, in one sentence; "" for none. */
const optionalNote = (names = []) => (names.length ? `${names.length} optional check${names.length > 1 ? "s" : ""} failed: ${names.map(checkName).join(", ")}.` : "");

/** Which rule let it merge, for the chat. */
function basisOf({ required, reported = [], partial, optionalFailed }) {
  if (required.length) {
    const note = optionalNote(optionalFailed);
    return note ? `Its required checks had passed. ${note} Say so to the user.` : "Its required checks had passed.";
  }
  const rule = reported.length
    ? `This branch has no required checks, so Manta went by the checks reported on this commit, all passed: ${reported.map((c) => checkName(c.name)).join(", ")}.`
    : "This branch has no required checks and no check was reported on this commit, so none ran.";
  return partial ? `${rule} ${PARTIAL}` : rule;
}

/** How the pull request stands for merging the commit `sha` into `base`: merged | ready | wait (why) | fail (why). Pure. */
function assess(gate, sha, base, method, now) {
  const { pr, required, blocked, otherRule, approvalOnly, partial } = gate;
  if (pr.state === "merged") return { verdict: "merged" };
  if (pr.state === "closed") return { verdict: "fail", why: "it is closed" };
  if (!pr.headSha.toLowerCase().startsWith(sha.toLowerCase())) return { verdict: "fail", why: `its head moved to ${pr.headSha.slice(0, 7)}; check the new commit, then ask again with it` };
  // the forge's merge is checked against the commit only; GitHub and GitLab retarget stacked pull requests by themselves
  if (pr.baseRef !== base) return { verdict: "fail", why: `its target branch changed from ${base} to ${pr.baseRef}; check what it would merge into, then ask again` };
  if (pr.draft) return { verdict: "fail", why: "it is a draft; mark it ready first" };
  if (blocked) return { verdict: "fail", why: blocked };
  const failed = required.filter((c) => c.state === "failed");
  if (failed.length) return { verdict: "fail", why: `required checks did not pass: ${list(failed)}` };
  const open = required.filter((c) => c.state !== "passed");
  if (open.length) return { verdict: "wait", why: `required checks haven't passed: ${list(open)}` };
  const onCommit = required.length ? null : byReported(gate, now);
  if (onCommit) return partial ? { ...onCommit, why: `${onCommit.why}. ${PARTIAL.slice(0, -1)}` } : onCommit;
  if (pr.mergeable === null) return { verdict: "wait", why: "the forge is still working out whether it can be merged" };
  if (pr.mergeable === false) return { verdict: "fail", why: pr.mergeBlockedReason ?? "the forge says it can't be merged (conflicts?)" };
  // only once the checks have passed: until then the forge's "blocked" may be about them
  if (otherRule && !approvalOnly) {
    const why = `another rule of ${pr.baseRef} isn't met (the branch asks for ${otherRule}) and Manta can't confirm that a missing approval is all of it`;
    return { verdict: "fail", otherRule: why, why: `${why}, so the user has to merge it on GitHub` };
  }
  // the owner's login would go past the branch's merge methods too
  if (approvalOnly?.methods && !approvalOnly.methods.includes(method)) return { verdict: "fail", why: `${pr.baseRef} allows only ${approvalOnly.methods.join(" or ")} merges` };
  return { verdict: "ready" };
}

/** No answer to the merge itself (a dropped connection, a 5xx): it may or may not have merged. */
const lostAnswer = (done) => done.error === "network" || /^http_5/.test(done.error ?? "");

/** The forge's refusal of a merge, in one clause. */
function refusedBy(done, passed) {
  const why = done.message.replace(/\.$/, "");
  return passed && (done.error === "cannot_merge" || done.error === "permission") ? `${why}. The forge refused to let the user's login past the missing approval (${passed}), and Manta tries no other way` : why;
}

/**
 * @param {object} deps
 * @param {{ read(): Promise<object|null>, write(state: object): Promise<void> }} deps.store
 * @param {(sessionID: string) => Promise<{ kind: "manta"|"project"|"none", project?: string|null, directory?: string, viaSubagent?: boolean }>} deps.reach  which chat is this (throws when it can't be told)
 * @param {(project: string) => Promise<{ folder?: string, error?: string }>} deps.projectFolder
 * @param {(directory: string) => Promise<{ ok: true, remoteUrl: string } | { ok: false, error: string }>} deps.repository  the pinned repository (agentPublisher.repositoryAt)
 * @param {() => Promise<object>} deps.policy  the user's CURRENT autonomy policy; throws when it can't be read
 * @param {{ gate(target, number), merge(target, input), reachable(target), signedIn(host) }} deps.forge
 * @param {{ raise(card): Promise<{ ok: boolean, id?: string, error?: string }>, withdraw(id: string, why: string): Promise<void> }} deps.questions
 * @param {() => Promise<string[]>} deps.projectRepositories  the repositories (`host/owner/repo`) of the projects on this box
 * @param {(project: string|null, sha: string) => ({text: string, itemId: string, number: number}|null)} [deps.resultOf]  what the run that
 *   left this commit says changes for the user (runItem.mjs); shown on the card, never part of its identity
 * @param {(merge: {project: string|null, repo: string, number: number, sha: string, base: string, branch: string, sessionID: string, at: number}) => unknown} [deps.onMerged]
 *   told each time Manta learns a pull request merged, maybe more than once; `sessionID` and `at`: who asked for the merge, and when
 * @param {(sessionID: string, text: string, messageID: string) => Promise<void>} deps.post  one message into the chat (the same id when
 *   it is tried again); throws (`status` 404: the chat is gone)
 */
export function createAgentMerger({ store, reach, projectFolder, projectRepositories, repository, policy, forge, questions, resultOf = () => null, onMerged = () => {}, post, schedule = (fn) => setImmediate(fn), now = Date.now, log = console }) {
  const storeLock = createMutex();
  const locks = new Map(); // one thing at a time per pull request
  const serial = (key, fn) => {
    let m = locks.get(key);
    if (!m) locks.set(key, (m = createMutex()));
    return m.runExclusive(fn);
  };
  const keyOf = (remoteUrl, number) => `${normalizeRemote(remoteUrl)?.id ?? remoteUrl}#${number}`;
  const isLive = (e) => e.state === "asking" || e.state === "waiting";

  const entries = async () => (await store.read())?.merges ?? [];
  const update = (fn) =>
    storeLock.runExclusive(async () => {
      const merges = fn(await entries());
      await store.write({ version: 1, merges });
    });
  const save = (entry) => update((all) => [...all.filter((e) => e.id !== entry.id), entry]);
  const drop = (entry) => update((all) => all.filter((e) => e.id !== entry.id));
  const liveEntry = async (key) => (await entries()).find((e) => e.key === key && isLive(e)) ?? null;

  /** The merge level now, or null when the settings can't be read. */
  async function level() {
    try {
      return decide("merge", await policy());
    } catch (e) {
      log.warn?.(`[agent-merge] couldn't read the autonomy settings: ${errorText(e)}`);
      return null;
    }
  }

  /** Record that it merged, beside the merge: a failure is logged and changes nothing here. */
  function learned(e, gate) {
    const merge = {
      project: e.project, repo: e.repo, number: e.number, sha: gate?.pr.headSha ?? e.sha, base: e.base,
      branch: gate?.pr.headRef ?? e.branch, sessionID: e.calledBy ?? e.waiters[0], at: e.calledAt ?? e.createdAt,
    };
    void Promise.resolve()
      .then(() => onMerged(merge))
      .catch((error) => log.warn?.(`[agent-merge] couldn't record that ${e.key} merged: ${errorText(error)}`));
  }

  const nameOf = (e) => `pull request #${e.number}${e.title ? ` “${e.title}”` : ""} of ${e.repo}`;
  function mergedText(e, lvl) {
    return [
      `Merged ${nameOf(e)} into ${e.base} at ${e.sha.slice(0, 7)}.`,
      e.basis,
      e.passed ? `Manta merged it with the user's own rights, past a rule that wasn't met: ${e.passed}. Say so to the user.` : "",
      lvl === "tell" ? "The merge setting is Tell me: tell the user in one line." : "",
    ]
      .filter(Boolean)
      .join(" ");
  }
  const notMerged = (e, why) => `Manta has not merged ${nameOf(e)}: ${why}.`;
  const unknownMerge = (e, done) => `Manta couldn't tell whether it merged ${nameOf(e)}: ${done.message.replace(/\.$/, "")}. Call git_merge again to check.`;

  // ---- finishing a kept request -------------------------------------------------------------------------------------

  async function notify(entry) {
    let left = entry.waiters;
    for (const sessionID of entry.waiters) {
      try {
        await post(sessionID, entry.message, `msg_${createHash("sha256").update(`${entry.id}\n${sessionID}`).digest("hex").slice(0, 32)}`);
      } catch (e) {
        if (e?.status !== 404) {
          log.warn?.(`[agent-merge] couldn't post the result of ${entry.key} to ${sessionID} (will retry): ${errorText(e)}`);
          continue;
        }
        log.warn?.(`[agent-merge] ${sessionID} is gone; its result of ${entry.key} is dropped`);
      }
      left = left.filter((s) => s !== sessionID);
      await save({ ...entry, waiters: left });
    }
    if (left.length === 0) await drop(entry);
    else if (now() - entry.notifyAt > NOTIFY_LIMIT_MS) {
      log.warn?.(`[agent-merge] gave up posting the result of ${entry.key}: ${entry.message}`);
      await drop(entry);
    }
  }

  async function finish(entry, message, except = null) {
    const done = { ...entry, state: "notify", message, notifyAt: now(), waiters: entry.waiters.filter((s) => s !== except) };
    await save(done);
    await notify(done);
  }

  // ---- asking the user ----------------------------------------------------------------------------------------------

  /** The card's Result line, or null. A read that fails is logged and leaves it off: it never keeps the user from being asked. */
  function resultFor(entry) {
    try {
      return resultOf(entry.project, entry.sha);
    } catch (e) {
      log.warn?.(`[agent-merge] couldn't read the Result of ${entry.key}: ${errorText(e)}`);
      return null;
    }
  }

  /**
   * Keep the request and see that its card is up, in `sessionID`'s chat unless the same card is still open somewhere.
   * `{ ok, already?, error? }` (`already`: that card was up before); a card that can't be put up keeps nothing.
   */
  async function ask(entry, sessionID = entry.waiters[0]) {
    const asking = { ...entry, state: "asking", askedAt: now(), approved: false };
    await save(asking);
    let raised;
    const result = resultFor(entry);
    try {
      raised = await questions.raise({
        sessionID,
        project: entry.project,
        question: [
          `Merge ${nameOf(entry)} into ${entry.base}, at commit ${entry.sha.slice(0, 7)}?`,
          optionalNote(entry.optionalFailed),
          entry.passed ? `This rule isn't met: ${entry.passed}. Merging uses your own rights to go past it.` : "",
        ]
          .filter(Boolean)
          .join(" "),
        options: [
          { label: YES, description: entry.whenChecksPass ? "Manta merges it once its required checks have passed" : "Manta merges it now" },
          { label: NO, description: "Nothing is merged" },
        ],
        // what the card says is part of which card it is
        box: { kind: "merge", key: entry.key, sha: entry.sha, base: entry.base, ...(entry.passed && { passed: entry.passed }), ...(entry.optionalFailed?.length && { optionalFailed: entry.optionalFailed }) },
        ...(result && { result }),
      });
    } catch (e) {
      raised = { ok: false, error: errorText(e) };
    }
    if (!raised?.ok) {
      await drop(asking);
      return { ok: false, error: raised?.error ?? "the card couldn't be put up" };
    }
    const already = raised.id === entry.questionId;
    // the same card keeps its 7 days
    await save({ ...asking, askedAt: already ? entry.askedAt : asking.askedAt, questionId: raised.id });
    return { ok: true, already };
  }

  async function withdraw(entry, why) {
    if (entry.state !== "asking" || !entry.questionId) return;
    try {
      await questions.withdraw(entry.questionId, why);
    } catch (e) {
      log.warn?.(`[agent-merge] couldn't take down the card of ${entry.key}: ${errorText(e)}`);
    }
  }

  /** Has the user said yes to this merge? Not when a rule is now passed over that their card didn't name. */
  const saidYes = (entry, passed) => entry.approved && (!passed || entry.passed === passed);

  const ASKED = (e) => `The user was asked whether to merge ${nameOf(e)} (their merge setting is Ask). Nothing is merged yet; you'll get one message with what happened. Don't merge another way; keep working on what doesn't depend on it.`;

  // ---- the tool -------------------------------------------------------------------------------------------------------

  /** The folder whose repository this chat may merge in, or a refusal. */
  async function folderFor(chat, project) {
    const named = typeof project === "string" && project ? project : null;
    // only Manta's own conversation may reach past its folder: a project that can't be told names none
    if (chat.kind !== "manta") {
      if (named && named !== chat.project) {
        const own = chat.project ? `This chat works on ${chat.project} only` : "Manta couldn't tell which project this chat works on, so it can only merge in its own folder's repository";
        return { refusal: refuse("other_project", `${own}, so nothing was merged in ${named}. The user can ask in Manta's own conversation or in a ${named} chat.`) };
      }
      return { folder: chat.directory, project: chat.project ?? null };
    }
    if (named) {
      const found = await projectFolder(named);
      return found.folder ? { folder: found.folder, project: named } : { refusal: refuse("unknown_project", found.error ?? `There is no project "${named}".`) };
    }
    return { refusal: refuse("project_required", "Name the project whose pull request this is: project = its id (agent_projects lists them).") };
  }

  async function request({ sessionID, number, commit, whenChecksPass = false, project, method = "merge" }) {
    if (!Number.isInteger(number) || number <= 0) return refuse("bad_request", "number must be the pull request's number.");
    if (typeof commit !== "string" || !/^[0-9a-f]{7,64}$/i.test(commit)) return refuse("bad_request", "commit must be the id (at least 7 characters) of the pull request's head commit you checked.");
    if (!["merge", "squash", "rebase"].includes(method)) return refuse("bad_request", "method must be merge, squash or rebase.");
    try {
      const chat = await reach(sessionID);
      if (chat.kind === "none" || chat.viaSubagent) return refuse("not_a_lead_chat", "Only a chat Manta leads can merge with git_merge. Report that the pull request is ready; the chat merges it.");
      const target = await folderFor(chat, project);
      if (target.refusal) return target.refusal;
      const repo = await repository(target.folder);
      if (!repo.ok) return refuse(repo.error, `${REPO_MESSAGES[repo.error] ?? "Manta can't reach that project's repository."} Nothing was merged.`);
      const key = keyOf(repo.remoteUrl, number);
      return await serial(key, () => requestLocked({ key, remoteUrl: repo.remoteUrl, project: target.project, sessionID, number, commit, whenChecksPass: whenChecksPass === true, method }));
    } catch (e) {
      log.warn?.(`[agent-merge] a request failed: ${errorText(e)}`);
      return refuse("failed", `Couldn't do the merge (${errorText(e)}). Check the pull request before trying again.`);
    }
  }

  async function requestLocked({ key, remoteUrl, project, sessionID, number, commit, whenChecksPass, method }) {
    const first = await level();
    if (first === null) return refuse("settings", NO_SETTINGS);
    if (first === "never") return refuse("never", NEVER);
    const read = await forge.gate(remoteUrl, number);
    if (!read.ok) return refuse(read.error, `${read.message} Nothing was merged.`);
    const { gate } = read;
    let entry = await liveEntry(key);
    // a wait that outlived its 6 hours (the box was off) is over, its yes with it: this call starts afresh
    if (entry?.state === "waiting" && now() - entry.createdAt > WAIT_LIMIT_MS) {
      await finish(entry, notMerged(entry, "it wasn't merged within the 6 hours Manta waits"), sessionID);
      entry = null;
    }
    const state = assess(gate, commit, entry?.base ?? gate.pr.baseRef, method, now());
    // the unmet approval a merge now would go past
    const passed = gate.approvalOnly?.rule ?? null;
    const fresh = {
      id: `${key}@${now()}`,
      key,
      remoteUrl,
      project,
      repo: read.repoKey.split("/").slice(1).join("/"),
      number,
      title: gate.pr.title,
      base: gate.pr.baseRef,
      sha: gate.pr.headSha,
      branch: gate.pr.headRef,
      calledBy: sessionID,
      calledAt: now(),
      method,
      basis: basisOf(gate),
      optionalFailed: gate.optionalFailed,
      whenChecksPass,
      waiters: [sessionID],
      state: "waiting",
      approved: false,
      createdAt: now(),
    };

    if (state.verdict === "merged") {
      learned(entry ?? fresh, gate);
      if (entry) await finish(entry, `${nameOf(entry)} is already merged.`, sessionID);
      return { ok: true, status: "merged", message: `${nameOf(fresh)} is already merged.` };
    }
    if (state.verdict === "fail") {
      const kept = entry && assess(gate, entry.sha, entry.base, entry.method, now());
      // a kept request ends on an unmet rule only once two passes saw it (step)
      if (kept?.verdict === "fail" && !kept.otherRule) {
        await withdraw(entry, "The pull request can't be merged any more.");
        await finish(entry, notMerged(entry, state.why), sessionID);
      }
      // asked directly: the forge can say a rule is unmet for a moment after the checks passed
      return refuse("blocked", notMerged(fresh, state.otherRule ? `${state.otherRule}. Try again in a minute; if it says the same, the user has to merge it on GitHub` : state.why));
    }
    // another commit than the one kept: its card and its approval are for that commit only
    let waiters = [sessionID];
    if (entry) {
      waiters = [...new Set([...entry.waiters, sessionID])];
      if (entry.sha !== gate.pr.headSha) {
        await withdraw(entry, "A newer commit was asked for.");
        await drop(entry);
        entry = null;
      }
    }
    if (state.verdict === "wait" && !whenChecksPass) {
      return refuse("checks_pending", `${notMerged(fresh, state.why)} Call git_merge again with whenChecksPass: true, and Manta merges once they pass.`);
    }
    const next = { ...(entry ?? fresh), basis: fresh.basis, optionalFailed: fresh.optionalFailed, waiters, whenChecksPass: whenChecksPass || entry?.whenChecksPass === true, method };

    const askHere = async () => {
      // a card that doesn't say what would be passed over now makes way for one that does
      if (entry && ((entry.passed ?? null) !== passed || optionalNote(entry.optionalFailed) !== optionalNote(next.optionalFailed))) await withdraw(entry, "What the merge would go past changed.");
      const asked = await ask({ ...next, passed }, sessionID);
      if (!asked.ok) return refuse("card", `Couldn't ask the user (${asked.error}), so nothing was merged.`);
      return { ok: true, status: "asking", message: `${asked.already ? "The user was already asked about this pull request. " : ""}${ASKED(next)}` };
    };
    if (first === "ask" && !saidYes(next, passed)) return askHere();
    if (whenChecksPass) {
      // the setting is no longer Ask: a card still up for it is moot
      if (entry) await withdraw(entry, "Your settings now allow the merge.");
      // a yes keeps what its card named
      await save({ ...next, passed: next.approved ? next.passed : passed, state: "waiting" });
      schedule(passNow);
      const already = entry?.state === "waiting" ? "Manta is already waiting to merge it. " : "";
      const rule = gate.required.length ? "its required checks have passed" : `the checks on that commit have passed (${NO_REQUIRED}, so those reported on it decide)`;
      return { ok: true, status: "waiting", message: `${already}Manta merges ${nameOf(next)} once ${rule}, and posts one message here when it merged or couldn't. Don't merge or poll it yourself.` };
    }

    const again = await level();
    if (again === null) return refuse("settings", NO_SETTINGS);
    if (again === "never") return refuse("never", NEVER);
    if (again === "ask" && !saidYes(next, passed)) return askHere();
    const done = await forge.merge(remoteUrl, { number, sha: next.sha, method });
    if (!done.ok) return refuse(done.error, lostAnswer(done) ? unknownMerge(next, done) : notMerged(next, refusedBy(done, passed)));
    const merged = { ...next, passed };
    learned(merged);
    if (entry) {
      await withdraw(entry, "It was merged.");
      await finish(merged, mergedText(merged, again), sessionID);
    }
    return { ok: true, status: "merged", message: mergedText(merged, again) };
  }

  // ---- the user's answer to the card ----------------------------------------------------------------------------------

  /** The card was answered or dismissed (taskQuestions hands it here instead of sending a message into the chat). */
  function answered(question, { answer = null, dismissed = false } = {}) {
    const key = question?.box?.key;
    return serial(key, async () => {
      const entry = await liveEntry(key);
      if (!entry || entry.state !== "asking" || (entry.questionId && entry.questionId !== question.id)) {
        return { failed: true, error: "That merge is no longer waiting for your answer." };
      }
      const picked = (answer?.[0] ?? []).join(", ");
      if (!dismissed && picked === YES) {
        await save({ ...entry, state: "waiting", approved: true, createdAt: now() });
        schedule(passNow);
      } else {
        await finish(entry, notMerged(entry, dismissed ? "the user dismissed the question" : `the user answered “${picked}”`));
      }
      return { failed: false, delivery: "box" };
    });
  }

  // ---- the kept requests (every 30 s, at boot, and right after a request) ---------------------------------------------

  async function step(entry) {
    if (entry.state === "asking") {
      if (now() - entry.askedAt <= ASK_LIMIT_MS) return;
      await withdraw(entry, "It was left unanswered for 7 days.");
      return finish(entry, notMerged(entry, "the user didn't answer within 7 days"));
    }
    const expired = now() - entry.createdAt > WAIT_LIMIT_MS;
    const read = await forge.gate(entry.remoteUrl, entry.number);
    if (!read.ok) {
      if (expired) return finish(entry, entry.merging ? unknownMerge(entry, read) : notMerged(entry, `Manta couldn't read it for 6 hours (${read.message})`));
      return;
    }
    const state = assess(read.gate, entry.sha, entry.base, entry.method, now());
    // a merged pull request's checks aren't read again: keep what was true when Manta merged it
    const current = state.verdict === "merged" ? entry : { ...entry, basis: basisOf(read.gate), optionalFailed: read.gate.optionalFailed };
    // the setting is read just before anything is merged
    const lvl = await level();
    if (state.verdict === "merged") {
      learned(current, read.gate);
      return finish(current, current.merging ? mergedText(current, lvl) : `${nameOf(current)} is already merged.`);
    }
    if (lvl === "never") return finish(current, notMerged(current, "merging was turned off in the autonomy settings"));
    if (state.otherRule) {
      // only two passes in a row end it: just after the checks pass, the forge can still say blocked
      if (!current.otherRuleAt) return save({ ...current, otherRuleAt: now() });
      if (now() - current.otherRuleAt < OTHER_RULE_CONFIRM_MS) return;
    } else if (current.otherRuleAt) {
      current.otherRuleAt = null;
      await save(current);
    }
    if (state.verdict === "fail") return finish(current, notMerged(current, state.why));
    if (lvl === null || state.verdict === "wait") {
      const why = lvl === null ? "the autonomy settings couldn't be read" : state.why;
      // what is kept here was asked to wait for the checks, or has the user's yes: neither is dropped before the 6 hours
      if (expired) return finish(current, notMerged(current, `after 6 hours, ${why}`));
      return;
    }
    // ready too late (the box was off): neither the wait nor a yes reaches this far
    if (expired) return finish(current, notMerged(current, "it was only ready after the 6 hours Manta waits"));
    const passed = read.gate.approvalOnly?.rule ?? null;
    if (lvl === "ask" && !saidYes(current, passed)) {
      const asked = await ask({ ...current, passed });
      if (!asked.ok) await finish(current, notMerged(current, `Manta couldn't ask the user (${asked.error})`));
      return;
    }
    const merging = { ...current, passed, merging: true };
    await save(merging);
    const done = await forge.merge(current.remoteUrl, { number: current.number, sha: current.sha, method: current.method });
    if (done.ok) {
      learned(merging);
      return finish(merging, mergedText(merging, lvl));
    }
    if (!lostAnswer(done)) return finish(merging, notMerged(merging, refusedBy(done, passed)));
    // the next pass reads the pull request again: merged, or merged now
  }

  async function tick() {
    for (const listed of await entries()) {
      try {
        await serial(listed.key, async () => {
          const entry = (await entries()).find((e) => e.id === listed.id);
          if (!entry) return;
          await (entry.state === "notify" ? notify(entry) : step(entry));
        });
      } catch (e) {
        log.warn?.(`[agent-merge] ${listed.key} failed (tried again at the next pass): ${errorText(e)}`);
      }
    }
  }

  // a pass right after a request or an answer; what it can't read the 30 s pass tries again
  const passNow = () => tick().catch((e) => log.warn?.(`[agent-merge] the pass failed (tried again shortly): ${errorText(e)}`));

  // ---- the raw command ---------------------------------------------------------------------------------------------

  /**
   * The sentence a shell command in this session is refused with, or null to let it run. Only a forge merge command, only in a chat
   * Manta leads (or its subagent), and only when git_merge can do that merge there: no chat is left without a way to merge. What
   * can't be told lets the command run, as before this existed. In Manta's own conversation a command that names a repository of
   * no project on this box runs too: the tool can't reach that one.
   */
  async function commandRefusal(sessionID, command) {
    const commands = mergeCommands(command);
    if (!commands.length) return null;
    try {
      const chat = await reach(sessionID);
      if (chat.kind === "none") return null;
      if ((await level()) === "never") return NEVER;
      const sub = chat.viaSubagent ? " You can't from here: report back that the pull request is ready, and the chat that started you merges it." : "";
      if (chat.kind === "manta") {
        const known = commands.some((c) => c.repos.length) ? await projectRepositories() : [];
        const elsewhere = (named) => named !== null && !known.some((id) => `/${id.toLowerCase()}`.endsWith(`/${named}`));
        const reachable = commands.find((c) => !c.repos.length || !c.repos.every(elsewhere));
        if (!reachable) return null;
        const { cli } = reachable;
        if (!(await forge.signedIn(cli === "gh" ? "github.com" : "gitlab.com"))) return null;
        return `Not run: merge with the git_merge tool instead (project, number, commit, whenChecksPass). It follows the user's merge setting and waits for the checks.${sub}`;
      }
      const repo = await repository(chat.directory);
      if (!repo.ok || !(await forge.reachable(repo.remoteUrl))) return null;
      return `Not run: merge with the git_merge tool instead (number, commit, whenChecksPass). It follows the user's merge setting and waits for the checks. Run what comes after the merge (pull, deploy) once it has merged.${sub}`;
    } catch (e) {
      log.warn?.(`[agent-merge] couldn't check a merge command, so it runs: ${errorText(e)}`);
      return null;
    }
  }

  return { request, answered, tick, commandRefusal };
}

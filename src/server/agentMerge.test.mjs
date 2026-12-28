// Merges go through Manta (fix design docs/reviews/2026-12-22-fix-design-settings-and-project-scope.md, brief 3). Expected behaviour
// comes from that brief: each level of the merge setting, a setting changed while waiting, a moved commit, a restart while waiting,
// two calls for one pull request, the chat's own repository only, and no merge while a required check hasn't passed. Fake forge,
// fake question card, fake chat: nothing here can merge anything.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { createAgentMerger } from "./agentMerge.mjs";
import { createTaskQuestions } from "./taskQuestions.mjs";

const SHA = "a".repeat(40);
const NEW_SHA = "b".repeat(40);
const REMOTE = "git@github.com:acme/widget.git";

function world({ level = "auto", kind = "project", project = "widget-1", gate: gateOver } = {}) {
  const w = {
    level,
    reach: { kind, project: kind === "project" ? project : null, directory: "/p/widget", viaSubagent: false },
    projectRepos: ["github.com/acme/widget", "github.com/acme/other"],
    pr: { number: 7, title: "Add a", url: "https://github.com/acme/widget/pull/7", state: "open", draft: false, headSha: SHA, baseRef: "main", mergeable: true, mergeBlockedReason: null },
    required: [],
    reported: [],
    partial: false,
    updatedAt: new Date(0).toISOString(),
    blocked: null,
    otherRule: null,
    approvalOnly: null,
    merged: [],
    cards: [],
    withdrawn: [],
    answeredCards: [],
    posts: [],
    time: 1_000_000,
    saved: null,
    mergeAnswer: { ok: true },
    postFails: null,
    repos: { "/p/widget": { ok: true, remoteUrl: REMOTE }, "/p/other": { ok: true, remoteUrl: "git@github.com:acme/other.git" } },
    scheduled: [],
  };
  w.deps = {
    store: { read: async () => (w.saved ? structuredClone(w.saved) : null), write: async (s) => void (w.saved = structuredClone(s)) },
    reach: async () => w.reach,
    projectFolder: async (slug) => (slug === "other-2" ? { folder: "/p/other" } : slug === project ? { folder: "/p/widget" } : { error: `There is no project "${slug}".` }),
    repository: async (dir) => w.repos[dir] ?? { ok: false, error: "no_remote" },
    projectRepositories: async () => w.projectRepos,
    policy: async () => {
      if (w.level === "unreadable") throw new Error("config is broken");
      return { merge: w.level };
    },
    forge: {
      gate: gateOver ?? (async () => ({ ok: true, repoKey: "github.com/acme/widget", gate: { pr: { ...w.pr }, required: w.required.map((r) => ({ ...r })), optionalFailed: w.optionalFailed && [...w.optionalFailed], reported: w.reported?.map((r) => ({ ...r })), partial: w.partial, updatedAt: w.updatedAt, blocked: w.blocked, otherRule: w.otherRule, approvalOnly: w.approvalOnly } })),
      merge: async (target, input) => {
        if (w.mergeAnswer.ok) {
          w.merged.push({ target, ...input });
          w.pr.state = "merged";
        }
        return w.mergeAnswer;
      },
      reachable: async () => w.signedIn !== false,
      signedIn: async () => w.signedIn !== false,
    },
    questions: {
      // as taskQuestions.raise: the card already open for the same merge is that card
      raise: async (card) => {
        const open = w.cards.findIndex((c, i) => isDeepStrictEqual(c.box, card.box) && ![...w.withdrawn, ...w.answeredCards].includes(`sq_${i + 1}`));
        if (open >= 0) return { ok: true, id: `sq_${open + 1}` };
        w.cards.push(card);
        return { ok: true, id: `sq_${w.cards.length}` };
      },
      withdraw: async (id) => void w.withdrawn.push(id),
    },
    post: async (sessionID, text) => {
      if (w.postFails) throw w.postFails;
      w.posts.push({ sessionID, text });
    },
    schedule: (fn) => void w.scheduled.push(fn),
    now: () => w.time,
    log: { warn: () => {} },
  };
  w.engine = createAgentMerger(w.deps);
  w.call = (over = {}) => w.engine.request({ sessionID: "ses_lead", number: 7, commit: SHA, ...over });
  w.flush = async () => {
    while (w.scheduled.length) await w.scheduled.shift()();
  };
  w.tick = () => w.engine.tick();
  /** The user presses an answer on the last card. */
  w.answer = (label, extra = {}) => {
    const id = `sq_${w.cards.length}`;
    w.answeredCards.push(id);
    return w.engine.answered({ id, box: w.cards.at(-1).box }, { answer: label === null ? null : [[label]], ...extra });
  };
  return w;
}

test("Auto merges at once, with the commit that was asked for, and says nothing was waited for when no check is required", async () => {
  const w = world();
  const r = await w.call();
  assert.equal(r.ok, true);
  assert.equal(r.status, "merged");
  assert.deepEqual(w.merged, [{ target: REMOTE, number: 7, sha: SHA, method: "merge" }]);
  assert.match(r.message, /#7/);
  assert.match(r.message, /no required checks/);
  assert.doesNotMatch(r.message, /tell the user/i);
  assert.equal(w.cards.length, 0);
  assert.equal(w.posts.length, 0);
});

test("Tell me merges and tells the chat to tell the user; a short commit id of the head is accepted", async () => {
  const w = world({ level: "tell" });
  const r = await w.call({ commit: SHA.slice(0, 8), method: "squash" });
  assert.equal(r.status, "merged");
  assert.match(r.message, /tell the user/i);
  assert.deepEqual(w.merged, [{ target: REMOTE, number: 7, sha: SHA, method: "squash" }]);
});

test("Never refuses, and unreadable settings refuse; nothing is merged", async () => {
  for (const level of ["never", "unreadable"]) {
    const w = world({ level });
    const r = await w.call();
    assert.equal(r.ok, false, level);
    assert.match(r.message, level === "never" ? /turned off/ : /settings/);
    assert.equal(w.merged.length, 0);
    assert.equal(w.cards.length, 0);
  }
});

test("Never refuses at the call even when checks are pending: nothing is kept to be merged later", async () => {
  const w = world({ level: "never" });
  w.required = [{ name: "ci", state: "pending" }];
  const r = await w.call({ whenChecksPass: true });
  assert.equal(r.ok, false);
  assert.match(r.message, /turned off/);
  w.level = "auto";
  w.required = [];
  await w.tick();
  assert.equal(w.merged.length, 0);
});

test("Ask puts up the card and merges only on the user's yes, then posts one message", async () => {
  const w = world({ level: "ask" });
  const r = await w.call();
  assert.equal(r.ok, true);
  assert.equal(r.status, "asking");
  assert.equal(w.merged.length, 0);
  assert.equal(w.cards.length, 1);
  assert.equal(w.cards[0].sessionID, "ses_lead");
  assert.match(w.cards[0].question, /#7.*acme\/widget.*main/);
  assert.deepEqual(w.cards[0].options.map((o) => o.label), ["Merge", "Don't merge"]);
  assert.deepEqual(await w.answer("Merge"), { failed: false, delivery: "box" });
  await w.flush();
  assert.equal(w.merged.length, 1);
  assert.equal(w.posts.length, 1);
  assert.match(w.posts[0].text, /Merged/);
  await w.tick();
  assert.equal(w.posts.length, 1);
});

test("Ask: a no, any other typed answer, or a dismissal merges nothing and says so", async () => {
  for (const [label, extra] of [["Don't merge", {}], ["wait until tomorrow", {}], [null, { dismissed: true }]]) {
    const w = world({ level: "ask" });
    await w.call();
    await w.answer(label, extra);
    await w.flush();
    await w.tick();
    assert.equal(w.merged.length, 0, String(label));
    assert.equal(w.posts.length, 1);
    assert.match(w.posts[0].text, /not merged/i);
  }
});

test("a required check that is still running or not reported is never passed: refused without whenChecksPass, waited for with it", async () => {
  for (const state of ["pending", "missing"]) {
    const w = world();
    w.required = [{ name: "ci", state }];
    const now = await w.call();
    assert.equal(now.ok, false, state);
    assert.match(now.message, /ci/);
    assert.match(now.message, /whenChecksPass/);
    const waiting = await w.call({ whenChecksPass: true });
    assert.equal(waiting.status, "waiting");
    await w.flush();
    await w.tick();
    assert.equal(w.merged.length, 0);
    assert.equal(w.posts.length, 0);
    w.required = [{ name: "ci", state: "passed" }];
    await w.tick();
    assert.equal(w.merged.length, 1);
    assert.equal(w.posts.length, 1);
    assert.match(w.posts[0].text, /Merged/);
  }
});

test("a failed required check, and one that never reports within 6 hours, end with one message and no merge", async () => {
  const failed = world();
  failed.required = [{ name: "ci", state: "failed" }];
  assert.match((await failed.call({ whenChecksPass: true })).message, /ci/);
  assert.equal(failed.merged.length, 0);

  const turnsRed = world();
  turnsRed.required = [{ name: "ci", state: "pending" }];
  await turnsRed.call({ whenChecksPass: true });
  turnsRed.required = [{ name: "ci", state: "failed" }];
  await turnsRed.tick();
  await turnsRed.tick();
  assert.equal(turnsRed.posts.length, 1);
  assert.match(turnsRed.posts[0].text, /not merged.*ci/is);

  const silent = world();
  silent.required = [{ name: "ci", state: "missing" }];
  await silent.call({ whenChecksPass: true });
  silent.time += 6 * 3_600_000 + 1;
  await silent.tick();
  assert.equal(silent.merged.length, 0);
  assert.match(silent.posts[0].text, /not reported/);
});

test("the setting is read again just before merging: Never set while waiting refuses; Ask set while waiting asks", async () => {
  const off = world();
  off.required = [{ name: "ci", state: "pending" }];
  await off.call({ whenChecksPass: true });
  off.level = "never";
  off.required = [{ name: "ci", state: "passed" }];
  await off.tick();
  assert.equal(off.merged.length, 0);
  assert.match(off.posts[0].text, /turned off/);

  const ask = world();
  ask.required = [{ name: "ci", state: "pending" }];
  await ask.call({ whenChecksPass: true });
  ask.level = "ask";
  ask.required = [{ name: "ci", state: "passed" }];
  await ask.tick();
  assert.equal(ask.merged.length, 0);
  assert.equal(ask.cards.length, 1);
  await ask.answer("Merge");
  await ask.flush();
  assert.equal(ask.merged.length, 1);

  // at the call itself: changed between the check read and the merge (the pull request is old enough to be ready)
  const late = world({ gate: async () => ((late.level = "never"), { ok: true, repoKey: "github.com/acme/widget", gate: { pr: { ...late.pr }, required: [], reported: [], updatedAt: late.updatedAt, blocked: null } }) });
  const r = await late.call();
  assert.equal(r.ok, false);
  assert.equal(r.error, "never");
  assert.equal(late.merged.length, 0);

  // a yes on the card does not beat Never set since
  const said = world({ level: "ask" });
  await said.call();
  said.level = "never";
  await said.answer("Merge");
  await said.flush();
  assert.equal(said.merged.length, 0);
  assert.match(said.posts[0].text, /turned off/);
});

test("a commit that moved is refused at once, and ends a wait; the yes for one commit never merges another", async () => {
  const w = world();
  w.pr.headSha = NEW_SHA;
  const r = await w.call();
  assert.equal(r.ok, false);
  assert.match(r.message, /moved/);

  const waiting = world();
  waiting.required = [{ name: "ci", state: "pending" }];
  await waiting.call({ whenChecksPass: true });
  waiting.pr.headSha = NEW_SHA;
  waiting.required = [{ name: "ci", state: "passed" }];
  await waiting.tick();
  assert.equal(waiting.merged.length, 0);
  assert.match(waiting.posts[0].text, /moved/);

  const ask = world({ level: "ask" });
  await ask.call();
  ask.pr.headSha = NEW_SHA;
  await ask.call({ commit: NEW_SHA });
  assert.deepEqual(ask.withdrawn, ["sq_1"], "the card for the old commit is taken down");
  assert.equal(ask.cards.length, 2);
  const stale = await ask.engine.answered({ id: "sq_1", box: ask.cards[0].box }, { answer: [["Merge"]] });
  assert.equal(stale.failed, true);
  await ask.flush();
  assert.equal(ask.merged.length, 0);
});

test("a restart while waiting loses nothing: a new engine on the same store finishes the wait and the card", async () => {
  const w = world();
  w.required = [{ name: "ci", state: "pending" }];
  await w.call({ whenChecksPass: true });
  const again = createAgentMerger(w.deps);
  w.required = [{ name: "ci", state: "passed" }];
  await again.tick();
  assert.equal(w.merged.length, 1);
  assert.equal(w.posts.length, 1);

  const asked = world({ level: "ask" });
  await asked.call();
  const after = createAgentMerger(asked.deps);
  await after.answered({ id: "sq_1", box: asked.cards[0].box }, { answer: [["Merge"]] });
  await asked.flush();
  assert.equal(asked.merged.length, 1);
});

test("a restart between the merge and its message still says it merged, once, and retries a message that couldn't be posted", async () => {
  const w = world();
  w.required = [{ name: "ci", state: "pending" }];
  await w.call({ whenChecksPass: true });
  w.required = [];
  w.postFails = new Error("opencode is down");
  await w.tick();
  assert.equal(w.merged.length, 1);
  assert.equal(w.posts.length, 0);
  w.postFails = null;
  await createAgentMerger(w.deps).tick();
  await w.tick();
  assert.equal(w.merged.length, 1);
  assert.equal(w.posts.length, 1);
});

test("two calls for one pull request merge it once: at once, while waiting and while asked", async () => {
  const now = world();
  const [a, b] = await Promise.all([now.call(), now.call()]);
  assert.equal(now.merged.length, 1);
  assert.ok(a.ok && b.ok);
  assert.match(b.message, /already merged/i);

  const waiting = world();
  waiting.required = [{ name: "ci", state: "pending" }];
  await waiting.call({ whenChecksPass: true });
  const second = await waiting.call({ whenChecksPass: true });
  assert.match(second.message, /already/i);
  await waiting.engine.request({ sessionID: "ses_second", number: 7, commit: SHA, whenChecksPass: true });
  waiting.required = [{ name: "ci", state: "passed" }];
  await Promise.all([waiting.tick(), waiting.tick()]);
  assert.equal(waiting.merged.length, 1);
  assert.deepEqual(waiting.posts.map((p) => p.sessionID).sort(), ["ses_lead", "ses_second"]);

  const ask = world({ level: "ask" });
  await ask.call();
  await ask.call();
  assert.equal(ask.cards.length, 1);
});

test("a project chat merges only in its own repository: naming another project is refused, and there is no way to name a repository", async () => {
  const w = world();
  const r = await w.call({ project: "other-2" });
  assert.equal(r.ok, false);
  assert.match(r.message, /widget-1 only/);
  assert.equal(w.merged.length, 0);
  assert.equal((await w.call({ project: "widget-1" })).ok, true);
});

test("Manta's own conversation names the project by its id and merges in that project's repository", async () => {
  const w = world({ kind: "manta" });
  const none = await w.call();
  assert.equal(none.ok, false);
  assert.match(none.message, /project/);
  assert.match((await w.call({ project: "nope-9" })).message, /nope-9/);
  const r = await w.call({ project: "other-2" });
  assert.equal(r.ok, true);
  assert.equal(w.merged[0].target, "git@github.com:acme/other.git");
});

test("only a chat Manta leads can use it: a task, another chat, or a subagent is refused", async () => {
  for (const reach of [{ kind: "none" }, { kind: "project", project: "widget-1", directory: "/p/widget", viaSubagent: true }]) {
    const w = world();
    w.reach = reach;
    const r = await w.call();
    assert.equal(r.ok, false);
    assert.equal(w.merged.length, 0);
  }
});

test("a forge that can't be read, or refuses the merge, is said, never reported as done", async () => {
  const unread = world({ gate: async () => ({ ok: false, error: "network", message: "Couldn't reach the forge." }) });
  assert.deepEqual(await unread.call(), { ok: false, error: "network", message: "Couldn't reach the forge. Nothing was merged." });
  const refused = world();
  refused.mergeAnswer = { ok: false, error: "cannot_merge", message: "Cannot merge." };
  const r = await refused.call();
  assert.equal(r.ok, false);
  assert.match(r.message, /Cannot merge/);
});

test("the raw merge command is refused in a led chat only when the tool can do the merge there", async () => {
  const w = world();
  for (const command of ["gh pr merge 7 --squash --admin", "cd /x && gh pr merge 7; ./deploy.sh", "GH_TOKEN=x glab mr merge 7"]) {
    assert.match((await w.engine.commandRefusal("ses_lead", command)) ?? "", /git_merge/, command);
  }
  for (const command of ["gh pr view 7", "git merge origin/main", "echo 'gh pr merge'", ""]) assert.equal(await w.engine.commandRefusal("ses_lead", command), null, command);
  w.signedIn = false; // no forge login: the tool couldn't merge, so the command is left
  assert.equal(await w.engine.commandRefusal("ses_lead", "gh pr merge 7"), null);
  w.signedIn = true;
  w.reach = { ...w.reach, directory: "/p/nowhere" }; // no forge repository here
  assert.equal(await w.engine.commandRefusal("ses_lead", "gh pr merge 7"), null);
  w.reach = { kind: "none" };
  assert.equal(await w.engine.commandRefusal("ses_task", "gh pr merge 7"), null);
  w.reach = { kind: "manta", project: null, directory: "/m" };
  assert.match(await w.engine.commandRefusal("ses_manta", "gh pr merge 7"), /project/);
  w.reach = { kind: "project", project: "widget-1", directory: "/p/widget", viaSubagent: true };
  assert.match(await w.engine.commandRefusal("ses_sub", "gh pr merge 7"), /git_merge/);
});

test("Never refuses the raw command too", async () => {
  const w = world({ level: "never" });
  assert.match(await w.engine.commandRefusal("ses_lead", "gh pr merge 7"), /turned off/);
});

// ---- a branch with no required checks goes by the checks reported on the commit ----------------------------------------

const check = (name, state) => ({ name, state });

test("nothing required, a check still running: refused, or waited for and merged once it passed, saying which rule applied", async () => {
  const w = world();
  w.reported = [check("CI", "pending"), check("lint", "passed")];
  const now = await w.call();
  assert.equal(now.ok, false);
  assert.match(now.message, /no required checks.*CI \(still running\)/);
  const r = await w.call({ whenChecksPass: true });
  assert.equal(r.status, "waiting");
  assert.match(r.message, /no required checks/);
  await w.flush();
  assert.equal(w.merged.length, 0);
  w.reported = [check("CI", "passed"), check("lint", "passed")];
  await w.tick();
  assert.equal(w.merged.length, 1);
  assert.match(w.posts.at(-1).text, /no required checks.*reported on this commit.*all passed: CI, lint/);
});

test("nothing required, a check that failed on the commit: refused and named, also with whenChecksPass", async () => {
  const w = world();
  w.reported = [check("CI", "failed"), check("lint", "passed")];
  for (const whenChecksPass of [false, true]) {
    const r = await w.call({ whenChecksPass });
    assert.equal(r.ok, false);
    assert.match(r.message, /no required checks.*CI \(failed\)/);
  }
  assert.equal(w.merged.length, 0);
});

test("nothing required, all passed: merged, and a sign-in that can't see other apps' checks is said", async () => {
  const w = world();
  w.reported = [check("CI", "passed")];
  w.partial = true;
  const r = await w.call();
  assert.equal(r.status, "merged");
  assert.match(r.message, /all passed: CI/);
  assert.match(r.message, /another app/);
});

test("no check reported: pending for 2 minutes after the pull request last changed, then merged saying none ran", async () => {
  const w = world();
  w.time = Date.parse("2026-12-22T10:01:59Z");
  w.updatedAt = "2026-12-22T10:00:00Z";
  const early = await w.call();
  assert.equal(early.ok, false);
  assert.equal(early.error, "checks_pending");
  assert.equal((await w.call({ whenChecksPass: true })).status, "waiting");
  await w.flush();
  assert.equal(w.merged.length, 0);
  w.time = Date.parse("2026-12-22T10:02:00Z");
  await w.tick();
  assert.equal(w.merged.length, 1);
  assert.match(w.posts.at(-1).text, /no check was reported on this commit, so none ran/);
});

test("no check reported and no time to go by: not merged", async () => {
  const w = world();
  w.updatedAt = undefined;
  assert.equal((await w.call()).ok, false);
  assert.equal(w.merged.length, 0);
});

test("a check that appears during the 2 minutes is waited for like any other", async () => {
  const w = world();
  w.updatedAt = new Date(w.time).toISOString();
  await w.call({ whenChecksPass: true });
  w.reported = [check("CI", "pending")];
  w.time += 600_000;
  await w.tick();
  assert.equal(w.merged.length, 0);
  w.reported = [check("CI", "failed")];
  await w.tick();
  assert.equal(w.merged.length, 0);
  assert.match(w.posts.at(-1).text, /has not merged.*CI \(failed\)/);
});

test("with required checks, only they decide, and the answer says so", async () => {
  const w = world();
  w.required = [check("build", "passed")];
  w.reported = undefined;
  const r = await w.call();
  assert.equal(r.status, "merged");
  assert.match(r.message, /required checks had passed/);
});

// ---- review 2026-12-22 (owner review of git merge), findings 1 to 4 and 6 -------------------------------------------------

test("Ask: a yes given while the forge is still working out whether it can be merged is kept, also without whenChecksPass, for up to 6 hours", async () => {
  const w = world({ level: "ask" });
  await w.call();
  w.pr.mergeable = null;
  await w.answer("Merge");
  await w.flush();
  await w.tick();
  assert.equal(w.merged.length, 0);
  assert.equal(w.posts.length, 0);
  w.pr.mergeable = true;
  await w.tick();
  assert.equal(w.merged.length, 1);
  assert.equal(w.posts.length, 1);
  assert.match(w.posts[0].text, /Merged/);

  const late = world({ level: "ask" });
  await late.call();
  late.pr.mergeable = null;
  await late.answer("Merge");
  late.time += 6 * 3_600_000 + 1;
  await late.tick();
  assert.equal(late.merged.length, 0);
  assert.match(late.posts[0].text, /after 6 hours/);
});

test("Ask: after the yes, a red check, a moved commit and a closed pull request still end it", async () => {
  for (const [change, said] of [
    [(w) => (w.required = [{ name: "ci", state: "failed" }]), /ci \(failed\)/],
    [(w) => (w.pr.headSha = NEW_SHA), /head moved/],
    [(w) => (w.pr.state = "closed"), /closed/],
  ]) {
    const w = world({ level: "ask" });
    await w.call();
    w.pr.mergeable = null;
    change(w);
    await w.answer("Merge");
    await w.tick();
    assert.equal(w.merged.length, 0);
    assert.match(w.posts.at(-1).text, said);
  }
});

test("a project chat whose own project can't be told names no project; it still merges in its own folder's repository", async () => {
  const w = world();
  w.reach = { ...w.reach, project: null };
  for (const project of ["other-2", "widget-1"]) {
    const r = await w.call({ project });
    assert.equal(r.ok, false, project);
    assert.equal(r.error, "other_project");
  }
  assert.equal(w.merged.length, 0);
  assert.equal((await w.call()).status, "merged");
  assert.deepEqual(w.merged.map((m) => m.target), [REMOTE]);
});

test("another branch rule unmet: refused and named, nothing merged, also when it shows after a wait or a yes", async () => {
  const w = world();
  w.otherRule = "a code owner's review";
  const r = await w.call();
  assert.equal(r.ok, false);
  assert.match(r.message, /a code owner's review.*Try again in a minute; if it says the same, the user has to merge it on GitHub/);

  w.required = [{ name: "ci", state: "pending" }];
  assert.equal((await w.call({ whenChecksPass: true })).status, "waiting", "while a check runs, the rule can't be told apart from it");
  await w.flush();
  w.required = [{ name: "ci", state: "passed" }];
  await w.tick();
  assert.equal(w.posts.length, 0, "one pass is not enough: the forge can say blocked for a moment after the checks pass");
  w.time += 30_000;
  await w.tick();
  assert.match(w.posts.at(-1).text, /has not merged.*a code owner's review.*the user has to merge it on GitHub/);

  const asked = world({ level: "ask" });
  await asked.call();
  asked.otherRule = "code scanning results";
  await asked.answer("Merge");
  await asked.flush();
  await asked.tick();
  assert.equal(asked.posts.length, 0, "two passes at once are not 30 s apart");
  w.time += 30_000;
  asked.time += 30_000;
  await asked.tick();
  assert.match(asked.posts.at(-1).text, /code scanning results/);
  assert.equal(w.merged.length + asked.merged.length, 0);
});

test("a rule that was unmet for one pass only ends nothing: the two have to be in a row", async () => {
  const w = world();
  w.required = [{ name: "ci", state: "pending" }];
  await w.call({ whenChecksPass: true });
  await w.flush();
  w.required = [{ name: "ci", state: "passed" }];
  w.otherRule = "code scanning results";
  await w.tick();
  w.time += 30_000;
  w.required = [{ name: "ci", state: "pending" }];
  w.otherRule = null;
  await w.tick();
  w.time += 30_000;
  w.required = [{ name: "ci", state: "passed" }];
  w.otherRule = "code scanning results";
  await w.tick();
  assert.equal(w.posts.length, 0);
  w.otherRule = null;
  await w.tick();
  assert.equal(w.merged.length, 1);
});

test("a lost answer to the merge (dropped connection or 5xx): it couldn't be told, never 'has not merged'; a waiting request reads again", async () => {
  for (const error of ["network", "http_502"]) {
    const w = world();
    w.mergeAnswer = { ok: false, error, message: "The forge couldn't be reached." };
    const r = await w.call();
    assert.equal(r.ok, false, error);
    assert.match(r.message, /couldn't tell whether it merged.*call git_merge again to check/i, error);
    assert.doesNotMatch(r.message, /has not merged/, error);

    w.required = [{ name: "ci", state: "pending" }];
    await w.call({ whenChecksPass: true });
    await w.flush();
    w.required = [{ name: "ci", state: "passed" }];
    await w.tick();
    assert.equal(w.posts.length, 0, `${error}: the request is kept`);
    // it had merged after all: the next pass reads that
    w.pr.state = "merged";
    await w.tick();
    assert.match(w.posts.at(-1).text, /^Merged /, error);
  }
});

test("a lost answer on a pull request that then can't be read for 6 hours ends saying it couldn't be told", async () => {
  let readable = true;
  const w = world();
  const gate = w.deps.forge.gate;
  w.deps.forge.gate = async (...args) => (readable ? gate(...args) : { ok: false, error: "network", message: "Couldn't reach the forge." });
  w.required = [{ name: "ci", state: "pending" }];
  await w.call({ whenChecksPass: true });
  await w.flush();
  w.required = [{ name: "ci", state: "passed" }];
  w.mergeAnswer = { ok: false, error: "http_503", message: "The forge couldn't be reached." };
  await w.tick();
  readable = false;
  w.time += 6 * 3_600_000 + 1;
  await w.tick();
  assert.match(w.posts.at(-1).text, /couldn't tell whether it merged/i);
  assert.doesNotMatch(w.posts.at(-1).text, /has not merged/);
});

test("nothing required, a check already passed: nothing merges until 2 minutes after the last change; a failed one refuses at once", async () => {
  const w = world();
  w.reported = [check("cla", "passed")];
  w.updatedAt = new Date(w.time - 5000).toISOString();
  const early = await w.call();
  assert.equal(early.error, "checks_pending");
  assert.match(early.message, /less than 2 minutes ago/);
  await w.call({ whenChecksPass: true });
  await w.flush();
  assert.equal(w.merged.length, 0);
  w.time += 115_000;
  await w.tick();
  assert.equal(w.merged.length, 1);
  assert.match(w.posts.at(-1).text, /all passed: cla/);

  const red = world();
  red.reported = [check("cla", "failed")];
  red.updatedAt = new Date(red.time).toISOString();
  assert.equal((await red.call({ whenChecksPass: true })).error, "blocked");
});

test("Manta's own conversation: a merge command naming a repository that is no project on this box runs", async () => {
  const w = world({ kind: "manta" });
  const refused = async (command) => (await w.engine.commandRefusal("ses_manta", command)) !== null;
  for (const command of [
    "gh pr merge 7 --repo acme/elsewhere",
    "gh pr merge 7 -R acme/elsewhere --squash",
    "gh pr merge 7 --repo=github.com/acme/elsewhere",
    "gh pr merge https://github.com/acme/elsewhere/pull/7",
    "cd /x && gh pr merge 7 -Racme/elsewhere",
    "glab mr merge 7 -R https://gitlab.com/acme/group/elsewhere",
  ]) assert.equal(await refused(command), false, command);
  for (const command of [
    "gh pr merge 7",
    "gh pr merge 7 --repo acme/widget",
    "gh pr merge 7 -R ACME/Widget",
    "gh pr merge https://github.com/acme/other/pull/7",
    "gh pr merge 7 -R git@github.com:acme/widget.git",
    'gh pr merge 7 --repo "$REPO"',
    "gh pr merge 7 --body 'see https://github.com/acme/elsewhere/pull/1'",
    "gh pr merge 7 --body https://github.com/acme/elsewhere/pull/1",
    "gh pr merge 7 -R acme/elsewhere && gh pr merge 8",
  ]) assert.equal(await refused(command), true, command);
  w.reach = { kind: "project", project: "widget-1", directory: "/p/widget", viaSubagent: false };
  assert.equal(await refused("gh pr merge 7 --repo acme/elsewhere"), true, "a project chat's command is judged as before");
});

// ---- review of PR #2153: the target branch, a card that is gone, the 6 hours ----------------------------------------------

const SIX_HOURS = 6 * 3_600_000;

test("a pull request the forge blocks is refused and says why, at the call and at the end of a wait", async () => {
  const w = world();
  w.blocked = "main merges through a merge queue";
  const r = await w.call();
  assert.equal(r.ok, false);
  assert.match(r.message, /merge queue/);

  const waiting = world();
  waiting.required = [{ name: "ci", state: "pending" }];
  await waiting.call({ whenChecksPass: true });
  waiting.required = [{ name: "ci", state: "passed" }];
  waiting.blocked = "main merges through a merge queue";
  await waiting.tick();
  assert.match(waiting.posts[0].text, /not merged.*merge queue/);
  assert.equal(w.merged.length + waiting.merged.length, 0);
});

test("a yes for merging into one branch never merges into another, and the next card names the new one", async () => {
  const w = world({ level: "ask" });
  w.pr.baseRef = "feature-1";
  await w.call();
  w.pr.baseRef = "main";
  await w.answer("Merge");
  await w.tick();
  assert.equal(w.merged.length, 0);
  assert.equal(w.posts.length, 1);
  assert.match(w.posts[0].text, /not merged.*target branch changed from feature-1 to main/);
  await w.call();
  assert.match(w.cards.at(-1).question, /into main/);
  assert.equal(w.merged.length, 0);
});

/** A wait for a merge into feature-1, whose pull request is then retargeted to main with its checks passed. */
async function retargetedWait(level) {
  const w = world({ level });
  w.pr.baseRef = "feature-1";
  w.required = [{ name: "ci", state: "pending" }];
  await w.call({ whenChecksPass: true });
  w.pr.baseRef = "main";
  w.required = [{ name: "ci", state: "passed" }];
  return w;
}

test("a changed target branch ends a wait, on Auto and on Tell me", async () => {
  for (const level of ["auto", "tell"]) {
    const w = await retargetedWait(level);
    await w.tick();
    assert.equal(w.merged.length, 0, level);
    assert.match(w.posts[0].text, /target branch changed from feature-1 to main/);
  }
});

test("asked again after the target branch changed: refused, the card is taken down and the other chat is told", async () => {
  for (const level of ["ask", "auto"]) {
    const w = await retargetedWait(level);
    const r = await w.call({ sessionID: "ses_second" });
    assert.equal(r.ok, false, level);
    assert.match(r.message, /target branch changed from feature-1 to main/);
    assert.deepEqual(w.withdrawn, level === "ask" ? ["sq_1"] : []);
    assert.deepEqual(w.posts.map((p) => p.sessionID), ["ses_lead"]);
    assert.match(w.posts[0].text, /target branch changed/);
    assert.equal(w.merged.length, 0);
  }
});

/** A world with the real question store, so a card's life is the real one. */
async function withQuestions(t, run) {
  const root = await mkdtemp(join(tmpdir(), "merge-cards-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const w = world({ level: "ask" });
  w.gone = new Set();
  const tq = createTaskQuestions({ root, now: () => w.time, publish() {}, delegate: { loadRecords: async () => [], loadRecordsStrict: async () => [] }, oc: {}, sessions: { exists: async (s) => !w.gone.has(s) }, log: { warn() {}, info() {} } });
  w.deps.questions = { raise: (card) => tq.raise(card), withdraw: (id, why) => tq.withdraw(id, why) };
  w.engine = createAgentMerger(w.deps);
  tq.onBoxAnswer("merge", (q, reply) => w.engine.answered(q, reply));
  await run(w, tq);
}

test("a chat deleted with its card open: another chat gets a new card and its yes merges", async (t) => {
  await withQuestions(t, async (w, tq) => {
    await w.call();
    w.gone.add("ses_lead");
    w.time += 60_000;
    await tq.sweep();
    assert.equal((await tq.listOpen()).length, 0);
    const r = await w.call({ sessionID: "ses_second" });
    assert.equal(r.status, "asking");
    assert.doesNotMatch(r.message, /already asked/);
    const open = await tq.listOpen();
    assert.deepEqual(open.map((q) => q.parentSessionID), ["ses_second"]);
    await tq.answer(open[0].id, [["Merge"]]);
    await tq.idle();
    await w.flush();
    assert.equal(w.merged.length, 1);
    assert.ok(w.posts.some((p) => p.sessionID === "ses_second" && /Merged/.test(p.text)));
  });
});

test("a card that was never stored is put up at the next call; one that was is not put up twice", async (t) => {
  await withQuestions(t, async (w, tq) => {
    // the box stops between keeping the request and storing its card: no card, no card id
    await w.call();
    await tq.withdraw((await tq.listOpen())[0].id, "test");
    delete w.saved.merges[0].questionId;
    assert.doesNotMatch((await w.call()).message, /already asked/);
    assert.equal((await tq.listOpen()).length, 1);
    // ... and between storing the card and keeping its id
    delete w.saved.merges[0].questionId;
    await w.call({ sessionID: "ses_second" });
    const open = await tq.listOpen();
    assert.equal(open.length, 1);
    assert.match((await w.call()).message, /already asked/);
    await tq.answer(open[0].id, [["Merge"]]);
    await tq.idle();
    await w.flush();
    assert.equal(w.merged.length, 1);
  });
});

// The card's Result line (spec 2026-12-23-iphone-app.md C1).
const RESULT = { text: "You can now export a report.", itemId: "itm_1", number: 12 };

test("the merge card carries the Result of its commit beside the box, which stays the same with and without one", async () => {
  const plain = world({ level: "ask" });
  await plain.call();
  assert.equal("result" in plain.cards[0], false, "without a Result the card is as before");

  const w = world({ level: "ask" });
  const asked = [];
  w.deps.resultOf = (project, sha) => (asked.push([project, sha]), RESULT);
  w.engine = createAgentMerger(w.deps);
  await w.call({ commit: SHA.slice(0, 8) });
  assert.deepEqual(w.cards[0].result, RESULT);
  assert.deepEqual(asked, [["widget-1", SHA]]);
  assert.deepEqual(w.cards[0].box, plain.cards[0].box);
});

test("a Result that can't be read leaves the card as it is today", async () => {
  const w = world({ level: "ask" });
  const warned = [];
  w.deps.resultOf = () => { throw new Error("store is locked"); };
  w.deps.log = { warn: (m) => warned.push(m) };
  w.engine = createAgentMerger(w.deps);
  assert.equal((await w.call()).status, "asking");
  assert.equal("result" in w.cards[0], false);
  assert.match(warned.join("\n"), /store is locked/);
});

test("with the real question store: a Result that appears later doesn't ask twice, and the answer still matches", async (t) => {
  await withQuestions(t, async (w, tq) => {
    let result = RESULT;
    w.deps.resultOf = () => result;
    w.engine = createAgentMerger(w.deps);
    await w.call();
    assert.deepEqual((await tq.listOpen())[0].result, RESULT);
    result = { ...RESULT, text: "Something else." };
    assert.match((await w.call({ sessionID: "ses_second" })).message, /already asked/);
    const open = await tq.listOpen();
    assert.equal(open.length, 1);
    await tq.answer(open[0].id, [["Merge"]]);
    await tq.idle();
    await w.flush();
    assert.equal(w.merged.length, 1);
  });
});

test("a merge that only becomes ready after its 6 hours is not carried out, and the chat is told once", async () => {
  for (const level of ["auto", "tell", "ask"]) {
    const w = world({ level });
    w.required = [{ name: "ci", state: "pending" }];
    await w.call({ whenChecksPass: true });
    if (level === "ask") await w.answer("Merge");
    w.required = [{ name: "ci", state: "passed" }];
    w.time += SIX_HOURS + 1;
    await createAgentMerger(w.deps).tick();
    await w.tick();
    assert.equal(w.merged.length, 0, level);
    assert.equal(w.posts.length, 1);
    assert.match(w.posts[0].text, /not merged.*6 hours/);
  }
});

test("asked again after the 6 hours: the old yes is not used, the other chat is told it ended, and the user is asked anew", async () => {
  const w = world({ level: "ask" });
  w.pr.mergeable = null;
  await w.call({ whenChecksPass: true });
  await w.answer("Merge");
  w.pr.mergeable = true;
  w.time += SIX_HOURS + 1;
  const r = await w.call({ sessionID: "ses_second" });
  assert.equal(r.status, "asking");
  assert.equal(w.cards.length, 2);
  assert.equal(w.merged.length, 0);
  assert.deepEqual(w.posts.map((p) => p.sessionID), ["ses_lead"]);
  assert.match(w.posts[0].text, /not merged.*6 hours/);
});

// The user's answer of 22 Dec ("Merge with your rights"): when a missing approval is the only unmet rule, Manta merges anyway with the
// owner's login and says so. `approvalOnly` is the gate's finding that nothing else holds it (mergeGate.test.mjs says when).
const noApproval = (opts, over = {}) => Object.assign(world(opts), { otherRule: "a code owner's review", approvalOnly: { rule: "a code owner's review", methods: null }, ...over });
const PASSED = /own rights.*a code owner's review/;

test("only an approval is missing: Auto and Tell me merge with the owner's login and say which rule was passed over", async () => {
  for (const level of ["auto", "tell"]) {
    const w = noApproval({ level });
    const r = await w.call();
    assert.equal(r.status, "merged", level);
    assert.match(r.message, PASSED);
    assert.deepEqual(w.merged, [{ target: REMOTE, number: 7, sha: SHA, method: "merge" }]);
  }
});

test("only an approval is missing: Never still refuses, at once and while waiting", async () => {
  const w = noApproval({ level: "never" });
  assert.match((await w.call()).message, /turned off/);
  const waiting = noApproval({}, { required: [{ name: "ci", state: "pending" }] });
  await waiting.call({ whenChecksPass: true });
  waiting.level = "never";
  waiting.required = [{ name: "ci", state: "passed" }];
  await waiting.tick();
  assert.equal(w.merged.length + waiting.merged.length, 0);
});

test("only an approval is missing: on Ask the card names it before the yes, and the result says it was passed over", async () => {
  const w = noApproval({ level: "ask" });
  assert.equal((await w.call()).status, "asking");
  assert.match(w.cards[0].question, /a code owner's review/);
  assert.equal(w.merged.length, 0);
  await w.answer("Merge");
  await w.flush();
  assert.equal(w.merged.length, 1);
  assert.equal(w.cards.length, 1);
  assert.match(w.posts[0].text, PASSED);
});

test("Ask: an approval that goes missing after the card or the yes is named on a new card before anything is merged", async () => {
  // the card said nothing about an approval; it is found missing when the yes comes in
  const after = world({ level: "ask" });
  await after.call();
  assert.doesNotMatch(after.cards[0].question, /review/);
  Object.assign(after, { otherRule: "a code owner's review", approvalOnly: { rule: "a code owner's review", methods: null } });
  await after.answer("Merge");
  await after.flush();
  assert.equal(after.merged.length, 0);
  assert.equal(after.cards.length, 2);
  assert.match(after.cards[1].question, /a code owner's review/);
  await after.answer("Merge");
  await after.flush();
  assert.equal(after.merged.length, 1);
  // asked again while the first card is still up: it is replaced by one that names it
  const again = world({ level: "ask" });
  await again.call();
  Object.assign(again, { otherRule: "a code owner's review", approvalOnly: { rule: "a code owner's review", methods: null } });
  await again.call();
  assert.deepEqual(again.withdrawn, ["sq_1"]);
  assert.match(again.cards[1].question, /a code owner's review/);
  // the approval arrived while that card is up: it is replaced too
  Object.assign(again, { otherRule: null, approvalOnly: null });
  await again.call();
  assert.deepEqual(again.withdrawn, ["sq_1", "sq_2"]);
  assert.doesNotMatch(again.cards[2].question, /review/);
  // a yes that covers the rule is not asked for again, also when the forge can't say for a moment what holds it
  const kept = noApproval({ level: "ask" });
  await kept.call();
  await kept.answer("Merge");
  Object.assign(kept, { otherRule: null, approvalOnly: null });
  kept.pr.mergeable = null;
  await kept.call({ whenChecksPass: true });
  Object.assign(kept, { otherRule: "a code owner's review", approvalOnly: { rule: "a code owner's review", methods: null } });
  kept.pr.mergeable = true;
  await kept.tick();
  assert.equal(kept.merged.length, 1);
  assert.equal(kept.cards.length, 1);
});

test("approval missing plus a required check that failed: refused and the check named, at every setting", async () => {
  for (const level of ["auto", "tell", "ask"]) {
    const w = noApproval({ level }, { required: [{ name: "ci", state: "failed" }] });
    const r = await w.call({ whenChecksPass: true });
    assert.equal(r.ok, false, level);
    assert.match(r.message, /ci \(failed\)/);
    assert.equal(w.merged.length + w.cards.length, 0);
  }
});

test("approval missing plus a running or unreported required check: never merged before it passes; red ends the wait", async () => {
  for (const state of ["pending", "missing"]) {
    const w = noApproval({}, { required: [{ name: "ci", state }] });
    assert.equal((await w.call()).ok, false, state);
    assert.equal((await w.call({ whenChecksPass: true })).status, "waiting");
    await w.tick();
    assert.equal(w.merged.length, 0);
    w.required = [{ name: "ci", state: "passed" }];
    await w.tick();
    assert.equal(w.merged.length, 1);
    assert.match(w.posts[0].text, PASSED);
  }
  const red = noApproval({}, { required: [{ name: "ci", state: "pending" }] });
  await red.call({ whenChecksPass: true });
  red.required = [{ name: "ci", state: "failed" }];
  await red.tick();
  assert.equal(red.merged.length, 0);
  assert.match(red.posts[0].text, /has not merged.*ci \(failed\)/);
});

test("approval missing never passes over the 2 minutes, a moved commit, a draft, conflicts or a blocking reason", async () => {
  const cases = [
    { updatedAt: new Date(1_000_000 - 60_000).toISOString() },
    { pr: { draft: true } },
    { pr: { mergeable: false, mergeBlockedReason: "conflicts" } },
    { pr: { headSha: NEW_SHA } },
    { blocked: "the branch must be up to date with main first" },
  ];
  for (const { pr, ...over } of cases) {
    const w = noApproval({}, over);
    Object.assign(w.pr, pr);
    assert.equal((await w.call()).ok, false, JSON.stringify({ pr, ...over }));
    assert.equal(w.merged.length, 0);
  }
  const moved = noApproval({}, { required: [{ name: "ci", state: "pending" }] });
  await moved.call({ whenChecksPass: true });
  moved.pr.baseRef = "release";
  moved.required = [{ name: "ci", state: "passed" }];
  await moved.tick();
  assert.equal(moved.merged.length, 0);
});

test("cause unknown (the gate can't tell a missing approval is all of it): refused and named, at every setting", async () => {
  for (const level of ["auto", "ask"]) {
    const w = noApproval({ level }, { approvalOnly: null });
    const r = await w.call();
    assert.equal(r.ok, false);
    assert.match(r.message, /a code owner's review.*can't confirm/);
    assert.equal(w.merged.length + w.cards.length, 0);
  }
});

test("a merge method the branch doesn't allow is not passed over with the approval", async () => {
  const w = noApproval({}, { approvalOnly: { rule: "a code owner's review", methods: ["squash"] } });
  const r = await w.call();
  assert.equal(r.ok, false);
  assert.match(r.message, /only squash/);
  assert.equal(w.merged.length, 0);
  assert.equal((await w.call({ method: "squash" })).status, "merged");
});

test("a merge that fails for another reason isn't reported as the forge refusing the owner's login", async () => {
  const w = noApproval({}, { mergeAnswer: { ok: false, error: "network", message: "The forge couldn't be reached." } });
  const r = await w.call();
  assert.match(r.message, /couldn't be reached/);
  assert.doesNotMatch(r.message, /refused/);
});

test("the forge refuses the merge anyway: said plainly, tried once, nothing else tried", async () => {
  const refusal = { ok: false, error: "cannot_merge", message: "Cannot merge: the PR is blocked." };
  const w = noApproval({}, { mergeAnswer: refusal });
  let tries = 0;
  const merge = w.deps.forge.merge;
  w.deps.forge.merge = (...args) => (tries++, merge(...args));
  const r = await w.call();
  assert.equal(r.ok, false);
  assert.match(r.message, /has not merged.*Cannot merge: the PR is blocked.*refused.*a code owner's review/);
  await w.tick();
  assert.equal(tries, 1);
  const waited = noApproval({ level: "ask" }, { mergeAnswer: refusal });
  await waited.call();
  await waited.answer("Merge");
  await waited.flush();
  await waited.tick();
  assert.match(waited.posts[0].text, /has not merged.*refused.*a code owner's review/);
  assert.equal(waited.posts.length, 1);
});

test("a yes on a merge card does nothing once merging is at Never", async () => {
  const w = world({ level: "ask" });
  await w.call();
  w.level = "never";
  await w.answer("Merge");
  await w.flush();
  assert.equal(w.merged.length, 0);
});

const GREEN_CI = [{ name: "ci", state: "passed" }];

test("A failed optional check is said in the result, and doesn't stop the merge", async () => {
  const w = world();
  w.required = GREEN_CI;
  w.optionalFailed = ["electron"];
  const r = await w.call();
  assert.equal(r.status, "merged");
  assert.match(r.message, /1 optional check failed: electron\./);
});

test("A check's name is shown as one short line", async () => {
  const w = world();
  w.required = GREEN_CI;
  w.optionalFailed = [`lint\n\n# Heading\n${"x".repeat(300)}`];
  const r = await w.call();
  assert.match(r.message, /1 optional check failed: lint # Heading x{65}\./);
});

test("Ask: the merge question and the result name the failed optional checks", async () => {
  const w = world({ level: "ask" });
  w.required = GREEN_CI;
  w.optionalFailed = ["electron", "preview"];
  await w.call();
  assert.match(w.cards[0].question, /2 optional checks failed: electron, preview\./);
  await w.answer("Merge");
  await w.flush();
  assert.equal(w.merged.length, 1);
  assert.match(w.posts[0].text, /2 optional checks failed: electron, preview\./);
});

test("A check that fails while Manta waits is in the result; asking again while the card is up renews the card", async () => {
  const waiting = world();
  waiting.required = [{ name: "ci", state: "pending" }];
  waiting.optionalFailed = [];
  await waiting.call({ whenChecksPass: true });
  waiting.required = GREEN_CI;
  waiting.optionalFailed = ["electron"];
  await waiting.flush();
  assert.match(waiting.posts[0].text, /1 optional check failed: electron\./);

  const asked = world({ level: "ask" });
  asked.required = GREEN_CI;
  asked.optionalFailed = [];
  await asked.call();
  assert.doesNotMatch(asked.cards[0].question, /optional/);
  asked.optionalFailed = ["electron"];
  await asked.call();
  assert.deepEqual(asked.withdrawn, ["sq_1"]);
  assert.match(asked.cards[1].question, /1 optional check failed: electron\./);
});

// ---- the record of a merge (side chats) -----------------------------------------------------------------------------

function recording(over) {
  const w = world(over);
  w.learned = [];
  w.deps.onMerged = (m) => w.learned.push(m);
  w.engine = createAgentMerger(w.deps);
  w.pr.headRef = "add-a";
  return w;
}
const settle = () => new Promise((r) => setImmediate(r));
const record = { repo: "acme/widget", number: 7, sha: SHA, base: "main", branch: "add-a", sessionID: "ses_lead", project: "widget-1" };

test("a merge made at the call is told once it merged, with who asked and when", async () => {
  const w = recording();
  await w.call();
  await settle();
  assert.deepEqual(w.learned, [{ ...record, at: 1_000_000 }]);
});

test("a merge after a wait keeps the time of the call, and one already merged is told too", async () => {
  const w = recording();
  w.required = [{ name: "ci", state: "pending" }];
  await w.call({ whenChecksPass: true });
  await settle();
  assert.deepEqual(w.learned, []);
  w.required = [{ name: "ci", state: "passed" }];
  w.time += 60_000;
  await w.tick();
  await settle();
  assert.deepEqual(w.learned, [{ ...record, at: 1_000_000 }]);

  const merged = recording();
  merged.pr.state = "merged";
  await merged.call();
  await settle();
  assert.deepEqual(merged.learned, [{ ...record, at: 1_000_000 }]);
});

test("a waiting merge made elsewhere is told", async () => {
  const w = recording();
  w.required = [{ name: "ci", state: "pending" }];
  await w.call({ whenChecksPass: true });
  w.pr.state = "merged";
  await w.tick();
  await settle();
  assert.equal(w.learned.length, 1);
});

test("a record that fails is logged and the merge is as before", async () => {
  const w = world();
  const warnings = [];
  w.deps.log = { warn: (m) => warnings.push(m) };
  w.deps.onMerged = () => {
    throw new Error("disk full");
  };
  w.engine = createAgentMerger(w.deps);
  const r = await w.call();
  await settle();
  assert.deepEqual([r.ok, r.status, w.merged.length], [true, "merged", 1]);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /couldn't record.*disk full/);
});

// What a merge through Manta reads first (fix design 2026-12-22, brief 3): the pull request as it is NOW and every check the
// forge REQUIRES of it. A required check that is pending or hasn't reported is never "passed", a read that fails or is served
// from memory is a failure (never "no required checks"), and a repository that requires none says so with an empty list.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createGithubAdapter, GithubRequestError } from "./github.mjs";
import { createGitlabAdapter } from "./gitlab.mjs";
import { recordingRequest } from "./recordingRequest.mjs";

const REPO = { owner: "acme", repo: "widget" };
const GH = "https://api.github.com/repos/acme/widget";
const PULL = { number: 7, title: "Add a", html_url: "https://github.com/acme/widget/pull/7", state: "open", draft: false, merged: false, mergeable: true, mergeable_state: "clean", head: { ref: "f", sha: "abc" }, base: { ref: "main" } };
const unprotected = { protected: false, protection: { enabled: false, required_status_checks: { enforcement_level: "off", contexts: [], checks: [] } } };
const protectedClassic = (checks, contexts = []) => ({ protected: true, protection: { enabled: true, required_status_checks: { enforcement_level: "non_admins", contexts, checks } } });
const ruleChecks = (...checks) => [{ type: "required_status_checks", parameters: { required_status_checks: checks } }];
const runsUrl = (page = 1) => `${GH}/commits/abc/check-runs?per_page=100&page=${page}`;
const statusUrl = (page = 1) => `${GH}/commits/abc/status?per_page=100&page=${page}`;
const actionsUrl = `${GH}/actions/runs?head_sha=abc&per_page=100&page=1`;
const wfUrl = (path, ref = "abc") => `${GH}/contents/${path}?ref=${ref}`;
const file = (text) => ({ encoding: "base64", content: Buffer.from(text).toString("base64") });
const CI = ".github/workflows/ci.yml";
let ids = 0;
const flow = (name, conclusion = "success", { status = "completed", event = "push", workflow = name, suite, path = CI } = {}) => {
  const id = ++ids;
  return { id, workflow_id: workflow, name, event, path, status, conclusion: status === "completed" ? conclusion : null, check_suite_id: suite ?? id };
};
const forbidden = () => new GithubRequestError(403, "u");
const run = (name, status = "completed", conclusion = "success", app = 15368) => ({ name, status, conclusion, app: { id: app } });

/** A GitHub world: `pull`, `branch`, `rules` (value or Error), `runs`, `statuses`. */
function gh({ pull = PULL, branch = unprotected, rules = [], runs = [], statuses = [], actions = [], more = {} } = {}) {
  const request = recordingRequest({
    [`${GH}/pulls/7`]: pull,
    [`${GH}/branches/main`]: branch,
    [`${GH}/rules/branches/main?per_page=100&page=1`]: rules,
    [runsUrl()]: { total_count: runs.length, check_runs: runs },
    [statusUrl()]: { total_count: statuses.length, statuses },
    [actionsUrl]: { total_count: actions.length, workflow_runs: actions },
    ...more,
  });
  return { request, adapter: createGithubAdapter(request) };
}
const states = (gate) => Object.fromEntries(gate.required.map((r) => [r.name, r.state]));
const read = async (w) => (await w.adapter.getMergeGate(REPO, 7)).data;

test("GitHub: each required check is passed, pending, failed or missing; only success, neutral and skipped pass", async () => {
  const w = gh({
    branch: { protected: true, protection: { enabled: false, required_status_checks: { enforcement_level: "off", contexts: [], checks: [] } } },
    rules: ruleChecks(...["ok", "neutral", "skip", "queued", "red", "cancelled", "nowhere"].map((context) => ({ context }))),
    runs: [run("ok"), run("neutral", "completed", "neutral"), run("skip", "completed", "skipped"), run("queued", "queued", null), run("red", "completed", "failure"), run("cancelled", "completed", "cancelled")],
  });
  const gate = await read(w);
  assert.deepEqual(states(gate), { ok: "passed", neutral: "passed", skip: "passed", queued: "pending", red: "failed", cancelled: "failed", nowhere: "missing" });
  assert.equal(gate.pr.headSha, "abc");
  assert.equal(gate.pr.baseRef, "main");
  assert.equal(gate.blocked, null);
  assert.ok(w.request.calls.every((c) => c.opts?.ttl === 0), "every read asks the forge, never the 30 s memory window");
});

test("GitHub: classic branch protection is read too, a commit status satisfies a context, and a same-named check and status must both pass", async () => {
  const gate = await read(gh({
    branch: protectedClassic([{ context: "build", app_id: null }, { context: "lint", app_id: -1 }, { context: "both", app_id: null }]),
    runs: [run("lint"), run("both")],
    statuses: [{ context: "build", state: "success" }, { context: "both", state: "pending" }],
  }));
  assert.deepEqual(states(gate), { build: "passed", lint: "passed", both: "pending" });
  const old = await read(gh({ branch: protectedClassic([], ["ci"]), statuses: [{ context: "ci", state: "error" }] }));
  assert.deepEqual(states(old), { ci: "failed" });
});

test("GitHub: a check the rule pins to one app is not satisfied by another app's run or by a status of that name", async () => {
  const gate = await read(gh({ branch: { protected: true }, rules: ruleChecks({ context: "t", integration_id: 15368 }), runs: [run("t", "completed", "success", 999)], statuses: [{ context: "t", state: "success" }] }));
  assert.deepEqual(states(gate), { t: "missing" });
});

test("GitHub: every page of check runs is read, and one failing run of a name fails it", async () => {
  const many = Array.from({ length: 100 }, (_, i) => run(`x${i}`));
  const w = gh({
    branch: { protected: true },
    rules: ruleChecks({ context: "x0" }, { context: "late" }),
    more: { [runsUrl()]: { total_count: 102, check_runs: many }, [runsUrl(2)]: { total_count: 102, check_runs: [run("late"), run("x0", "completed", "failure")] } },
  });
  assert.deepEqual(states(await read(w)), { x0: "failed", late: "passed" });
});

test("GitHub: a repository that requires no check says so, and a private repository whose plan has no rulesets (403) is one", async () => {
  assert.deepEqual((await read(gh())).required, []);
  const plan = gh({ rules: new GithubRequestError(403, `${GH}/rules/branches/main`) });
  assert.deepEqual((await read(plan)).required, []);
});

test("GitHub: what can't be read is a failure, never 'no required check'", async () => {
  const boom = () => new GithubRequestError(502, "u");
  const required = { branch: { protected: true }, rules: ruleChecks({ context: "t" }) };
  await assert.rejects(read(gh({ branch: boom() })));
  await assert.rejects(read(gh({ rules: boom() })));
  await assert.rejects(read(gh({ branch: { protected: true }, rules: new GithubRequestError(403, "u") })), "403 on a PROTECTED branch is not the plan's answer");
  await assert.rejects(read(gh({ ...required, more: { [runsUrl()]: boom() } })));
  await assert.rejects(read(gh({ ...required, more: { [statusUrl()]: boom() } })));
  const good = gh().request;
  const stale = createGithubAdapter(async (url, opts) => ({ ...(await good(url, opts)), stale: url.endsWith("/branches/main") }));
  await assert.rejects(stale.getMergeGate(REPO, 7), /just now/, "an answer served from memory is not the state now");
});

test("GitHub: a branch that must be up to date, a merge queue and required workflows block the merge", async () => {
  assert.match((await read(gh({ pull: { ...PULL, mergeable_state: "behind" } }))).blocked, /up to date/);
  assert.match((await read(gh({ rules: [{ type: "merge_queue" }], branch: { protected: true } }))).blocked, /merge queue/);
  assert.match((await read(gh({ rules: [{ type: "workflows" }], branch: { protected: true } }))).blocked, /workflows/);
});

const reported = (gate) => gate.reported.map((c) => `${c.name}:${c.state}`).sort();

test("GitHub, nothing required: the checks reported on that exact commit are read; only success, neutral and skipped don't block", async () => {
  const gate = await read(gh({
    actions: [flow("ok"), flow("skip", "skipped"), flow("neutral", "neutral"), flow("queued", null, { status: "queued" }), flow("running", null, { status: "in_progress" }), flow("red", "failure"), flow("cancelled", "cancelled"), flow("slow", "timed_out")],
    runs: [run("app-check", "completed", "success", 999)],
    statuses: [{ context: "deploy", state: "failure" }],
  }));
  assert.deepEqual(reported(gate), ["app-check:passed", "cancelled:failed", "deploy:failed", "neutral:passed", "ok:passed", "queued:pending", "red:failed", "running:pending", "skip:passed", "slow:failed"]);
  assert.equal(gate.partial, false);
});

test("GitHub, nothing required: only the latest run of a check counts", async () => {
  const gate = await read(gh({
    actions: [flow("CI", "success"), flow("CI", "failure"), flow("Lint", "cancelled"), flow("Lint", "success")].reverse(),
    runs: [{ ...run("bot", "completed", "failure", 999), id: 1 }, { ...run("bot", "completed", "success", 999), id: 2 }],
  }));
  assert.deepEqual(reported(gate), ["CI:failed", "Lint:passed", "bot:passed"]);
});

test("GitHub, nothing required: a check run that belongs to an Actions run is counted once, as that run", async () => {
  const gate = await read(gh({ actions: [flow("CI", "success", { suite: 50 })], runs: [{ ...run("test", "completed", "failure"), check_suite: { id: 50 } }] }));
  assert.deepEqual(reported(gate), ["CI:passed"]);
});

test("GitHub, nothing required: a workflow that only runs once a pull request is closed is ignored", async () => {
  const closing = ".github/workflows/close.yml";
  const gate = await read(gh({
    actions: [flow("CI", "success", { event: "pull_request" }), flow("Close", "failure", { event: "pull_request", path: closing, suite: 60 })],
    runs: [{ ...run("close-job", "completed", "failure"), check_suite: { id: 60 } }],
    more: { [wfUrl(CI)]: file("on:\n  pull_request:\n    branches: [main]\n"), [wfUrl(closing)]: file("on:\n  pull_request:\n    types: [closed]\n") },
  }));
  assert.deepEqual(reported(gate), ["CI:passed"]);
  const unknown = await read(gh({ actions: [flow("Gone", "failure", { event: "pull_request" })], more: { [wfUrl(CI)]: new GithubRequestError(404, "u") } }));
  assert.deepEqual(reported(unknown), ["Gone:failed"], "a workflow file that isn't there: the run counts");
});

test("GitHub, nothing required: a sign-in that can't read check runs goes by Actions runs and statuses and says so", async () => {
  const w = gh({ actions: [flow("CI", "failure")], more: { [runsUrl()]: forbidden() } });
  const gate = await read(w);
  assert.deepEqual(reported(gate), ["CI:failed"]);
  assert.equal(gate.partial, true);
  const noActions = await read(gh({ runs: [run("test")], more: { [actionsUrl]: forbidden() } }));
  assert.deepEqual(reported(noActions), ["test:passed"]);
});

test("GitHub, nothing required: checks that can't be read are a failure, never 'none reported', and the missing permission is named", async () => {
  const neither = gh({ more: { [runsUrl()]: forbidden(), [actionsUrl]: forbidden() } });
  await assert.rejects(read(neither), (e) => e.kind === "checks_unreadable" && /Actions: read/.test(e.message));
  await assert.rejects(read(gh({ more: { [statusUrl()]: forbidden() } })), (e) => e.kind === "checks_unreadable" && /Commit statuses: read/.test(e.message));
  for (const url of [runsUrl(), actionsUrl, statusUrl()]) await assert.rejects(read(gh({ more: { [url]: new GithubRequestError(502, "u") } })), url);
});

test("GitHub: the gate says when the pull request last changed", async () => {
  assert.equal((await read(gh({ pull: { ...PULL, updated_at: "2026-12-22T10:00:00Z" } }))).updatedAt, "2026-12-22T10:00:00Z");
});

// review 2026-12-22, finding 3: GitHub says "blocked" for a rule that is no check; the gate names what the branch asks for
const BLOCKED = { ...PULL, mergeable_state: "blocked" };
const reviewRule = { type: "pull_request", parameters: { required_approving_review_count: 1, require_code_owner_review: true, require_last_push_approval: false, required_review_thread_resolution: true } };
const protectionUrl = `${GH}/branches/main/protection`;

test("GitHub: 'blocked' names the branch's other rules; anything else has none", async () => {
  assert.equal((await read(gh())).otherRule, null);
  const rules = [reviewRule, { type: "code_scanning", parameters: {} }, { type: "required_deployments", parameters: {} }, { type: "required_status_checks", parameters: { required_status_checks: [] } }, { type: "deletion" }];
  const gate = await read(gh({ pull: BLOCKED, branch: { protected: true }, rules }));
  assert.equal(gate.otherRule, "an approving review, a code owner's review, resolved review threads, code scanning results, a deployment");
});

test("GitHub: with classic protection the rule is read from it, and said to be unnamed when this sign-in can't", async () => {
  const branch = protectedClassic([]);
  const named = await read(gh({ pull: BLOCKED, branch, more: { [protectionUrl]: { required_pull_request_reviews: { required_approving_review_count: 2, require_code_owner_reviews: false }, required_signatures: { enabled: true } } } }));
  assert.equal(named.otherRule, "an approving review, signed commits");
  for (const error of [forbidden(), new GithubRequestError(404, "u")]) {
    const hidden = await read(gh({ pull: BLOCKED, branch, more: { [protectionUrl]: error } }));
    assert.equal(hidden.otherRule, "a rule GitHub doesn't name to this sign-in");
  }
  await assert.rejects(read(gh({ pull: BLOCKED, branch, more: { [protectionUrl]: new GithubRequestError(500, "u") } })));
});

test("GitHub: 'blocked' is read again after the checks, so a check that finished in between isn't taken for another rule", async () => {
  const later = async (second) => {
    let n = 0;
    const w = gh({ more: {} });
    const request = async (url, opts) => (url === `${GH}/pulls/7` ? { data: n++ === 0 ? BLOCKED : second, stale: false } : w.request(url, opts));
    return (await createGithubAdapter(request).getMergeGate(REPO, 7)).data;
  };
  assert.equal((await later(PULL)).otherRule, null);
  const unknown = await later({ ...PULL, mergeable: null, mergeable_state: "unknown" });
  assert.equal(unknown.otherRule, null);
  assert.equal(unknown.pr.mergeable, null);
});

const GL = "https://gitlab.com/api/v4/projects/acme%2Fwidget";
const MR = { iid: 7, title: "Add a", web_url: "https://gitlab.com/acme/widget/-/merge_requests/7", state: "opened", draft: false, sha: "abc", source_branch: "f", target_branch: "main", detailed_merge_status: "mergeable", head_pipeline: { sha: "abc", status: "success" } };
const glStatusUrl = `${GL}/repository/commits/abc/statuses?per_page=100&page=1`;
function gl({ mr = {}, project = { only_allow_merge_if_pipeline_succeeds: true, allow_merge_on_skipped_pipeline: false }, statuses = [] } = {}) {
  const request = recordingRequest({ [`${GL}/merge_requests/7`]: { ...MR, ...mr }, [GL]: project, [glStatusUrl]: statuses });
  return createGitlabAdapter(request);
}
const glGate = async (opts) => (await gl(opts).getMergeGate(REPO, 7)).data;

test("GitLab: with 'pipelines must succeed' the head pipeline is the required check", async () => {
  const state = async (head_pipeline, project) => states(await glGate({ mr: { head_pipeline }, ...(project ? { project } : {}) })).pipeline;
  assert.equal(await state({ status: "success" }), "passed");
  for (const s of ["created", "waiting_for_resource", "preparing", "pending", "running", "scheduled", "manual"]) assert.equal(await state({ status: s }), "pending", s);
  assert.equal(await state({ status: "failed" }), "failed");
  assert.equal(await state({ status: "canceled" }), "failed");
  assert.equal(await state(null), "missing");
  assert.equal(await state({ status: "skipped" }), "failed");
  assert.equal(await state({ status: "skipped" }, { only_allow_merge_if_pipeline_succeeds: true, allow_merge_on_skipped_pipeline: true }), "passed");
});

test("GitLab: without the setting nothing is required; a conflict blocks, a running pipeline does not by itself", async () => {
  const off = await glGate({ project: { only_allow_merge_if_pipeline_succeeds: false }, mr: { head_pipeline: { status: "running" }, detailed_merge_status: "ci_still_running" } });
  assert.deepEqual(off.required, []);
  assert.equal(off.blocked, null);
  assert.match((await glGate({ mr: { detailed_merge_status: "conflict" } })).blocked, /conflicts/);
  assert.equal((await glGate({ mr: { detailed_merge_status: "checking" } })).pr.mergeable, null);
});

test("GitLab, nothing required: the jobs and statuses of that commit and its pipeline are reported", async () => {
  const off = { only_allow_merge_if_pipeline_succeeds: false };
  const gate = await glGate({
    project: off,
    mr: { head_pipeline: { sha: "abc", status: "running" } },
    statuses: [{ name: "ok", status: "success" }, { name: "optional", status: "failed", allow_failure: true }, { name: "hand", status: "manual", allow_failure: true }, { name: "red", status: "canceled" }, { name: "wait", status: "pending" }],
  });
  assert.deepEqual(reported(gate), ["hand:passed", "ok:passed", "optional:passed", "pipeline:pending", "red:failed", "wait:pending"]);
  assert.deepEqual(reported(await glGate({ project: off, mr: { head_pipeline: null } })), []);
  const other = await glGate({ project: off, mr: { head_pipeline: { sha: "old", status: "success" } } });
  assert.deepEqual(reported(other), [], "a pipeline of another commit never counts as passed");
});

test("GitLab: a squash merge asks GitLab to squash; a plain merge sends the commit only", async () => {
  const sent = [];
  const adapter = createGitlabAdapter(async () => ({ data: {}, stale: false }), async (url, opts) => (sent.push(opts.body), { data: {} }));
  await adapter.merge(REPO, 7, { sha: "abc", method: "squash" });
  await adapter.merge(REPO, 7, { sha: "abc" });
  assert.deepEqual(sent, [{ sha: "abc", squash: true }, { sha: "abc" }]);
});

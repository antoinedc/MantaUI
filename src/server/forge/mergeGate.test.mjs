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
const run = (name, status = "completed", conclusion = "success", app = 15368) => ({ name, status, conclusion, app: { id: app } });

/** A GitHub world: `pull`, `branch`, `rules` (value or Error), `runs`, `statuses`. */
function gh({ pull = PULL, branch = unprotected, rules = [], runs = [], statuses = [], more = {} } = {}) {
  const request = recordingRequest({
    [`${GH}/pulls/7`]: pull,
    [`${GH}/branches/main`]: branch,
    [`${GH}/rules/branches/main?per_page=100&page=1`]: rules,
    [runsUrl()]: { total_count: runs.length, check_runs: runs },
    [statusUrl()]: { total_count: statuses.length, statuses },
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

const GL = "https://gitlab.com/api/v4/projects/acme%2Fwidget";
const MR = { iid: 7, title: "Add a", web_url: "https://gitlab.com/acme/widget/-/merge_requests/7", state: "opened", draft: false, sha: "abc", source_branch: "f", target_branch: "main", detailed_merge_status: "mergeable", head_pipeline: { sha: "abc", status: "success" } };
function gl({ mr = {}, project = { only_allow_merge_if_pipeline_succeeds: true, allow_merge_on_skipped_pipeline: false } } = {}) {
  const request = recordingRequest({ [`${GL}/merge_requests/7`]: { ...MR, ...mr }, [GL]: project });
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

test("GitLab: a squash merge asks GitLab to squash; a plain merge sends the commit only", async () => {
  const sent = [];
  const adapter = createGitlabAdapter(async () => ({ data: {}, stale: false }), async (url, opts) => (sent.push(opts.body), { data: {} }));
  await adapter.merge(REPO, 7, { sha: "abc", method: "squash" });
  await adapter.merge(REPO, 7, { sha: "abc" });
  assert.deepEqual(sent, [{ sha: "abc", squash: true }, { sha: "abc" }]);
});

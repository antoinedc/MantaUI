// The real merger and the real GitHub adapter against a fake GitHub: what happens between two reads, and which answers are a yes.
// Cases 1 to 5 are the probes of the review of PR #2153 (round 2). Nothing here can merge anything.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createAgentMerger } from "../agentMerge.mjs";
import { createForgeRuntime, forgeMergeAt, forgeMergeGate } from "./index.mjs";

const SHA = "a".repeat(40), T0 = Date.parse("2026-12-22T12:00:00Z");
const page = (nodes) => ({ pageInfo: { hasNextPage: false }, nodes });
const approval = (p = {}) => ({ type: "pull_request", parameters: { required_approving_review_count: 1, ...p } });
const checksRule = (strict = false) => ({ type: "required_status_checks", parameters: { strict_required_status_checks_policy: strict, required_status_checks: [{ context: "ci" }] } });
const ci = (conclusion) => [{ id: 1, name: "ci", status: conclusion ? "completed" : "in_progress", conclusion, app: { id: 1 }, check_suite: { id: 1 } }];
/** `states`: mergeable_state per read of the pull request (the last one stays). `onCall(path, w)` runs before each answer. */
function world(over = {}) {
  const w = { time: T0 + 3_600_000, level: "auto", merges: [], posts: [], cards: [], saved: null, states: ["blocked"], mergeable: true, runs: ci("success"), rules: [approval(), checksRule()], branch: { protected: true, protection: { enabled: false } }, classic: null, decision: "REVIEW_REQUIRED", gql: {}, behind: 0, onCall() {}, reads: 0, ...over };
  const fetch = async (url, init = {}) => {
    const u = new URL(url), p = u.pathname.replace("/repos/acme/widget", "");
    const json = (b, s = 200) => new Response(JSON.stringify(b), { status: s });
    w.onCall(p, w);
    if (init.method === "PUT") { w.merges.push(JSON.parse(init.body)); w.merged = true; return json({}); }
    if (p === "/graphql") return json(w.answer ?? { data: { repository: { pullRequest: { isMergeQueueEnabled: !!w.queue, reviewDecision: w.decision, latestOpinionatedReviews: page([]), reviewThreads: page([]), baseRef: { branchProtectionRule: w.classic }, ...w.gql } } } });
    if (p === "/pulls/7") { const s = w.states[Math.min(w.reads++, w.states.length - 1)]; return json({ number: 7, title: "t", state: w.merged ? "closed" : "open", merged: !!w.merged, draft: false, mergeable: w.mergeable, mergeable_state: s, head: { ref: "f", sha: SHA }, base: { ref: "main" }, updated_at: new Date(T0).toISOString() }); }
    if (p === "/branches/main") return json(w.branch);
    if (p.startsWith("/rules/")) return json(w.rules);
    if (p.startsWith("/compare/")) return json({ behind_by: w.behind });
    if (p === "/actions/runs") return json({ total_count: 0, workflow_runs: [] });
    if (p.endsWith("/check-runs")) return json({ total_count: w.runs.length, check_runs: w.runs });
    if (p.endsWith("/status")) return json({ total_count: 0, statuses: [] });
    return json({}, 403);
  };
  const deps = { resolveToken: async () => ({ token: "x" }), getAdapter: createForgeRuntime({ fetch }).getAdapter, detectForge: async () => ({ kind: "github", host: "github.com", owner: "acme", repo: "widget", apiBase: "https://api.github.com" }) };
  w.make = (extra = {}) => createAgentMerger({
    store: { read: async () => structuredClone(w.saved), write: async (s) => void (w.saved = structuredClone(s)) },
    reach: async () => ({ kind: "project", project: "widget-1", directory: "/p" }), projectFolder: async () => ({ folder: "/p" }), projectRepositories: async () => [],
    repository: async () => ({ ok: true, remoteUrl: "git@github.com:acme/widget.git" }), policy: async () => ({ merge: w.level }),
    forge: { gate: (t, n) => forgeMergeGate(t, n, deps), merge: (t, i) => forgeMergeAt(t, i, deps), reachable: async () => true, signedIn: async () => true },
    questions: { raise: async (c) => (w.cards.push(c), { ok: true, id: `q${w.cards.length}` }), withdraw: async () => {} },
    post: async (s, text) => void w.posts.push(text), schedule: () => {}, now: () => w.time, log: { warn() {} }, ...extra,
  });
  w.e = w.make();
  w.call = (o = {}) => w.e.request({ sessionID: "s", number: 7, commit: SHA, ...o });
  return w;
}
const refused = async (w, o) => { const r = await w.call(o); assert.equal(w.merges.length, 0, r.message); return r; };

test("only an approval is missing: merged, and the rule is named", async () => {
  const w = world(); const r = await w.call(); assert.equal(w.merges.length, 1); assert.match(r.message, /own rights.*an approving review/);
});
test("a required check that turns red after it was read, while an approval is missing", async () => {
  await refused(world({ onCall: (p, w) => { if (p === "/graphql") w.runs = ci("failure"); } }));
});
test("the check passes between the reads and the branch is behind: GitHub's second answer is 'behind'", async () => {
  await refused(world({ rules: [checksRule(true)], states: ["blocked", "behind"], behind: 3 }));
});
test("mergeable_state 'unknown' with mergeable true", async () => { await refused(world({ states: ["unknown"] })); });
test("classic protection's 'Require merge queue' (GraphQL isMergeQueueEnabled) with an approval missing", async () => {
  await refused(world({ queue: true, rules: [], branch: { protected: true, protection: { enabled: true, required_status_checks: { enforcement_level: "everyone", contexts: ["ci"], checks: [] } } }, classic: { requiresApprovingReviews: true, requiredApprovingReviewCount: 1 } }));
});
test("partial, failed or empty GraphQL answers", async () => {
  for (const answer of [{}, { data: null }, { errors: [{ type: "RATE_LIMITED" }] }, { errors: [{}], data: { repository: { pullRequest: { reviewDecision: "REVIEW_REQUIRED" } } } }, { data: { repository: { pullRequest: { reviewDecision: "REVIEW_REQUIRED" } } } }]) await refused(world({ answer }));
});
const CLASSIC_ON = { protected: true, protection: { enabled: true, required_status_checks: { enforcement_level: "everyone", contexts: ["ci"], checks: [] } } };
const classicOnly = (over) => world({ rules: [], branch: CLASSIC_ON, classic: null, decision: null, ...over });

test("a required check that starts again after it was read is waited for, not taken for another rule, and merged once it passed", async () => {
  const w = world({ rules: [checksRule()], states: ["blocked"], onCall: (p, x) => { if (p === "/pulls/7" && x.reads === 1) x.runs = ci(null); } });
  assert.equal((await w.call({ whenChecksPass: true })).status, "waiting");
  Object.assign(w, { onCall() {}, runs: ci("success"), states: ["clean"] });
  await w.e.tick();
  assert.equal(w.merges.length, 1);
});

test("an ordinary pull request merges on GitHub's clean, unstable and has_hooks, and on no other state", async () => {
  for (const state of ["clean", "unstable", "has_hooks"]) {
    const w = world({ rules: [checksRule()], states: [state] });
    assert.equal((await w.call()).status, "merged", state);
  }
  for (const state of ["dirty", "draft", "something_new", undefined]) assert.match((await refused(world({ rules: [checksRule()], states: [state] }))).message, /merge state/, String(state));
});

test("'unknown' is waited for, and merged once GitHub says clean", async () => {
  const w = world({ rules: [checksRule()], states: ["unknown"] });
  assert.equal((await w.call({ whenChecksPass: true })).status, "waiting");
  w.states = ["clean"];
  await w.e.tick();
  assert.equal(w.merges.length, 1);
});

test("classic protection with a merge queue is refused and named also when nothing else holds the merge", async () => {
  assert.match((await refused(classicOnly({ queue: true, states: ["clean"] }))).message, /merge queue/);
  const without = classicOnly({ states: ["clean"] });
  assert.equal((await without.call()).status, "merged");
});

test("classic protection whose merge queue can't be read is not merged, and said", async () => {
  for (const answer of [{ data: null }, { errors: [{ type: "RATE_LIMITED" }] }, { data: { repository: { pullRequest: {} } } }]) {
    assert.match((await refused(classicOnly({ states: ["clean"], answer }))).message, /merge queue/);
  }
  // an approval is missing and everything is answered but the queue
  const reviews = { reviewDecision: "REVIEW_REQUIRED", latestOpinionatedReviews: page([]), reviewThreads: page([]), baseRef: { branchProtectionRule: { requiresApprovingReviews: true, requiredApprovingReviewCount: 1 } } };
  await refused(classicOnly({ answer: { data: { repository: { pullRequest: reviews } } } }));
});

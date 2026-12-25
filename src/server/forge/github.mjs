// github.mjs — the GitHub REST read-path adapter for the forge seam (BET-788).
//
// Plain `fetch` only. No Octokit, no HTTP dependency — the surface here is a
// handful of endpoints and a dependency is a supply-chain + bundle cost for
// it (issue §2, Do-NOT).
//
// The adapter is PURE normalisation + URL construction and holds NO cache,
// NO single-flight, NO rate-limit state. Serialisation all lives in index.mjs:
// this module's `request(url)` is injected there, and the request layer
// applies ETags, single-flight and the rate-limit cooling period. Every
// method returns NORMALISED shapes (from the shared forge vocabulary) wrapped
// as `{ data, stale }`, never a raw GitHub payload — a raw GitHub object
// escaping this module is a bug (it is exactly how the abstraction rots).
//
// Three traps this module owns at the adapter boundary (issue §2):
//   1. PRs are issues on GitHub. `GET /issues` returns pull requests too;
//      we filter them out by the presence of the `pull_request` key. (GitLab
//      is the inverse — issues and MRs are disjoint — which is why this must
//      live here and never leak upward.)
//   2. Checks and statuses are two DIFFERENT systems that both render as
//      "CI". A complete answer needs check-runs AND legacy commit statuses,
//      merged into one array before rollupChecks sees it.
//   3. `mergeable` can be null (GitHub is still computing it). We do not
//      coerce it to false — the shared type has three states for this reason.

import YAML from "yaml";
import { normalizePrState, repoKey, rollupChecks } from "../../shared/forge.mjs";
import { listPlainComments, putMerge, qs, writePlainComment } from "./requestShared.mjs";

export {
  GithubRequestError,
  MergeNotAllowedError,
  MergeShaMismatchError,
  MergePermissionError,
} from "./requestShared.mjs";

const API = "https://api.github.com";

function issuePath(repo) {
  return `/repos/${repo.owner}/${repo.repo}`;
}

// ---------------------------------------------------------------------------
// Work-inbox helpers (BET-795)
// ---------------------------------------------------------------------------
//
// The inbox is the ONE cross-repo read in the project. Per-repo iteration is
// O(N repos) and would exhaust the search rate limit on anyone with more than
// a handful of repos, so the three populations come from three SEARCH queries
// against GET /search/issues: `assignee:@me` (my issues), `review-requested:@me`
// (PRs awaiting my review), `author:@me is:open` (my open PRs — kept only when
// their checks are red). This module owns query construction + result
// normalisation + the dedupe-with-precedence merge; index.mjs owns the network
// and the per-PR checks fetch for the checks-failing population.
//
// Inbox reason precedence — which population's claim "wins" when the same PR
// matches two queries (a PR on a branch I authored can also be awaiting my
// review). A checks-failing PR is the most urgent (bad dot), a requested review
// next (warn dot), a plain assignment least (mute dot) — the dot-tone order in
// the mockup. The `reason` values are the shared InboxReason vocabulary.
const INBOX_REASON_PRIORITY = Object.freeze({
  "checks failing": 3,
  "review requested": 2,
  assigned: 1,
});

/**
 * The three search queries that answer the whole inbox in three requests,
 * regardless of how many repos the user has. Each carries the `reason` its
 * results are claimed with — the caller iterates EXACTLY this set, so the
 * queries the tests pin are the queries production runs.
 *
 * @returns {Array<{ query: string, reason: "assigned"|"review requested"|"checks failing" }>}
 */
export function buildInboxQueries() {
  return [
    { query: "assignee:@me", reason: "assigned" },
    { query: "review-requested:@me", reason: "review requested" },
    { query: "author:@me is:open", reason: "checks failing" },
  ];
}

// Normalise one raw GET /search/issues item into the cross-repo InboxItem
// skeleton. Kind flips on GitHub's PR marker (PRs are issues — the same trap
// the issue list handles). Repo identity comes from `repository_url`
// (GitHub's canonical per-item source) via repoKey; `updatedAt` is the search
// item's updated_at in ms. `headSha` is read defensively — a PR whose search
// item omits `head` just carries an empty SHA (checks can't be fetched).
export function normalizeSearchHit(raw) {
  const m = /\/repos\/([^/]+)\/([^/]+)\/?$/.exec(raw?.repository_url ?? "");
  const owner = m ? m[1] : "";
  const repo = m ? m[2] : "";
  const updatedAt = raw?.updated_at ? Date.parse(raw.updated_at) : 0;
  return {
    kind: raw?.pull_request ? "pr" : "issue",
    owner,
    repo,
    repoKey: owner && repo ? repoKey({ host: "github.com", owner, repo }) : "",
    number: raw?.number ?? 0,
    title: raw?.title ?? "",
    url: raw?.html_url ?? "",
    state: raw?.state ?? "open",
    updatedAt,
    headSha: raw?.head?.sha ?? "",
    headRef: raw?.head?.ref ?? "",
    // Stamped by the caller from the query — see buildInboxQueries.
    reason: "assigned",
  };
}

/**
 * Merge the per-query inbox populations into ONE deduplicated list. A single
 * PR can match two queries (e.g. `author:@me` AND `review-requested:@me`) and
 * must appear exactly once — the more urgent `reason` wins (checks failing >
 * review requested > assigned). Items are keyed by `repoKey#number`.
 *
 * @param {Array<Array<object>>} sources the per-query normalised arrays
 * @returns {Array<object>}
 */
export function mergeInboxSources(sources) {
  const byKey = new Map();
  for (const source of sources ?? []) {
    for (const it of Array.isArray(source) ? source : []) {
      const key = `${it.repoKey}#${it.number}`;
      const existing = byKey.get(key);
      if (!existing) {
        byKey.set(key, { ...it });
        continue;
      }
      // Tie (same PR, same reason) keeps the first claim — order is stable.
      if (INBOX_REASON_PRIORITY[it.reason] > INBOX_REASON_PRIORITY[existing.reason]) {
        byKey.set(key, { ...existing, ...it });
      }
    }
  }
  return [...byKey.values()];
}

// Normalise one raw GitHub PR (from `/pulls` list or `/pulls/{n}`) into the
// shared PullRequest shape, given the fetched reviews + inline comment
// threads (both optional — the list endpoint can't afford them).
function normalizePr(raw, { reviews = [], threads = [] } = {}) {
  const author = raw.user?.login ?? "";
  const reviewerLogins = Array.from(
    new Set(
      (Array.isArray(reviews) ? reviews : [])
        .map((r) => r?.user?.login)
        .filter((l) => typeof l === "string" && l && l !== author),
    ),
  );
  const threadCount = (Array.isArray(threads) ? threads : []).filter(
    (c) => c && !c.in_reply_to_id,
  ).length;

  return {
    number: raw.number,
    title: raw.title,
    body: raw.body ?? "",
    url: raw.html_url,
    state: normalizePrState(
      { state: raw.state, merged: raw.merged, draft: raw.draft },
      "github",
    ),
    draft: Boolean(raw.draft),
    headRef: raw.head?.ref ?? "",
    baseRef: raw.base?.ref ?? "",
    headSha: raw.head?.sha ?? "",
    author,
    reviewers: reviewerLogins,
    mergeable: raw.mergeable ?? null,
    mergeBlockedReason: deriveMergeBlockedReason(raw),
    unresolvedThreads: threadCount,
  };
}

// Derive a short human "why can't I merge". GitHub does not hand one to you;
// this comes from mergeable_state + the draft flag (issue §2). `mergeable`
// null (still computing) and `mergeable` true both → null; only a definite
// false produces a reason.
function deriveMergeBlockedReason(raw) {
  if (raw.draft) return "draft";
  if (raw.mergeable !== false) return null;
  switch (raw.mergeable_state) {
    case "dirty":
      return "conflicts";
    case "unstable":
      return "checks failing";
    case "blocked":
    case "review_requested":
      return "review required";
    default:
      return "checks failing";
  }
}

// Normalise one raw check-run (`.check_runs[]`) into the shared ForgeCheckRun.
// The state of one check run (or Actions run) / commit status for a merge: only what GitHub counts as successful passes.
const checkRunState = (r) => (r.status !== "completed" ? "pending" : ["success", "neutral", "skipped"].includes(r.conclusion) ? "passed" : "failed");
const commitStatusState = (s) => (s.state === "success" ? "passed" : s.state === "pending" ? "pending" : "failed");

function checksUnreadable(permission) {
  return Object.assign(new Error(`Manta can't read this commit's checks with this GitHub sign-in: it needs ${permission}.`), { kind: "checks_unreadable" });
}

// The rules of a branch that can hold a merge back and are no status check, in words. `rules`: the ruleset rules.
function otherRules(rules) {
  return rules.flatMap((r) => {
    const p = r?.parameters ?? {};
    if (r?.type === "pull_request") {
      return [...ruleApprovals(p), ...pullRequestRules(0, false, false, p.required_review_thread_resolution)];
    }
    const known = { code_scanning: "code scanning results", code_quality: "code quality results", required_deployments: "a deployment", required_signatures: "signed commits", required_linear_history: "a linear history" };
    return known[r?.type] ?? [];
  });
}
const pullRequestRules = (approvals, codeOwner, lastPush, threads) =>
  [approvals > 0 && "an approving review", codeOwner && "a code owner's review", lastPush && "approval of the last push", threads && "resolved review threads"].filter(Boolean);
// The approvals a ruleset's `pull_request` rule asks for.
const ruleApprovals = (p) => [
  ...pullRequestRules(p.required_approving_review_count, p.require_code_owner_review, p.require_last_push_approval, false),
  ...(p.required_reviewers?.some((r) => r?.minimum_approvals > 0) ? ["a team's approval"] : []),
];
// The same from classic branch protection (GET …/branches/{branch}/protection).
function classicRules(p) {
  const reviews = p?.required_pull_request_reviews;
  return [
    ...pullRequestRules(reviews?.required_approving_review_count, reviews?.require_code_owner_reviews, reviews?.require_last_push_approval, p?.required_conversation_resolution?.enabled),
    ...(p?.required_signatures?.enabled ? ["signed commits"] : []),
    ...(p?.required_linear_history?.enabled ? ["a linear history"] : []),
    ...(p?.lock_branch?.enabled ? ["an unlocked branch"] : []),
  ];
}

// A merge with the owner's login goes past EVERY rule an admin isn't bound by, so it is only offered when a missing approval is all
// that can hold the pull request back. REST says neither that a review is missing nor whether conversations are resolved or classic
// protection requires a deployment; GraphQL does.
const REVIEW_QUERY = `query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) {
  isMergeQueueEnabled
  reviewDecision
  latestOpinionatedReviews(first: 100) { pageInfo { hasNextPage } nodes { state } }
  reviewThreads(first: 100) { pageInfo { hasNextPage } nodes { isResolved } }
  baseRef { branchProtectionRule { requiresApprovingReviews requiredApprovingReviewCount requiresCodeOwnerReviews requireLastPushApproval
    requiresConversationResolution requiresStrictStatusChecks requiresDeployments requiresCommitSignatures requiresLinearHistory lockBranch restrictsPushes } }
} } }`;
// The states GitHub reports for a pull request that may be merged as it is (MergeStateStatus: CLEAN, UNSTABLE, HAS_HOOKS).
const MERGEABLE_STATES = new Set(["clean", "unstable", "has_hooks"]);
// Ruleset rules that can't hold a merge back, or that the gate reads and verifies itself (checks, approvals, conversations).
const VERIFIED_RULES = new Set(["pull_request", "required_status_checks", "deletion", "non_fast_forward", "creation", "copilot_code_review"]);
const UNVERIFIED_SETTINGS = ["requiresDeployments", "requiresCommitSignatures", "requiresLinearHistory", "lockBranch", "restrictsPushes"];

/**
 * From GraphQL's `pullRequest` (null when it couldn't be read), the branch's ruleset rules and whether classic protection is on:
 * `changes` a reviewer asks for changes; `approvalOnly` `{ rule, methods }` when a missing approval is the only unmet rule (checks and
 * "up to date" aside), else null, also when that can't be told; `strict` the branch must be up to date.
 */
function reviewCause(review, rules, classicOn) {
  const classic = review?.baseRef?.branchProtectionRule ?? null;
  const all = (connection) => (connection && !connection.pageInfo?.hasNextPage ? connection.nodes : null);
  const reviews = all(review?.latestOpinionatedReviews);
  const threads = all(review?.reviewThreads);
  const changes =
    review?.reviewDecision === "CHANGES_REQUESTED" || Boolean(review?.latestOpinionatedReviews?.nodes?.some((r) => r.state === "CHANGES_REQUESTED"));
  const pulls = rules.filter((r) => r?.type === "pull_request").map((r) => r.parameters ?? {});
  const approvals = [
    ...new Set([
      ...pulls.flatMap(ruleApprovals),
      ...pullRequestRules(classic?.requiresApprovingReviews && classic.requiredApprovingReviewCount, classic?.requiresCodeOwnerReviews, classic?.requireLastPushApproval, false),
    ]),
  ];
  const conversations = classic?.requiresConversationResolution || pulls.some((p) => p.required_review_thread_resolution);
  const onlyApproval =
    review?.reviewDecision === "REVIEW_REQUIRED" &&
    typeof review.isMergeQueueEnabled === "boolean" &&
    approvals.length > 0 &&
    !changes &&
    reviews !== null &&
    (!conversations || Boolean(threads?.every((t) => t.isResolved))) &&
    rules.every((r) => VERIFIED_RULES.has(r?.type)) &&
    !(classicOn && !classic) &&
    !UNVERIFIED_SETTINGS.some((setting) => classic?.[setting]);
  const methods = pulls.map((p) => p.allowed_merge_methods).filter(Array.isArray);
  return {
    changes,
    approvalOnly: onlyApproval
      ? { rule: approvals.join(", "), methods: methods.length ? methods.reduce((a, b) => a.filter((m) => b.includes(m))) : null }
      : null,
    strict: Boolean(classic?.requiresStrictStatusChecks) || rules.some((r) => r?.type === "required_status_checks" && r.parameters?.strict_required_status_checks_policy),
  };
}

// Does this workflow run on `event` only when a pull request is closed?
function onlyOnClose(text, event) {
  try {
    const types = YAML.parse(text)?.on?.[event]?.types;
    return [types ?? []].flat().join() === "closed";
  } catch {
    return false; // can't be told: its run counts
  }
}

function normalizeCheckRun(c) {
  return {
    name: c.name ?? c.check_name ?? "",
    status: c.status,
    conclusion: c.conclusion,
    url: c.html_url,
  };
}

// Normalise one raw legacy commit status (`.statuses[]`) into the shared
// ForgeCheckRun: its `state` maps onto the same status/conclusion vocabulary
// so rollupChecks sees a union array.
function normalizeLegacyStatus(s) {
  const conclusion = s.state === "success" ? "success" : s.state === "failure" || s.state === "error" ? "failure" : undefined;
  return {
    name: s.context ?? "",
    status: s.state === "pending" ? "pending" : "completed",
    conclusion,
    url: s.target_url,
  };
}

// Group raw GitHub review comments (GET /pulls/{n}/comments) into forge-neutral
// Threads. A thread is a top-level comment (no `in_reply_to_id`) plus its
// replies, in posting order. The thread's position anchor — path/line/side plus
// startLine for a multi-line comment — comes from the top-level comment, since
// replies inherit it. `resolved` is read off the top comment (GitHub's REST
// carries it; resolving a thread is a GraphQL-only write we do not model here).
//
//   Thread = { id, path, line, side, startLine, resolved, comments }
//
// `path`/`line`/`side`/`startLine` are null (never dropped) when absent, so a
// file-level comment (no line) normalises to a well-formed thread the renderer
// can place at the file's top rather than mangling the key.
function normalizeReviewThreads(raw) {
  const byTop = new Map(); // top comment id -> comments of that thread, top first
  for (const c of Array.isArray(raw) ? raw : []) {
    if (c?.in_reply_to_id == null) {
      byTop.set(c.id, [c]);
    } else {
      const arr = byTop.get(c.in_reply_to_id);
      if (arr) arr.push(c);
    }
  }
  const threads = [];
  for (const comments of byTop.values()) {
    const top = comments[0] ?? {};
    threads.push({
      id: String(top.id),
      path: top.path ?? null,
      line: top.line ?? null,
      side: top.side ?? null,
      startLine: top.start_line ?? null,
      resolved: Boolean(top.resolved),
      comments: comments.map((c) => ({
        author: c?.user?.login ?? "",
        body: c?.body ?? "",
        createdAt: c?.created_at ?? null,
      })),
    });
  }
  return threads;
}

// Map the shared ReviewVerdict draft-action to GitHub's `event`. null (a plain
// "post the comments, no verdict") → COMMENT, the neutral publish event.
function verdictToEvent(verdict) {
  if (verdict === "approved") return "APPROVE";
  if (verdict === "changes_requested") return "REQUEST_CHANGES";
  return "COMMENT";
}

// Map a forge-neutral DraftComment onto a GitHub review-comment payload.
// Anchoring uses `path` + `line` + `side` (LEFT/RIGHT) plus `start_line` +
// `start_side` for the multi-line highlight, plus `commit_id` (the reviewed
// head SHA). The old `position` field (offset from the hunk header) is being
// retired and is deliberately never emitted.
function toGithubAnchor(c, headSha) {
  const a = {
    path: c.path,
    line: c.line,
    side: c.side === "old" ? "LEFT" : "RIGHT",
    body: c.body,
  };
  if (c.startLine != null) {
    a.start_line = c.startLine;
    a.start_side = a.side;
  }
  if (headSha) a.commit_id = headSha;
  return a;
}

/**
 * Create a GitHub adapter bound to an injected `request(url)`.
 * `request` is provided by the index.mjs request layer and returns
 * `{ data, stale }` — data is the raw parsed JSON body (or a cached value on
 * ETag 304 / rate-limit cooling), stale is true when the value came from
 * last-known state rather than a fresh response. This module only ever builds
 * URLs, calls `request`, and normalises `data`.
 *
 * The returned adapter implements the read-only forge interface written down
 * in the JSDoc typedef in index.mjs. Method PRESENCE is the capability model
 * — there is intentionally no separate capabilities registry to drift.
 *
 * `request` fetches a JSON endpoint (`{ data, stale }`); `requestText` is the
 * same serialisation layer but returns the RAW body as a string (the diff
 * Accept header), so the two view the same URL without colliding in the ETag
 * store. Both are injected by index.mjs.
 *
 * @param {(url: string) => Promise<{ data: any, stale: boolean }>} request
 * @param {(url: string, opts: { method: string, body?: any }) => Promise<{ data: any, stale: boolean }>} [requestWrite]
 * @param {(url: string) => Promise<{ data: any, stale: boolean }>} [requestText]
 * @param {string} [apiBase] the API root; defaults to github.com. A self-hosted
 *   instance serves `<host>/api/v3`.
 */
export function createGithubAdapter(request, requestWrite, requestText = request, apiBase = API) {
  /**
   * GET every page of a paginated list endpoint into one array. GitHub caps
   * list endpoints at `per_page` (default 30); this passes an explicit
   * `per_page=100` to cut round-trips and keeps requesting pages while the
   * last one comes back full, stopping at the first short/empty page. Each
   * page is a distinct URL so they cannot collide in the request layer's ETag
   * store. Pagination is purely an adapter concern — the accumulated array is
   * returned so the caller normalises it exactly once.
   *
   * @param {string} url
   * @param {{ perPage?: number }} [opts]
   * @returns {Promise<{ data: Array<any>, stale: boolean }>}
   */
  async function getAllPages(url, { perPage = 100 } = {}) {
    const all = [];
    let stale = false;
    for (let page = 1; ; page++) {
      const sep = url.includes("?") ? "&" : "?";
      const { data, stale: s } = await request(`${url}${sep}per_page=${perPage}&page=${page}`);
      stale = stale || Boolean(s);
      const items = Array.isArray(data) ? data : [];
      all.push(...items);
      if (items.length < perPage) break;
    }
    return { data: all, stale };
  }

  return {
    kind: "github",

    /**
     * GET /repos/{o}/{r}/pulls — the PRs for a repo, defaulting to open.
     * `head` narrows the list to PRs whose head branch matches (BET-1422 —
     * resolving a job's own PR by its branch): GitHub takes `head` as
     * `owner:branch`.
     * @param {{ owner: string, repo: string }} repo
     * @param {{ state?: string, head?: string, fresh?: boolean }} [filter]
     * @returns {Promise<{ data: import("./index.mjs").PullRequestLike[], stale: boolean }>}
     */
    async listPullRequests(repo, filter = {}) {
      const url = `${apiBase}${issuePath(repo)}/pulls${qs({
        state: filter.state ?? "open",
        head: filter.head ? `${repo.owner}:${filter.head}` : undefined,
      })}`;
      // `fresh` revalidates instead of serving the 30s memory window (a 304 is
      // free) — for callers that just wrote and must see their own PR.
      const { data, stale } = await request(url, filter.fresh ? { ttl: 0 } : undefined);
      const raw = Array.isArray(data) ? data : [];
      return { data: raw.map((p) => normalizePr(p)), stale };
    },

    /**
     * GET /search/issues — the CROSS-REPO search surface (spec §4.5④). The
     * inbox answers its three populations in three requests regardless of the
     * user's repo count; per-repo /repos iteration would be O(N repos) and
     * would exhaust the search bucket's much lower rate limit. Results are
     * normalised by {@link normalizeSearchHit} and `reason` is stamped by the
     * caller from buildInboxQueries. Pass `{ ttl }` to extend the request
     * layer's freshness window — search has its own, lower rate limit, so the
     * box caches it a full 60s (spec §4.5④, "cache aggressively").
     *
     * @param {string} query the raw GitHub search qualifiers, e.g. "assignee:@me"
     * @param {{ ttl?: number }} [opts]
     * @returns {Promise<{ data: Array<object>, stale: boolean }>}
     */
    async searchIssues(query, { ttl } = {}) {
      const url = `${API}/search/issues${qs({ q: query })}`;
      const { data, stale } = await request(url, { ttl });
      const items = Array.isArray(data?.items) ? data.items : [];
      return { data: items.map(normalizeSearchHit), stale };
    },

    /**
     * GET /repos/{o}/{r}/pulls/{n} + reviews + inline threads, normalised into
     * one PullRequest. `unresolvedThreads` is the count of top-level inline
     * review threads (comments not replying to another comment).
     * @param {{ owner: string, repo: string }} repo
     * @param {number} number
     * @returns {Promise<{ data: import("./index.mjs").PullRequestLike, stale: boolean }>}
     */
    async getPullRequest(repo, number) {
      const base = `${apiBase}${issuePath(repo)}/pulls/${number}`;
      const prRes = await request(base);
      const raw = prRes.data;
      let stale = prRes.stale;
      let reviews = [];
      let threads = [];
      try {
        const r = await request(`${base}/reviews`);
        reviews = Array.isArray(r.data) ? r.data : [];
        stale = stale || r.stale;
      } catch {
        // Reviews are best-effort for reviewers/unresolvedThreads; a failure
        // there must not blank the PR.
      }
      try {
        const t = await getAllPages(`${base}/comments`);
        threads = Array.isArray(t.data) ? t.data : [];
        stale = stale || Boolean(t.stale);
      } catch {
        // Same — inline-thread count is display-only.
      }
      return { data: normalizePr(raw, { reviews: reviews ?? [], threads: threads ?? [] }), stale };
    },

    /**
     * GET /repos/{o}/{r}/issues — with the "PRs are issues" trap handled:
     * entries carrying a `pull_request` key are filtered out, so an issue list
     * never leaks a PR upward.
     * @param {{ owner: string, repo: string }} repo
     * @param {{ state?: string }} [filter]
     * @returns {Promise<{ data: Array<{ number: number, title: string, body: string, url: string, state: string, closed: boolean }>, stale: boolean }>}
     */
    async listIssues(repo, filter = {}) {
      const url = `${apiBase}${issuePath(repo)}/issues${qs({
        state: filter.state ?? "open",
        ...(filter.labels !== undefined
          ? { labels: Array.isArray(filter.labels) ? filter.labels.join(",") : filter.labels }
          : {}),
      })}`;
      const { data, stale } = await request(url);
      const raw = Array.isArray(data) ? data : [];
      const issues = raw
        .filter((i) => !i.pull_request)
        .map((i) => ({
          number: i.number,
          title: i.title,
          body: i.body ?? "",
          url: i.html_url,
          state: i.state,
          closed: Boolean(i.closed_at),
        }));
      return { data: issues, stale };
    },

    /**
     * GET check-runs + GET legacy commit statuses for a sha, MERGED into one
     * normalised array — the two-systems trap (issue §2). rollupChecks in the
     * shared vocabulary gets the union.
     * @param {{ owner: string, repo: string }} repo
     * @param {string} sha
     * @returns {Promise<{ data: Array<{ name: string, status?: string, conclusion?: string, url?: string }>, stale: boolean }>}
     */
    async getChecks(repo, sha) {
      const base = `${apiBase}${issuePath(repo)}/commits/${sha}`;
      let stale = false;
      let checks = [];
      try {
        const { data, stale: s } = await request(`${base}/check-runs`);
        checks = Array.isArray(data?.check_runs) ? data.check_runs.map(normalizeCheckRun) : [];
        stale = stale || s;
      } catch {
        // check-runs may 404 on a repo with no Checks API usage; statuses below
        // still cover it.
      }
      try {
        const { data, stale: s } = await request(`${base}/status`);
        const statuses = Array.isArray(data?.statuses) ? data.statuses : [];
        checks = checks.concat(statuses.map(normalizeLegacyStatus));
        stale = stale || s;
      } catch {
        // statuses 404 on a repo with no legacy statuses; check-runs above may
        // still cover it.
      }
      return { data: checks, stale };
    },

    /**
     * What a merge through Manta reads first (agentMerge.mjs): the pull request as it is now and the state of every check the forge
     * REQUIRES of its base branch (rulesets and classic protection); when it requires none, the state of every check REPORTED on the
     * head commit (`reported`). Every read asks the forge (`ttl: 0`); one that fails, or is answered from memory, THROWS: "couldn't
     * read" is never "nothing required" or "nothing reported".
     *
     * Check runs can't be read by a fine-grained token (GitHub offers it no "Checks" permission). Then the reported checks are the
     * GitHub Actions runs and commit statuses, and `partial` says that another app's check isn't seen.
     * @returns {Promise<{ data: { pr: object, required: Array<{ name: string, state: "passed"|"pending"|"failed"|"missing" }>,
     *   optionalFailed?: string[], reported?: Array<{ name: string, state: "passed"|"pending"|"failed" }>, partial?: boolean, updatedAt: string, blocked: string|null,
     *   otherRule: string|null, approvalOnly: { rule: string, methods: string[]|null }|null }, stale: false }>}
     *   `otherRule`: the forge says "blocked": what the branch asks for besides checks; `approvalOnly`: all that is unmet of it is an
     *   approval (`reviewCause`)
     */
    async getMergeGate(repo, number) {
      const root = `${apiBase}${issuePath(repo)}`;
      const fresh = async (url) => {
        const { data, stale } = await request(url, { ttl: 0 });
        if (stale) throw new Error("the forge couldn't be read just now");
        return data;
      };
      const pages = async (url, field) => {
        const all = [];
        for (let page = 1; ; page++) {
          const data = await fresh(`${url}${url.includes("?") ? "&" : "?"}per_page=100&page=${page}`);
          const items = data?.[field];
          if (!Array.isArray(items)) throw new Error(`the forge's ${field} answer can't be read`);
          all.push(...items);
          if (items.length < 100 || all.length >= data.total_count) return all;
        }
      };

      // null = this sign-in may not read it; any other failure throws
      const allowed = async (read) => {
        try {
          return await read();
        } catch (e) {
          if (e?.status !== 403) throw e;
          return null;
        }
      };

      // Without required checks: what is reported on exactly this commit, the latest run of each check.
      const reportedOn = async (pr) => {
        const actions = await allowed(() => pages(`${root}/actions/runs?head_sha=${pr.headSha}`, "workflow_runs"));
        const checks = await allowed(() => pages(`${root}/commits/${pr.headSha}/check-runs`, "check_runs"));
        if (!actions && !checks) throw checksUnreadable('"Actions: read"');
        const statuses = await allowed(() => pages(`${root}/commits/${pr.headSha}/status`, "statuses"));
        if (!statuses) throw checksUnreadable('"Commit statuses: read"');

        const latest = new Map();
        const keep = (key, item) => {
          if (!(latest.get(key)?.id > item.id)) latest.set(key, item);
        };
        const closeOnly = new Map(); // `${event}\0${path}` → boolean
        for (const run of actions ?? []) {
          if (run.event === "pull_request" || run.event === "pull_request_target") {
            const path = String(run.path).split("@")[0];
            const key = `${run.event}\0${path}`;
            if (!closeOnly.has(key)) {
              // pull_request_target runs the base branch's copy of the workflow
              const ref = run.event === "pull_request" ? pr.headSha : pr.baseRef;
              let text = "";
              try {
                const file = await fresh(`${root}/contents/${path}?ref=${encodeURIComponent(ref)}`);
                text = Buffer.from(file?.content ?? "", "base64").toString("utf8");
              } catch (e) {
                if (e?.status !== 404 && e?.status !== 403) throw e; // not readable there: its run counts
              }
              closeOnly.set(key, onlyOnClose(text, run.event));
            }
            if (closeOnly.get(key)) continue;
          }
          keep(`run\0${run.workflow_id}\0${run.event}`, { id: run.id, name: run.name, state: checkRunState(run) });
        }
        // an Actions job is counted through its run
        const suites = new Set((actions ?? []).map((r) => r.check_suite_id));
        for (const c of checks ?? []) {
          if (!suites.has(c.check_suite?.id)) keep(`check\0${c.app?.id}\0${c.name}`, { id: c.id, name: c.name, state: checkRunState(c) });
        }
        const reported = [
          ...[...latest.values()].map(({ name, state }) => ({ name, state })),
          ...statuses.map((s) => ({ name: s.context, state: commitStatusState(s) })),
        ];
        return { reported, partial: !checks };
      };

      const raw = await fresh(`${root}/pulls/${number}`);
      const pr = normalizePr(raw);
      const base = pr.baseRef.split("/").map(encodeURIComponent).join("/");
      const branch = await fresh(`${root}/branches/${base}`);
      let rules = [];
      try {
        for (let page = 1; ; page++) {
          const items = await fresh(`${root}/rules/branches/${base}?per_page=100&page=${page}`);
          if (!Array.isArray(items)) throw new Error("the forge's rules answer can't be read");
          rules.push(...items);
          if (items.length < 100) break;
        }
      } catch (e) {
        // A private repository on a plan without rulesets answers 403 "Upgrade to GitHub Pro…": then there are no rules. Only for a
        // branch the forge says is protected by nothing; anywhere else the 403 is a read that failed.
        if (!(e?.status === 403 && branch?.protected === false)) throw e;
        rules = [];
      }

      const wanted = new Map(); // `${context}\0${app}` → { context, app }
      const want = (context, app) => {
        const pinned = Number.isInteger(app) && app > 0 ? app : null;
        if (typeof context === "string" && context) wanted.set(`${context}\0${pinned}`, { context, app: pinned });
      };
      const classic = branch?.protection?.required_status_checks;
      if (classic && classic.enforcement_level !== "off") {
        for (const c of classic.checks ?? []) want(c?.context, c?.app_id);
        for (const c of classic.contexts ?? []) if (![...wanted.values()].some((w) => w.context === c)) want(c, null);
      }
      for (const rule of rules) {
        if (rule?.type !== "required_status_checks") continue;
        for (const c of rule.parameters?.required_status_checks ?? []) want(c?.context, c?.integration_id);
      }

      const open = pr.state !== "merged" && pr.state !== "closed";
      // With required checks: the names of the failed checks nobody requires, so a merge past them can say so. Of a check that ran
      // again only the latest run counts; the Actions runs (read only when something failed) say which runs are the same check.
      const failedOptional = async (runs, statuses) => {
        const isRequired = (name, app) => [...wanted.values()].some((w) => w.context === name && (w.app === null || w.app === app));
        const failed = statuses.filter((s) => !isRequired(s.context, null) && commitStatusState(s) === "failed").map((s) => s.context);
        const optional = runs.filter((r) => !isRequired(r.name, r.app?.id));
        if (optional.some((r) => checkRunState(r) === "failed")) {
          const actions = await allowed(() => pages(`${root}/actions/runs?head_sha=${pr.headSha}`, "workflow_runs"));
          const workflowOf = new Map((actions ?? []).map((r) => [r.check_suite_id, `${r.workflow_id}\0${r.event}`]));
          const latest = new Map();
          for (const r of optional) {
            const key = `${workflowOf.get(r.check_suite?.id) ?? r.check_suite?.id}\0${r.app?.id}\0${r.name}`;
            if (!(latest.get(key)?.id > r.id)) latest.set(key, r);
          }
          failed.push(...[...latest.values()].filter((r) => checkRunState(r) === "failed").map((r) => r.name));
        }
        return [...new Set(failed)].sort();
      };

      // What the required checks say now; with none required, the checks reported on the commit.
      const readChecks = async () => {
        if (wanted.size === 0) return { required: [], ...(open ? await reportedOn(pr) : {}) };
        const runs = await pages(`${root}/commits/${pr.headSha}/check-runs`, "check_runs");
        const statuses = await pages(`${root}/commits/${pr.headSha}/status`, "statuses");
        const required = [...wanted.values()].map(({ context, app }) => {
          const found = [
            ...runs.filter((r) => r.name === context && (app === null || r.app?.id === app)).map(checkRunState),
            // a status carries no app, so it can't satisfy a context pinned to one
            ...(app === null ? statuses.filter((s) => s.context === context).map(commitStatusState) : []),
          ];
          const state = found.length === 0 ? "missing" : found.includes("failed") ? "failed" : found.includes("pending") ? "pending" : "passed";
          return { name: context, state };
        });
        return { required, ...(open && { optionalFailed: await failedOptional(runs, statuses) }) };
      };
      let checks = await readChecks();

      // null = the review state can't be told: GraphQL answered with errors, or this sign-in may not ask
      const reviewOf = async () => {
        if (!requestWrite) return null;
        const url = `${apiBase.replace(/\/v3$/, "")}/graphql`;
        const variables = { owner: repo.owner, name: repo.repo, number };
        const answer = await allowed(async () => (await requestWrite(url, { method: "POST", body: { query: REVIEW_QUERY, variables } })).data);
        return answer?.errors ? null : (answer?.data?.repository?.pullRequest ?? null);
      };

      // "blocked" is read again now the checks are read: one that finished in between must not pass for another rule. The forge
      // doesn't say which rule it is, so every rule of the branch that could be is named.
      let otherRule = null;
      let approvalOnly = null;
      let review = null;
      let behind = false;
      // the newest of GitHub's answers about the pull request's state
      let state = raw.mergeable_state;
      const classicOn = branch?.protection?.enabled === true;
      if (open && state === "blocked") {
        const after = await fresh(`${root}/pulls/${number}`);
        state = after.mergeable_state;
        if (after.mergeable === null) pr.mergeable = null;
        if (state === "blocked") {
          let named = otherRules(rules);
          if (!named.length && branch?.protected) {
            try {
              named = classicRules(await fresh(`${root}/branches/${base}/protection`));
            } catch (e) {
              if (e?.status !== 403 && e?.status !== 404) throw e; // only an admin's sign-in may read it
            }
          }
          review = await reviewOf();
          const cause = reviewCause(review, rules, classicOn);
          if (cause.changes) named = ["no changes requested by a reviewer", ...named];
          approvalOnly = cause.approvalOnly;
          otherRule = [...new Set(named)].join(", ") || approvalOnly?.rule || "a rule GitHub doesn't name to this sign-in";
          // "blocked" hides "behind", and an owner's merge would go past it
          if (approvalOnly && cause.strict) {
            const compared = await fresh(`${root}/compare/${base}...${pr.headSha}?per_page=1`);
            if (!Number.isInteger(compared?.behind_by)) throw new Error("the forge's compare answer can't be read");
            behind = compared.behind_by > 0;
          }
          // again, after the last "blocked": a check that turned red or started again in between counts
          checks = await readChecks();
        }
      }

      // Classic protection's merge queue is no rule REST reports, and an owner's merge would go past it: GraphQL says.
      if (open && classicOn && !otherRule) {
        review = await reviewOf();
        if (typeof review?.isMergeQueueEnabled !== "boolean") {
          throw Object.assign(new Error(`Manta couldn't read from GitHub whether ${pr.baseRef} uses a merge queue.`), { kind: "checks_unreadable" });
        }
      }

      // Only these states are a yes; "blocked" is judged by what was found above, "unknown" is waited for.
      if (open) {
        behind ||= state === "behind";
        if (state === "unknown") pr.mergeable = null;
        else if (pr.mergeable === true && !behind && state !== "blocked" && !MERGEABLE_STATES.has(state)) {
          pr.mergeable = false;
          pr.mergeBlockedReason = `GitHub reports its merge state as "${state ?? "none"}", which Manta doesn't merge on`;
        }
      }

      const has = (type) => rules.some((r) => r?.type === type);
      const blocked = has("merge_queue") || review?.isMergeQueueEnabled === true
        ? `${pr.baseRef} merges through a merge queue, which Manta can't use; merge it on GitHub`
        : has("workflows")
          ? `${pr.baseRef} requires workflows Manta can't check; merge it on GitHub`
          : behind
            ? `the branch must be up to date with ${pr.baseRef} first: update it, then try again`
            : null;
      return { data: { pr, ...checks, updatedAt: raw.updated_at, blocked, otherRule, approvalOnly }, stale: false };
    },

    /**
     * POST /repos/{o}/{r}/pulls — create a pull request. Returns the created,
     * normalised PR. One code path for both the human ship action and any
     * future automated one (rule §Hygiene) — a draft-automated caller passes
     * `draft: true` and never reaches merge.
     * @param {{ owner: string, repo: string }} repo
     * @param {{ title: string, head: string, base: string, body?: string, draft?: boolean }} input
     * @returns {Promise<{ data: import("./index.mjs").PullRequestLike, stale: boolean }>}
     */
    async createPullRequest(repo, { title, head, base, body = "", draft = false }) {
      if (!requestWrite) throw new Error("write transport not available");
      const url = `${apiBase}${issuePath(repo)}/pulls`;
      const { data } = await requestWrite(url, {
        method: "POST",
        body: { title, head, base, body, draft },
      });
      return { data: normalizePr(data), stale: false };
    },

    /**
     * PUT /repos/{o}/{r}/pulls/{n}/merge — merge a pull request. **Always pass
     * `sha`** (the head SHA the user approved): without it the API merges
     * whatever landed after the reviewed diff and the failure is invisible
     * (issue §4). A non-ok response is mapped to its distinguished error kind
     * (405 cannot-merge / 409 sha-mismatch / 403 permission).
     * @param {{ owner: string, repo: string }} repo
     * @param {number} number
     * @param {{ method?: string, sha: string }} input
     * @returns {Promise<{ data: any, stale: boolean }>}
     */
    async merge(repo, number, { method = "merge", sha } = {}) {
      if (!requestWrite) throw new Error("write transport not available");
      const url = `${apiBase}${issuePath(repo)}/pulls/${number}/merge`;
      return putMerge(requestWrite, url, { merge_method: method, sha });
    },

    // ---- Review writes (BET-793) ------------------------------------------
    //
    // The box-buffered draft review flushes as ONE submitReview call. This is
    // precisely why the buffer lives on the box: there is NO REST endpoint to
    // add a comment to an existing pending review — the entire comments[] array
    // must be passed at creation. One batched review is well inside the rate
    // limit (mutations cost 5 points each); thirty individual comment POSTs are
    // not. `replyToThread` is the one genuinely per-thread write (a reply to an
    // existing incoming thread — there is no batching concept for those).

    /**
     * POST /repos/{o}/{r}/pulls/{n}/reviews — submit the box-buffered draft as
     * ONE review carrying every buffered comment in the same call (the whole
     * point of the box-side buffer). `verdict` maps to the review `event`
     * (null → COMMENT). Anchors are built with `toGithubAnchor`.
     *
     * @param {{ owner: string, repo: string }} repo
     * @param {number} number
     * @param {{ verdict?: "approved" | "changes_requested" | "commented" | null,
     *           body?: string,
     *           comments?: Array<{ path: string, line: number, side: string, startLine?: number | null, body: string }>,
     *           headSha?: string }} [input]
     * @returns {Promise<{ data: any, stale: boolean }>}
     */
    async submitReview(repo, number, { verdict = null, body = "", comments = [], headSha = "" } = {}) {
      if (!requestWrite) throw new Error("write transport not available");
      const url = `${apiBase}${issuePath(repo)}/pulls/${number}/reviews`;
      const payload = { event: verdictToEvent(verdict), body };
      if (Array.isArray(comments) && comments.length > 0) {
        payload.comments = comments.map((c) => toGithubAnchor(c, headSha));
      }
      const { data } = await requestWrite(url, { method: "POST", body: payload });
      return { data, stale: false };
    },

    /**
     * POST /repos/{o}/{r}/pulls/{n}/comments/{id}/replies — reply to an
     * incoming thread. The one per-thread write; a reply anchors to the parent
     * comment, so only the body + reviewed commit are needed.
     *
     * @param {{ owner: string, repo: string }} repo
     * @param {number} number
     * @param {{ threadId: string, body: string, headSha?: string }} input
     * @returns {Promise<{ data: any, stale: boolean }>}
     */
    async replyToThread(repo, number, { threadId, body, headSha = "" } = {}) {
      if (!requestWrite) throw new Error("write transport not available");
      const url = `${apiBase}${issuePath(repo)}/pulls/${number}/comments/${threadId}/replies`;
      const payload = { body: String(body ?? "").trim() };
      if (headSha) payload.commit_id = headSha;
      const { data } = await requestWrite(url, { method: "POST", body: payload });
      return { data, stale: false };
    },

    /**
     * GET /repos/{o}/{r}/pulls/{n} with `Accept: application/vnd.github.diff`
     * (raw unified diff as TEXT) + GET /repos/{o}/{r}/pulls/{n}/comments
     * (normalised into forge-neutral Threads). headSha comes from the PR
     * object so the renderer can key a draft comment to the SHA it reviewed.
     *
     * Returns `{ diff, threads, headSha }` — never a raw GitHub payload. The
     * diff is consumed verbatim by the existing UnifiedDiff renderer; a future
     * structured differ is deliberately NOT built.
     *
     * @param {{ owner: string, repo: string }} repo
     * @param {number} number
     * @returns {Promise<{ data: { diff: string, threads: Array<any>, headSha: string }, stale: boolean }>}
     */
    async getDiff(repo, number) {
      const pull = `${apiBase}${issuePath(repo)}/pulls/${number}`;
      let stale = false;
      let headSha = "";
      let diff = "";
      let threads = [];
      const pr = await request(pull);
      stale = stale || Boolean(pr?.stale);
      headSha = pr?.data?.head?.sha ?? "";
      const [diffRes, commentsRes] = await Promise.all([
        requestText(pull).catch(() => null),
        getAllPages(pull + "/comments").catch(() => null),
      ]);
      if (diffRes) {
        stale = stale || Boolean(diffRes.stale);
        diff = typeof diffRes.data === "string" ? diffRes.data : "";
      }
      if (commentsRes) {
        stale = stale || Boolean(commentsRes.stale);
        threads = normalizeReviewThreads(commentsRes.data);
      }
      return { data: { diff, threads, headSha }, stale };
    },

    /**
     * GET /repos/{o}/{r}/issues/{n}/comments — the plain (issue) comments on a
     * PR or issue, reduced to {id, body}. The forge progress sink reads these
     * to find its topic marker before upserting.
     * @param {{ owner: string, repo: string }} repo
     * @param {number} number
     * @returns {Promise<{ data: Array<{ id: any, body: string }>, stale: boolean }>}
     */
    async listIssueComments(repo, number) {
      return listPlainComments(request, `${apiBase}${issuePath(repo)}/issues/${number}/comments`);
    },

    /**
     * POST /repos/{o}/{r}/issues/{n}/comments — create a plain comment on a PR
     * or issue.
     * @param {{ owner: string, repo: string }} repo
     * @param {number} number
     * @param {string} body
     * @returns {Promise<{ data: { id: any }, stale: boolean }>}
     */
    async createIssueComment(repo, number, body) {
      if (!requestWrite) throw new Error("write transport not available");
      return writePlainComment(requestWrite, `${apiBase}${issuePath(repo)}/issues/${number}/comments`, "POST", body);
    },

    /**
     * PATCH /repos/{o}/{r}/issues/comments/{id} — update an existing plain
     * comment in place (the "update" half of ensure-comment-by-topic). `number`
     * is accepted (and IGNORED) to match GitLab, whose MR notes are iid-scoped —
     * the one shared comment-write contract is `(repo, number, commentId, body)`,
     * and GitHub's issue-comment ids are global so it drops `number`.
     * @param {{ owner: string, repo: string }} repo
     * @param {number} _number unused on GitHub (comment ids are global)
     * @param {any} commentId
     * @param {string} body
     * @returns {Promise<{ data: { id: any }, stale: boolean }>}
     */
    async updateIssueComment(repo, _number, commentId, body) {
      if (!requestWrite) throw new Error("write transport not available");
      return writePlainComment(requestWrite, `${apiBase}/repos/${repo.owner}/${repo.repo}/issues/comments/${commentId}`, "PATCH", body);
    },

    /**
     * GET /repos/{o}/{r} — the repo's default branch (the PR base). Returns
     * `null` (unknown) when the field is missing, the payload is malformed, or
     * the request fails.
     * @param {{ owner: string, repo: string }} repo
     * @returns {Promise<string|null>}
     */
    async getDefaultBranch(repo) {
      let data = {};
      try {
        ({ data } = await request(`${apiBase}/repos/${repo.owner}/${repo.repo}`));
      } catch {
        // leave data empty — an unknown default branch is unknown
      }
      return typeof data?.default_branch === "string" && data.default_branch ? data.default_branch : null;
    },

    /**
     * GET /repos/{o}/{r} — what the connected user may do with ONE repo:
     * `canPush` (permissions.push; false when the payload carries no
     * permissions, e.g. an anonymous read, or the repo is archived), `isFork`
     * and the default branch. Always revalidated (`ttl: 0` → a conditional
     * GET, free on a 304) because the answer gates an outward write. A failed
     * request throws the request layer's typed error (404 → not found or no
     * access, 401 rejected, …) — it is never turned into `canPush: false`.
     * @param {{ owner: string, repo: string }} repo
     * @returns {Promise<{ data: { canPush: boolean, isFork: boolean, defaultBranch: string }, stale: boolean }>}
     */
    async getRepoAccess(repo) {
      const { data, stale } = await request(`${apiBase}${issuePath(repo)}`, { ttl: 0 });
      return {
        data: {
          canPush: data?.permissions?.push === true && data?.archived !== true,
          isFork: data?.fork === true,
          defaultBranch: typeof data?.default_branch === "string" ? data.default_branch : "",
        },
        stale,
      };
    },

    /**
     * PATCH /repos/{o}/{r}/pulls/{n} — change a pull request's title and/or
     * body. Only the fields given are sent. Returns the updated, normalised PR.
     * @param {{ owner: string, repo: string }} repo
     * @param {number} number
     * @param {{ title?: string, body?: string }} input
     * @returns {Promise<{ data: import("./index.mjs").PullRequestLike, stale: boolean }>}
     */
    async updatePullRequest(repo, number, { title, body } = {}) {
      if (!requestWrite) throw new Error("write transport not available");
      const patch = {};
      if (typeof title === "string") patch.title = title;
      if (typeof body === "string") patch.body = body;
      if (Object.keys(patch).length === 0) throw new Error("nothing to update");
      const url = `${apiBase}${issuePath(repo)}/pulls/${number}`;
      const { data } = await requestWrite(url, { method: "PATCH", body: patch });
      return { data: normalizePr(data), stale: false };
    },

    /**
     * GET /user — the authenticated user. Used as the cheapest possible
     * "is this credential still accepted?" probe, and it yields `login` for a
     * stored credential (which otherwise has no identity to show, since `login`
     * comes from the `gh` CLI today).
     * @returns {Promise<{ data: { login: string | null }, stale: boolean }>}
     */
    async getViewer() {
      const { data, stale } = await request(`${apiBase}/user`);
      return { data: { login: typeof data?.login === "string" ? data.login : null }, stale };
    },

    /**
     * GET /user/repos — the repos the connected user can actually PUSH to,
     * most-recently-pushed first. Paginates (100 per request) until a page
     * returns fewer than `per_page` rows, with a hard cap of 5 pages (500
     * repos) so a pathological account cannot hang the picker. Each page URL
     * is distinct, so the ETag/single-flight cache keys them separately.
     * Filtering to write access keeps the clone picker usable: a read-only
     * repo you cannot push to is noise here, so it is dropped (from
     * `/user/repos`' per-repo `permissions.push`). Normalised to a
     * forge-neutral shape; the renderer groups by `owner`.
     *
     * @returns {Promise<{ data: Array<object>, stale: boolean }>}
     */
    async listMyRepos() {
      const raw = [];
      let stale = false;
      for (let page = 1; page <= 5; page++) {
        const url = `${apiBase}/user/repos?sort=pushed&per_page=100&affiliation=owner,collaborator,organization_member&page=${page}`;
        const { data, stale: pageStale } = await request(url);
        const rows = Array.isArray(data) ? data : [];
        if (pageStale) stale = true;
        raw.push(...rows);
        if (rows.length < 100) break;
      }
      return { data: pushableRepos(raw), stale };
    },
  };
}

// normalizeRepo — pure mapping of a GitHub repository payload to the
// forge-neutral clone-picker shape. Callers sort / group; this only maps.
export function normalizeRepo(r) {
  return {
    name: r?.name ?? "",
    fullName: r?.full_name ?? "",
    owner: r?.owner?.login ?? "",
    description: typeof r?.description === "string" ? r.description : null,
    pushedAt: r?.pushed_at ? Date.parse(r.pushed_at) : null,
    defaultBranch: r?.default_branch ?? "main",
    cloneUrl: r?.clone_url ?? "",
    url: r?.html_url ?? "",
  };
}

// pushableRepos — drop read-only repos (permissions.push !== true) and map the
// rest, most-recently-pushed first. Pure.
export function pushableRepos(raw) {
  return (Array.isArray(raw) ? raw : [])
    .filter((r) => r?.permissions?.push === true)
    .map(normalizeRepo)
    .sort((a, b) => (b.pushedAt ?? 0) - (a.pushedAt ?? 0));
}

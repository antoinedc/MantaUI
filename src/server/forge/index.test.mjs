// index.test.mjs — the forge registry + serialisation layer (BET-788). No live
// network: fetch is injected and counted. Pins ETag/304, the freshness window
// (zero network), single-flight, rate-limit cooling, the forge:status
// token-invariance, and the cwd → origin → repo pull-request resolution.

import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  createRequestLayer,
  createForgeRuntime,
  forgeStatus,
  forgeListRepos,
  forgeDeviceStart,
  pullRequestForCwd,
  forgeDiffForCwd,
  shipPullRequest,
  shipPreview,
  issueCloseRef,
  humanizeBranch,
  mergePullRequest,
  draftGetForCwd,
  draftCommentForCwd,
  draftSubmitForCwd,
  replyThreadForCwd,
  forgeInbox,
  seedPromptFor,
  INBOX_SEED_PROMPT,
  forgeCloneStart,
  forgeCloneStatus,
  ForgeRateLimitedError,
  classifyForgeError,
  resolveRepoTarget,
  forgeRepoAccess,
  forgeFindOpenPullRequest,
  forgeCreatePullRequest,
  forgeUpdatePullRequest,
  forgeGetPullRequest,
} from "./index.mjs";
import { createCloneStore } from "./clone.mjs";
import { getDraft, putComment } from "./draft.mjs";
import { detectForgeWithHosts } from "./selfhost.mjs";
import { clearVerdicts } from "./auth.mjs";

// The verdict cache (auth.mjs) is module-global — clear it before each test so
// a "valid"/"rejected" verdict written by one case can't leak into the next.
beforeEach(() => clearVerdicts());

const URL = "https://api.github.com/repos/acme/widget/pulls?state=open";

function clock(seed = 0) {
  let t = seed;
  return { now: () => t, advance: (ms) => (t += ms) };
}

const json = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers });

let id = 0;
function freshBody() {
  return { marker: `body-${id++}`, n: 1 };
}

test("ETag: a 304 returns the cached value, does not overwrite it, and sends If-None-Match", async () => {
  const c = clock(0);
  const calls = [];
  const body = freshBody();
  const fetch = async (url, init) => {
    calls.push({ url, init });
    if (calls.length === 1) {
      return json(body, 200, { etag: "w/\"v1\"", "x-ratelimit-remaining": "5000" });
    }
    return new Response(null, { status: 304 });
  };
  const layer = createRequestLayer({ fetch, now: c.now });

  const first = await layer.getJson(URL, { token: "t" });
  assert.deepEqual(first, { data: body, stale: false });

  c.advance(40_000); // past the freshness window → forces a conditional GET
  const second = await layer.getJson(URL, { token: "t" });

  assert.deepEqual(second.data, body, "304 serves the cached value");
  assert.equal(second.stale, false);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].init.headers["if-none-match"], 'w/"v1"', "conditional request carries the held ETag");
});

test("freshness window: repeated calls within it issue zero network requests", async () => {
  const c = clock(0);
  let calls = 0;
  const body = freshBody();
  const fetch = async () => (calls++, json(body, 200, { etag: '"e1"', "x-ratelimit-remaining": "5000" }));
  const layer = createRequestLayer({ fetch, now: c.now });

  await layer.getJson(URL, { token: "t" });
  const again = await layer.getJson(URL, { token: "t" });
  const thrice = await layer.getJson(URL, { token: "t" });

  assert.equal(calls, 1, "only the first call touched the network");
  assert.deepEqual(again, { data: body, stale: false });
  assert.deepEqual(thrice.data, body);
});

test("single-flight: two concurrent identical calls issue one fetch", async () => {
  const calls = [];
  let release;
  const gate = new Promise((r) => (release = r));
  const fetch = async (url, init) => {
    calls.push(init);
    await gate;
    return json({ ok: true }, 200, { etag: '"e"', "x-ratelimit-remaining": "5000" });
  };
  const layer = createRequestLayer({ fetch });

  const p1 = layer.getJson(URL, { token: "t" });
  const p2 = layer.getJson(URL, { token: "t" });
  await Promise.resolve(); // let both schedule against the single-flight map
  assert.equal(calls.length, 1, "concurrent callers coalesce onto one request");
  release();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.data.ok, true);
  assert.equal(r2.data.ok, true);
});

test("rate-limit 403: serves last-known stale and cools the bucket (no further requests)", async () => {
  const c = clock(0);
  const calls = [];
  const body = freshBody();
  const fetch = async (url, init) => {
    calls.push(init);
    if (calls.length === 1) return json(body, 200, { etag: '"e1"', "x-ratelimit-remaining": "5000" });
    return json({ message: "rate limited" }, 403, { "x-ratelimit-remaining": "0" });
  };
  const layer = createRequestLayer({ fetch, now: c.now });

  await layer.getJson(URL, { token: "t" }); // seed the cache
  c.advance(40_000); // exit freshness so the next call is a real request

  const limited = await layer.getJson(URL, { token: "t" });
  assert.equal(limited.stale, true, "403 during a rate-limit serves last-known, stale");
  assert.deepEqual(limited.data, body);
  assert.equal(calls.length, 2);

  // Within the cooling period the request layer does not even issue a fetch.
  const cooled = await layer.getJson(URL, { token: "t" });
  assert.equal(cooled.stale, true);
  assert.equal(calls.length, 2, "cooling period suppresses further network requests");
});

test("rate-limit 403 with no last-known value throws ForgeRateLimitedError", async () => {
  const fetch = async () => json({ message: "rate limited" }, 403, { "x-ratelimit-remaining": "0" });
  const layer = createRequestLayer({ fetch });
  await assert.rejects(() => layer.getJson(URL, { token: "t" }), ForgeRateLimitedError);
});

test("forgeStatus: reports connected/login and NEVER leaks the token", async () => {
  const TOKEN = "ghp_SUPER_SECRET_VALUE";
  const status = await forgeStatus({
    resolveToken: async () => ({ token: TOKEN, source: "cli" }),
    detectCli: async () => ({ installed: true, authenticated: true, login: "octocat" }),
  });
  assert.deepEqual(status, { connected: true, login: "octocat", kind: "github", source: "cli", valid: null });
  const serialised = JSON.stringify(status);
  assert.ok(!serialised.includes(TOKEN), "the resolved token must never cross forge:status output");
});

test("forgeStatus: disconnected when no token resolves", async () => {
  const status = await forgeStatus({
    resolveToken: async () => null,
    detectCli: async () => ({ installed: true, authenticated: false, login: null }),
  });
  assert.deepEqual(status, { connected: false });
});

test("forgeStatus: validate omitted → no adapter call at all, valid null", async () => {
  let adapterCalls = 0;
  const status = await forgeStatus({
    resolveToken: async () => ({ token: "t", source: "signin" }),
    detectCli: async () => ({ installed: true, authenticated: true, login: "octocat" }),
    getAdapterFn: () => {
      adapterCalls++;
      return { getViewer: async () => ({ data: { login: "probe" }, stale: false }) };
    },
  });
  assert.equal(adapterCalls, 0, "no probe when validate is omitted");
  assert.equal(status.valid, null);
});

test("forgeStatus: probe succeeds → valid true, login comes from the probe", async () => {
  const status = await forgeStatus({
    validate: true,
    resolveToken: async () => ({ token: "t", source: "signin" }),
    detectCli: async () => ({ installed: true, authenticated: true, login: "cli-login" }),
    getAdapterFn: () => ({ getViewer: async () => ({ data: { login: "probe-login" }, stale: false }) }),
  });
  assert.equal(status.valid, true);
  assert.equal(status.connected, true);
  assert.equal(status.login, "probe-login", "login reflects the probe, not the CLI");
});

test("forgeStatus: probe succeeds twice → adapter is called ONCE (verdict cached)", async () => {
  let probeCalls = 0;
  const getAdapterFn = () => ({ getViewer: async () => { probeCalls++; return { data: { login: "probe" }, stale: false }; } });
  const resolveToken = async () => ({ token: "t", source: "signin" });
  const detectCli = async () => ({ installed: true, authenticated: true, login: "cli" });
  const first = await forgeStatus({ validate: true, resolveToken, detectCli, getAdapterFn });
  const second = await forgeStatus({ validate: true, resolveToken, detectCli, getAdapterFn });
  assert.equal(first.valid, true);
  assert.equal(second.valid, true);
  assert.equal(probeCalls, 1, "second read is served from the verdict cache");
});

test("forgeStatus: probe throws 401, source signin → clears credential; ladder empty → connected false", async () => {
  let cleared = 0;
  let resolveCalls = 0;
  const status = await forgeStatus({
    validate: true,
    resolveToken: async () => {
      resolveCalls++;
      return resolveCalls === 1 ? { token: "storedtok", source: "signin" } : null;
    },
    detectCli: async () => ({ installed: true, authenticated: false, login: null }),
    getAdapterFn: () => ({ getViewer: async () => { throw { status: 401 }; } }),
    clearStored: async () => { cleared++; },
  });
  assert.equal(cleared, 1, "the stored credential was cleared on rejection");
  assert.deepEqual(status, { connected: false });
});

test("forgeStatus: probe throws 401, source signin, ladder then yields a cli credential → transparently reconnected", async () => {
  let cleared = 0;
  let resolveCalls = 0;
  const status = await forgeStatus({
    validate: true,
    resolveToken: async () => {
      resolveCalls++;
      return resolveCalls === 1 ? { token: "storedtok", source: "signin" } : { token: "clitok", source: "cli" };
    },
    detectCli: async () => ({ installed: true, authenticated: true, login: "cli-login" }),
    getAdapterFn: () => ({ getViewer: async () => { throw { status: 401 }; } }),
    clearStored: async () => { cleared++; },
  });
  assert.equal(cleared, 1);
  assert.deepEqual(status, { connected: true, login: "cli-login", kind: "github", source: "cli", valid: null });
});

test("forgeStatus: probe throws 401, source cli → NOT cleared, valid false", async () => {
  let cleared = 0;
  const status = await forgeStatus({
    validate: true,
    resolveToken: async () => ({ token: "clitok", source: "cli" }),
    detectCli: async () => ({ installed: true, authenticated: true, login: "cli-login" }),
    getAdapterFn: () => ({ getViewer: async () => { throw { status: 401 }; } }),
    clearStored: async () => { cleared++; },
  });
  assert.equal(cleared, 0, "an env/CLI credential is never ours to delete");
  assert.equal(status.valid, false);
});

test("forgeStatus: probe throws 401, source shared → NOT cleared, valid false (a shared secret is the owner's, never deleted)", async () => {
  let cleared = 0;
  const status = await forgeStatus({
    validate: true,
    resolveToken: async () => ({ token: "ghp_shared", source: "shared" }),
    detectCli: async () => ({ installed: true, authenticated: false, login: null }),
    getAdapterFn: () => ({ getViewer: async () => { throw { status: 401 }; } }),
    clearStored: async () => { cleared++; },
  });
  assert.equal(cleared, 0);
  assert.deepEqual(status, { connected: true, login: null, kind: "github", source: "shared", valid: false });
});

// forgeStatus run twice against a probe that always throws `error`.
async function statusTwiceWithFailingProbe(error) {
  let cleared = 0;
  let probeCalls = 0;
  const getAdapterFn = () => ({ getViewer: async () => { probeCalls++; throw error; } });
  const resolveToken = async () => ({ token: "t", source: "signin" });
  const detectCli = async () => ({ installed: true, authenticated: true, login: "cli" });
  const clearStored = async () => { cleared++; };
  const first = await forgeStatus({ validate: true, resolveToken, detectCli, getAdapterFn, clearStored });
  const second = await forgeStatus({ validate: true, resolveToken, detectCli, getAdapterFn, clearStored });
  return { cleared, probeCalls, first, second };
}

test("forgeStatus: probe throws a network error → NOT cleared, valid null, nothing cached", async () => {
  const { cleared, probeCalls, first, second } = await statusTwiceWithFailingProbe(new Error("offline"));
  assert.equal(cleared, 0, "a flaky network never signs anyone out");
  assert.equal(first.valid, null);
  assert.equal(second.valid, null);
  assert.equal(probeCalls, 2, "an inconclusive probe is cached NOTHING — probed again");
});

test("forgeStatus: probe throws 403 → NOT cleared, valid null, nothing cached", async () => {
  const { cleared, probeCalls, first, second } = await statusTwiceWithFailingProbe({ status: 403 });
  assert.equal(cleared, 0);
  assert.equal(first.valid, null);
  assert.equal(second.valid, null);
  assert.equal(probeCalls, 2, "a non-401 failure caches nothing — probed again");
});

// ---- forgeListRepos (BET-1056) ---------------------------------------------
// The repo listing IS a validity check — same credential, same API — so it must
// feed the same rejection handling: `error` carries a CODE, never a raw message.

test("forgeListRepos: success passes repos through unchanged", async () => {
  const repos = [{ name: "a" }, { name: "b" }];
  const r = await forgeListRepos({
    resolveToken: async () => ({ token: "t", source: "signin" }),
    getAdapterFn: () => ({ listMyRepos: async () => ({ data: repos, stale: true }) }),
  });
  assert.deepEqual(r, { repos, stale: true, error: null });
});

test("forgeListRepos: 401 with source signin → error rejected and credential cleared", async () => {
  let cleared = 0;
  const r = await forgeListRepos({
    resolveToken: async () => ({ token: "t", source: "signin" }),
    getAdapterFn: () => ({ listMyRepos: async () => { throw { status: 401 }; } }),
    clearStored: async () => { cleared++; },
  });
  assert.equal(cleared, 1, "a rejected stored credential is cleared");
  assert.deepEqual(r, { repos: [], stale: false, error: "rejected", message: "GitHub isn't connected. Go back and sign in again.", needsSignIn: true });
});

test("forgeListRepos: 401 with source shared → error rejected, NOT cleared", async () => {
  let cleared = 0;
  const r = await forgeListRepos({
    resolveToken: async () => ({ token: "t", source: "shared" }),
    getAdapterFn: () => ({ listMyRepos: async () => { throw { status: 401 }; } }),
    clearStored: async () => { cleared++; },
  });
  assert.equal(cleared, 0, "a shared secret is never deleted");
  assert.equal(r.error, "rejected");
});

test("forgeListRepos: 401 with source env → error rejected, NOT cleared", async () => {
  let cleared = 0;
  const r = await forgeListRepos({
    resolveToken: async () => ({ token: "t", source: "env" }),
    getAdapterFn: () => ({ listMyRepos: async () => { throw { status: 401 }; } }),
    clearStored: async () => { cleared++; },
  });
  assert.equal(cleared, 0, "an env credential is never deleted");
  assert.deepEqual(r, { repos: [], stale: false, error: "rejected", message: "GitHub isn't connected. Go back and sign in again.", needsSignIn: true });
});

test("forgeListRepos: network failure → error network, NOT cleared", async () => {
  let cleared = 0;
  const r = await forgeListRepos({
    resolveToken: async () => ({ token: "t", source: "signin" }),
    getAdapterFn: () => ({ listMyRepos: async () => { throw new Error("offline"); } }),
    clearStored: async () => { cleared++; },
  });
  assert.equal(cleared, 0, "a network failure never clears a credential");
  assert.deepEqual(r, { repos: [], stale: false, error: "network", message: "Couldn't reach GitHub from your server. Check its connection and try again.", needsSignIn: false });
});

test("forgeListRepos: no credential → not_connected, no adapter call", async () => {
  let adapterCalls = 0;
  const r = await forgeListRepos({
    resolveToken: async () => null,
    getAdapterFn: () => {
      adapterCalls++;
      return { listMyRepos: async () => ({ data: [], stale: false }) };
    },
  });
  assert.equal(adapterCalls, 0, "no credential means no adapter call");
  assert.deepEqual(r, { repos: [], stale: false, error: "not_connected", message: "GitHub isn't connected. Go back and sign in again.", needsSignIn: true });
});

// ---- pullRequestForCwd -----------------------------------------------------

function fakeAdapter({ prs = [], checks = [] } = {}) {
  return {
    kind: "github",
    listPullRequests: async () => ({ data: prs, stale: false }),
    getPullRequest: async (_repo, number) => {
      const pr = prs.find((p) => p.number === number) ?? prs[0];
      return { data: pr, stale: false };
    },
    getChecks: async () => ({ data: checks, stale: false }),
  };
}

const OPEN_PR = {
  number: 42,
  title: "t",
  body: "",
  url: "u",
  state: "open",
  draft: false,
  headRef: "feature/x",
  baseRef: "main",
  headSha: "abc",
  author: "octocat",
  reviewers: [],
  mergeable: true,
  mergeBlockedReason: null,
  unresolvedThreads: 0,
};

// Shared git/forge deps for the branch-matching pullRequestForCwd cases — the
// prs list is the only thing that differs per test.
function branchPrDeps(prs) {
  return {
    gitRemoteOrigin: async () => "https://github.com/acme/widget.git",
    currentBranch: async () => "feature/x",
    resolveToken: async () => ({ token: "ghp_t", source: "cli" }),
    getAdapter: () => fakeAdapter({ prs }),
  };
}

test("pullRequestForCwd: repo with no known forge → no_forge (not an error)", async () => {
  const r = await pullRequestForCwd("/repo", {
    gitRemoteOrigin: async () => null, // not a git repo
    resolveToken: async () => null,
    getAdapter: () => fakeAdapter(),
  });
  assert.deepEqual(r.error, "no_forge");
  assert.equal(r.pr, null);
  assert.equal(r.rollup, "none");
});

test("pullRequestForCwd: forge known but no token → not_connected", async () => {
  const r = await pullRequestForCwd("/repo", {
    gitRemoteOrigin: async () => "https://github.com/acme/widget.git",
    resolveToken: async () => null,
    getAdapter: () => fakeAdapter(),
  });
  assert.deepEqual(r.error, "not_connected");
  assert.equal(r.pr, null);
});

test("pullRequestForCwd: open PR on the current branch → normalized PR + checks + rollup", async () => {
  const r = await pullRequestForCwd("/repo", {
    gitRemoteOrigin: async () => "git@github.com:acme/widget.git",
    currentBranch: async () => "feature/x",
    resolveToken: async () => ({ token: "ghp_t", source: "cli" }),
    getAdapter: () =>
      fakeAdapter({
        prs: [OPEN_PR, { ...OPEN_PR, number: 43, headRef: "other" }],
        checks: [{ name: "ci", status: "completed", conclusion: "success" }],
      }),
  });
  assert.equal(r.error, null);
  assert.equal(r.pr.number, 42, "picks the PR whose headRef matches the current branch");
  assert.equal(r.pr.headRef, "feature/x");
  assert.equal(r.checks.length, 1);
  assert.equal(r.rollup, "green");
  assert.equal(r.stale, false);
});

test("pullRequestForCwd: no open PR → well-formed empty result, not an error", async () => {
  const r = await pullRequestForCwd("/repo", {
    gitRemoteOrigin: async () => "https://github.com/acme/widget.git",
    resolveToken: async () => ({ token: "ghp_t", source: "cli" }),
    getAdapter: () => fakeAdapter({ prs: [] }),
  });
  assert.equal(r.pr, null);
  assert.equal(r.error, null);
  assert.equal(r.rollup, "none");
  assert.deepEqual(r.checks, []);
});

test("pullRequestForCwd: open PRs exist but none on this branch → no PR", async () => {
  const r = await pullRequestForCwd("/repo", branchPrDeps([
    { ...OPEN_PR, number: 1, headRef: "topic/a" },
    { ...OPEN_PR, number: 2, headRef: "topic/b" },
  ]));
  assert.equal(r.pr, null);
  assert.equal(r.error, null);
  assert.equal(r.rollup, "none");
  assert.deepEqual(r.checks, []);
});

test("pullRequestForCwd: detached HEAD / unknown branch → no PR", async () => {
  const r = await pullRequestForCwd("/repo", {
    gitRemoteOrigin: async () => "https://github.com/acme/widget.git",
    currentBranch: async () => null,
    resolveToken: async () => ({ token: "ghp_t", source: "cli" }),
    getAdapter: () => fakeAdapter({ prs: [OPEN_PR] }),
  });
  assert.equal(r.pr, null);
  assert.equal(r.error, null);
  assert.equal(r.rollup, "none");
  assert.deepEqual(r.checks, []);
});

test("pullRequestForCwd: the match is exact, not positional", async () => {
  const r = await pullRequestForCwd("/repo", branchPrDeps([
    { ...OPEN_PR, number: 1, headRef: "other" },
    { ...OPEN_PR, number: 42, headRef: "feature/x" },
  ]));
  assert.equal(r.error, null);
  assert.equal(r.pr.number, 42, "returns the branch-matching PR, not the first open PR");
  assert.equal(r.pr.headRef, "feature/x");
});

test("pullRequestForCwd: supplies branch/base/aheadCount for the ship gate", async () => {
  const r = await pullRequestForCwd("/repo", {
    gitRemoteOrigin: async () => "https://github.com/acme/widget.git",
    currentBranch: async () => "feature/x",
    getDefaultBranch: async () => "main",
    run: async (_cmd, args) => {
      assert.deepEqual(args, ["-C", "/repo", "rev-list", "--count", "origin/main..feature/x"]);
      return { stdout: "5\n", stderr: "" };
    },
    resolveToken: async () => ({ token: "ghp_t", source: "cli" }),
    getAdapter: () => fakeAdapter({ prs: [] }),
  });
  assert.equal(r.pr, null);
  assert.equal(r.error, null);
  assert.equal(r.branch, "feature/x");
  assert.equal(r.base, "main");
  assert.equal(r.aheadCount, 5);
});

test("pullRequestForCwd: aheadCount is null when the rev-list call throws", async () => {
  const r = await pullRequestForCwd("/repo", {
    gitRemoteOrigin: async () => "https://github.com/acme/widget.git",
    currentBranch: async () => "feature/x",
    getDefaultBranch: async () => "main",
    run: async () => {
      throw new Error("origin/main not fetched locally");
    },
    resolveToken: async () => ({ token: "ghp_t", source: "cli" }),
    getAdapter: () => fakeAdapter({ prs: [] }),
  });
  assert.equal(r.pr, null);
  assert.equal(r.branch, "feature/x");
  assert.equal(r.base, "main");
  assert.equal(r.aheadCount, null);
});

test("getAdapter throws UnsupportedByForgeError for an unknown kind", async () => {
  const runtime = createForgeRuntime({ fetch: async () => json({}, 200, {}) });
  assert.throws(() => runtime.getAdapter("gitea", "t"), (e) => e.name === "UnsupportedByForgeError");
});

test("classifyForgeError maps known failure kinds", () => {
  assert.equal(classifyForgeError(new ForgeRateLimitedError(URL)), "rate_limited");
  assert.equal(classifyForgeError({ status: 401 }), "rejected");
  assert.equal(classifyForgeError({ status: 429 }), "rate_limited");
  assert.equal(classifyForgeError({ status: 403 }), "forbidden");
  assert.equal(classifyForgeError(new Error("offline")), "network");
  assert.equal(classifyForgeError({ status: 500 }), "unknown");
  assert.equal(classifyForgeError(null), "network");
});

test("read-path failure throws GithubRequestError carrying the status", async () => {
  const runtime = createForgeRuntime({ fetch: async () => ({ ok: false, status: 401 }) });
  await assert.rejects(
    runtime.requestLayer.getJson(URL, { token: "t" }),
    (e) => e.name === "GithubRequestError" && e.status === 401,
  );
});

test("a configured self-hosted host routes through the box op with its apiBase", async () => {
  let got = null;
  const r = await pullRequestForCwd("/repo", {
    gitRemoteOrigin: async () => "git@git.example.com:acme/widget.git",
    currentBranch: async () => "feature/x",
    resolveToken: async () => ({ token: "glpat_t", source: "cli" }),
    detectForge: (origin) => detectForgeWithHosts(origin, [{ host: "git.example.com", kind: "gitlab" }]),
    getAdapter: (kind, token, apiBase) => {
      got = { kind, token, apiBase };
      return fakeAdapter({ prs: [OPEN_PR] });
    },
  });
  assert.equal(r.error, null);
  assert.equal(r.pr.number, 42);
  assert.deepEqual(got, { kind: "gitlab", token: "glpat_t", apiBase: "https://git.example.com/api/v4" });
});

// ---- Box-facing writes: shipPullRequest + mergePullRequest (BET-794) -------

function writeAdapter({ created = { ...OPEN_PR, number: 77 }, merge = { merged: true } } = {}) {
  return {
    kind: "github",
    createPullRequest: async () => ({ data: created, stale: false }),
    merge: async (_repo, _n, input) => ({ data: merge, input, stale: false }),
  };
}

const SHIP_DEPS = {
  gitRemoteOrigin: async () => "https://github.com/acme/widget.git",
  currentBranch: async () => "feature/forge",
  getDefaultBranch: async () => "main",
  resolveToken: async () => ({ token: "ghp_t", source: "cli" }),
  getAdapter: () => writeAdapter(),
  gitPush: async (input) => ({ input }),
};

// ShipPreview deps for the BET-827 linked-issue cases — the common base (a fixed
// branch) plus per-case overrides. Shared so the cases don't each re-type the
// SHIP_DEPS + currentBranch preamble.
function linkedShipDeps(overrides = {}) {
  return {
    ...SHIP_DEPS,
    currentBranch: async () => "feat/forge-seam",
    ...overrides,
  };
}

test("shipPullRequest: no forge → no_forge, never pushes", async () => {
  const pushed = [];
  const r = await shipPullRequest("/repo", { title: "t" }, {
    ...SHIP_DEPS,
    gitRemoteOrigin: async () => null,
    gitPush: async (i) => { pushed.push(i); },
  });
  assert.deepEqual(r, { ok: false, error: "no_forge", message: "This folder isn't linked to a GitHub repository." });
  assert.equal(pushed.length, 0);
});

test("shipPullRequest: push (setUpstream) then createPullRequest without a draft flag", async () => {
  let createArg = null;
  const pushed = [];
  const created = { ...OPEN_PR, number: 88 };
  const adapter = {
    kind: "github",
    createPullRequest: async (_repo, input) => {
      createArg = input;
      return { data: created, stale: false };
    },
  };
  const r = await shipPullRequest("/repo", { title: "Forge seam", body: "B" }, {
    ...SHIP_DEPS,
    getAdapter: () => adapter,
    gitPush: async (i) => { pushed.push(i); return { stdout: "", stderr: "" }; },
  });
  assert.equal(r.ok, true);
  assert.equal(r.url, created.url);
  assert.equal(pushed.length, 1);
  assert.deepEqual(pushed[0], { cwd: "/repo", branch: "feature/forge", setUpstream: true });
  assert.deepEqual(createArg, {
    title: "Forge seam",
    body: "B",
    base: "main",
    head: "feature/forge",
  });
  assert.equal("draft" in createArg, false, "no draft flag is sent to the adapter");
});

test("shipPullRequest: push failure surfaces a push-failed error, never creates", async () => {
  const r = await shipPullRequest("/repo", { title: "t" }, {
    ...SHIP_DEPS,
    gitPush: async () => { throw new Error("network down"); },
  });
  assert.equal(r.ok, false);
  assert.ok(r.error.startsWith("push failed"));
});

// An adapter whose PR (head "abc123") is green and mergeable, so the box's own
// merge gate lets the call through.
function readyToMerge(overrides = {}) {
  return {
    getPullRequest: async () => ({ data: { ...OPEN_PR, headSha: "abc123", unresolvedThreads: 0, mergeable: true, ...overrides }, stale: false }),
    getChecks: async () => ({ data: [{ name: "ci", status: "completed", conclusion: "success" }], stale: false }),
  };
}

test("mergePullRequest passes the head SHA and surfaces a sha_mismatch failure", async () => {
  let mergeInput = null;
  const adapter = {
    kind: "github",
    ...readyToMerge(),
    merge: async (_repo, _n, input) => { mergeInput = input; return { data: { merged: true }, stale: false }; },
  };
  const ok = await mergePullRequest("/repo", { number: 42, method: "merge", sha: "abc123" }, {
    ...SHIP_DEPS,
    getAdapter: () => adapter,
  });
  assert.equal(ok.ok, true);
  assert.deepEqual(mergeInput, { method: "merge", sha: "abc123" });

  const failing = {
    kind: "github",
    ...readyToMerge(),
    merge: async () => { const e = new Error("head sha no longer matches"); e.kind = "sha_mismatch"; throw e; },
  };
  const r = await mergePullRequest("/repo", { number: 42, method: "merge", sha: "abc123" }, {
    ...SHIP_DEPS,
    getAdapter: () => failing,
  });
  assert.equal(r.ok, false);
  assert.equal(r.kind, "sha_mismatch");
  assert.match(r.message, /head SHA moved/);
});

test("shipPreview returns head, base and a best-effort file count", async () => {
  const r = await shipPreview("/repo", {
    ...SHIP_DEPS,
    currentBranch: async () => "feat/forge-seam",
  });
  assert.equal(r.ok, true);
  assert.equal(r.head, "feat/forge-seam");
  assert.equal(r.base, "main");
  assert.equal(typeof r.fileCount, "number");
});

test("shipPreview uses the forge-resolved default branch for base and the diff range", async () => {
  const gitCalls = [];
  const r = await shipPreview("/repo", {
    ...SHIP_DEPS,
    currentBranch: async () => "feat/forge-seam",
    getDefaultBranch: async () => "master",
    run: async (cmd, args) => { gitCalls.push({ cmd, args }); return { stdout: "a.ts\nb.ts\n", stderr: "" }; },
  });
  assert.equal(r.ok, true);
  assert.equal(r.base, "master");
  assert.equal(r.fileCount, 2);
  const diff = gitCalls.find((c) => c.args.includes("diff"));
  assert.ok(diff, "git diff ran");
  assert.ok(
    diff.args.includes("origin/master...feat/forge-seam"),
    `diff range uses origin/<base>...<head>, got ${JSON.stringify(diff.args)}`
  );
});

// A github adapter spy whose createPullRequest records each input (so tests can
// assert on the base/head/body ship wrote); merge is a happy-path stub.
function createSpyAdapter(created) {
  return {
    kind: "github",
    createPullRequest: async (_repo, input) => { created.push(input); return { data: { ...OPEN_PR, number: 77 }, stale: false }; },
    merge: async () => ({ data: { merged: true }, stale: false }),
  };
}

test("shipPullRequest passes the forge-resolved base to createPullRequest", async () => {
  const created = [];
  const adapter = createSpyAdapter(created);
  const r = await shipPullRequest("/repo", { title: "t", body: "B" }, {
    ...SHIP_DEPS,
    getAdapter: () => adapter,
    getDefaultBranch: async () => "master",
  });
  assert.equal(r.ok, true);
  assert.equal(created.length, 1);
  assert.equal(created[0].base, "master");
});

test("shipPreview refuses an unknown base without running any git", async () => {
  let runCalls = 0;
  const r = await shipPreview("/repo", {
    ...linkedShipDeps({ getDefaultBranch: async () => null }),
    run: async () => { runCalls += 1; return { stdout: "", stderr: "" }; },
  });
  assert.deepEqual(r, { ok: false, error: "unknown_base", message: "Couldn't tell which branch to target." });
  assert.equal(runCalls, 0, "no git call happens when the base is unknown");
});

test("shipPullRequest refuses an unknown base and never pushes", async () => {
  const pushed = [];
  const r = await shipPullRequest("/repo", { title: "t", body: "B" }, {
    ...linkedShipDeps({ getDefaultBranch: async () => null }),
    gitPush: async (i) => { pushed.push(i); },
  });
  assert.deepEqual(r, { ok: false, error: "unknown_base", message: "Couldn't tell which branch to target." });
  assert.equal(pushed.length, 0, "a PR that cannot exist must not leave a pushed branch behind");
});

test("shipPreview drafts a title from the tip commit (design step 1)", async () => {
  const r = await shipPreview("/repo", {
    ...SHIP_DEPS,
    currentBranch: async () => "feat/forge-seam",
    gitLog: async () => "Add forge seam + github adapter",
  });
  assert.equal(r.ok, true);
  assert.equal(r.title, "Add forge seam + github adapter");
});

test("shipPreview seeds the body from the repo's PR template", async () => {
  const r = await shipPreview("/repo", {
    ...SHIP_DEPS,
    currentBranch: async () => "feat/forge-seam",
    readPrTemplate: async () => "## Summary\n\n${head} → ${base}\n\n## Checklist\n- [x] tests",
  });
  assert.equal(r.ok, true);
  assert.match(r.body, /tests/);
  assert.ok(r.body.includes("feat/forge-seam"), "template ${head} placeholder is filled");
  assert.ok(r.body.includes("main"), "template ${base} placeholder is filled");
});

test("shipPreview falls back to a changed-files body when there is no template", async () => {
  const r = await shipPreview("/repo", {
    ...SHIP_DEPS,
    currentBranch: async () => "feat/forge-seam",
    readPrTemplate: async () => null,
  });
  // No template + git diff unavailable in the sandbox → empty body, not a throw.
  assert.equal(r.ok, true);
  assert.equal(typeof r.body, "string");
});

test("humanizeBranch drops the scope prefix and title-cases the slug", () => {
  assert.equal(humanizeBranch("feat/forge-seam"), "Forge seam");
  assert.equal(humanizeBranch("fix/bug-12"), "Bug 12");
  assert.equal(humanizeBranch("main"), "Main");
  assert.equal(humanizeBranch(""), "");
  assert.equal(humanizeBranch("  "), "");
});

test("shipPreview: repo with no forge → no_forge", async () => {
  const r = await shipPreview("/repo", {
    ...SHIP_DEPS,
    gitRemoteOrigin: async () => null,
  });
  assert.deepEqual(r, { ok: false, error: "no_forge", message: "This folder isn't linked to a GitHub repository." });
});

test("shipPreview with no linkedIssue dep leaves the body unchanged from today", async () => {
  const r = await shipPreview("/repo", linkedShipDeps({
    readPrTemplate: async () => "## Summary\n\nbody without a close line",
  }));
  assert.equal(r.ok, true);
  assert.match(r.body, /^## Summary/);
  assert.ok(!r.body.includes("Closes"), "no linkedIssue dep ⇒ no Closes line");
});

// ---- issueCloseRef + the linked-issue PR body seed (BET-871) ----------------

test("issueCloseRef: bare #N when the issue lives in the PR's own repo", () => {
  assert.equal(issueCloseRef({ repoKey: "github.com/acme/widget", number: 12 }, "github.com/acme/widget"), "#12");
});

test("issueCloseRef: owner/repo#N for a cross-repo issue", () => {
  assert.equal(issueCloseRef({ repoKey: "github.com/acme/something", number: 12 }, "github.com/acme/widget"), "acme/something#12");
});

test("issueCloseRef: \"\" for malformed or missing refs", () => {
  assert.equal(issueCloseRef(null, "github.com/acme/widget"), "");
  assert.equal(issueCloseRef(undefined, "github.com/acme/widget"), "");
  assert.equal(issueCloseRef({}, "github.com/acme/widget"), "");
  assert.equal(issueCloseRef({ repoKey: "x", number: 12 }, "github.com/acme/widget"), "");
  assert.equal(issueCloseRef({ repoKey: "github.com/acme/widget" }, "github.com/acme/widget"), "");
});

test("shipPreview prepends Closes #N before the template when the session has a linked issue", async () => {
  const r = await shipPreview("/repo", linkedShipDeps({
    readPrTemplate: async () => "## Summary\n\n${head} → ${base}\n\n## Checklist\n- [x] tests",
    linkedIssue: async () => ({ repoKey: "github.com/acme/widget", number: 12 }),
  }));
  assert.equal(r.ok, true);
  assert.match(r.body, /^Closes #12\n\n## Summary/, "close line + blank line precede the template");
});

test("shipPreview uses a cross-repo owner/repo#N close ref", async () => {
  const r = await shipPreview("/repo", linkedShipDeps({
    readPrTemplate: async () => "## Summary\n\nbody",
    linkedIssue: async () => ({ repoKey: "github.com/acme/something", number: 12 }),
  }));
  assert.equal(r.ok, true);
  assert.match(r.body, /^Closes acme\/something#12\n\n## Summary/);
});

test("shipPreview with a linked issue and no template still emits the close line", async () => {
  const r = await shipPreview("/repo", linkedShipDeps({
    readPrTemplate: async () => null,
    linkedIssue: async () => ({ repoKey: "github.com/acme/widget", number: 7 }),
  }));
  assert.equal(r.ok, true);
  assert.match(r.body, /^Closes #7\n\n/);
});

// ---- shipPreview PR-description generation (BET-893) ------------------------
//
// When deps.model + deps.sessionId are supplied, shipPreview tries to generate
// the title/body out of band (a throwaway opencode session) and falls back to
// the deterministic draft on ANY failure. All opencode calls are injected;
// nothing touches a live opencode.

// A fake `run` that serves the diff (files) and log (commits) git commands
// shipPreview + the generator run, and nothing else.
function genGitRun({ files = "a.ts\nb.ts\n", commits = "feat: one\ntest: two\n" } = {}) {
  return async (_bin, args) => {
    const joined = (args ?? []).join(" ");
    if (joined.includes("diff --name-only")) return { stdout: files, stderr: "" };
    if (joined.includes("log --pretty=%s")) return { stdout: commits, stderr: "" };
    throw new Error(`unexpected git invocation: ${joined}`);
  };
}

// Build Inject-PR-description deps. `sessionListing` is what the throwaway
// session's listMessages poll returns (a fixed snapshot); `transcriptSeq` is an
// OPTIONAL ordered list of snapshots served one per poll (last repeats) for
// simulating a stream that grows partial→complete. `completed` is the unix-ms
// stamp that makes an assistant turn read as finished (opencode sets it only
// when the turn is fully done). The calling session's transcript (sessionId)
// returns a fixed "why" message. Collects the session ids passed to
// deleteSessionRaw so tests can assert cleanup on both paths.
function assistantCompleted(parts, stamp) {
  return {
    info: { role: "assistant", time: { completed: stamp } },
    parts: parts.map((text) => ({ type: "text", text })),
  };
}
function prDescDeps({
  sessionListing,
  transcriptSeq,
  throwOnCreate = false,
  throwOnPrompt = false,
  dead = false,
} = {}) {
  const deleted = [];
  const conversationTranscript = [
    { info: { role: "user" }, parts: [{ type: "text", text: "reviewed this branch already" }] },
  ];
  let polls = 0;
  const deps = {
    ...SHIP_DEPS,
    currentBranch: async () => "feat/forge-seam",
    model: { providerID: "anthropic", modelID: "claude-sonnet-4-6" },
    sessionId: "user-session-1",
    run: genGitRun(),
    createSession: async (opts) => {
      if (throwOnCreate) throw new Error("create boom");
      return { id: "pr-desc-throwaway" };
    },
    sendPrompt: async () => { if (throwOnPrompt) throw new Error("prompt boom"); },
    listMessages: async (id) => {
      if (dead) throw new Error("messages boom");
      if (id === "user-session-1") return conversationTranscript;
      if (transcriptSeq) {
        const snap = transcriptSeq[Math.min(polls, transcriptSeq.length - 1)];
        polls++;
        return snap;
      }
      return sessionListing;
    },
    deleteSessionRaw: async (id) => { deleted.push(id); },
  };
  return { deps, deleted };
}

test("shipPreview uses the session model's out-of-band generated title/body on success", async () => {
  const { deps, deleted } = prDescDeps({
    sessionListing: [assistantCompleted(["Model written title\n\nModel written body.\n"], 1000)],
  });
  const r = await shipPreview("/repo", deps);
  assert.equal(r.ok, true);
  assert.equal(r.title, "Model written title");
  assert.equal(r.body, "Model written body.");
  assert.deepEqual(deleted, ["pr-desc-throwaway"], "throwaway session deleted on success");
});

test("shipPreview waits for the assistant turn to complete — a partial-then-grows stream is not returned early", async () => {
  // The reviewed Block: the first poll observes a PARTIAL assistant message
  // (no info.time.completed — generation still streaming) and must NOT be
  // returned as the final PR description. Only after a later poll shows the
  // turn COMPLETE (time.completed set) do we parse it.
  const { deps, deleted } = prDescDeps({
    transcriptSeq: [
      // poll 1: partial, in-flight (no completion stamp)
      [{ info: { role: "assistant" }, parts: [{ type: "text", text: "Model written t" }] }],
      // poll 2: still streaming
      [{ info: { role: "assistant" }, parts: [{ type: "text", text: "Model written title v" }] }],
      // poll 3: complete
      [assistantCompleted(["Model written title\n\nModel written body.\n"], 2000)],
    ],
  });
  const r = await shipPreview("/repo", deps);
  assert.equal(r.ok, true);
  assert.equal(r.title, "Model written title", "full completed text, not the partial");
  assert.equal(r.body, "Model written body.");
  assert.deepEqual(deleted, ["pr-desc-throwaway"]);
});

test("shipPreview falls back to the deterministic draft when generation throws", async () => {
  const { deps, deleted } = prDescDeps({ throwOnPrompt: true });
  const r = await shipPreview("/repo", deps);
  assert.equal(r.ok, true);
  assert.equal(r.title, "Forge seam", "deterministic humanised-branch title");
  assert.match(r.body, /^## What\n\nOpens feat\/forge-seam → main\./);
  assert.deepEqual(deleted, ["pr-desc-throwaway"], "throwaway session deleted on the failure path");
});

test("shipPreview falls back when generation never completes (deadline)", async () => {
  const { deps, deleted } = prDescDeps({
    // An assistant message that is STILL IN FLIGHT (no completion stamp) — the
    // loop keeps polling and blows the 60s budget → fallback.
    sessionListing: [{ info: { role: "assistant" }, parts: [{ type: "text", text: "still streaming..." }] }],
  });
  Object.assign(deps, { deadlineMs: 40, pollMs: 10 });
  const r = await shipPreview("/repo", deps);
  assert.equal(r.ok, true);
  assert.equal(r.title, "Forge seam");
  assert.match(r.body, /^## What/);
  assert.deepEqual(deleted, ["pr-desc-throwaway"]);
});

test("shipPreview falls back when a completed turn produced no text", async () => {
  const { deps, deleted } = prDescDeps({
    sessionListing: [assistantCompleted([""], 1000)],
  });
  const r = await shipPreview("/repo", deps);
  assert.equal(r.ok, true);
  assert.equal(r.title, "Forge seam");
  assert.deepEqual(deleted, ["pr-desc-throwaway"]);
});

test("shipPreview falls back when the model reply is unparseable (null)", async () => {
  const { deps, deleted } = prDescDeps({
    sessionListing: [assistantCompleted(["   \n\n "], 1000)],
  });
  Object.assign(deps, { deadlineMs: 100, pollMs: 10 });
  const r = await shipPreview("/repo", deps);
  assert.equal(r.ok, true);
  assert.equal(r.title, "Forge seam");
  assert.deepEqual(deleted, ["pr-desc-throwaway"], "throwaway session deleted when reply is unparseable");
});

test("shipPreview falls back when reading the throwaway session's messages throws", async () => {
  const { deps } = prDescDeps({ dead: true });
  Object.assign(deps, { deadlineMs: 40, pollMs: 10 });
  const r = await shipPreview("/repo", deps);
  assert.equal(r.ok, true);
  assert.equal(r.title, "Forge seam");
});

test("shipPreview falls back when session create returns no id", async () => {
  const { deps, deleted } = prDescDeps({});
  deps.createSession = async () => ({});
  const r = await shipPreview("/repo", deps);
  assert.equal(r.ok, true);
  assert.equal(r.title, "Forge seam");
  assert.deepEqual(deleted, [], "no session existed → nothing to delete");
});

test("shipPreview's model generation is skipped entirely when no model is supplied", async () => {
  const { deps } = prDescDeps({});
  delete deps.model;
  delete deps.sessionId;
  let created = false;
  deps.createSession = async () => { created = true; return { id: "x" }; };
  const r = await shipPreview("/repo", deps);
  assert.equal(created, false, "no throwaway session for a model-less preview");
  assert.equal(r.ok, true);
  assert.equal(r.title, "Forge seam", "byte-identical deterministic draft");
});



// ---- forgeDiffForCwd (BET-792) ---------------------------------------------

function diffAdapter({ prs = [], diff = "", threads = [], headSha = "" } = {}) {
  return {
    kind: "github",
    listPullRequests: async () => ({ data: prs, stale: false }),
    getDiff: async () => ({ data: { diff, threads, headSha }, stale: false }),
  };
}

test("forgeDiffForCwd: no known forge → no_forge", async () => {
  const r = await forgeDiffForCwd("/repo", {
    gitRemoteOrigin: async () => null,
    resolveToken: async () => ({ token: "t", source: "cli" }),
    getAdapter: () => diffAdapter(),
  });
  assert.deepEqual(r.error, "no_forge");
  assert.equal(r.diff, "");
});

test("forgeDiffForCwd: forge known but no token → not_connected", async () => {
  const r = await forgeDiffForCwd("/repo", {
    gitRemoteOrigin: async () => "https://github.com/acme/widget.git",
    resolveToken: async () => null,
    getAdapter: () => diffAdapter(),
  });
  assert.deepEqual(r.error, "not_connected");
});

test("forgeDiffForCwd: open PR on current branch → raw diff + threads + headSha", async () => {
  const r = await forgeDiffForCwd("/repo", {
    gitRemoteOrigin: async () => "git@github.com:acme/widget.git",
    currentBranch: async () => "feature/x",
    resolveToken: async () => ({ token: "t", source: "cli" }),
    getAdapter: () =>
      diffAdapter({
        prs: [OPEN_PR, { ...OPEN_PR, number: 43, headRef: "other" }],
        diff: "@@ -1 +1 @@\n+a\n",
        threads: [{ id: "1", path: "a", line: 1, side: "RIGHT", resolved: false, comments: [] }],
        headSha: "abc",
      }),
  });
  assert.equal(r.error, null);
  assert.equal(r.diff, "@@ -1 +1 @@\n+a\n");
  assert.equal(r.threads.length, 1);
  assert.equal(r.headSha, "abc");
});

test("forgeDiffForCwd: no open PR → no_pr (not an error)", async () => {
  const r = await forgeDiffForCwd("/repo", {
    gitRemoteOrigin: async () => "https://github.com/acme/widget.git",
    resolveToken: async () => ({ token: "t", source: "cli" }),
    getAdapter: () => diffAdapter({ prs: [] }),
  });
  assert.deepEqual(r.error, "no_pr");
  assert.deepEqual(r.threads, []);
});

test("forgeDiffForCwd: open PRs exist but none on this branch → no_pr, not the first PR", async () => {
  const r = await forgeDiffForCwd("/repo", {
    gitRemoteOrigin: async () => "git@github.com:acme/widget.git",
    currentBranch: async () => "feature/x",
    resolveToken: async () => ({ token: "t", source: "cli" }),
    getAdapter: () =>
      diffAdapter({
        prs: [
          { ...OPEN_PR, headRef: "topic/a" },
          { ...OPEN_PR, number: 43, headRef: "other" },
        ],
        diff: "@@ -1 +1 @@\n+someone elses PR\n",
      }),
  });
  assert.deepEqual(r.error, "no_pr");
  assert.equal(r.diff, "");
  assert.deepEqual(r.threads, []);
});

test("forgeDiffForCwd: detached HEAD / unknown branch → no_pr, not the first PR", async () => {
  const r = await forgeDiffForCwd("/repo", {
    gitRemoteOrigin: async () => "git@github.com:acme/widget.git",
    currentBranch: async () => null,
    resolveToken: async () => ({ token: "t", source: "cli" }),
    getAdapter: () =>
      diffAdapter({
        prs: [OPEN_PR],
        diff: "@@ -1 +1 @@\n+someone elses PR\n",
      }),
  });
  assert.deepEqual(r.error, "no_pr");
  assert.equal(r.diff, "");
  assert.deepEqual(r.threads, []);
});

test("forgeDiffForCwd: match is exact, not positional — picks the branch's PR", async () => {
  const r = await forgeDiffForCwd("/repo", {
    gitRemoteOrigin: async () => "git@github.com:acme/widget.git",
    currentBranch: async () => "feature/x",
    resolveToken: async () => ({ token: "t", source: "cli" }),
    getAdapter: () =>
      diffAdapter({
        prs: [{ ...OPEN_PR, number: 1, headRef: "topic/a" }, OPEN_PR],
        diff: "@@ -1 +1 @@\n+mine\n",
      }),
  });
  assert.equal(r.error, null);
  assert.equal(r.diff, "@@ -1 +1 @@\n+mine\n");
});

test("forgeDiffForCwd: explicit { repoKey, number } addresses the PR directly (BET-850)", async () => {
  // No git deps at all — the explicit inbox target must not touch cwd/git.
  const getAdapter = (kind, token) => {
    assert.equal(kind, "github");
    assert.equal(token, "t");
    return diffAdapter({
      diff: "@@ -1 +1 @@\n+cross repo\n",
      threads: [{ id: "9", path: "z.ts", line: 2, side: "RIGHT", resolved: false, comments: [] }],
      headSha: "def",
    });
  };
  const r = await forgeDiffForCwd(
    { repoKey: "github.com/acme/widget", number: 42 },
    { resolveToken: async (host) => ({ token: "t", source: "cli" }), getAdapter },
  );
  assert.equal(r.error, null);
  assert.equal(r.diff, "@@ -1 +1 @@\n+cross repo\n");
  assert.equal(r.threads.length, 1);
  assert.equal(r.headSha, "def");
});

test("forgeDiffForCwd: explicit target with no token → not_connected", async () => {
  const r = await forgeDiffForCwd(
    { repoKey: "github.com/acme/widget", number: 42 },
    { resolveToken: async () => null, getAdapter: () => diffAdapter() },
  );
  assert.deepEqual(r.error, "not_connected");
});

test("forgeDiffForCwd: explicit target with an unknown host → no_forge", async () => {
  const r = await forgeDiffForCwd(
    { repoKey: "example.com/acme/widget", number: 42 },
    { resolveToken: async () => ({ token: "t", source: "cli" }), getAdapter: () => diffAdapter() },
  );
  assert.deepEqual(r.error, "no_forge");
});

test("forgeDiffForCwd: explicit target with an invalid number → no_pr", async () => {
  const r = await forgeDiffForCwd(
    { repoKey: "github.com/acme/widget", number: 0 },
    { resolveToken: async () => ({ token: "t", source: "cli" }), getAdapter: () => diffAdapter() },
  );
  assert.deepEqual(r.error, "no_pr");
});

// ---- Box-buffered draft review (BET-793) ------------------------------------

// A draft-op test kit: injectable git/forge deps plus an in-memory stand-in
// for the durable draft store (deep-copy load/save). `headSha` is what the
// adapter's getPullRequest reports as the PR's CURRENT head.
function draftKit({ prs = [OPEN_PR], headSha = "abc", adapter, currentBranch = async () => "feature/x" } = {}) {
  let store = [];
  const events = [];
  const deps = {
    gitRemoteOrigin: async () => "https://github.com/acme/widget.git",
    currentBranch,
    resolveToken: async () => ({ token: "ghp_t", source: "cli" }),
    getAdapter: () =>
      adapter ?? {
        kind: "github",
        listPullRequests: async () => ({ data: prs, stale: false }),
        getPullRequest: async () => ({ data: { ...OPEN_PR, headSha }, stale: false }),
        submitReview: async () => ({ data: {}, stale: false }),
      },
    async load() {
      return JSON.parse(JSON.stringify(store));
    },
    async save(d) {
      store = JSON.parse(JSON.stringify(d));
    },
    publish() {
      events.push(1);
    },
    snapshot: () => JSON.parse(JSON.stringify(store)),
    events,
  };
  return deps;
}

// Shared draft-submit test adapter: the forge-read half (list/get the PR) is
// identical for every submit test; only submitReview differs, so it is the one
// injected argument.
function submitAdapter(submitReview) {
  return {
    kind: "github",
    listPullRequests: async () => ({ data: [OPEN_PR], stale: false }),
    getPullRequest: async () => ({ data: { ...OPEN_PR, headSha: "abc" }, stale: false }),
    submitReview,
  };
}

// Seed a draft with comments through the real draftCommentForCwd path, so the
// multi-add setup never has to be written out per test.
async function addComments(k, comments) {
  for (const comment of comments) {
    await draftCommentForCwd("/repo", { op: "add", comment }, k);
  }
}

// A draftKit whose adapter reports whether replyToThread was ever invoked —
// shared by the replyThreadForCwd no-call cases so the two don't repeat the
// adapter fixture. `called()` is queried AFTER the call under test.
function replyKit() {
  let called = false;
  const k = draftKit({
    adapter: {
      kind: "github",
      listPullRequests: async () => ({ data: [OPEN_PR], stale: false }),
      getPullRequest: async () => ({ data: { ...OPEN_PR, headSha: "abc" }, stale: false }),
      replyToThread: async () => {
        called = true;
      },
    },
  });
  return { k, called: () => called };
}

const DRAFT_REPO_KEY = "github.com/acme/widget";

test("draftGetForCwd: head SHA moved → draft marked stale, comments kept", async () => {
  const k = draftKit({ headSha: "newhead" });
  await putComment(DRAFT_REPO_KEY, 42, "oldhead", { path: "a.ts", line: 1, side: "new", body: "precious" }, k);
  const r = await draftGetForCwd("/repo", k);
  assert.equal(r.error, null);
  assert.equal(r.draft.stale, true, "head moved → stale flag set");
  assert.equal(r.draft.comments.length, 1, "content is never discarded");
  assert.equal(r.draft.comments[0].body, "precious");
  assert.ok(k.events.length >= 1, "the staleness write publishes");
});

test("draftGetForCwd: head unchanged → draft returned fresh (not stale)", async () => {
  const k = draftKit({ headSha: "abc" });
  await putComment(DRAFT_REPO_KEY, 42, "abc", { path: "a.ts", line: 1, side: "new", body: "fresh" }, k);
  const r = await draftGetForCwd("/repo", k);
  assert.equal(r.draft.stale, false);
  assert.equal(r.draft.comments[0].body, "fresh");
});

test("draftCommentForCwd: add + set-verdict persist box-side", async () => {
  const k = draftKit();
  const add = await draftCommentForCwd("/repo", { op: "add", comment: { path: "a.ts", line: 1, side: "new", body: "note" } }, k);
  assert.equal(add.ok, true);
  assert.equal(add.draft.comments.length, 1);

  const v = await draftCommentForCwd("/repo", { op: "set-verdict", verdict: "approved" }, k);
  assert.equal(v.ok, true);
  assert.equal(v.draft.verdict, "approved");
  assert.equal(v.draft.comments.length, 1, "set-verdict does not touch comments");

  const bad = await draftCommentForCwd("/repo", { op: "frobnicate" }, k);
  assert.equal(bad.ok, false);
  assert.equal(bad.error.includes("unknown op"), true);
});

test("replyThreadForCwd: posts immediately with the resolved repo, PR number and headSha", async () => {
  let called = null;
  const k = draftKit({
    headSha: "abc",
    adapter: {
      kind: "github",
      listPullRequests: async () => ({ data: [OPEN_PR], stale: false }),
      getPullRequest: async () => ({ data: { ...OPEN_PR, headSha: "abc" }, stale: false }),
      replyToThread: async (repo, n, input) => {
        called = { repo, n, input };
      },
    },
  });
  const r = await replyThreadForCwd("/repo", { threadId: "t1", body: "thanks!" }, k);
  assert.equal(r.ok, true);
  assert.equal(called.repo.owner, "acme");
  assert.equal(called.n, 42);
  assert.equal(called.input.threadId, "t1");
  assert.equal(called.input.body, "thanks!");
  assert.equal(called.input.headSha, "abc");
});

test("replyThreadForCwd: empty threadId → error without calling the adapter", async () => {
  const { k, called } = replyKit();
  const r = await replyThreadForCwd("/repo", { threadId: "", body: "hi" }, k);
  assert.equal(r.ok, false);
  assert.equal(r.error, "missing threadId");
  assert.equal(called(), false);
});

test("replyThreadForCwd: empty body → error without calling the adapter", async () => {
  const { k, called } = replyKit();
  const r = await replyThreadForCwd("/repo", { threadId: "t1", body: "   " }, k);
  assert.equal(r.ok, false);
  assert.equal(r.error, "empty reply");
  assert.equal(called(), false);
});

test("draftSubmitForCwd: flushes EVERY buffered comment as ONE review with correct anchors, then clears", async () => {
  let submitted = null;
  const k = draftKit({
    adapter: submitAdapter(async (repo, n, input) => {
      submitted = { repo, n, input };
      return { data: {}, stale: false };
    }),
  });
  await addComments(k, [
    { path: "a.ts", line: 1, side: "new", body: "c1" },
    { path: "a.ts", line: 2, side: "old", body: "c2" },
    { path: "b.ts", line: 5, side: "new", startLine: 3, body: "c3" },
  ]);

  const r = await draftSubmitForCwd("/repo", { verdict: "approved" }, k);
  assert.equal(r.ok, true);
  assert.equal(submitted.repo.owner, "acme");
  assert.equal(submitted.n, 42);
  assert.equal(submitted.input.verdict, "approved");
  assert.equal(submitted.input.comments.length, 3, "all three comments in one review");
  assert.equal(submitted.input.headSha, "abc");
  // The demo adapter receives the forge-NEUTRAL anchors (path/line/side/startLine);
  // the adapter maps new/old → RIGHT/LEFT via toGithubAnchor (covered in github.test.mjs).
  const multi = submitted.input.comments.find((c) => c.path === "b.ts");
  assert.equal(multi.line, 5);
  assert.equal(multi.side, "new");
  assert.equal(multi.startLine, 3);
  assert.equal(submitted.input.comments.find((c) => c.path === "a.ts" && c.line === 2).side, "old");

  assert.equal(await getDraft(DRAFT_REPO_KEY, 42, k), null, "draft cleared on SUCCESS");
});

test("draftSubmitForCwd: a failed submit returns a typed error and leaves the draft intact", async () => {
  const k = draftKit({
    adapter: submitAdapter(async () => {
      const e = new Error("review failed");
      e.kind = "http_422";
      throw e;
    }),
  });
  await addComments(k, [
    { path: "a.ts", line: 1, side: "new", body: "c1" },
    { path: "a.ts", line: 2, side: "new", body: "c2" },
  ]);

  const r = await draftSubmitForCwd("/repo", {}, k);
  assert.equal(r.ok, false);
  assert.equal(r.kind, "http_422");
  const after = await getDraft(DRAFT_REPO_KEY, 42, k);
  assert.equal(after.comments.length, 2, "nothing is lost on a failed submit");
  assert.equal(after.comments[0].body, "c1");
  assert.equal(after.comments[1].body, "c2");
});

test("draftSubmitForCwd: no buffered comments → nothing to submit", async () => {
  const k = draftKit();
  const r = await draftSubmitForCwd("/repo", {}, k);
  assert.equal(r.ok, false);
  assert.equal(r.error, "nothing to submit");
});

test("draft ops: explicit { repoKey, number } builds/serves the draft for that PR (BET-850)", async () => {
  const k = draftKit({ headSha: "abc" });
  const add = await draftCommentForCwd(
    { repoKey: "github.com/acme/widget", number: 42 },
    { op: "add", comment: { path: "a.ts", line: 1, side: "new", body: "cross-repo note" } },
    k,
  );
  assert.equal(add.ok, true);
  assert.equal(add.draft.comments.length, 1);

  const get = await draftGetForCwd({ repoKey: "github.com/acme/widget", number: 42 }, k);
  assert.equal(get.error, null);
  assert.equal(get.draft.comments[0].body, "cross-repo note");
  assert.equal(get.draft.repoKey, "github.com/acme/widget");

  // The draft is stored under the target repoKey + number, not a session cwd.
  const stored = await getDraft("github.com/acme/widget", 42, k);
  assert.equal(stored.comments.length, 1);
});

test("draft ops resolve no_forge / not_connected like the other write ops", async () => {
  const rNo = await draftGetForCwd("/repo", {
    gitRemoteOrigin: async () => null,
    resolveToken: async () => ({ token: "t", source: "cli" }),
    getAdapter: () => ({}),
  });
  assert.equal(rNo.error, "no_forge");

  const rTok = await draftSubmitForCwd("/repo", {}, {
    gitRemoteOrigin: async () => "https://github.com/acme/widget.git",
    resolveToken: async () => null,
    getAdapter: () => ({}),
  });
  assert.equal(rTok.error, "not_connected");
});

test("draft ops resolve no_pr when the branch has no open PR, not the first PR (BET-875)", async () => {
  const k1 = draftKit({ prs: [{ ...OPEN_PR, headRef: "other" }] });
  const rNone = await draftGetForCwd("/repo", k1);
  assert.equal(rNone.draft, null);
  assert.deepEqual(rNone.error, "no_pr");
  const cNone = await draftCommentForCwd("/repo", { op: "add", comment: {} }, k1);
  assert.equal(cNone.ok, false);
  assert.deepEqual(cNone.error, "no_pr");

  const k2 = draftKit({ currentBranch: async () => null });
  const rDetached = await draftGetForCwd("/repo", k2);
  assert.equal(rDetached.draft, null);
  assert.deepEqual(rDetached.error, "no_pr");
});

test("forgeDeviceStart: an existing credential skips straight to the picker", async () => {
  const r = await forgeDeviceStart({
    resolveToken: async () => ({ token: "t", source: "cli" }),
    start: async () => {
      throw new Error("start must not run");
    },
  });
  assert.equal(r.connected, true);
  assert.equal(r.grant, null);
});

test("forgeDeviceStart: placeholder client_id surfaces a notConfigured state (guard)", async () => {
  const r = await forgeDeviceStart({
    resolveToken: async () => null,
    start: async () => {
      const { DeviceFlowNotConfiguredError } = await import("./auth.mjs");
      throw new DeviceFlowNotConfiguredError();
    },
  });
  assert.equal(r.connected, false);
  assert.equal(r.notConfigured, true);
  assert.equal(r.grant, null);
});

// ---- forge:inbox (BET-795) -------------------------------------------------

test("forgeInbox: not_connected → empty items, no adapter call", async () => {
  let called = false;
  const r = await forgeInbox({
    resolveToken: async () => null,
    getAdapter: () => {
      called = true;
      return {};
    },
  });
  assert.equal(r.error, "not_connected");
  assert.deepEqual(r.items, []);
  assert.equal(called, false);
});

test("forgeInbox: three search queries (60s ttl), keeps only red PRs, dedupes + sorts by updatedAt desc", async () => {
  const searched = [];
  const checksBySha = { red1: ["bad"], green1: ["good"] };
  const adapter = {
    searchIssues: async (query, opts) => {
      searched.push({ query, ttl: opts?.ttl });
      const hit = (num, title, kind, sha, updatedAt) => ({
        kind, owner: "acme", repo: "widget", repoKey: "github.com/acme/widget",
        number: num, title, url: `https://github.com/acme/widget/pull/${num}`,
        state: "open", updatedAt, headSha: sha, reason: "assigned",
      });
      if (query === "assignee:@me") {
        return { data: [hit(1, "issue a", "issue", "", 100)], stale: false };
      }
      if (query === "review-requested:@me") {
        // Only PR 9 is awaiting my review.
        return { data: [hit(9, "pr awaiting", "pr", "red1", 500)], stale: false };
      }
      // author:@me is:open — my open PRs; the inbox keeps only the red ones
      // (green PR 3 must be excluded).
      return { data: [hit(9, "pr awaiting", "pr", "red1", 500), hit(3, "green pr", "pr", "green1", 300)], stale: false };
    },
    getChecks: async (repo, sha) => {
      const list = checksBySha[sha] ?? [];
      return { data: list.map((c) => ({ name: c, status: "completed", conclusion: c === "bad" ? "failure" : "success" })), stale: false };
    },
  };
  const r = await forgeInbox({
    resolveToken: async () => ({ token: "t", source: "cli" }),
    getAdapter: () => adapter,
  });
  // Every query carries the 60s freshness override (the search bucket's own
  // lower rate limit) — the acceptance criterion's "no second round inside 60s".
  assert.equal(searched.length, 3);
  for (const s of searched) assert.equal(s.ttl, 60000);
  assert.deepEqual(searched.map((s) => s.query), ["assignee:@me", "review-requested:@me", "author:@me is:open"]);

  // PR 9 matches two queries (review-requested AND author is:open with red
  // checks) but must appear once, with the more urgent reason winning. The
  // green PR 3 (from the author query) is excluded — its checks aren't red.
  assert.equal(r.error, null);
  const nums = r.items.map((i) => i.number);
  assert.deepEqual(nums, [9, 1], "9 (500) sorts before 1 (100); green PR 3 is excluded");

  const pr9 = r.items.find((i) => i.number === 9);
  assert.equal(pr9.reason, "checks failing", "red-checks beats review-requested, and it appears exactly once");
  assert.equal(pr9.kind, "pr");
  const issue1 = r.items.find((i) => i.number === 1);
  assert.equal(issue1.reason, "assigned");
});

test("request layer: a resource fetched with a 60s ttl issues no second request inside 60s", async () => {
  const c = clock();
  let fetches = 0;
  const fetch = async () => {
    fetches++;
    return json({ items: [{ id: 1 }] }, 200, { etag: "\"e1\"" });
  };
  const layer = createRequestLayer({ fetch, now: c.now });
  await layer.getJson("https://api.github.com/search/issues?q=x", { token: "t", ttl: 60000 });
  // 30s later — inside the inbox's 60s shelf life — a second call serves from
  // memory with ZERO network requests.
  c.advance(30_000);
  await layer.getJson("https://api.github.com/search/issues?q=x", { token: "t", ttl: 60000 });
  assert.equal(fetches, 1, "opening the inbox twice inside 60s issues no second round of requests");
});

test("seedPromptFor fills the {{url}} placeholder from the shared template", () => {
  assert.equal(INBOX_SEED_PROMPT, "Complete {{url}}");
  assert.equal(seedPromptFor({ url: "https://github.com/acme/widget/issues/5" }), "Complete https://github.com/acme/widget/issues/5");
  assert.equal(seedPromptFor({ url: "u" }, "Fix {{url}}"), "Fix u");
});

// ---- BET-1073: forgeCloneStart preflights + expands the destination ---------

// A fake clone store that records the dest each start() received, so tests can
// assert the expanded ABSOLUTE path is what reaches the clone (never the raw
// tilde string).
function recordingStore() {
  const started = [];
  return {
    started,
    start: ({ url, dest, name, token }) => {
      started.push({ url, dest, name, token });
      return "clone-1";
    },
  };
}

test("forgeCloneStart expands ~ and passes the absolute dest to the clone store", async () => {
  const store = recordingStore();
  // ~ -> os.homedir() via expandTilde; the destination parents don't exist, so
  // preflight must create the parent and start the job.
  const result = await forgeCloneStart(
    { url: "https://github.com/acme/widget.git", dest: "~/projects/widget", name: "widget" },
    {
      store,
      resolveToken: async () => ({ token: "t", source: "cli" }),
      stat: async () => { const e = new Error("ENOENT"); e.code = "ENOENT"; throw e; },
      readdir: async () => { throw new Error("no readdir on missing-dest path"); },
      mkdir: async () => {},
    },
  );
  assert.equal(result.error, undefined);
  assert.equal(store.started.length, 1);
  const { dest } = store.started[0];
  assert.ok(dest.startsWith("/"), `dest must be absolute, got ${dest}`);
  assert.ok(dest.endsWith("/projects/widget"), `dest must be ~ expanded + /projects/widget, got ${dest}`);
  assert.ok(!dest.includes("~"), "raw tilde must not reach the clone store");
});

test("forgeCloneStart rejects a non-expandable tilde dest (~bob/x) with bad_dest and starts no job", async () => {
  const store = recordingStore();
  const result = await forgeCloneStart(
    { url: "u", dest: "~bob/x", name: "x" },
    { store, stat: async () => { throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }); }, readdir: async () => [], mkdir: async () => {} },
  );
  assert.equal(result.error, "bad_dest");
  assert.match(result.message, /absolute path/);
  assert.equal(store.started.length, 0, "no job may start on a bad destination");
});

test("forgeCloneStart rejects a bare relative dest with bad_dest", async () => {
  const store = recordingStore();
  const result = await forgeCloneStart(
    { url: "u", dest: "a/b", name: "x" },
    { store, stat: async () => { throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }); }, readdir: async () => [], mkdir: async () => {} },
  );
  assert.equal(result.error, "bad_dest");
  assert.equal(store.started.length, 0);
});

test("forgeCloneStart returns dest_exists when the dest exists and is not a directory", async () => {
  const store = recordingStore();
  const result = await forgeCloneStart(
    { url: "u", dest: "/p/file.txt", name: "x" },
    {
      store,
      stat: async () => ({ isDirectory: () => false }),
      readdir: async () => [],
      mkdir: async () => {},
    },
  );
  assert.equal(result.error, "dest_exists");
  assert.match(result.message, /not a folder/);
  assert.equal(store.started.length, 0);
});

test("forgeCloneStart returns dest_not_empty when the dest dir already has contents", async () => {
  const store = recordingStore();
  const result = await forgeCloneStart(
    { url: "u", dest: "/p/widget", name: "x" },
    {
      store,
      stat: async () => ({ isDirectory: () => true }),
      readdir: async () => ["something"],
      mkdir: async () => {},
    },
  );
  assert.equal(result.error, "dest_not_empty");
  assert.match(result.message, /isn't empty/);
  assert.equal(store.started.length, 0);
});

test("forgeCloneStart returns dest_unwritable when the parent cannot be created", async () => {
  const store = recordingStore();
  const result = await forgeCloneStart(
    { url: "u", dest: "/nonexistent-root/widget", name: "x" },
    {
      store,
      stat: async () => { throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }); },
      readdir: async () => [],
      mkdir: async () => { throw new Error("EACCES: permission denied, mkdir '/nonexistent-root'"); },
    },
  );
  assert.equal(result.error, "dest_unwritable");
  assert.match(result.message, /Can't create/);
  assert.equal(store.started.length, 0);
});

test("forgeCloneStart clones into an existing EMPTY destination (empty dir is fine)", async () => {
  const store = recordingStore();
  const result = await forgeCloneStart(
    { url: "u", dest: "/p/widget", name: "x" },
    {
      store,
      stat: async () => ({ isDirectory: () => true }),
      readdir: async () => [],
      mkdir: async () => {},
    },
  );
  assert.equal(result.error, undefined);
  assert.equal(store.started.length, 1);
});

// ---- WS05 server-first: view, last-PR cache, merge gate, messages, placement ----

import { createLastPrCache } from "./view.mjs";

const prDeps = (adapter, extra = {}) => ({
  gitRemoteOrigin: async () => "https://github.com/acme/widget.git",
  currentBranch: async () => "feature/x",
  getDefaultBranch: async () => "main",
  run: async () => ({ stdout: "2\n", stderr: "" }),
  resolveToken: async () => ({ token: "t", source: "cli" }),
  getAdapter: () => adapter,
  lastPr: createLastPrCache({ max: 8 }),
  ...extra,
});

test("pullRequestForCwd: returns ordered, toned checks and the box's view", async () => {
  const checks = [
    { name: "lint", status: "completed", conclusion: "success" },
    { name: "build", status: "completed", conclusion: "failure", url: "https://ci/b" },
    { name: "test", status: "in_progress" },
  ];
  const r = await pullRequestForCwd("/repo", prDeps(fakeAdapter({ prs: [OPEN_PR], checks })));
  assert.deepEqual(r.checks.map((c) => `${c.name}:${c.tone}`), ["build:error", "test:running", "lint:ok"]);
  assert.equal(r.view.panel, "pr");
  assert.equal(r.view.chipLabel, "feature/x · #42");
  assert.equal(r.view.merge.can, false);
  assert.equal(r.view.merge.reason, "checks failing");
  assert.equal(r.view.checks.chip.label, "✗ 1 failed");
  assert.equal(r.view.checks.logsUrl, "https://ci/b");
});

test("pullRequestForCwd: no PR → view.panel no-pr with the ship state; no forge → panel none", async () => {
  const noPr = await pullRequestForCwd("/repo", prDeps(fakeAdapter({ prs: [] })));
  assert.equal(noPr.view.panel, "no-pr");
  assert.equal(noPr.view.ship.state, "ready");
  assert.equal(noPr.view.merge, null);
  const none = await pullRequestForCwd("/repo", prDeps(fakeAdapter(), { gitRemoteOrigin: async () => null }));
  assert.equal(none.view.panel, "none");
  assert.equal(none.error, "no_forge");
});

test("pullRequestForCwd: a rate-limited read serves the last PR flagged stale; a fresh no-PR read drops it", async () => {
  const lastPr = createLastPrCache({ max: 8 });
  const good = await pullRequestForCwd("/repo", prDeps(fakeAdapter({ prs: [OPEN_PR] }), { lastPr }));
  assert.equal(good.pr.number, 42);
  const limited = {
    kind: "github",
    listPullRequests: async () => { throw new ForgeRateLimitedError("u"); },
  };
  const served = await pullRequestForCwd("/repo", prDeps(limited, { lastPr }));
  assert.equal(served.pr.number, 42);
  assert.equal(served.stale, true);
  assert.equal(served.view.panel, "pr");
  // A fresh read with no PR on the branch forgets it.
  await pullRequestForCwd("/repo", prDeps(fakeAdapter({ prs: [] }), { lastPr }));
  const after = await pullRequestForCwd("/repo", prDeps(limited, { lastPr }));
  assert.equal(after.pr, null);
  assert.equal(after.stale, true);
});

test("pullRequestForCwd: a failing list read with nothing cached still throws", async () => {
  const broken = { kind: "github", listPullRequests: async () => { throw new Error("boom"); } };
  await assert.rejects(pullRequestForCwd("/repo", prDeps(broken)), /boom/);
});

test("mergePullRequest: a blocked gate and a moved head are refused WITHOUT calling merge", async () => {
  let merged = 0;
  const blocked = {
    kind: "github",
    ...readyToMerge({ unresolvedThreads: 2 }),
    merge: async () => { merged++; return { data: {}, stale: false }; },
  };
  const r = await mergePullRequest("/repo", { number: 42, sha: "abc123" }, { ...SHIP_DEPS, getAdapter: () => blocked });
  assert.equal(r.ok, false);
  assert.equal(r.kind, "blocked");
  assert.equal(r.message, "Can't merge yet: 2 unresolved threads");
  const moved = await mergePullRequest("/repo", { number: 42, sha: "OLD" }, { ...SHIP_DEPS, getAdapter: () => ({ kind: "github", ...readyToMerge(), merge: async () => { merged++; } }) });
  assert.equal(moved.kind, "sha_mismatch");
  assert.match(moved.message, /head SHA moved/);
  assert.equal(merged, 0, "the adapter's merge is never reached");
});

test("mergePullRequest: a missing or empty sha fails closed and never calls merge", async () => {
  let merged = 0;
  const adapter = { kind: "github", ...readyToMerge(), merge: async () => { merged++; return { data: {}, stale: false }; } };
  for (const input of [{ number: 42 }, { number: 42, sha: "" }, { number: 42, sha: undefined }]) {
    const r = await mergePullRequest("/repo", input, { ...SHIP_DEPS, getAdapter: () => adapter });
    assert.equal(r.ok, false, JSON.stringify(input));
    assert.equal(r.kind, "sha_mismatch");
    assert.equal(r.error, "missing sha");
  }
  // The box's own read has no head SHA either: nothing to compare, so nothing merges.
  const noHead = { kind: "github", ...readyToMerge({ headSha: "" }), merge: async () => { merged++; } };
  const r = await mergePullRequest("/repo", { number: 42, sha: "abc123" }, { ...SHIP_DEPS, getAdapter: () => noHead });
  assert.equal(r.ok, false);
  assert.equal(r.kind, "sha_mismatch");
  assert.equal(merged, 0, "the adapter's merge is never reached");
});

test("mergePullRequest: an unreadable PR fails closed; adapter failures carry a message", async () => {
  let merged = 0;
  const unreadable = { kind: "github", getPullRequest: async () => { throw new Error("down"); }, merge: async () => { merged++; } };
  const r = await mergePullRequest("/repo", { number: 42, sha: "abc123" }, { ...SHIP_DEPS, getAdapter: () => unreadable });
  assert.equal(r.ok, false);
  assert.equal(r.kind, "blocked");
  assert.equal(merged, 0);
  const perm = { kind: "github", ...readyToMerge(), merge: async () => { const e = new Error("no"); e.kind = "permission"; throw e; } };
  const p = await mergePullRequest("/repo", { number: 42, sha: "abc123" }, { ...SHIP_DEPS, getAdapter: () => perm });
  assert.equal(p.message, "No permission to merge this pull request.");
});

test("shipPullRequest: push / create failures carry plain-word messages", async () => {
  const push = await shipPullRequest("/repo", { title: "t" }, { ...SHIP_DEPS, gitPush: async () => { throw new Error("denied"); } });
  assert.equal(push.message, "Couldn't push the branch: denied");
  const create = await shipPullRequest("/repo", { title: "t" }, {
    ...SHIP_DEPS,
    getAdapter: () => ({ kind: "github", createPullRequest: async () => { throw new Error("422"); } }),
  });
  assert.equal(create.message, "GitHub refused the pull request: 422");
});

const FILE_DIFF = "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1,2 +1,2 @@\n ctx\n-old\n+new\n";

function diffDeps(adapter, kit) {
  return {
    gitRemoteOrigin: async () => "https://github.com/acme/widget.git",
    currentBranch: async () => "feature/x",
    resolveToken: async () => ({ token: "t", source: "cli" }),
    getAdapter: () => adapter,
    load: kit.load, save: kit.save, publish: kit.publish,
  };
}

test("forgeDiffForCwd: returns structured files, placed threads and the reconciled draft", async () => {
  const kit = draftKit();
  await draftCommentForCwd("/repo", { op: "add", comment: { path: "a.ts", line: 2, side: "new", body: "mine" } }, kit);
  const r = await forgeDiffForCwd("/repo", diffDeps(diffAdapter({
    prs: [OPEN_PR],
    diff: FILE_DIFF,
    threads: [{ id: "t1", path: "a.ts", line: 1, side: "LEFT", resolved: false, comments: [] }],
    headSha: "abc",
  }), kit));
  assert.equal(r.error, null);
  assert.equal(r.parseFailed, false);
  assert.equal(r.message, null);
  assert.equal(r.files[0].path, "a.ts");
  assert.deepEqual(r.files[0].rows.map((x) => x.kind), ["hunk", "context", "removed", "added"]);
  assert.deepEqual(r.threads[0].placement, { at: "row", file: 0, row: 1 }, "LEFT on a context row lands on its old-line row");
  assert.equal(r.draft.comments.length, 1);
  assert.deepEqual(r.draft.comments[0].placement, { at: "row", file: 0, row: 3 });
  assert.equal(r.diff, FILE_DIFF, "the raw diff stays for compatibility");
});

test("forgeDiffForCwd: a rate-limited read still returns the stored draft (unplaced)", async () => {
  const kit = draftKit();
  await draftCommentForCwd("/repo", { op: "add", comment: { path: "a.ts", line: 2, side: "new", body: "mine" } }, kit);
  const limitedDiff = {
    kind: "github",
    listPullRequests: async () => ({ data: [OPEN_PR], stale: false }),
    getDiff: async () => { throw new ForgeRateLimitedError("u"); },
  };
  const r = await forgeDiffForCwd("/repo", diffDeps(limitedDiff, kit));
  assert.equal(r.error, null);
  assert.equal(r.stale, true);
  assert.deepEqual(r.files, []);
  assert.equal(r.draft.comments.length, 1);
  assert.deepEqual(r.draft.comments[0].placement, { at: "unplaced" });
  // The PR LIST read is limited instead: the last PR seen on the branch finds the draft.
  const lastPr = createLastPrCache({ max: 4 });
  lastPr.set("/repo", "feature/x", { pr: OPEN_PR, checks: [], rollup: "none" });
  const limitedList = { kind: "github", listPullRequests: async () => { throw new ForgeRateLimitedError("u"); } };
  const viaCache = await forgeDiffForCwd("/repo", { ...diffDeps(limitedList, kit), lastPr });
  assert.equal(viaCache.stale, true);
  assert.equal(viaCache.draft?.comments.length, 1);
  // Nothing cached: no number, so no draft — and the clients keep their snapshot.
  const bare = await forgeDiffForCwd("/repo", { ...diffDeps(limitedList, kit), lastPr: createLastPrCache({ max: 4 }) });
  assert.equal(bare.stale, true);
  assert.equal(bare.draft, null);
});

test("forgeDiffForCwd: a draft anchored to an older head is returned stale", async () => {
  const kit = draftKit({ headSha: "old" });
  await draftCommentForCwd("/repo", { op: "add", comment: { path: "a.ts", line: 2, side: "new", body: "x" } }, kit);
  const r = await forgeDiffForCwd("/repo", diffDeps(diffAdapter({ prs: [OPEN_PR], diff: FILE_DIFF, headSha: "newer" }), kit));
  assert.equal(r.draft.stale, true);
});

test("forgeDiffForCwd: a successful fetch with unparseable text → parseFailed, nothing lost", async () => {
  const kit = draftKit();
  const warn = console.warn;
  console.warn = () => {};
  let r;
  try {
    r = await forgeDiffForCwd("/repo", diffDeps(diffAdapter({
      prs: [OPEN_PR],
      diff: "@@ -1,2 +1,3 @@\n first\n+new\n",
      threads: [{ id: "t1", path: "a.ts", line: 1, side: "RIGHT", resolved: false, comments: [] }],
      headSha: "abc",
    }), kit));
  } finally {
    console.warn = warn;
  }
  assert.equal(r.error, null);
  assert.equal(r.parseFailed, true);
  assert.equal(r.message, "Couldn't read this diff.");
  assert.deepEqual(r.files, []);
  assert.deepEqual(r.threads[0].placement, { at: "unplaced" });
});

test("forgeDiffForCwd: errors carry a plain message and empty structured fields", async () => {
  const kit = draftKit();
  const r = await forgeDiffForCwd("/repo", diffDeps(diffAdapter({ prs: [] }), kit));
  assert.equal(r.error, "no_pr");
  assert.equal(r.message, "No pull request on this session's branch.");
  assert.deepEqual(r.files, []);
  assert.equal(r.draft, null);
});

test("draft / reply / submit failures carry plain-word messages; successes carry null", async () => {
  const k = draftKit();
  const empty = await draftCommentForCwd("/repo", { op: "add", comment: { path: "a.ts", line: 1, side: "new", body: "" } }, k);
  assert.equal(empty.ok, false);
  assert.equal(empty.message, "Write a comment first.");
  const ok = await draftCommentForCwd("/repo", { op: "add", comment: { path: "a.ts", line: 1, side: "new", body: "hi" } }, k);
  assert.equal(ok.message, null);
  const none = await draftSubmitForCwd("/repo", {}, draftKit());
  assert.equal(none.message, "Add at least one line comment before submitting.");
  const rk = replyKit();
  const noReply = await replyThreadForCwd("/repo", { threadId: "t", body: "" }, rk.k);
  assert.equal(noReply.message, "Write a reply first.");
  const bad = draftKit({ adapter: submitAdapter(async () => { const e = new Error("x"); e.kind = "http_422"; throw e; }) });
  await addComments(bad, [{ path: "a.ts", line: 1, side: "new", body: "c" }]);
  const failed = await draftSubmitForCwd("/repo", {}, bad);
  assert.match(failed.message, /^GitHub rejected the review/);
  const get = await draftGetForCwd("/repo", { ...draftKit(), gitRemoteOrigin: async () => null });
  assert.equal(get.message, "No linked forge repository.");
});

test("forgeInbox: every item carries its row fields and the box-joined localPath", async () => {
  const adapter = {
    searchIssues: async (query) => query === "assignee:@me"
      ? { data: [{ kind: "issue", owner: "acme", repo: "widget", repoKey: "github.com/acme/widget", number: 1, title: "Fix it", url: "https://gh/1", state: "open", updatedAt: 5, headSha: "", reason: "assigned" }], stale: false }
      : { data: [], stale: false },
    getChecks: async () => ({ data: [], stale: false }),
  };
  const base = { resolveToken: async () => ({ token: "t", source: "cli" }), getAdapter: () => adapter };
  const r = await forgeInbox({ ...base, probeRepos: async () => ({ repos: [{ repoKey: "github.com/acme/widget", path: "/home/dev/widget" }] }) });
  assert.equal(r.items[0].label, "issue · assigned to you");
  assert.equal(r.items[0].identifier, "#1");
  assert.equal(r.items[0].branchName, "manta/issue-1-fix-it");
  assert.equal(r.items[0].localPath, "/home/dev/widget");
  const failing = await forgeInbox({ ...base, probeRepos: async () => { throw new Error("scan failed"); } });
  assert.equal(failing.items[0].localPath, null, "a probe failure never fails the inbox");
  const noProbe = await forgeInbox(base);
  assert.equal(noProbe.items[0].localPath, null);
});

test("forgeCloneStart accepts {url, root, name} and joins the destination on the box (WS11 D5 / S8)", async () => {
  const started = [];
  const store = { start: (j) => { started.push(j); return "job1"; }, status: () => null };
  const deps = {
    resolveToken: async () => null, store,
    stat: async () => { const e = new Error("nope"); e.code = "ENOENT"; throw e; },
    readdir: async () => [], mkdir: async () => {},
  };
  const out = await forgeCloneStart({ url: "https://x/r.git", root: "/srv/code/", name: "r" }, deps);
  assert.deepEqual(out, { id: "job1" });
  assert.equal(started[0].dest, "/srv/code/r");
  // the older form still works, and neither form is a bad request
  assert.equal((await forgeCloneStart({ url: "u", dest: "/a/b", name: "b" }, deps)).id, "job1");
  assert.deepEqual(await forgeCloneStart({ url: "u", name: "b" }, deps), { error: "bad_request" });
  assert.deepEqual(await forgeCloneStart({ url: "u", root: "  ", name: "b" }, deps), { error: "bad_request" });
});

test("forgeCloneStatus: a failed job carries errorKind + message; raw stderr stays in `error`", () => {
  const store = { status: () => ({ id: "1", done: true, ok: false, cancelled: false, error: "fatal: could not read Username" }) };
  const out = forgeCloneStatus("1", { store });
  assert.equal(out.errorKind, "permission");
  assert.equal(out.error, "fatal: could not read Username");
  assert.equal(forgeCloneStatus("x", { store: { status: () => null } }), null);
});

// ---- Repo-addressed operations (shared knowledge) ---------------------------
//
// Driven through the real request layer with an injected fetch, so the typed
// failures and the revalidation (`ttl: 0`) are the production path.

function routedFetch(routes) {
  const calls = [];
  const f = async (url, init = {}) => {
    calls.push({ url, method: init.method ?? "GET", headers: init.headers, body: init.body });
    const key = `${init.method ?? "GET"} ${url}`;
    const r = routes[key] ?? routes[url];
    if (!r) return json({ message: "not routed" }, 404);
    return typeof r === "function" ? r() : json(r.body, r.status ?? 200, r.headers ?? {});
  };
  f.calls = calls;
  return f;
}

function repoDeps(fetchFn, extra = {}) {
  const runtime = createForgeRuntime({ fetch: fetchFn });
  return {
    resolveToken: async () => ({ token: "tok", source: "cli" }),
    getAdapter: runtime.getAdapter,
    getConfig: async () => ({ forgeHosts: [] }),
    ...extra,
  };
}

const GH = "https://api.github.com/repos/acme/widget";
const GL = `https://gitlab.com/api/v4/projects/${encodeURIComponent("acme/widget")}`;

test("forgeRepoAccess (GitHub): pushable non-fork with the default branch; uses the box login", async () => {
  const f = routedFetch({
    [GH]: { body: { permissions: { push: true }, fork: false, default_branch: "main" } },
  });
  for (const target of [
    "https://github.com/acme/widget.git",
    "git@github.com:acme/widget.git",
    "github.com/acme/widget",
    { repoKey: "github.com/acme/widget" },
    { remoteUrl: "https://github.com/acme/widget" },
  ]) {
    const r = await forgeRepoAccess(target, repoDeps(f));
    assert.deepEqual(
      { ok: r.ok, canPush: r.canPush, isFork: r.isFork, defaultBranch: r.defaultBranch, kind: r.kind, repoKey: r.repoKey },
      { ok: true, canPush: true, isFork: false, defaultBranch: "main", kind: "github", repoKey: "github.com/acme/widget" },
      JSON.stringify(target),
    );
  }
  assert.equal(f.calls[0].headers.authorization, "Bearer tok");
});

test("forgeRepoAccess (GitHub): read-only and fork", async () => {
  const ro = routedFetch({ [GH]: { body: { permissions: { push: false }, default_branch: "main" } } });
  assert.equal((await forgeRepoAccess("github.com/acme/widget", repoDeps(ro))).canPush, false);
  const fork = routedFetch({ [GH]: { body: { permissions: { push: true }, fork: true, default_branch: "dev" } } });
  const r = await forgeRepoAccess("github.com/acme/widget", repoDeps(fork));
  assert.equal(r.isFork, true);
  assert.equal(r.defaultBranch, "dev");
});

test("forgeRepoAccess (GitLab, incl. subgroup and self-hosted)", async () => {
  const f = routedFetch({
    [GL]: { body: { default_branch: "main", permissions: { project_access: { access_level: 40 } } } },
    [`https://git.example.com/api/v4/projects/${encodeURIComponent("team/sub/app")}`]: {
      body: { default_branch: "dev", forked_from_project: { id: 1 }, permissions: { group_access: { access_level: 30 } } },
    },
  });
  const a = await forgeRepoAccess("https://gitlab.com/acme/widget.git", repoDeps(f));
  assert.deepEqual([a.ok, a.canPush, a.isFork, a.defaultBranch, a.kind], [true, true, false, "main", "gitlab"]);

  const deps = repoDeps(f, { getConfig: async () => ({ forgeHosts: [{ host: "git.example.com", kind: "gitlab" }] }) });
  const b = await forgeRepoAccess("git@git.example.com:team/sub/app.git", deps);
  assert.deepEqual([b.ok, b.canPush, b.isFork, b.defaultBranch, b.repoKey], [true, true, true, "dev", "git.example.com/team/sub/app"]);
  assert.equal(f.calls.at(-1).headers["PRIVATE-TOKEN"], "tok");
});

test("forgeRepoAccess: a 404, an auth failure and an unknown host are typed results, never throws", async () => {
  const notFound = routedFetch({ [GH]: { status: 404, body: { message: "Not Found" } } });
  const nf = await forgeRepoAccess("github.com/acme/widget", repoDeps(notFound));
  assert.equal(nf.ok, false);
  assert.equal(nf.error, "not_found");
  assert.ok(nf.message);

  const rejected = routedFetch({ [GH]: { status: 401, body: {} } });
  assert.equal((await forgeRepoAccess("github.com/acme/widget", repoDeps(rejected))).error, "rejected");

  const forbidden = routedFetch({ [GH]: { status: 403, body: {} } });
  assert.equal((await forgeRepoAccess("github.com/acme/widget", repoDeps(forbidden))).error, "forbidden");

  const offline = async () => { throw new Error("ECONNRESET"); };
  assert.equal((await forgeRepoAccess("github.com/acme/widget", repoDeps(offline))).error, "network");

  const f = routedFetch({});
  assert.equal((await forgeRepoAccess("https://example.org/a/b.git", repoDeps(f))).error, "no_forge");
  assert.equal((await forgeRepoAccess("", repoDeps(f))).error, "no_forge");
  assert.equal(f.calls.length, 0);

  const noLogin = await forgeRepoAccess("github.com/acme/widget", repoDeps(f, { resolveToken: async () => null }));
  assert.equal(noLogin.error, "not_connected");
  assert.equal(f.calls.length, 0);
});

test("forgeRepoAccess revalidates every call (no 30s memory window), via a conditional GET", async () => {
  const f = routedFetch({ [GH]: { body: { permissions: { push: true }, default_branch: "main" }, headers: { etag: '"e1"' } } });
  const deps = repoDeps(f);
  await forgeRepoAccess("github.com/acme/widget", deps);
  await forgeRepoAccess("github.com/acme/widget", deps);
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[1].headers["if-none-match"], '"e1"');
});

test("forgeFindOpenPullRequest finds the open PR by head branch on both forges, or null", async () => {
  const gh = routedFetch({
    [`${GH}/pulls?state=open&head=acme%3Amanta%2Fknowledge`]: {
      body: [{ number: 5, title: "k", html_url: "u", state: "open", head: { ref: "manta/knowledge" }, base: { ref: "main" }, user: { login: "x" } }],
    },
    [`${GH}/pulls?state=open&head=acme%3Aother`]: { body: [] },
  });
  const hit = await forgeFindOpenPullRequest("github.com/acme/widget", "manta/knowledge", repoDeps(gh));
  assert.equal(hit.ok, true);
  assert.equal(hit.pr.number, 5);
  assert.equal(hit.pr.headRef, "manta/knowledge");
  assert.equal((await forgeFindOpenPullRequest("github.com/acme/widget", "other", repoDeps(gh))).pr, null);

  const gl = routedFetch({
    [`${GL}/merge_requests?state=opened&source_branch=manta%2Fknowledge`]: {
      body: [{ iid: 9, title: "k", state: "opened", source_branch: "manta/knowledge", target_branch: "main", web_url: "u" }],
    },
  });
  const g = await forgeFindOpenPullRequest("gitlab.com/acme/widget", "manta/knowledge", repoDeps(gl));
  assert.equal(g.pr.number, 9);
});

test("forgeFindOpenPullRequest sees a PR created moments ago (not served from the memory window)", async () => {
  let list = [];
  const url = `${GH}/pulls?state=open&head=acme%3Amanta%2Fknowledge`;
  const f = routedFetch({ [url]: () => json(list) });
  const deps = repoDeps(f);
  assert.equal((await forgeFindOpenPullRequest("github.com/acme/widget", "manta/knowledge", deps)).pr, null);
  list = [{ number: 6, title: "k", state: "open", head: { ref: "manta/knowledge" }, base: { ref: "main" } }];
  assert.equal((await forgeFindOpenPullRequest("github.com/acme/widget", "manta/knowledge", deps)).pr.number, 6);
});

test("forgeFindOpenPullRequest validates input and reports forge failures", async () => {
  const f = routedFetch({});
  assert.equal((await forgeFindOpenPullRequest("github.com/acme/widget", "", repoDeps(f))).error, "bad_request");
  assert.equal(f.calls.length, 0);
  const nf = routedFetch({ [`${GH}/pulls?state=open&head=acme%3Ab`]: { status: 404, body: {} } });
  assert.equal((await forgeFindOpenPullRequest("github.com/acme/widget", "b", repoDeps(nf))).error, "not_found");
});

test("forgeGetPullRequest reports open / closed / merged by repo + number on both forges; validates input", async () => {
  const ghPr = (extra) => ({ number: 5, title: "k", html_url: "https://github.com/acme/widget/pull/5", head: { ref: "manta/knowledge" }, base: { ref: "main" }, user: { login: "x" }, ...extra });
  const ghRoutes = (extra) => routedFetch({ [`${GH}/pulls/5`]: { body: ghPr(extra) } });
  assert.deepEqual((await forgeGetPullRequest("github.com/acme/widget", 5, repoDeps(ghRoutes({ state: "open" })))).pr, { state: "open", merged: false, number: 5, url: "https://github.com/acme/widget/pull/5" });
  assert.deepEqual((await forgeGetPullRequest({ repoKey: "github.com/acme/widget" }, 5, repoDeps(ghRoutes({ state: "closed", merged: false })))).pr.state, "closed");
  const merged = (await forgeGetPullRequest("github.com/acme/widget", 5, repoDeps(ghRoutes({ state: "closed", merged: true })))).pr;
  assert.deepEqual([merged.state, merged.merged], ["merged", true]);

  const gl = routedFetch({ [`${GL}/merge_requests/9`]: { body: { iid: 9, title: "k", state: "merged", source_branch: "h", target_branch: "main", web_url: "u" } } });
  const g = await forgeGetPullRequest("gitlab.com/acme/widget", 9, repoDeps(gl));
  assert.deepEqual([g.ok, g.pr.number, g.pr.merged], [true, 9, true]);

  const f = routedFetch({});
  assert.equal((await forgeGetPullRequest("github.com/acme/widget", 0, repoDeps(f))).error, "bad_request");
  assert.equal((await forgeGetPullRequest("github.com/acme/widget", "x", repoDeps(f))).error, "bad_request");
  assert.equal(f.calls.length, 0);
  const nf = routedFetch({ [`${GH}/pulls/5`]: { status: 404, body: {} } });
  const miss = await forgeGetPullRequest("github.com/acme/widget", 5, repoDeps(nf));
  assert.deepEqual([miss.ok, miss.error], [false, "not_found"]);
  assert.equal((await forgeGetPullRequest("https://example.org/a/b.git", 5, repoDeps(f))).error, "no_forge");
});

test("forgeUpdatePullRequest updates title/body on GitHub (PATCH) and GitLab (PUT)", async () => {
  const gh = routedFetch({
    [`PATCH ${GH}/pulls/5`]: { body: { number: 5, title: "T2", body: "B2", state: "open", head: { ref: "h" }, base: { ref: "main" } } },
  });
  const r = await forgeUpdatePullRequest("github.com/acme/widget", { number: 5, title: "T2", body: "B2" }, repoDeps(gh));
  assert.equal(r.ok, true);
  assert.deepEqual([r.pr.number, r.pr.title, r.pr.body], [5, "T2", "B2"]);
  assert.deepEqual(JSON.parse(gh.calls[0].body), { title: "T2", body: "B2" });

  const gl = routedFetch({
    [`PUT ${GL}/merge_requests/9`]: { body: { iid: 9, title: "T3", description: "B3", state: "opened", source_branch: "h", target_branch: "main" } },
  });
  const g = await forgeUpdatePullRequest("gitlab.com/acme/widget", { number: 9, body: "B3" }, repoDeps(gl));
  assert.deepEqual([g.ok, g.pr.number, g.pr.body], [true, 9, "B3"]);
  assert.deepEqual(JSON.parse(gl.calls[0].body), { description: "B3" });
});

test("forgeUpdatePullRequest: bad input is refused unsent; failures are typed", async () => {
  const f = routedFetch({});
  const deps = repoDeps(f);
  for (const input of [{ number: 5 }, { title: "x" }, { number: 0, title: "x" }, { number: "abc", body: "x" }, {number: 1.5, body: "x"}]) {
    assert.equal((await forgeUpdatePullRequest("github.com/acme/widget", input, deps)).error, "bad_request");
  }
  assert.equal(f.calls.length, 0);

  const nf = routedFetch({ [`PATCH ${GH}/pulls/5`]: { status: 404, body: {} } });
  assert.equal((await forgeUpdatePullRequest("github.com/acme/widget", { number: 5, title: "x" }, repoDeps(nf))).error, "not_found");
  const auth = routedFetch({ [`PATCH ${GH}/pulls/5`]: { status: 401, body: {} } });
  assert.equal((await forgeUpdatePullRequest("github.com/acme/widget", { number: 5, title: "x" }, repoDeps(auth))).error, "rejected");
});

test("forgeCreatePullRequest opens a PR by repo key; validates input", async () => {
  const f = routedFetch({
    [`POST ${GH}/pulls`]: { body: { number: 8, title: "T", html_url: "u", state: "open", head: { ref: "manta/knowledge" }, base: { ref: "main" } } },
  });
  const r = await forgeCreatePullRequest(
    "github.com/acme/widget",
    { title: "T", head: "manta/knowledge", base: "main", body: "B" },
    repoDeps(f),
  );
  assert.deepEqual([r.ok, r.pr.number], [true, 8]);
  assert.deepEqual(JSON.parse(f.calls[0].body), { title: "T", head: "manta/knowledge", base: "main", body: "B", draft: false });
  assert.equal((await forgeCreatePullRequest("github.com/acme/widget", { title: "T", head: "h" }, repoDeps(f))).error, "bad_request");
});

test("resolveRepoTarget returns the forge identity without any network call", async () => {
  const f = routedFetch({});
  const ctx = await resolveRepoTarget("https://GitLab.com/Acme/Team/Widget.git", repoDeps(f));
  assert.equal(ctx.repoKey, "gitlab.com/acme/team/widget");
  assert.deepEqual(ctx.repo, { owner: "acme/team", repo: "widget" });
  assert.equal(f.calls.length, 0);
});

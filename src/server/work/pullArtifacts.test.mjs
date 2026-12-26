// W6: PR artifacts (spec §2.3, acceptance A2.8): a run that ended with commits and an open PR on its branch records one link artifact; the capped
// catch-up pass covers the rest; the same PR is never recorded twice. Real request store and artifact book; the forge and the run source are stubbed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { openFixture } from "./artifactFixture.mjs";
import { createRunLookup } from "./runLookup.mjs";
import { createPullArtifacts, openPullFinder, pullFinder, leftCommits, CATCH_UP_MAX_BRANCHES, CATCH_UP_WINDOW_MS, REASK_MS, SETTLE_MAX } from "./pullArtifacts.mjs";
import { ForgeRateLimitedError } from "../forge/index.mjs";
import { createForgePulls } from "../topics/forgePulls.mjs";
import { createGithubAdapter } from "../forge/github.mjs";
import { artifactNewsOf } from "../tracker/news.mjs";

const T0 = 1_800_000_000_000;
const HOUR = 3_600_000;

/** A world: an item with a linked run per job id, a forge that answers from `prs` (branch → PR), and a clock. */
function rig({ endedRuns = [], prs = {}, onRecorded, merge = "ask", findPull: realFindPull } = {}) {
  const fx = openFixture({ now: () => T0, onRecorded });
  const state = { now: T0, asked: [], prs: { ...prs }, runs: [...endedRuns], rateLimited: false, boom: new Set(), merge };
  const findOpenPull = async ({ directory, branch }) => {
    state.asked.push(branch);
    if (state.rateLimited) return { rateLimited: true };
    if (state.boom.has(branch)) throw new Error(`forge failed for ${branch}`);
    const pr = state.prs[branch];
    return { ok: true, repo: "github.com/acme/app", pr: pr ?? null };
  };
  // the forge question about one PR in any state (the closed-PR sweep): `state.prs` answers it too, found by number; `state.askedPull` keeps what was asked
  state.askedPull = [];
  const findPull = async ({ directory, branch, number }) => {
    state.askedPull.push({ directory, branch, number });
    if (state.rateLimited) return { rateLimited: true };
    if (state.boom.has(branch)) throw new Error(`forge failed for ${branch}`);
    const pr = state.prs[branch];
    return { ok: true, repo: "github.com/acme/app", pr: pr && pr.number === number ? pr : null };
  };
  const warned = [];
  const pulls = createPullArtifacts({ book: fx.book, runs: createRunLookup({ handle: fx.handle }), findOpenPull, findPull: realFindPull ?? findPull, mergeLevel: async () => { if (state.merge instanceof Error) throw state.merge; return state.merge; }, endedRuns: async () => state.runs, now: () => state.now, warn: (...a) => warned.push(a) });
  const item = fx.addItem({ project: "envie" });
  let n = 0;
  /** A run that ended `agoMs` ago leaving a commit on `branch` (a linked item, so its project is known); its run-table row says where it ran */
  const run = (branch, { agoMs = HOUR, link = true, over = {} } = {}) => {
    const id = `job_${++n}`;
    if (link) fx.linkJob(item, id);
    if (branch) fx.handle.run("INSERT INTO item_run(job_id,item_id,project_slug,kind,how,title,status,branch,directory,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)", id, item, "envie", "task", "filed", "t", "done", branch, "/repo", 1);
    return { id, jobId: id, childSessionID: `ses_${id}`, sessionId: `ses_${id}`, branch, endHead: "b".repeat(40), baseSha: "a".repeat(40), parentDirectory: "/repo", directory: "/repo", finishedAt: T0 - agoMs, ...over };
  };
  const pr = (number, over = {}) => ({ number, title: `PR ${number}`, url: `https://github.com/acme/app/pull/${number}`, state: "open", ...over });
  return { fx, state, pulls, item, run, pr, warned, rows: () => fx.book.all({ includeOlder: true }).rows, close: () => fx.close() };
}

test("A2.8 a run that ended with commits and an open PR on its branch creates one link artifact, bound to the run's item and project", async () => {
  const r = rig();
  try {
    const job = r.run("job/fix-upload");
    r.state.prs["job/fix-upload"] = r.pr(12);
    const out = await r.pulls.onRunEnded(job);
    assert.equal(out.status, "recorded");
    assert.deepEqual(r.state.asked, ["job/fix-upload"], "one forge question");
    const [row] = r.rows();
    assert.deepEqual([row.kind, row.source, row.project, row.itemId, row.title, row.action, row.url], ["link", "pull-request", "envie", r.item, "PR 12", "open", "https://github.com/acme/app/pull/12"]);
    const stored = r.fx.handle.get("SELECT * FROM artifact WHERE id=?", row.id);
    assert.deepEqual(JSON.parse(stored.payload), { url: "https://github.com/acme/app/pull/12", pr: { repo: "github.com/acme/app", number: 12, state: "open" } });
    assert.equal(stored.source_key, "pr:github.com/acme/app#12");
    assert.equal(stored.version_key, "pr:github.com/acme/app#12");
    assert.equal(stored.job_id, job.id);
    assert.equal(row.ready, false, "a run nobody asked for is not Ready (rule a)");
  } finally { r.close(); }
});

// ---- Ready follows the user's `merge` setting ------------------------------------------------------------------------------------------------
/** A request-linked run's open PR, recorded at run end under the current setting. */
async function openPr(r, branch, number) {
  if (!r.fx.handle.get("SELECT 1 FROM item_link WHERE item_id=? AND kind='request'", r.item)) r.fx.linkRequest(r.item, "req_1");
  r.state.prs[branch] = r.pr(number);
  const out = await r.pulls.onRunEnded(r.run(branch));
  assert.equal(out.status, "recorded");
  return out.id;
}
const isReady = (r, id) => r.fx.book.isReady(id);
const pinged = () => { const pings = []; return { pings, onRecorded: (event) => { const ping = artifactNewsOf(event); if (ping) pings.push(ping.id); } }; };

for (const [merge, waits] of [["auto", false], ["tell", false], ["ask", true], ["never", true]]) {
  test(`merge = ${merge}: a request-linked run's PR ${waits ? "is Ready, counted and pinged" : "stays in Artifacts only: no Ready row, count or ping"}`, async () => {
    const { pings, onRecorded } = pinged();
    const r = rig({ merge, onRecorded });
    try {
      const id = await openPr(r, "b", 1);
      await r.pulls.settleReady();
      assert.equal(isReady(r, id), waits);
      assert.equal(r.fx.book.ready().counts.total, waits ? 1 : 0);
      assert.deepEqual(pings, waits ? [id] : []);
      assert.deepEqual(r.fx.book.ofItem(r.item).map((x) => x.id), [id], "always in Artifacts");
    } finally { r.close(); }
  });
}

test("a PR of a run nobody asked for is not Ready even when merge = ask (rule a, as before)", async () => {
  const r = rig({ merge: "ask" });
  try {
    r.state.prs.b = r.pr(1);
    const out = await r.pulls.onRunEnded(r.run("b"));
    await r.pulls.settleReady();
    assert.equal(isReady(r, out.id), false);
    assert.deepEqual(r.state.askedPull, []);
  } finally { r.close(); }
});

test("merge changed to ask: a still-open PR appears at the next pass and pings; a merged one does not and is settled", async () => {
  const { pings, onRecorded } = pinged();
  const r = rig({ merge: "auto", onRecorded });
  try {
    const open = await openPr(r, "job/o", 1), merged = await openPr(r, "job/m", 2);
    r.state.prs["job/m"] = r.pr(2, { state: "merged" });
    await r.pulls.settleReady();
    assert.deepEqual([r.state.askedPull, pings], [[], []], "under auto the forge isn't asked");
    r.state.merge = "never";
    await r.pulls.settleReady();
    assert.deepEqual([isReady(r, open), isReady(r, merged)], [true, false]);
    assert.deepEqual(pings, [open]);
    assert.ok(r.rows().find((x) => x.id === merged).seenAt > 0, "nothing waits on it: not asked about again");
    r.state.askedPull.length = 0;
    await r.pulls.settleReady();
    assert.deepEqual(r.state.askedPull.map((a) => a.number), [1]);
    assert.deepEqual(pings, [open], "not announced twice");
  } finally { r.close(); }
});

test("merge changed to auto: waiting PRs leave Ready without being marked seen, so changing back shows them again", async () => {
  const r = rig({ merge: "ask" });
  try {
    const id = await openPr(r, "b", 1);
    const delivered = r.fx.book.record({ sourceKey: "d:1", versionKey: "d:1", project: "envie", kind: "link", source: "deliver", title: "L", payload: { url: "u" }, forUser: true }).row;
    r.state.merge = "tell";
    await r.pulls.settleReady();
    assert.deepEqual([isReady(r, id), isReady(r, delivered.id)], [false, true], "delivered links are unaffected");
    assert.equal(r.rows().find((x) => x.id === id).seenAt, undefined);
    r.state.merge = "ask";
    await r.pulls.settleReady();
    assert.equal(isReady(r, id), true);
  } finally { r.close(); }
});

test("a PR the person opened or dismissed does not come back when the setting changes", async () => {
  const r = rig({ merge: "ask" });
  try {
    const seenId = await openPr(r, "s", 1), gone = await openPr(r, "d", 2);
    r.fx.book.seen(seenId);
    r.fx.book.dismiss(gone);
    for (const merge of ["auto", "ask"]) { r.state.merge = merge; await r.pulls.settleReady(); }
    assert.deepEqual([isReady(r, seenId), isReady(r, gone), r.state.askedPull.length], [false, false, 0]);
  } finally { r.close(); }
});

test("an unreadable setting keeps what is there and is tried again at the next pass; a new PR waits in Artifacts until then", async () => {
  const r = rig({ merge: "ask" });
  try {
    const waiting = await openPr(r, "a", 1);
    r.state.merge = new Error("config.json is not an object");
    const fresh = await openPr(r, "b", 2);
    assert.match(String(r.warned.at(-1)), /merge setting/);
    r.state.prs.a = r.pr(1, { state: "merged" });
    await assert.rejects(() => r.pulls.settleReady(), /config\.json/);
    assert.deepEqual([isReady(r, waiting), isReady(r, fresh), r.state.askedPull.length], [true, false, 0]);
    r.state.merge = "ask";
    await r.pulls.settleReady();
    assert.deepEqual([isReady(r, waiting), isReady(r, fresh)], [false, true]);
  } finally { r.close(); }
});

test("A2.8 a second pass creates none: the same run, the same PR from another run of its branch, and a replay all leave one row", async () => {
  const r = rig();
  try {
    const first = r.run("job/x");
    r.state.prs["job/x"] = r.pr(7);
    assert.equal((await r.pulls.onRunEnded(first)).status, "recorded");
    assert.equal((await r.pulls.onRunEnded(first)).status, "exists");
    // a later round on the same branch (a continuation is a new run) finds the same PR
    assert.equal((await r.pulls.onRunEnded(r.run("job/x"))).status, "exists");
    assert.equal(r.rows().length, 1);
    // and the catch-up pass has nothing to do for it: the run already has its PR artifact, so the forge isn't asked
    r.state.runs = [first];
    r.state.asked.length = 0;
    r.state.now += REASK_MS + 1;
    const pass = await r.pulls.catchUp();
    assert.deepEqual([pass.asked, r.state.asked.length, r.rows().length], [0, 0, 1]);
  } finally { r.close(); }
});

test("A2.8 a closed or merged PR creates none, and neither does a branch with no PR; a draft counts as open", async () => {
  const r = rig();
  try {
    r.state.prs.closed = r.pr(1, { state: "closed" });
    r.state.prs.merged = r.pr(2, { state: "merged" });
    r.state.prs.draft = r.pr(3, { state: "draft" });
    assert.equal((await r.pulls.onRunEnded(r.run("closed"))).status, "no-pr");
    assert.equal((await r.pulls.onRunEnded(r.run("merged"))).status, "no-pr");
    assert.equal((await r.pulls.onRunEnded(r.run("none"))).status, "no-pr");
    assert.equal(r.rows().length, 0);
    assert.equal((await r.pulls.onRunEnded(r.run("draft"))).status, "recorded");
    assert.equal(JSON.parse(r.fx.handle.get("SELECT payload FROM artifact").payload).pr.state, "draft");
  } finally { r.close(); }
});

test("a run that left no commits never asks the forge: no branch, no head, or a head equal to its start", async () => {
  const r = rig();
  try {
    for (const over of [{ branch: null }, { endHead: null }, { endHead: "a".repeat(40) }]) {
      const out = await r.pulls.onRunEnded(r.run("job/y", { over }));
      assert.equal(out.status, "no-commits", JSON.stringify(over));
    }
    assert.deepEqual(r.state.asked, []);
    assert.equal(leftCommits({ branch: "b", endHead: "x".repeat(40), baseSha: null }), true, "a folder that began with no commit: its first commit is its head");
  } finally { r.close(); }
});

test("a run whose project isn't known records nothing and doesn't spend a forge call", async () => {
  const r = rig();
  try {
    r.state.prs.orphan = r.pr(9);
    const out = await r.pulls.onRunEnded(r.run("orphan", { link: false }));
    assert.equal(out.status, "skipped");
    assert.deepEqual(r.state.asked, []);
    assert.equal(r.rows().length, 0);
  } finally { r.close(); }
});

// ---- the catch-up pass -------------------------------------------------------------------------------------------------------------------------
test("A2.8 the catch-up pass finds a PR opened after the run ended, and records it once", async () => {
  const r = rig();
  try {
    const job = r.run("job/late", { agoMs: 3 * HOUR });
    r.state.runs = [job];
    assert.equal((await r.pulls.onRunEnded(job)).status, "no-pr");
    r.state.prs["job/late"] = r.pr(21); // a person clicked Create PR
    r.state.now += REASK_MS + 1;
    assert.equal((await r.pulls.catchUp()).recorded, 1);
    r.state.now += REASK_MS + 1;
    assert.equal((await r.pulls.catchUp()).recorded, 0);
    assert.equal(r.rows().length, 1);
  } finally { r.close(); }
});

test("A2.8 the catch-up pass never asks the forge about more than 20 branches, and the rest are asked on the following passes", async () => {
  const runs = [];
  const r = rig();
  try {
    for (let i = 0; i < 45; i++) runs.push(r.run(`job/b${i}`, { agoMs: 2 * HOUR + i * 1000 }));
    r.state.runs = runs;
    const sizes = [];
    for (let pass = 0; pass < 3; pass++) {
      r.state.asked.length = 0;
      const out = await r.pulls.catchUp();
      sizes.push([out.asked, r.state.asked.length]);
    }
    assert.deepEqual(sizes, [[CATCH_UP_MAX_BRANCHES, 20], [CATCH_UP_MAX_BRANCHES, 20], [5, 5]], "20, 20, then the last 5: every branch asked once before any is asked twice");
    // a branch asked about is not asked again within REASK_MS, so a pass with everything just asked asks nothing
    r.state.asked.length = 0;
    assert.equal((await r.pulls.catchUp()).asked, 0);
    assert.equal(CATCH_UP_MAX_BRANCHES, 20);
  } finally { r.close(); }
});

test("the catch-up pass asks oldest first among branches not asked yet, and takes each branch's newest run", async () => {
  const r = rig();
  try {
    const old = r.run("job/old", { agoMs: 10 * HOUR }), mid = r.run("job/mid", { agoMs: 5 * HOUR }), fresh = r.run("job/old", { agoMs: HOUR });
    r.state.runs = [mid, fresh, old];
    await r.pulls.catchUp();
    assert.deepEqual(r.state.asked, ["job/mid", "job/old"], "the branch whose newest run is older goes first; a branch with two runs is asked once");
  } finally { r.close(); }
});

test("the catch-up window is 24 hours: an older run isn't asked about", async () => {
  const r = rig();
  try {
    r.state.runs = [r.run("job/stale", { agoMs: CATCH_UP_WINDOW_MS + 1 }), r.run("job/ok", { agoMs: CATCH_UP_WINDOW_MS - HOUR })];
    await r.pulls.catchUp();
    assert.deepEqual(r.state.asked, ["job/ok"]);
  } finally { r.close(); }
});

test("a forge rate limit ends the pass at once and the branch is asked again next time; one branch failing doesn't stop the others", async () => {
  const r = rig();
  try {
    r.state.runs = [r.run("a", { agoMs: 5 * HOUR }), r.run("b", { agoMs: 4 * HOUR }), r.run("c", { agoMs: 3 * HOUR })];
    r.state.boom.add("a");
    r.state.prs.b = r.pr(2); r.state.prs.c = r.pr(3);
    r.state.rateLimited = false;
    let out = await r.pulls.catchUp();
    assert.deepEqual([out.asked, out.failed, out.recorded], [3, 1, 2], "a failed, b and c recorded");
    // a rate limit stops the pass after the first question
    const r2 = rig({ prs: { a: r.pr(1) } });
    try {
      r2.state.runs = [r2.run("a", { agoMs: 5 * HOUR }), r2.run("b", { agoMs: 4 * HOUR })];
      r2.state.rateLimited = true;
      out = await r2.pulls.catchUp();
      assert.deepEqual([out.rateLimited, r2.state.asked.length], [true, 1]);
      r2.state.rateLimited = false;
      out = await r2.pulls.catchUp();
      assert.equal(r2.state.asked.filter((b) => b === "a").length, 2, "the rate-limited branch is asked again at once, not after the re-ask delay");
      assert.equal(out.recorded, 1);
    } finally { r2.close(); }
  } finally { r.close(); }
});

async function readyPr(r, branch, number, { agoMs = HOUR } = {}) {
  if (!r.fx.handle.get("SELECT 1 AS x FROM item_link WHERE item_id=? AND kind='request'", r.item)) r.fx.linkRequest(r.item, "req_1");
  r.state.prs[branch] = r.pr(number);
  const out = await r.pulls.onRunEnded(r.run(branch, { agoMs }));
  assert.equal(out.status, "recorded");
  return out.id;
}
test("#206 a Ready PR artifact whose PR was merged leaves Ready: it is marked seen, nothing else changes", async () => {
  const r = rig();
  try {
    const id = await readyPr(r, "job/m", 2045);
    assert.equal(isReady(r, id), true);
    r.state.prs["job/m"] = r.pr(2045, { state: "merged" });
    const out = await r.pulls.settleReady();
    assert.deepEqual([out.asked, out.settled, out.failed], [1, 1, 0]);
    assert.equal(isReady(r, id), false);
    const row = r.rows().find((x) => x.id === id);
    assert.ok(row.seenAt > 0, "marked seen (the existing way a row leaves Ready), not dismissed or deleted");
    assert.equal(row.dismissedAt, undefined);
    assert.deepEqual(r.fx.book.ready().rows, []);
    // the forge was asked about this PR by number on its run's branch and folder
    assert.deepEqual(r.state.askedPull, [{ directory: "/repo", branch: "job/m", number: 2045 }]);
  } finally { r.close(); }
});

test("#206 a PR closed without merging leaves Ready too; one still open or a draft stays", async () => {
  const r = rig();
  try {
    const closed = await readyPr(r, "job/c", 1), open = await readyPr(r, "job/o", 2), draft = await readyPr(r, "job/d", 3);
    r.state.prs["job/c"] = r.pr(1, { state: "closed" });
    r.state.prs["job/d"] = r.pr(3, { state: "draft" });
    const out = await r.pulls.settleReady();
    assert.deepEqual([out.asked, out.settled], [3, 1]);
    assert.deepEqual([isReady(r, closed), isReady(r, open), isReady(r, draft)], [false, true, true]);
  } finally { r.close(); }
});

test("#206 a PR the forge can't find on the branch, a run with no run-table row, and a PR with another number all stay Ready", async () => {
  const r = rig();
  try {
    const gone = await readyPr(r, "job/g", 5);
    delete r.state.prs["job/g"]; // the forge no longer lists it
    const noRun = await readyPr(r, "job/n", 6);
    r.fx.handle.run("DELETE FROM item_run WHERE branch='job/n'");
    const other = await readyPr(r, "job/x", 7);
    r.state.prs["job/x"] = r.pr(99, { state: "merged" }); // a different PR on the same branch
    const out = await r.pulls.settleReady();
    assert.deepEqual([out.asked, out.settled, out.skipped], [2, 0, 1], "the one with no run record is not asked about (nowhere to ask)");
    assert.deepEqual([isReady(r, gone), isReady(r, noRun), isReady(r, other)], [true, true, true]);
  } finally { r.close(); }
});

test("#206 a rate limit ends the sweep and nothing is settled; one failing PR is warned and the others still go", async () => {
  const r = rig();
  try {
    const a = await readyPr(r, "a", 1), b = await readyPr(r, "b", 2), c = await readyPr(r, "c", 3);
    for (const [br, n] of [["a", 1], ["b", 2], ["c", 3]]) r.state.prs[br] = r.pr(n, { state: "merged" });
    r.state.rateLimited = true;
    let out = await r.pulls.settleReady();
    assert.deepEqual([out.rateLimited, out.asked, out.settled], [true, 1, 0]);
    assert.deepEqual([isReady(r, a), isReady(r, b), isReady(r, c)], [true, true, true]);
    r.state.rateLimited = false;
    r.state.boom.add("a");
    out = await r.pulls.settleReady();
    assert.deepEqual([out.failed, out.settled], [1, 2]);
    assert.deepEqual([isReady(r, a), isReady(r, b), isReady(r, c)], [true, false, false]);
    assert.match(String(r.warned.at(-1)), /couldn't check/);
  } finally { r.close(); }
});

test("#206 a sweep asks about at most SETTLE_MAX PRs, the one checked longest ago first, so open PRs can't starve the rest", async () => {
  const r = rig();
  try {
    const ids = [];
    for (let i = 0; i < SETTLE_MAX + 5; i++) ids.push(await readyPr(r, `job/p${i}`, 100 + i, { agoMs: HOUR }));
    r.state.askedPull.length = 0;
    let out = await r.pulls.settleReady();
    assert.equal(out.asked, SETTLE_MAX);
    const first = new Set(r.state.askedPull.map((a) => a.number));
    // all are still open, so all stay Ready: the second pass asks the 5 not asked yet before any asked one again
    r.state.askedPull.length = 0;
    out = await r.pulls.settleReady();
    assert.equal(out.asked, SETTLE_MAX);
    const second = r.state.askedPull.map((a) => a.number);
    assert.equal(second.slice(0, 5).every((n) => !first.has(n)), true, "the five never asked go first");
  } finally { r.close(); }
});

test("#206 an artifact of another source, or one already seen, is not asked about", async () => {
  const r = rig();
  try {
    const seenId = await readyPr(r, "job/s", 1);
    r.fx.book.seen(seenId);
    r.fx.book.record({ sourceKey: "file:x", versionKey: "file:x", project: "envie", kind: "file", source: "send_file", title: "f", payload: { path: "/x" }, forUser: true });
    const out = await r.pulls.settleReady();
    assert.deepEqual([out.asked, r.state.askedPull.length], [0, 0]);
  } finally { r.close(); }
});

for (const merge of ["ask", "auto"]) {
  test(`a draft PR closed without merging, as GitHub answers it, ${merge === "ask" ? "leaves Ready" : "never enters Ready or pings when merge changes from auto to ask"}`, async () => {
    const adapter = createGithubAdapter(async () => ({ data: [{ number: 1, title: "PR 1", html_url: "u1", state: "closed", draft: true, head: { ref: "b" } }], stale: false }));
    const findPull = pullFinder(createForgePulls({ remoteOf: async () => "x", resolveRepoTarget: async () => ({ repo: { owner: "acme", repo: "app" }, repoKey: "github.com/acme/app", adapter }) }));
    const { pings, onRecorded } = pinged();
    const r = rig({ merge, onRecorded, findPull });
    try {
      const id = await openPr(r, "b", 1);
      const before = pings.length;
      r.state.merge = "ask";
      await r.pulls.settleReady();
      assert.equal(isReady(r, id), false);
      assert.equal(pings.length, before);
    } finally { r.close(); }
  });
}

// ---- the forge question ------------------------------------------------------------------------------------------------------------------------
test("the PR-state finder is the shared forgePulls asked for every state, fresh, and picks the PR by its number", async () => {
  const calls = [];
  const adapter = { listPullRequests: async (repo, filter) => { calls.push([repo, filter]); return { data: [{ headRef: "job/x", number: 4, title: "A", url: "u4", state: "open" }, { headRef: "job/x", number: 5, title: "T", url: "u5", state: "merged" }] }; } };
  const find = pullFinder(createForgePulls({ remoteOf: async () => "x", resolveRepoTarget: async () => ({ repo: { owner: "acme", repo: "app" }, repoKey: "github.com/acme/app", adapter }) }));
  assert.deepEqual(await find({ directory: "/repo", branch: "job/x", number: 5 }), { ok: true, repo: "github.com/acme/app", pr: { number: 5, title: "T", url: "u5", state: "merged" } });
  assert.deepEqual(calls, [[{ owner: "acme", repo: "app" }, { state: "all", head: "job/x", fresh: true }]]);
  assert.equal((await find({ directory: "/repo", branch: "job/x", number: 6 })).pr, null);
  const noRemote = pullFinder(createForgePulls({ remoteOf: async () => null, resolveRepoTarget: async () => ({}) }));
  assert.deepEqual(await noRemote({ directory: "/r", branch: "b", number: 1 }), { ok: false, reason: "no_remote" });
  const limited = pullFinder(createForgePulls({ remoteOf: async () => "x", resolveRepoTarget: async () => ({ repo: {}, repoKey: "k", adapter: { listPullRequests: async () => { throw new ForgeRateLimitedError("u"); } } }) }));
  assert.deepEqual(await limited({ directory: "/r", branch: "b", number: 1 }), { rateLimited: true });
});

test("the open-PR finder is the shared forgePulls asked for open PRs, fresh: it answers with the repository key and maps the cases", async () => {
  const calls = [];
  const adapter = { listPullRequests: async (repo, filter) => { calls.push([repo, filter]); return { data: [{ headRef: "other", number: 1 }, { headRef: "job/x", number: 5, title: "T", url: "https://u/5", state: "draft" }] }; } };
  const finder = (over) => openPullFinder(createForgePulls({ remoteOf: async () => "x", resolveRepoTarget: async () => ({ repo: { owner: "acme", repo: "app" }, repoKey: "github.com/acme/app", adapter }), ...over }));
  assert.deepEqual(await finder()({ directory: "/repo", branch: "job/x" }), { ok: true, repo: "github.com/acme/app", pr: { number: 5, title: "T", url: "https://u/5", state: "draft" } });
  assert.deepEqual(calls, [[{ owner: "acme", repo: "app" }, { state: "open", head: "job/x", fresh: true }]]);
  assert.deepEqual(await finder({ remoteOf: async () => null })({ directory: "/r", branch: "b" }), { ok: false, reason: "no_remote" });
  assert.deepEqual(await finder({ resolveRepoTarget: async () => ({ error: "not_connected" }) })({ directory: "/r", branch: "b" }), { ok: false, reason: "not_connected" });
  const failing = (e) => finder({ resolveRepoTarget: async () => ({ repo: {}, repoKey: "k", adapter: { listPullRequests: async () => { throw e; } } }) });
  assert.deepEqual(await failing(new ForgeRateLimitedError("u"))({ directory: "/r", branch: "b" }), { rateLimited: true });
  await assert.rejects(() => failing(new Error("500"))({ directory: "/r", branch: "b" }), /500/);
  assert.deepEqual(await finder({ resolveRepoTarget: async () => ({ repo: {}, repoKey: "k", adapter: { listPullRequests: async () => ({ data: [] }) } }) })({ directory: "/r", branch: "b" }), { ok: true, repo: "k", pr: null });
});

test("the topics' own question is unchanged: every state, no fresh read", async () => {
  const calls = [];
  const forgePulls = createForgePulls({ remoteOf: async () => "x", resolveRepoTarget: async () => ({ repo: { owner: "o", repo: "r" }, repoKey: "k", adapter: { listPullRequests: async (_r, f) => { calls.push(f); return { data: [{ headRef: "b", number: 2, title: "t", url: "u", state: "merged" }] }; } } }) });
  const out = await forgePulls({ cwd: "/r", branch: "b" });
  assert.deepEqual(calls, [{ state: "all", head: "b" }]);
  assert.deepEqual(out.prs, [{ number: 2, title: "t", url: "u", state: "merged" }]);
});

test("the box's wiring: index.mjs hands the forge question and the run source to the artifact work, records on every run end, and polls the catch-up every 10 minutes", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../index.mjs", import.meta.url), "utf8");
  assert.match(src, /findOpenPull: openPullFinder\(createForgePulls\(/);
  assert.match(src, /findPull: pullFinder\(createForgePulls\(/);
  assert.match(src, /mergeLevel: async \(\) => decide\("merge", await autonomyPolicy\(\)\),/);
  assert.match(src, /startPoller\(\(\) => artifactWork\.pulls\.settleReady\(\), \{ intervalMs: CATCH_UP_EVERY_MS, label: "pull-artifacts-settle" \}\);/, "at start, then every 10 minutes");
  assert.match(src, /endedRuns: async \(a\) => runItemSink\.endedRuns\(a\)/, "the catch-up reads the run table (W1), not the job store");
  assert.doesNotMatch(src, /endedRuns: async \(\{ since \}\) => \(await delegateEngine/);
  const ended = src.slice(src.indexOf("afterJobEnded: async (job) => {"), src.indexOf("// BET-1377: stamp the job's window owner"));
  assert.equal(ended.match(/pullArtifactsSink\(job\)/g).length, 1, "one forge question per run end");
  assert.equal(ended.match(/runItemSink\?\.runEnded\(job\)/g).length, 1, "the run table settles in the same hook, and asks the forge nothing");
  assert.match(src, /afterJobEnded: async \(job\) => \{[\s\S]*?if \(pullArtifactsSink\) void pullArtifactsSink\(job\)[\s\S]*?\n  \},/);
  assert.match(src, /pullArtifactsSink = \(job\) => artifactWork\.pulls\.onRunEnded\(job\);/);
  assert.match(src, /startPoller\(\(\) => artifactWork\.pulls\.catchUp\(\), \{ intervalMs: CATCH_UP_EVERY_MS, label: "pull-artifacts"/);
});

// The two things the app asks of the box about a page besides reading it: Share (a public copy for 7 days, through the existing hosted pages) and where the person's feedback goes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { openFixture, input } from "./artifactFixture.mjs";
import { ArtifactError, createArtifactBook } from "./artifactBook.mjs";
import { createPageStore, genPageId } from "./pageStore.mjs";
import { createPageShare, SHARE_TTL_HOURS } from "./pageShare.mjs";
import { createPageFeedback } from "./pageFeedback.mjs";
import { deliverToTask } from "../delegate.mjs";
import { buildArtifactHandlers } from "./artifactRpc.mjs";
import { readPage, resolveExpiresAt } from "../servePage.mjs";
import { dispatch } from "../rpc.mjs";

const T0 = 1_800_000_000_000;

function world({ rowOver = {} } = {}) {
  const fx = openFixture({ now: () => T0 });
  const dir = mkdtempSync(join(tmpdir(), "page-tools-"));
  const store = createPageStore({ dir });
  const pageId = genPageId();
  const book = createArtifactBook({ handle: fx.handle, now: () => T0, warn: () => {}, hasPage: (id) => store.has(id) });
  const row = book.record(input({ kind: "page", source: "deliver", title: "Onboarding", payload: { pageId, feedback: [] }, agent: "product-designer", agentName: "Product designer", ...rowOver })).row;
  return { fx, dir, store, pageId, book, row, ready: async () => { await store.write(pageId, "<html><body>the page</body></html>"); }, close: () => { fx.close(); rmSync(dir, { recursive: true, force: true }); } };
}

// ---- Share ------------------------------------------------------------------------------------------------------------------------------------------
test("Share copies the shown version's own file to the hosted pages for 7 days and answers its public address (the copy has no link script and the page's address is not the shared one)", async () => {
  const w = world();
  try {
    await w.ready();
    const calls = [];
    const share = createPageShare({ book: w.book, store: w.store, baseUrl: () => "https://box.test", publish: () => {},
      registerPage: async (args, deps) => { calls.push([args, deps]); return { ok: true, url: `https://box.test/pages/${args.subdomain}`, expiresAt: T0 + 7 * 86400_000 }; }, genSubdomain: () => "share-abc123" });
    const out = await share({ id: w.row.id });
    assert.deepEqual(out, { ok: true, url: "https://box.test/pages/share-abc123", expiresAt: T0 + 7 * 86400_000 });
    assert.equal(calls.length, 1);
    assert.deepEqual({ ...calls[0][0], filePath: undefined }, { subdomain: "share-abc123", filePath: undefined, ttlHours: 168 });
    assert.match(calls[0][0].filePath, /manta-share-[^/]+\/index\.html$/);
    assert.equal(SHARE_TTL_HOURS, 168);
    assert.equal(calls[0][1].baseUrl, "https://box.test");
  } finally { w.close(); }
});

test("Share through the real hosted pages: the page is served at /pages/<sub> with the page's own bytes and expires in 7 days (serve_page's own 24 h default is not touched)", async () => {
  const w = world();
  try {
    await w.ready();
    const before = Date.now();
    const share = createPageShare({ book: w.book, store: w.store, baseUrl: () => "https://box.test" });
    const out = await share({ id: w.row.id });
    assert.match(out.url, /^https:\/\/box\.test\/pages\/share-[0-9a-f]{16}$/);
    const sub = out.url.split("/").pop();
    assert.equal((await readPage(sub)).html.toString("utf8"), "<html><body>the page</body></html>");
    assert.ok(Math.abs(out.expiresAt - (before + 7 * 86400_000)) < 60_000);
    assert.equal(resolveExpiresAt(undefined, 0).expiresAt, 24 * 3600_000, "the default of serve_page is still 24 h");
    const again = await share({ id: w.row.id });
    assert.notEqual(again.url, out.url, "each press is its own link");
  } finally { w.close(); }
});

test("Share publishes the bytes the hardened store read returned, from a private scratch copy, never the store's own path: a store file swapped for a link to a secret after the check changes nothing, and a link planted in the store is no page", async () => {
  const w = world();
  try {
    await w.ready();
    const secret = join(w.dir, "secret.html");
    writeFileSync(secret, "<p>SECRET</p>");
    // the store is read once; the moment after, its file is swapped for a link to the secret
    const swapping = { ...w.store, read: async (id) => { const bytes = await w.store.read(id); rmSync(w.store.file(id)); symlinkSync(secret, w.store.file(id)); return bytes; } };
    const seen = [];
    const share = createPageShare({ book: w.book, store: swapping, baseUrl: () => "https://box.test", registerPage: async (a, d) => { seen.push([a.filePath, readFileSync(a.filePath, "utf8")]); return { ok: true, url: `https://box.test/pages/${a.subdomain}`, expiresAt: 1 }; }, genSubdomain: () => "share-aaaa" });
    await share({ id: w.row.id });
    assert.deepEqual(seen.map((x) => x[1]), ["<html><body>the page</body></html>"], "the verified bytes, not what the path says now");
    assert.notEqual(seen[0][0], w.store.file(w.pageId), "a scratch file, not the store's path");
    assert.ok(!existsSync(seen[0][0]) && !existsSync(dirname(seen[0][0])), "and it is gone afterwards");
    // through the real hosted pages too: what is served is the verified page, not the secret
    const w2 = world();
    try {
      await w2.ready();
      writeFileSync(join(w2.dir, "secret.html"), "<p>SECRET</p>");
      const swap2 = { ...w2.store, read: async (id) => { const b = await w2.store.read(id); rmSync(w2.store.file(id)); symlinkSync(join(w2.dir, "secret.html"), w2.store.file(id)); return b; } };
      const out = await createPageShare({ book: w2.book, store: swap2, baseUrl: () => "https://box.test" })({ id: w2.row.id });
      assert.equal((await readPage(out.url.split("/").pop())).html.toString("utf8"), "<html><body>the page</body></html>");
    } finally { w2.close(); }
    // the store file swapped for a link to the secret between the availability check and the read: the hardened read refuses it, nothing is published
    const w4 = world();
    try {
      await w4.ready();
      writeFileSync(join(w4.dir, "secret.html"), "<p>SECRET</p>");
      const lateSwap = { ...w4.book, get: async (a) => { const got = await w4.book.get(a); rmSync(w4.store.file(w4.pageId)); symlinkSync(join(w4.dir, "secret.html"), w4.store.file(w4.pageId)); return got; } };
      await assert.rejects(createPageShare({ book: lateSwap, store: w4.store, baseUrl: () => "https://box.test", registerPage: async () => { throw new Error("must not publish"); } })({ id: w4.row.id }), (e) => e.rpcStatus === 404);
    } finally { w4.close(); }
    // a link planted in the store (before the share) is no page
    const w3 = world();
    try {
      await w3.ready();
      rmSync(w3.store.file(w3.pageId));
      symlinkSync(secret, w3.store.file(w3.pageId));
      await assert.rejects(createPageShare({ book: w3.book, store: w3.store, baseUrl: () => "https://box.test", registerPage: async () => { throw new Error("must not publish"); } })({ id: w3.row.id }), (e) => e.rpcStatus === 404);
    } finally { w3.close(); }
  } finally { w.close(); }
});

test("Share says why when it can't: a box with no public address (the hosted pages' own sentence), a page whose file is gone, an artifact that is not a page", async () => {
  const w = world();
  try {
    const share = createPageShare({ book: w.book, store: w.store, baseUrl: () => "" });
    await assert.rejects(share({ id: w.row.id }), (e) => e instanceof ArtifactError && e.rpcStatus === 404 && /isn’t there any more/.test(e.message));
    await w.ready();
    await assert.rejects(share({ id: w.row.id }), (e) => e instanceof ArtifactError && e.rpcStatus === 409 && /no published public hostname/.test(e.message));
    const file = w.book.record(input()).row;
    await assert.rejects(share({ id: file.id }), /not a page/);
  } finally { w.close(); }
});

test("Share records the public link as a link artifact the way serve_page does: the page's project and task, the version it copies, the address and its expiry; not Ready, and a failure to record never takes the link away", async () => {
  const w = world({ rowOver: { jobId: "job_7", sessionId: "ses_made" } });
  try {
    await w.ready();
    const warnings = [];
    const mk = (book) => createPageShare({ book, store: w.store, baseUrl: () => "https://box.test", now: () => T0, warn: (...a) => warnings.push(a.join(" ")),
      registerPage: async (a) => ({ ok: true, url: `https://box.test/pages/${a.subdomain}`, expiresAt: T0 + 7 * 86400_000 }), genSubdomain: () => "share-abc123" });
    const out = await mk(w.book)({ id: w.row.id });
    const links = w.book.all({ kinds: ["link"] }).rows;
    assert.equal(links.length, 1);
    const [link] = links;
    assert.deepEqual([link.kind, link.source, link.project, link.title, link.url, link.expiresAt, link.ready, link.jobId, link.sessionId, link.agent],
      ["link", "serve_page", "envie", "Onboarding (v1, public link)", out.url, T0 + 7 * 86400_000, false, "job_7", "ses_made", "product-designer"]);
    assert.equal(w.book.ready({}).rows.some((r) => r.id === link.id), false, "the person made it a moment ago: not Ready");
    assert.equal(w.book.all({ kinds: ["page"] }).rows.length, 1, "the page itself is still the one current page (the link did not supersede it)");
    // a second press is a second link (its own address)
    await createPageShare({ book: w.book, store: w.store, baseUrl: () => "https://box.test", now: () => T0, registerPage: async (a) => ({ ok: true, url: `https://box.test/pages/${a.subdomain}`, expiresAt: 1 }), genSubdomain: () => "share-def456" })({ id: w.row.id });
    assert.equal(w.book.all({ kinds: ["link"] }).rows.length, 2);
    // recording fails: the link exists and is handed over, the failure is logged
    const broken = { ...w.book, record: () => { throw new Error("database is locked"); } };
    const again = await mk(broken)({ id: w.row.id });
    assert.equal(again.ok, true);
    assert.match(warnings.join("\n"), /couldn't record the shared link: database is locked/);
  } finally { w.close(); }
});

// ---- where feedback goes -------------------------------------------------------------------------------------------------------------------------------
const delegateOf = (jobs, sent = []) => ({
  getJob: async (id) => jobs[id] ?? null, rootJobOf: (job) => job.rootJobId ?? job.id,
  deliverToTask: async (root, text, o) => { sent.push([root, text, o]); return jobs.__result ?? { delivery: "steer" }; },
});

test("a page made by a task: its feedback goes to that task, steered while it runs and as a new round once it has finished; the answer says who and which task", async () => {
  const w = world({ rowOver: { jobId: "job_2" } });
  try {
    const sent = [];
    const jobs = { job_2: { id: "job_2", rootJobId: "job_1", status: "running" } };
    const fb = createPageFeedback({ book: w.book, delegate: delegateOf(jobs, sent) });
    assert.deepEqual(await fb.feedbackTarget({ id: w.row.id }), { to: "task", running: true, agent: "product-designer", agentName: "Product designer", number: null, project: "envie" });
    jobs.job_2.status = "done";
    assert.equal((await fb.feedbackTarget({ id: w.row.id })).running, false);
    const msg = `msg_${"a".repeat(32)}`;
    const out = await fb.sendFeedback({ id: w.row.id, text: "Make the headline shorter", messageId: msg });
    assert.deepEqual(sent, [["job_1", "Make the headline shorter", { messageID: msg }]], "to the task's ROOT, the way an answer is delivered");
    assert.deepEqual(out, { ok: true, delivery: "steer", agent: "product-designer", agentName: "Product designer", number: null });
  } finally { w.close(); }
});

test("a routine's page goes to the project chat, a page made in a conversation goes to that conversation", async () => {
  const w = world({ rowOver: { jobId: "job_r" } });
  const c = world({ rowOver: { sessionId: "ses_chat" } });
  try {
    const fbR = createPageFeedback({ book: w.book, delegate: delegateOf({ job_r: { id: "job_r", routine: { routineId: "r1", runId: "run1" }, status: "done" } }) });
    const to = await fbR.feedbackTarget({ id: w.row.id });
    assert.equal(to.to, "project"); assert.equal(to.project, "envie");
    await assert.rejects(fbR.sendFeedback({ id: w.row.id, text: "x" }), /goes to a conversation, not a task/);
    const fbC = createPageFeedback({ book: c.book, delegate: delegateOf({}) });
    assert.deepEqual(await fbC.feedbackTarget({ id: c.row.id }), { to: "chat", sessionId: "ses_chat", agent: "product-designer", agentName: "Product designer", number: null, project: "envie" });
  } finally { w.close(); c.close(); }
});

test("feedback sent while the task's result is still being delivered is refused: nothing keeps the words to send them later", async () => {
  const jobs = [{ id: "job_1", childSessionID: "ses_child", parentSessionID: "ses_parent", status: "done", completionDelivery: "pending" }];
  const store = { load: async () => structuredClone(jobs), save: async (next) => void jobs.splice(0, jobs.length, ...next) };
  const w = world({ rowOver: { jobId: "job_1" } });
  try {
    const delegate = { getJob: async () => jobs[0], rootJobOf: (j) => j.id, deliverToTask: (root, text, o) => deliverToTask(root, text, o, store) };
    await assert.rejects(createPageFeedback({ book: w.book, delegate }).sendFeedback({ id: w.row.id, text: "Shorter" }), (e) => e.rpcStatus === 409 && /still being delivered/.test(e.message));
  } finally { w.close(); }
});

test("feedback sent just as the task's round ends is refused: nothing keeps the words to send them later", async () => {
  const jobs = [{ id: "job_1", childSessionID: "ses_child", parentSessionID: "ses_parent", status: "running", ending: true }];
  const store = { load: async () => structuredClone(jobs), save: async (next) => void jobs.splice(0, jobs.length, ...next) };
  const w = world({ rowOver: { jobId: "job_1" } });
  try {
    const delegate = { getJob: async () => jobs[0], rootJobOf: (j) => j.id, deliverToTask: (root, text, o) => deliverToTask(root, text, o, store) };
    await assert.rejects(createPageFeedback({ book: w.book, delegate }).sendFeedback({ id: w.row.id, text: "Shorter" }), (e) => e.rpcStatus === 409 && /finishing a round/.test(e.message));
    assert.equal(jobs[0].continueAfter, undefined);
  } finally { w.close(); }
});

test("feedback that can't go anywhere says so: a vanished task, a page with no producer, a refused delivery, empty or oversized words, a bad message id, an artifact that is not a page", async () => {
  const w = world({ rowOver: { jobId: "job_gone" } });
  const n = world();
  try {
    const fb = createPageFeedback({ book: w.book, delegate: delegateOf({ job_ok: { id: "job_ok", status: "done" } }) });
    await assert.rejects(fb.feedbackTarget({ id: w.row.id }), (e) => e.rpcStatus === 409 && /task that made this page is gone/.test(e.message));
    await assert.rejects(createPageFeedback({ book: n.book, delegate: null }).feedbackTarget({ id: n.row.id }), (e) => e.rpcStatus === 409 && /doesn’t say who made it/.test(e.message));
    const ok = world({ rowOver: { jobId: "job_ok" } });
    try {
      const sent = [];
      const refused = createPageFeedback({ book: ok.book, delegate: { ...delegateOf({ job_ok: { id: "job_ok", status: "done" }, __result: { error: "The task is paused." } }, sent) } });
      await assert.rejects(refused.sendFeedback({ id: ok.row.id, text: "hi" }), (e) => e.rpcStatus === 409 && e.message === "The task is paused.");
      const fb2 = createPageFeedback({ book: ok.book, delegate: delegateOf({ job_ok: { id: "job_ok", status: "done" } }, sent) });
      await assert.rejects(fb2.sendFeedback({ id: ok.row.id, text: "   " }), /Write something/);
      await assert.rejects(fb2.sendFeedback({ id: ok.row.id, text: "x".repeat(20_001) }), /too long/);
      await assert.rejects(fb2.sendFeedback({ id: ok.row.id, text: "x", messageId: "nope" }), /Invalid message id/);
      assert.equal(sent.length, 1, "only the refused delivery reached the task engine");
      const file = ok.book.record(input()).row;
      await assert.rejects(fb2.feedbackTarget({ id: file.id }), /Only a page takes feedback/);
    } finally { ok.close(); }
  } finally { w.close(); n.close(); }
});

// ---- the channels ---------------------------------------------------------------------------------------------------------------------------------------
test("the three page channels are on the rpc surface; without the page tools wired they answer 503 and never throw a TypeError", async () => {
  const w = world({ rowOver: { jobId: "job_1" } });
  try {
    await w.ready();
    const off = buildArtifactHandlers(w.book);
    for (const ch of ["artifacts:share-page", "artifacts:feedback-target", "artifacts:send-feedback"]) {
      await assert.rejects(dispatch(off, ch, [{ id: w.row.id }]), (e) => e.rpcStatus === 503, ch);
    }
    const sent = [];
    const pages = { share: createPageShare({ book: w.book, store: w.store, baseUrl: () => "https://box.test", registerPage: async (a) => ({ ok: true, url: `https://box.test/pages/${a.subdomain}`, expiresAt: 5 }) }),
      ...createPageFeedback({ book: w.book, delegate: delegateOf({ job_1: { id: "job_1", status: "done" } }, sent) }) };
    const on = buildArtifactHandlers(w.book, { pages });
    assert.equal((await dispatch(on, "artifacts:share-page", [{ id: w.row.id }])).ok, true);
    assert.equal((await dispatch(on, "artifacts:feedback-target", [{ id: w.row.id }])).to, "task");
    assert.equal((await dispatch(on, "artifacts:send-feedback", [{ id: w.row.id, text: "hello", messageId: `msg_${"b".repeat(32)}` }])).ok, true);
    assert.equal(sent[0][1], "hello");
  } finally { w.close(); }
});

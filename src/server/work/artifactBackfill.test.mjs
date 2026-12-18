import { test } from "node:test";
import assert from "node:assert/strict";
import { openFixture } from "./artifactFixture.mjs";
import { createRunLookup } from "./runLookup.mjs";
import { backfillArtifacts, BACKFILL_KEY } from "./artifactBackfill.mjs";

const T0 = 1_800_000_000_000;
const DAY = 86_400_000;

function setup(fx, over = {}) {
  fx.attempt({ session: "ses_a", project: "envie" }); // bound through the request store
  const files = [
    { name: "a1.csv", path: "/ob/ses_a/a1.csv", size: 10, sessionID: "ses_a", mtime: T0 - 1 * DAY, expiresAt: T0 + 6 * DAY, announce: false },
    { name: "b1.png", path: "/ob/ses_b/b1.png", size: 20, sessionID: "ses_b", mtime: T0 - 6 * DAY, expiresAt: null, announce: true },
    { name: "old.csv", path: "/ob/ses_a/old.csv", size: 5, sessionID: "ses_a", mtime: T0 - 8 * DAY, expiresAt: null, announce: false },
    { name: "lost.txt", path: "/ob/ses_c/lost.txt", size: 1, sessionID: "ses_c", mtime: T0 - 2 * DAY, expiresAt: null, announce: false },
  ];
  const pages = [
    { id: "pg1", subdomain: "mock", sessionID: "ses_a", createdAt: T0 - 3 * DAY, expiresAt: null },
    { id: "pg2", subdomain: "stale", sessionID: "ses_a", createdAt: T0 - 10 * DAY, expiresAt: null },
    { id: "pg3", subdomain: "gone", sessionID: "ses_a", createdAt: T0 - 2 * DAY, expiresAt: T0 - DAY },
  ];
  return { book: fx.book, runs: createRunLookup({ handle: fx.handle }), now: () => T0, warn: () => {},
    listFiles: async () => files, loadPages: () => pages, pageUrl: (s) => `https://box.test/pages/${s}/`,
    projectOfSession: async (sid) => (sid === "ses_b" ? "ronda" : null), ...over };
}

test("A2.9 the backfill takes only the last 7 days, marks everything seen, and leaves Ready at 0", async () => {
  const fx = openFixture({ now: () => T0 });
  try {
    const out = await backfillArtifacts(setup(fx));
    assert.equal(out.status, "done");
    assert.deepEqual(out.created, { file: 2, link: 1 }, "a1.csv, b1.png and the page 'mock'; not the 8- and 10-day-old ones, not the expired page");
    assert.deepEqual(out.skipped, { noProject: 1, existing: 0 }, "ses_c has no project");
    const rows = fx.book.all({ limit: 100 }).rows;
    assert.equal(rows.length, 3);
    assert.ok(rows.every((r) => r.seenAt != null && r.ready === false && r.source === "backfill"));
    assert.equal(fx.book.ready().counts.total, 0);
    assert.deepEqual(rows.map((r) => [r.title, r.project]).sort(), [["a1.csv", "envie"], ["b1.png", "ronda"], ["mock", "envie"]]);
    assert.equal(rows.find((r) => r.title === "a1.csv").createdAt, T0 - DAY, "its own time, so the tab shows when it was made");
    assert.equal(rows.find((r) => r.kind === "link").url, "https://box.test/pages/mock/");
    assert.ok(fx.book.meta.get(BACKFILL_KEY));
  } finally { fx.close(); }
});

test("A2.9 the backfill runs once: a second run changes nothing", async () => {
  const fx = openFixture({ now: () => T0 });
  try {
    const deps = setup(fx);
    await backfillArtifacts(deps);
    const again = await backfillArtifacts(deps);
    assert.equal(again.status, "already-done");
    assert.deepEqual(again.created, { file: 0, link: 0 });
    assert.equal(fx.book.all({ limit: 100 }).rows.length, 3);
  } finally { fx.close(); }
});

test("a dry run counts what it would create and writes nothing", async () => {
  const fx = openFixture({ now: () => T0 });
  try {
    const out = await backfillArtifacts({ ...setup(fx), dryRun: true });
    assert.deepEqual(out.created, { file: 2, link: 1 });
    assert.equal(fx.book.all({}).rows.length, 0);
    assert.equal(fx.book.meta.get(BACKFILL_KEY), null);
  } finally { fx.close(); }
});

test("without the box's public address the page rows wait; nothing is half-marked done", async () => {
  const fx = openFixture({ now: () => T0 });
  try {
    const out = await backfillArtifacts({ ...setup(fx), pageUrl: () => null });
    assert.equal(out.status, "deferred");
    assert.equal(fx.book.all({}).rows.length, 0);
    assert.equal(fx.book.meta.get(BACKFILL_KEY), null);
  } finally { fx.close(); }
});

test("a session that couldn't be looked up is asked again; the marker waits, and the rows already made are not doubled", async () => {
  const fx = openFixture({ now: () => T0 });
  try {
    const warnings = [];
    let down = true;
    const deps = setup(fx, { warn: (...a) => warnings.push(a.join(" ")), projectOfSession: async (sid) => { if (down) throw new Error("opencode is down"); return sid === "ses_b" ? "ronda" : null; } });
    const first = await backfillArtifacts(deps);
    assert.equal(first.status, "deferred");
    assert.equal(fx.book.meta.get(BACKFILL_KEY), null);
    assert.match(warnings.join("\n"), /opencode is down/);
    down = false;
    const second = await backfillArtifacts(deps);
    assert.equal(second.status, "done");
    assert.equal(fx.book.all({ limit: 100 }).rows.length, 3, "three rows in all, none twice");
  } finally { fx.close(); }
});

test("the session's delivery receipt gives the backfilled artifact its request and its receipt id", async () => {
  const fx = openFixture({ now: () => T0 });
  try {
    const enr = fx.enroll({ session: "ses_lead", project: "envie" }); // a chat Manta leads: no attempt, so no request through the run
    const receipt = (id, kind, label, requestId) => fx.handle.run("INSERT INTO request_receipt VALUES (?,?,?,?,?,?,?)", id, `pk_${id}`, "h", enr, requestId, 1,
      JSON.stringify({ id, kind, label, producer: { sessionId: "ses_lead", messageId: "m1", callId: `c_${id}` } }));
    receipt("rcpt_f", "file", "a1.csv", "req_ask"); receipt("rcpt_p", "page", "mock.html", null); receipt("rcpt_other", "file", "other.csv", "req_other");
    const deps = setup(fx, {
      listFiles: async () => [{ name: "a1.csv", path: "/ob/ses_lead/a1.csv", size: 1, sessionID: "ses_lead", mtime: T0 - DAY, messageID: "m1", announce: false }],
      loadPages: () => [{ id: "pg", subdomain: "mock", filePath: "/w/mock.html", sessionID: "ses_lead", createdAt: T0 - DAY, expiresAt: null }],
    });
    await backfillArtifacts(deps);
    const rows = Object.fromEntries(fx.handle.all("SELECT kind, request_id, for_user, payload FROM artifact").map((r) => [r.kind, r]));
    assert.equal(rows.file.request_id, "req_ask");
    assert.equal(JSON.parse(rows.file.payload).receiptId, "rcpt_f");
    assert.equal(rows.file.for_user, 1, "tied to a request");
    assert.equal(rows.link.request_id, null, "a receipt not bound to a request names none");
    assert.equal(JSON.parse(rows.link.payload).receiptId, "rcpt_p");
  } finally { fx.close(); }
});

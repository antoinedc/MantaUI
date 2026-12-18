import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { openFixture } from "./artifactFixture.mjs";
import { createRunLookup } from "./runLookup.mjs";
import { createArtifactRecorder, forUserOf, turnFromMessage } from "./artifactRecorder.mjs";
import { createArtifactToolRoutes } from "../requests/artifactToolRoutes.mjs";

const T0 = 1_800_000_000_000;

function recorderFor(fx, { turn = { byPerson: false, agent: "dev", model: "anthropic/claude-sonnet-5-5" }, project = null } = {}) {
  return createArtifactRecorder({
    book: fx.book, runs: createRunLookup({ handle: fx.handle }), now: () => T0, warn: () => {},
    turnOf: async () => turn, projectOfSession: async () => project,
  });
}
const fileRow = (name = "report.csv") => ({ path: `/box/outbox/ses/${name}`, name, size: 12, sessionID: "ses", mtime: T0, expiresAt: T0 + 7 * 86400_000, announce: false });

// ---- A2.1 / A2.2 through the real tool entry points ------------------------------------------------------------------------------------------
function makeRoutes({ recorder, pushFile, pages }) {
  const sent = [];
  const handler = createArtifactToolRoutes({
    deliveryCapture: null, readJsonBody: async (req) => req.body, getBaseUrl: () => "https://box.test", publish: () => {},
    respondJson: (_res, status, body) => sent.push(JSON.stringify([status, body])), pushFile, pages, recorder,
  });
  const start = (method, path, body) => handler({ method, body }, {}, new URL(path, "https://x.test"));
  // `run` waits for the artifact record to settle too (it is written after the answer); `start` returns when the answer is out
  return { sent, start, idle: () => handler.idle(), run: async (...a) => { await start(...a); await handler.idle(); } };
}
const okPush = async (path, sessionID) => ({ ok: true, row: { ...fileRow(), path, sessionID } });
const okPages = () => ({ registerPage: async ({ subdomain }) => ({ ok: true, url: `https://box.test/pages/${subdomain}/`, subdomain, expiresAt: T0 + 3600_000 }), listPages: () => [], unregisterPage: async () => ({ deleted: true }) });

test("A2.1 send_file and serve_page each create one row through the tool routes; a retried call with the same ids creates none", async () => {
  const fx = openFixture({ now: () => T0 });
  try {
    fx.enroll({ session: "ses", project: "envie" });
    const html = join(fx.dir, "mock.html"); writeFileSync(html, "<html><head><title> The  Mockup </title></head></html>");
    const { run } = makeRoutes({ recorder: recorderFor(fx), pushFile: okPush, pages: okPages() });
    const fileBody = { filePath: "/w/report.csv", sessionID: "ses", messageID: "m1", callID: "c1" };
    const pageBody = { subdomain: "mock", filePath: html, sessionID: "ses", messageID: "m2", callID: "c2" };
    await run("POST", "/api/outbox/push", fileBody);
    await run("POST", "/api/serve-page", pageBody);
    let rows = fx.book.all({}).rows;
    assert.equal(rows.length, 2);
    const file = rows.find((r) => r.kind === "file"), page = rows.find((r) => r.kind === "link");
    assert.equal(file.source, "send_file"); assert.equal(file.project, "envie"); assert.equal(file.title, "report.csv");
    assert.equal(file.expiresAt, T0 + 7 * 86400_000);
    assert.equal(page.source, "serve_page"); assert.equal(page.url, "https://box.test/pages/mock/"); assert.equal(page.title, "The Mockup");
    // the same tool calls again (a retry): nothing new
    await run("POST", "/api/outbox/push", fileBody);
    await run("POST", "/api/serve-page", pageBody);
    assert.equal(fx.book.all({}).rows.length, 2);
    // a different call is a different artifact
    await run("POST", "/api/outbox/push", { ...fileBody, callID: "c3" });
    assert.equal(fx.book.all({ includeOlder: true }).rows.length, 3);
    assert.equal(fx.book.all({}).rows.length, 2, "the new version of report.csv supersedes the old");
  } finally { fx.close(); }
});

test("the tool answers first: a slow recorder never holds the answer, and the row follows", async () => {
  const fx = openFixture({ now: () => T0 });
  try {
    fx.enroll({ session: "ses", project: "envie" });
    let release; const gate = new Promise((r) => { release = r; });
    const real = recorderFor(fx);
    const slow = { file: async (a) => { await gate; return real.file(a); }, page: real.page };
    const { start, idle, sent } = makeRoutes({ recorder: slow, pushFile: okPush, pages: okPages() });
    const outcome = await Promise.race([start("POST", "/api/outbox/push", { filePath: "/w/a.csv", sessionID: "ses", messageID: "m", callID: "c" }).then(() => "answered"), new Promise((r) => setTimeout(() => r("blocked on the recorder"), 500))]);
    assert.equal(outcome, "answered");
    assert.equal(sent.length, 1);
    assert.equal(fx.book.all({}).rows.length, 0, "not recorded yet");
    release(); await idle();
    assert.equal(fx.book.all({}).rows.length, 1);
  } finally { fx.close(); }
});

test("the captured receipt id goes into the artifact's payload and never into the tool's answer", async () => {
  const fx = openFixture({ now: () => T0 });
  try {
    fx.enroll({ session: "ses", project: "envie" });
    const { run, sent } = makeRoutes({ recorder: recorderFor(fx), pushFile: async (path, sessionID) => ({ ...(await okPush(path, sessionID)), receiptId: "rcpt_f" }),
      pages: { ...okPages(), registerPage: async ({ subdomain }) => ({ ok: true, url: `https://box.test/pages/${subdomain}/`, subdomain, expiresAt: null, receiptId: "rcpt_p" }) } });
    await run("POST", "/api/outbox/push", { filePath: "/w/a.csv", sessionID: "ses", messageID: "m", callID: "c" });
    await run("POST", "/api/serve-page", { subdomain: "mock", filePath: "/w/a.html", sessionID: "ses", messageID: "m2", callID: "c2" });
    const payloads = fx.handle.all("SELECT kind, payload FROM artifact ORDER BY kind").map((r) => [r.kind, JSON.parse(r.payload).receiptId]);
    assert.deepEqual(payloads, [["file", "rcpt_f"], ["link", "rcpt_p"]]);
    assert.ok(sent.every((b) => !b.includes("rcpt_")), "the answer is what it always was");
  } finally { fx.close(); }
});

test("a failed tool call records nothing", async () => {
  const fx = openFixture({ now: () => T0 });
  try {
    fx.enroll({ session: "ses", project: "envie" });
    const { run } = makeRoutes({ recorder: recorderFor(fx), pushFile: async () => ({ ok: false, error: "nope" }), pages: { registerPage: async () => ({ ok: false, error: "bad" }) } });
    await run("POST", "/api/outbox/push", { filePath: "/x", sessionID: "ses", messageID: "m", callID: "c" });
    await run("POST", "/api/serve-page", { subdomain: "x", filePath: "/x", sessionID: "ses", messageID: "m", callID: "c" });
    assert.equal(fx.book.all({}).rows.length, 0);
  } finally { fx.close(); }
});

test("A2.2 the tool's answer is byte-identical with the artifact writer throwing", async () => {
  const fx = openFixture({ now: () => T0 });
  try {
    const bodies = { file: { filePath: "/w/a.csv", sessionID: "ses", messageID: "m", callID: "c" }, page: { subdomain: "mock", filePath: "/w/a.html", sessionID: "ses", messageID: "m", callID: "c" } };
    const answers = async (recorder) => {
      const { run, sent } = makeRoutes({ recorder, pushFile: okPush, pages: okPages() });
      await run("POST", "/api/outbox/push", bodies.file);
      await run("POST", "/api/serve-page", bodies.page);
      return sent;
    };
    const throwing = { file: async () => { throw new Error("db is locked"); }, page: () => { throw new Error("boom"); } };
    const warn = console.warn; console.warn = () => {};
    let withThrow;
    try { withThrow = await answers(throwing); } finally { console.warn = warn; }
    assert.deepEqual(withThrow, await answers(null));
    assert.equal(withThrow.length, 2);
    assert.match(withThrow[0], /^\[200,/);
  } finally { fx.close(); }
});

// ---- A2.3: for_user follows the four rules, each with a negative --------------------------------------------------------------------------------
test("A2.3 forUserOf: each rule says yes on its own and no when absent", () => {
  assert.equal(forUserOf({ source: "send_file", requestLinked: true }), true, "(a) tied to a request");
  assert.equal(forUserOf({ source: "send_file", requestLinked: false }), false, "(a) not tied");
  assert.equal(forUserOf({ source: "serve_page", answersPerson: true }), true, "(b) a reply to a person");
  assert.equal(forUserOf({ source: "serve_page", answersPerson: false }), false, "(b) a turn no person asked for");
  assert.equal(forUserOf({ source: "send_file", notify: true }), true, "(c) notify");
  assert.equal(forUserOf({ source: "send_file", notify: false }), false, "(c) no notify");
  assert.equal(forUserOf({ source: "deliver" }), true, "(d) deliver defaults to for the user");
  assert.equal(forUserOf({ source: "deliver", forUser: true }), true);
  assert.equal(forUserOf({ source: "deliver", forUser: false, requestLinked: true, answersPerson: true, notify: true }), false, "(d) for_user:false is never Ready");
});

test("A2.3 the recorder applies the rules to a real producing session", async () => {
  const fx = openFixture({ now: () => T0 });
  try {
    // (a) a run started for a request
    fx.attempt({ session: "ses_req", project: "envie" });
    // a run on an item nobody asked for
    const item = fx.addItem({ project: "envie" }); fx.dispatch({ itemId: item, session: "ses_plain", jobId: "job_plain" });
    // a chat Manta leads
    fx.enroll({ session: "ses_lead", project: "ronda" });
    const person = recorderFor(fx, { turn: { byPerson: true, agent: "manta", model: "anthropic/claude-opus-5" } });
    const nobody = recorderFor(fx, { turn: { byPerson: false, agent: "dev", model: null } });
    const rec = async (r, sessionID, extra = {}) => r.file({ sessionID, messageID: `m_${sessionID}_${Math.random()}`, callID: "c", row: { ...fileRow(`f_${sessionID}_${Math.random()}.txt`), sessionID }, ...extra });
    const readyOf = async (r, sessionID, extra) => (await rec(r, sessionID, extra)).row.ready;

    assert.equal(await readyOf(nobody, "ses_req"), true, "(a) tied to a request");
    assert.equal(await readyOf(nobody, "ses_plain"), false, "(a) negative: an item no request made");
    assert.equal(await readyOf(person, "ses_lead"), true, "(b) a lead's reply to a person");
    assert.equal(await readyOf(nobody, "ses_lead"), false, "(b) negative: a turn no person typed");
    assert.equal(await readyOf(nobody, "ses_plain", { notify: true }), true, "(c) send_file with notify");
    assert.equal(await readyOf(nobody, "ses_plain", { notify: false }), false, "(c) negative: without notify");

    const lead = (await rec(person, "ses_lead")).row;
    assert.deepEqual([lead.project, lead.agent, lead.model, lead.itemId], ["ronda", "manta", "anthropic/claude-opus-5", undefined]);
    const run = (await rec(nobody, "ses_plain")).row;
    assert.equal(run.itemId, item);
    assert.equal(run.number > 0, true);
    assert.equal(fx.book.ready().counts.total, 4, "the four rows that said yes");
  } finally { fx.close(); }
});

test("a session of no project records nothing; an unknown session is placed by its folder", async () => {
  const fx = openFixture({ now: () => T0 });
  try {
    const none = recorderFor(fx, { project: null });
    assert.equal(await none.file({ sessionID: "ses_x", messageID: "m", callID: "c", row: fileRow() }), null);
    assert.equal(fx.book.all({}).rows.length, 0);
    const placed = recorderFor(fx, { project: "capo" });
    const out = await placed.file({ sessionID: "ses_x", messageID: "m", callID: "c", row: fileRow() });
    assert.equal(out.row.project, "capo");
  } finally { fx.close(); }
});

test("when the producing message can't be read the artifact is still recorded, without the rules that needed it", async () => {
  const fx = openFixture({ now: () => T0 });
  try {
    fx.attempt({ session: "ses_req", project: "envie" });
    const warnings = [];
    const rec = createArtifactRecorder({ book: fx.book, runs: createRunLookup({ handle: fx.handle }), now: () => T0, warn: (...a) => warnings.push(a.join(" ")),
      turnOf: async () => { throw new Error("opencode is down"); }, projectOfSession: async () => null });
    const out = await rec.file({ sessionID: "ses_req", messageID: "m", callID: "c", row: fileRow() });
    assert.equal(out.row.ready, true, "rule (a) needs no message");
    assert.match(warnings.join("\n"), /couldn't read the producing message: opencode is down/);
  } finally { fx.close(); }
});

test("turnFromMessage reads who the turn answers, the agent and the model", async () => {
  const isUserAuthored = (id, { sessionID }) => id === "msg_user" && sessionID === "ses";
  assert.deepEqual(await turnFromMessage({ info: { parentID: "msg_user", agent: "manta", providerID: "anthropic", modelID: "claude-opus-5" } }, { sessionID: "ses", isUserAuthored }),
    { byPerson: true, agent: "manta", model: "anthropic/claude-opus-5" });
  assert.deepEqual(await turnFromMessage({ info: { parentID: "msg_sched" } }, { sessionID: "ses", isUserAuthored }), { byPerson: false, agent: null, model: null });
  assert.equal(await turnFromMessage(null, { sessionID: "ses", isUserAuthored }), null);
});

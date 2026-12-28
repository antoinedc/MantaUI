import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { MAX_TRIAL_MS, WITHHELD_MESSAGE, activeTrial, armOf, createNotesTrial, trialFile } from "./notesTrial.mjs";
import { createKnowledgeEngine } from "./engine.mjs";
import { handleKnowledgeRoute } from "./routes.mjs";
import { RULES_HEADER, NOTES_HEADER } from "./briefing.mjs";
import { createCorrectionDetector } from "./corrections.mjs";
import { openState } from "./state.mjs";
import { execGitRunner, fakeBackgroundBudget, makeRepo, memState, tmpDir } from "./testHelpers.mjs";

const DAY = 24 * 3600 * 1000;
const T = 1_800_000_000_000;
const TRIAL = { id: "t1", startsAt: T, endsAt: T + 14 * DAY };
const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

// worked with `printf %s t1<unit> | sha256sum`: u1 starts 0x34 (even), u3 starts 0x37 (odd)
const NOTES_UNIT = "u1";
const NONE_UNIT = "u3";

async function trialAt(dir, trial = TRIAL) {
  const file = join(dir, "notes-trial.json");
  await writeFile(file, JSON.stringify(trial));
  return file;
}

async function rig({ trial = TRIAL, sessions = {}, path, at = T + 1000 } = {}) {
  const dir = await tmpDir("notes-trial-");
  const file = await trialAt(dir, trial);
  const state = path ? await openState({ path }) : await memState();
  const clock = { t: at };
  const t = createNotesTrial({ db: () => state.db, getSession: async (id) => sessions[id] ?? null, slugOf: () => "alpha", now: () => clock.t, file });
  const rows = () => state.db.prepare("SELECT * FROM notes_trial ORDER BY rowid").all().map((r) => ({ ...r }));
  return { t, state, file, dir, clock, rows };
}

const job = (id, over = {}) => ({ id, rootJobId: id, childSessionID: `ses_${id}`, parentSessionID: "ses_chat", agent: "dev", createdAt: T + 500, startedAt: T + 500, ...over });

test("armOf: the group is the first byte of SHA-256(test id + unit id): even notes, odd none", () => {
  assert.equal(armOf("t1", NOTES_UNIT), "notes");
  assert.equal(armOf("t1", NONE_UNIT), "none");
});

test("armOf splits 10,000 ids half and half, within 2 points", () => {
  let none = 0;
  for (let i = 0; i < 10_000; i++) if (armOf("t1", `itm_${i}`) === "none") none++;
  assert.ok(none >= 4800 && none <= 5200, String(none));
});

test("activeTrial: only a valid file, at most 31 days long, inside its dates", async () => {
  const dir = await tmpDir("notes-trial-");
  const on = async (value, now = T + 1) => activeTrial(now, await trialAt(dir, value));
  assert.equal((await on(TRIAL)).id, "t1");
  assert.equal(await on(TRIAL, T - 1), null);
  assert.equal(await on(TRIAL, TRIAL.endsAt), null);
  assert.equal(await on({ ...TRIAL, endsAt: T + MAX_TRIAL_MS + 1 }), null);
  assert.equal(await on({ ...TRIAL, id: "" }), null);
  assert.equal(await on({ ...TRIAL, startsAt: "now" }), null);
  await writeFile(join(dir, "notes-trial.json"), "{not json");
  assert.equal(activeTrial(T + 1, join(dir, "notes-trial.json")), null);
  assert.equal(activeTrial(T + 1, join(dir, "absent.json")), null);
});

test("a unit keeps its group across a restart, a retry, a resume and a fix round by another agent", async () => {
  const dir = await tmpDir("notes-trial-db-");
  const path = join(dir, "state.sqlite");
  const first = await rig({ path });
  await first.t.roundStarted(job("a", { item: { id: NONE_UNIT } }));
  first.state.close();

  const { t, rows, state } = await rig({ path }); // a restart
  await t.roundStarted(job("b", { item: { id: NONE_UNIT } })); // the tracker's retry: a new task on the same item
  await t.roundStarted(job("a", { item: { id: NONE_UNIT }, childSessionID: "ses_resumed" })); // a resume: a fresh session
  await t.roundStarted(job("c", { continues: "a", rootJobId: "a", agent: "tech-lead", childSessionID: "ses_resumed" })); // no item on this record
  assert.deepEqual(rows().map((r) => [r.job_id, r.unit, r.arm]), [["a", NONE_UNIT, "none"], ["b", NONE_UNIT, "none"], ["c", NONE_UNIT, "none"]]);
  assert.equal(rows()[0].session_id, "ses_resumed");
  assert.equal(await t.withheld("ses_resumed"), true);
  assert.equal(await t.withheld("ses_b"), true);
  state.close();
});

test("a unit that began before the test stays out: earlier item runs, a follow-up of an unrecorded round, a task made before it", async () => {
  const { t, rows } = await rig();
  await t.roundStarted(job("a", { item: { id: "old" } }), { startedBefore: (unit, at) => unit === "old" && at === T });
  await t.roundStarted(job("b", { continues: "gone" }));
  await t.roundStarted(job("c", { askRef: { continues: "gone" } }));
  await t.roundStarted(job("d", { createdAt: T - 1 }));
  assert.deepEqual(rows(), []);
});

test("routines are never assigned; chats never have a row and always get notes", async () => {
  const { t, rows } = await rig({ sessions: { ses_chat: {} } });
  await t.roundStarted(job("a", { routine: { routineId: "r", runId: "1" } }));
  assert.deepEqual(rows(), []);
  assert.equal(await t.withheld("ses_chat"), false);
});

test("withheld covers a task's subagents, and ends by itself at the end date", async () => {
  const { t, clock } = await rig({ sessions: { ses_sub: { parentID: "ses_a" } } });
  await t.roundStarted(job("a", { item: { id: NONE_UNIT } }));
  await t.roundStarted(job("b", { item: { id: NOTES_UNIT } }));
  assert.equal(await t.withheld("ses_a"), true);
  assert.equal(await t.withheld("ses_sub"), true);
  assert.equal(await t.withheld("ses_b"), false);
  clock.t = TRIAL.endsAt;
  assert.equal(await t.withheld("ses_a"), false);
  assert.equal(await t.withheld("ses_sub"), false);
});

test("the end of a round is filled, on the box and a sandbox; an undone launch leaves no row", async () => {
  const { t, rows, clock } = await rig();
  await t.roundStarted(job("a", { item: { id: NONE_UNIT, project: "alpha" } }));
  await t.roundStarted(job("b", { item: { id: NOTES_UNIT }, place: { on: "machine" } }));
  await t.roundStarted(job("c"));
  clock.t = TRIAL.endsAt + DAY; // a round that ends after the test is still recorded
  await t.roundEnded(job("a", { status: "done", finishedAt: T + 9000, jobProgress: { usage: { tokens: 42, costUsd: 1.5 } } }));
  await t.roundEnded(job("b", { status: "failed", finishedAt: T + 7000, place: { on: "machine" }, jobProgress: { usage: { tokens: 7, costUsd: null } } }));
  await t.roundDropped("c");
  assert.deepEqual(
    rows().map(({ job_id, place, slug, ended_at, status, usd, tokens }) => ({ job_id, place, slug, ended_at, status, usd, tokens })),
    [
      { job_id: "a", place: "box", slug: "alpha", ended_at: T + 9000, status: "done", usd: 1.5, tokens: 42 },
      { job_id: "b", place: "sandbox", slug: "alpha", ended_at: T + 7000, status: "failed", usd: null, tokens: 7 },
    ],
  );
});

test("any failure means notes as usual and never throws", async () => {
  const dir = await tmpDir("notes-trial-");
  const file = await trialAt(dir);
  const broken = createNotesTrial({ db: () => { throw new Error("disk full"); }, now: () => T + 1, file });
  await broken.roundStarted(job("a"));
  await broken.roundEnded(job("a", { finishedAt: T + 2 }));
  await broken.roundDropped("a");
  assert.equal(await broken.withheld("ses_a"), false);
  const { t, rows } = await rig();
  await t.roundStarted(job("a"), { startedBefore: () => { throw new Error("no such table"); } });
  assert.deepEqual(rows(), []);
});

// ---- through the engine: what a session is actually given ---------------------------------------

const fakeLint = async () => ({ preset: { meta: { id: "p" } }, lintSource: async () => ({ messages: [] }) });

async function engineRig({ trial } = {}) {
  await rm(trialFile(), { force: true });
  const dir = await tmpDir("notes-trial-engine-");
  const repo = await makeRepo({ remote: "https://github.com/acme/widget.git" });
  const clock = { t: T + 1000 };
  if (trial) {
    await mkdir(join(trialFile(), ".."), { recursive: true });
    await writeFile(trialFile(), JSON.stringify(trial));
  }
  const engine = createKnowledgeEngine({
    backgroundBudget: fakeBackgroundBudget(),
    dir,
    git: execGitRunner(dir),
    config: { get: async () => ({}), update: async () => {} },
    getSession: async () => ({ directory: repo }),
    loadLint: fakeLint,
    secretValues: () => [],
    projectRules: async () => ["Use pnpm"],
    maintenanceMs: 3_600_000,
    listSessionsPage: async () => [],
    now: () => clock.t,
    log: () => {},
  });
  await engine.start();
  for (const id of ["ses_a", "ses_b", "ses_chat"]) await engine.pinSession({ sessionID: id, directory: repo });
  const slug = engine.sessionMap.get("ses_a").slug;
  await engine.store.commit({ path: `projects/${slug}/runbooks/deploy.md`, content: "---\ntitle: Deploy\n---\nTag the release and push the tag.\n", message: "Add deploy" });
  await engine.refreshDerived();
  await engine.notesTrial.roundStarted(job("a", { item: { id: NONE_UNIT } }));
  await engine.notesTrial.roundStarted(job("b", { item: { id: NOTES_UNIT } }));
  const get = async (url, offBox = false) => {
    let out;
    await handleKnowledgeRoute({ engine, req: { method: "GET" }, res: {}, path: new URL(url, "http://x").pathname, url: new URL(url, "http://x"), readJsonBody: async () => ({}), respondJson: (_res, status, body) => (out = { status, body }), offBox });
    return out;
  };
  const brief = async (sid, offBox) => (await get(`/api/knowledge/briefing?sessionID=${sid}&assistantMessages=0`, offBox)).body.text;
  const search = (sid, offBox) => get(`/api/knowledge/search?sessionID=${sid}&query=release&sources=wiki`, offBox);
  const read = (sid, offBox) => get(`/api/knowledge/page?sessionID=${sid}&ref=page:projects/${slug}/runbooks/deploy.md`, offBox);
  return { engine, clock, brief, search, read };
}

const RULES_ONLY = `${RULES_HEADER}\n- Use pnpm`;

test("the group without notes gets the standing rules only and no search or read, on and off the box; the others everything", async () => {
  const { engine, brief, search, read } = await engineRig({ trial: TRIAL });
  for (const offBox of [false, true]) {
    assert.equal(await brief("ses_a", offBox), RULES_ONLY);
    for (const r of [await search("ses_a", offBox), await read("ses_a", offBox)]) {
      assert.equal(r.status, 403);
      assert.equal(r.body.message, WITHHELD_MESSAGE);
    }
    for (const sid of ["ses_b", "ses_chat"]) {
      const text = await brief(sid, offBox);
      assert.ok(text.startsWith(RULES_ONLY) && text.includes(NOTES_HEADER) && text.includes("Deploy"), `${sid} ${offBox}`);
      assert.equal((await search(sid, offBox)).body.hits.length, 1);
      assert.equal((await read(sid, offBox)).body.title, "Deploy");
    }
  }
  await engine.stop();
});

test("a task acked on the box and then asked from a sandbox still gets the rules only", async () => {
  const { engine, brief } = await engineRig({ trial: TRIAL });
  const b = await engine.briefing({ sessionID: "ses_a", assistantMessages: 0 });
  await engine.briefingAck({ sessionID: "ses_a", token: b.token });
  assert.equal(await brief("ses_a", true), RULES_ONLY);
  await engine.stop();
});

test("past the end date everyone gets notes and search with no action", async () => {
  const { engine, clock, brief, search } = await engineRig({ trial: TRIAL });
  clock.t = TRIAL.endsAt;
  assert.ok((await brief("ses_a")).includes(NOTES_HEADER));
  assert.equal((await search("ses_a")).body.hits.length, 1);
  await engine.stop();
});

test("with no file, no row is written and every session gets exactly the same answers", async () => {
  const { engine, brief, search } = await engineRig();
  assert.equal(engine.state.db.prepare("SELECT COUNT(*) AS n FROM notes_trial").get().n, 0);
  assert.equal(await brief("ses_a"), await brief("ses_chat"));
  assert.ok((await brief("ses_b")).includes(NOTES_HEADER));
  assert.equal((await search("ses_a")).body.hits.length, 1);
  await engine.stop();
});

// ---- the report's queries, read from the spec itself, on a made-up store ------------------------

test("the four queries of the spec run on a made-up store", async () => {
  const spec = await readFile(join(REPO_ROOT, "docs/superpowers/specs/2026-12-28-shared-knowledge-share-sandboxes-test.md"), "utf8");
  const sql = /```sql\n([\s\S]*?)```/.exec(spec)[1].split(";").map((q) => q.trim()).filter(Boolean);
  assert.equal(sql.length, 4);
  const { t, state } = await rig();
  createCorrectionDetector({ state, sessionMap: {}, budget: {}, settings: {}, runEphemeral: () => {}, readUserMessages: () => {}, scanner: {} }); // makes corr_msg, the classifier's table
  await t.roundStarted(job("a", { item: { id: NONE_UNIT } }));
  await t.roundStarted(job("a2", { continues: "a", childSessionID: "ses_a" }));
  await t.roundStarted(job("b", { item: { id: NOTES_UNIT } }));
  for (const id of ["a", "a2", "b"]) await t.roundEnded(job(id, { status: "done", startedAt: T + 500, finishedAt: T + 60_500, jobProgress: { usage: { tokens: 10, costUsd: 2 } } }));
  // b's correction is the asking chat's first message after its result; a's is inside the task
  const msg = state.db.prepare("INSERT INTO corr_msg (message_id, session_id, at, msg_week, label, classifier, classified_at) VALUES (?, ?, ?, 'w', ?, 'm1', 0)");
  msg.run("m_a", "ses_a", T + 1000, "correction");
  msg.run("m_chat", "ses_chat", T + 70_000, "correction");
  state.db.prepare("INSERT INTO briefing_session (session_id, state) VALUES ('ses_b', 'acked')").run();
  const params = { ":trial": "t1", ":start": TRIAL.startsAt, ":end": TRIAL.endsAt };
  const run = (q) => state.db.prepare(q.replace(/^--.*$/gm, "")).all(Object.fromEntries(Object.entries(params).filter(([k]) => q.includes(k)))).map((r) => ({ ...r }));
  assert.deepEqual(run(sql[0]), [
    { unit: NOTES_UNIT, arm: "notes", usd: 2, tokens: 10, minutes: 1, rounds: 1, finished: 1, unpriced: 0 },
    { unit: NONE_UNIT, arm: "none", usd: 4, tokens: 20, minutes: 2, rounds: 2, finished: 1, unpriced: 0 },
  ]);
  assert.deepEqual(run(sql[1]), [
    { arm: "none", units: 1, corrected: 1, classifiers: "m1" },
    { arm: "notes", units: 1, corrected: 1, classifiers: "m1" },
  ]);
  assert.deepEqual(run(sql[2]).map((r) => Object.values(r)), [["none", null, 2], ["notes", "acked", 1]]);
  assert.deepEqual(run(sql[3]), []);
});

// ---- the maintainer's script ----------------------------------------------------------------------

test("knowledge-trial.mjs: start writes the file, status reads it, stop ends it; nothing else starts it", async () => {
  const home = await tmpDir("notes-trial-home-");
  const run = (...args) => execFileSync(process.execPath, [join(REPO_ROOT, "scripts/knowledge-trial.mjs"), ...args], { env: { ...process.env, MANTA_STATE_HOME: home }, encoding: "utf8", stdio: "pipe" });
  const file = join(home, ".manta", "knowledge", "notes-trial.json");
  assert.match(run("status"), /no test/);
  assert.throws(() => run("start", "--id", "x", "--days", "32"));
  run("start", "--id", "x", "--days", "14");
  const t = JSON.parse(await readFile(file, "utf8"));
  assert.equal(t.id, "x");
  assert.equal(t.endsAt - t.startsAt, 14 * DAY);
  assert.match(run("status"), /^on: test "x"/);
  assert.throws(() => run("start", "--id", "y", "--days", "14"), /already on/);
  run("stop");
  assert.match(run("status"), /^off: test "x"/);
  assert.equal(activeTrial(Date.now(), file), null);
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildReport, formatReport, isLiveJob, parseTmuxWindows, readTopicRoles } from "./sidebar-roles-report.mjs";

const NOW = 100 * 3_600_000;
const w = (workspace, index, name, sessionId) => ({ workspace, index, name, path: "/x", sessionId });
const job = (child, parent, status = "running", extra = {}) => ({ id: `j_${child}`, childSessionID: child, parentSessionID: parent, status, ...extra });
const none = () => false;

test("parseTmuxWindows reads the tab-separated listing; a window with no session stamp is a terminal", () => {
  const rows = parseTmuxWindows("proj\t0\tchat one\t/work\tses_a\nproj\t1\tshell\t/work\t\n");
  assert.deepEqual(rows, [
    { workspace: "proj", index: 0, name: "chat one", path: "/work", sessionId: "ses_a" },
    { workspace: "proj", index: 1, name: "shell", path: "/work", sessionId: null },
  ]);
});

test("isLiveJob: running, paused, a result still being delivered, an uncertain launch; not an ended one", () => {
  assert.equal(isLiveJob({ status: "running" }), true);
  assert.equal(isLiveJob({ status: "paused" }), true);
  assert.equal(isLiveJob({ status: "done", completionDelivery: "pending" }), true);
  assert.equal(isLiveJob({ status: "stopped", launchState: "uncertain" }), true);
  assert.equal(isLiveJob({ status: "done" }), false);
});

test("buildReport: rows before → after per workspace, by role, with live work under its chat and an orphan listed", () => {
  const windows = [
    w("p", 0, "chat", "ses_chat"),
    w("p", 1, "live job", "ses_live"),
    w("p", 2, "ended job", "ses_ended"),
    w("p", 3, "routine", "ses_routine"),
    w("p", 4, "old empty", "ses_empty"),
    w("p", 5, "new empty", "ses_new"),
    w("p", 6, null, null),
    w("p", 7, "tracker job", "ses_tracker"),
    w("q", 0, "agent", "ses_agent"),
  ];
  const sessions = {
    ses_chat: { directory: "/w", createdAt: 1, empty: false },
    ses_live: { parentID: "ses_chat", directory: "/w", createdAt: 1, empty: false },
    ses_ended: { parentID: "ses_chat", directory: "/w", createdAt: 1, empty: false },
    ses_routine: { directory: "/w", createdAt: 1, empty: false, routineId: "rt" },
    ses_empty: { directory: "/w", createdAt: NOW - 3 * 3_600_000, empty: true },
    ses_new: { directory: "/w", createdAt: NOW - 60_000, empty: true },
    ses_tracker: { parentID: "ses_hidden", directory: "/w", createdAt: 1, empty: false },
    ses_agent: { directory: "/home/u/.manta/agents/dev/home", createdAt: 1, empty: false },
  };
  const jobs = [job("ses_live", "ses_chat"), job("ses_ended", "ses_chat", "done"), job("ses_tracker", "ses_hidden")];
  const r = buildReport({ windows, sessions, jobs, routineSessions: new Set(), isAgentHome: (d) => d.endsWith("/dev/home"), now: NOW });
  const p = r.workspaces.find((x) => x.workspace === "p");
  assert.equal(p.before, 8);
  assert.equal(p.after, 3, "the chat, the terminal and the new empty chat");
  assert.deepEqual(p.left, { job: 3, routineRun: 1, "empty chat": 1 });
  assert.deepEqual(p.agentWork, { chat: ["live job"] });
  assert.deepEqual(p.noChatToSitUnder, ["tracker job"]);
  assert.deepEqual(r.workspaces.find((x) => x.workspace === "q"), { workspace: "q", before: 1, after: 0, left: { agentConversation: 1 }, agentWork: {}, noChatToSitUnder: [] });
  assert.deepEqual(r.totals, { before: 9, after: 3, workspaces: 2 });
  assert.match(formatReport(r), /total \(rail workspaces only\): 9 rows → 3 rows over 2 workspaces/);
});

test("a superseded record still makes its session a job; a job record's parent beats opencode's parent for the chat it sits under", () => {
  const windows = [w("p", 0, "chat", "ses_chat"), w("p", 1, "other", "ses_other"), w("p", 2, "job", "ses_job")];
  const sessions = { ses_chat: { directory: "/w", empty: false }, ses_other: { directory: "/w", empty: false }, ses_job: { parentID: "ses_other", directory: "/w", empty: false } };
  const jobs = [{ ...job("ses_job", "ses_chat"), supersededBy: "j2" }, job("ses_job", "ses_chat", "running", { id: "j2" })];
  const r = buildReport({ windows, sessions, jobs, routineSessions: new Set(), isAgentHome: none, now: NOW });
  assert.deepEqual(r.workspaces[0].agentWork, { chat: ["job"] });
  assert.equal(r.workspaces[0].after, 2);
});

import { projectLookup } from "./sidebar-roles-report.mjs";

test("the agents' hidden workspace is left out of the rail totals and reported on a line of its own, with the home-folder conversations counted", () => {
  const windows = [w("p", 0, "chat", "ses_chat"), w("manta-agents", 0, "manta home chat", "ses_home"), w("manta-agents", 1, "dev conversation", "ses_dev"), w("manta-agents", 2, "a job", "ses_job")];
  const sessions = {
    ses_chat: { directory: "/w", empty: false },
    ses_home: { directory: "/a/manta/home", empty: false },
    ses_dev: { directory: "/a/dev/home", empty: false },
    ses_job: { parentID: "ses_home", directory: "/w", empty: false },
  };
  const r = buildReport({ windows, sessions, jobs: [job("ses_job", "ses_home")], routineSessions: new Set(), isAgentHome: (d) => d.startsWith("/a/") && !d.startsWith("/a/manta/"), now: NOW, homeConversations: { lead: 38, specialists: { dev: 1 } } });
  assert.deepEqual(r.totals, { before: 1, after: 1, workspaces: 1 }, "only the rail's own workspace counts");
  assert.deepEqual(r.workspaces.map((x) => x.workspace), ["p"]);
  assert.equal(r.hidden.windows, 3);
  assert.deepEqual(r.hidden.byRole, { chat: 1, agentConversation: 1, job: 1 });
  assert.deepEqual(r.hidden.underHomeChats, ['a job → "manta home chat"'], "work started from a Manta home chat is named, not lost");
  const text = formatReport(r);
  assert.match(text, /total \(rail workspaces only\): 1 rows → 1 rows over 1 workspaces/);
  assert.match(text, /still listed under the Manta row of the Agents section: 38/);
  assert.match(text, /profiles only .*: 1 \(dev 1\)/);
});

test("work a hidden session started hangs under the project's most recently active chat, wherever that chat's row is; with none it is ONE combined line", () => {
  const registry = { projects: { "ronda-1": { slug: "ronda-1", paths: ["/proj/ronda"] }, "atlas-2": { slug: "atlas-2", paths: ["/proj/atlas"] } } };
  const projectOfDirectory = projectLookup(registry);
  assert.equal(projectOfDirectory("/proj/ronda/src"), "ronda-1");
  assert.equal(projectOfDirectory("/proj/rondax"), null, "a path prefix is a folder boundary");
  const windows = [
    w("a", 0, "older ronda chat", "ses_old"),
    w("b", 0, "newer ronda chat", "ses_new"),
    w("b", 1, "atlas chat", "ses_atlas"),
    w("a", 1, "tracker job", "ses_tj"),
    w("a", 2, "atlas tracker job", "ses_tj2"),
    w("a", 3, "no-project tracker job", "ses_tj3"),
  ];
  const sessions = {
    ses_old: { directory: "/proj/ronda", updatedAt: 10, empty: false },
    ses_new: { directory: "/proj/ronda", updatedAt: 20, empty: false },
    ses_atlas: { directory: "/proj/atlas", updatedAt: 99, empty: true, createdAt: NOW - 5 * 3_600_000 }, // an old empty chat is not drawn: not a place to hang work
    ses_tj: { parentID: "ses_tracker", directory: "/proj/ronda", empty: false },
    ses_tj2: { parentID: "ses_tracker", directory: "/proj/atlas", empty: false },
    ses_tj3: { parentID: "ses_tracker", directory: "/proj/ronda", empty: false },
    ses_tracker: { directory: "/proj/ronda", internal: true },
  };
  const jobs = [
    job("ses_tj", "ses_tracker", "running", { project: { slug: "ronda-1" } }),
    job("ses_tj2", "ses_tracker", "running", { project: { slug: "atlas-2" } }),
    job("ses_tj3", "ses_tracker", "running"),
  ];
  const r = buildReport({ windows, sessions, jobs, routineSessions: new Set(), isAgentHome: none, now: NOW, projectOfDirectory });
  const a = r.workspaces.find((x) => x.workspace === "a");
  const b = r.workspaces.find((x) => x.workspace === "b");
  assert.deepEqual(b.agentWork, { "newer ronda chat": ["tracker job (hung there by the box: its starter is a hidden session)"] }, "the newest chat of the project, in ITS workspace");
  assert.deepEqual(a.noChatToSitUnder, ["atlas tracker job", "no-project tracker job"], "no drawn chat of the project / no project on the record: one combined line");
  assert.match(formatReport(r), /ONE "Agent work · 2" line/);
});

test("with a topic store, the chats the applied plan turned into topic history are not rows; the project chat and chats of other projects still are", () => {
  const dir = mkdtempSync(join(tmpdir(), "roles-report-"));
  try {
    const path = join(dir, "state.sqlite");
    const db = new DatabaseSync(path);
    db.exec("CREATE TABLE project_thread (key TEXT PRIMARY KEY, project_slug TEXT, live_session_id TEXT); CREATE TABLE topic_role (session_id TEXT PRIMARY KEY, project_slug TEXT, run_id TEXT)");
    db.exec("INSERT INTO project_thread VALUES ('ses_main','envie','ses_main2')");
    db.exec("INSERT INTO topic_role VALUES ('ses_old','envie','r'),('ses_main','envie','r'),('ses_lonely','ronda','r')");
    db.close();
    const roles = readTopicRoles(path);
    assert.deepEqual([...roles.topicSources], ["ses_old"], "the project chat's own lineage and a project with no project chat are excluded");
    assert.deepEqual(roles.projectChats, [{ project: "envie", key: "ses_main", live: "ses_main2" }]);
    const windows = [w("p", 0, "main", "ses_main2"), w("p", 1, "old", "ses_old"), w("p", 2, "lonely", "ses_lonely")];
    const sessions = Object.fromEntries(["ses_main2", "ses_old", "ses_lonely"].map((id) => [id, { directory: "/w", createdAt: 1, empty: false }]));
    const base = { windows, sessions, jobs: [], routineSessions: new Set(), isAgentHome: none, now: NOW };
    assert.equal(buildReport(base).totals.after, 3, "without the store: every chat is a row");
    const after = buildReport({ ...base, topicSources: roles.topicSources });
    assert.equal(after.totals.after, 2);
    assert.deepEqual(after.workspaces[0].left, { topicSource: 1 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

import { readPersonRuns } from "./sidebar-roles-report.mjs";
import { createFixtureDb, sqliteAvailable } from "../src/server/fixtures/opencodeV2DbFixture.mjs";

test("buildReport: a routine run the person wrote in is a chat row; one with only the routine's own prompt still leaves the sidebar", () => {
  const windows = [w("p", 0, "typed", "ses_typed"), w("p", 1, "own", "ses_own"), w("p", 2, "typed by meta", "ses_meta")];
  const sessions = { ses_typed: { directory: "/w", empty: false }, ses_own: { directory: "/w", empty: false }, ses_meta: { directory: "/w", empty: false, routineId: "rt" } };
  const base = { windows, sessions, jobs: [], routineSessions: new Set(["ses_typed", "ses_own"]), isAgentHome: none, now: NOW };
  assert.deepEqual(buildReport(base).workspaces[0].left, { routineRun: 3 }, "without the fact every routine run leaves");
  const r = buildReport({ ...base, personRuns: new Set(["ses_typed", "ses_meta"]) });
  assert.equal(r.workspaces[0].after, 2);
  assert.deepEqual(r.workspaces[0].left, { routineRun: 1 });
});

test("readPersonRuns: the founder test over copies of the origin store and the messages in the database", { skip: !(await sqliteAvailable()) }, async () => {
  const T = 10_000;
  const fx = await createFixtureDb({
    sessions: [{ id: "ses_talked", timeCreated: T }, { id: "ses_quiet", timeCreated: T }, { id: "ses_cmd", timeCreated: T }],
    messages: [
      { id: "msg_a1", sessionId: "ses_talked", timeCreated: T + 1, data: { role: "user", text: "Ethernal signup funnel by channel" } },
      { id: "msg_a2", sessionId: "ses_talked", timeCreated: T + 2, data: { role: "user", text: "now split by country" } },
      { id: "msg_b1", sessionId: "ses_quiet", timeCreated: T + 1, data: { role: "user", text: "Ethernal signup funnel by channel" } },
      { id: "msg_c1", sessionId: "ses_cmd", timeCreated: T + 1, data: { role: "user", text: "expanded template" } },
    ],
  });
  const dir = mkdtempSync(join(tmpdir(), "roles-report-"));
  try {
    const originsPath = join(dir, "state.sqlite");
    const db = new DatabaseSync(originsPath);
    db.exec("CREATE TABLE prompt_origin (message_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, origin TEXT NOT NULL, at INTEGER NOT NULL, source_ref TEXT)");
    const ins = db.prepare("INSERT INTO prompt_origin (message_id, session_id, origin, at) VALUES (?, ?, ?, ?)");
    ins.run("msg_a1", "ses_talked", "routine", T + 1);
    ins.run("msg_a2", "ses_talked", "user", T + 2);
    ins.run("msg_b1", "ses_quiet", "routine", T + 1);
    ins.run("msg_c1", "ses_cmd", "unknown", T + 1);
    db.close();
    const typed = await readPersonRuns({ dbPath: fx.dbPath, ids: ["ses_talked", "ses_quiet", "ses_cmd"], originsCopy: originsPath, commands: { msg_c1: { name: "review", at: T } }, scheduleJobs: [] });
    assert.deepEqual([...typed].sort(), ["ses_cmd", "ses_talked"]);
    assert.deepEqual([...(await readPersonRuns({ dbPath: fx.dbPath, ids: [], originsCopy: originsPath }))], []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    fx.close();
  }
});

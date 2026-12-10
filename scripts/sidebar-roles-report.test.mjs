import { test } from "node:test";
import assert from "node:assert/strict";
import { buildReport, formatReport, isLiveJob, parseTmuxWindows } from "./sidebar-roles-report.mjs";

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
  assert.match(formatReport(r), /total: 9 rows → 3 rows over 2 workspaces/);
});

test("a superseded record still makes its session a job; a job record's parent beats opencode's parent for the chat it sits under", () => {
  const windows = [w("p", 0, "chat", "ses_chat"), w("p", 1, "other", "ses_other"), w("p", 2, "job", "ses_job")];
  const sessions = { ses_chat: { directory: "/w", empty: false }, ses_other: { directory: "/w", empty: false }, ses_job: { parentID: "ses_other", directory: "/w", empty: false } };
  const jobs = [{ ...job("ses_job", "ses_chat"), supersededBy: "j2" }, job("ses_job", "ses_chat", "running", { id: "j2" })];
  const r = buildReport({ windows, sessions, jobs, routineSessions: new Set(), isAgentHome: none, now: NOW });
  assert.deepEqual(r.workspaces[0].agentWork, { chat: ["job"] });
  assert.equal(r.workspaces[0].after, 2);
});

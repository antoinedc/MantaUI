// The in-memory delegate world a failed, handed-over task is resumed in (`delegateResumeFailed.test.mjs`, `requests/delivery.test.mjs`): one failed record whose worktree is kept, its session, and every
// opencode / tmux / git call a fake over the same maps. Test support, not product code.
import assert from "node:assert/strict";
import { continueJob } from "../delegate.mjs";
import { createHandedActions } from "../work/handedActions.mjs";
import { jobStoreFakes, listProjectsFake, windowFakes, timelineFakes, worldMaps } from "./delegateWorldFakes.mjs";

/** The box's default model: what a round whose record and session name none runs on. */
export const DEFAULT_MODEL = { providerID: "anthropic", modelID: "claude-haiku-4-5" };
export const T0 = 1_700_000_000_000;
export const PARENT = "ses_parent";
export const REPO = "/repo";
export const CHILD = "ses_failed_child".padEnd(36, "0");

/** A handed-over task whose run was cut off: failed after it started, its worktree kept. */
export const failedTask = (over = {}) => ({
  id: "fail0001", name: "fix-the-parser", title: "Fix the parser", prompt: "Fix the parser", parentSessionID: PARENT, parentDirectory: REPO, childSessionID: CHILD,
  origin: "delegate", status: "failed", createdAt: T0 - 5000, startedAt: T0 - 5000, finishedAt: T0 - 500, error: "the run was cut off — opencode stopped before it finished", endReason: null,
  engine: "v2", completionOwner: "manta", attempt: 1, launchState: "running", submittedAt: T0 - 5000, completionMessageId: "msg_done_".padEnd(30, "0"), completionDelivery: "delivered",
  launch: { text: "Fix the parser", model: null, messageId: "msg_open_".padEnd(30, "0") },
  agent: "agent-dev", isolation: "worktree", requestedBy: "manta", worktree: "/wt/fix-the-parser", branch: "job/fix-the-parser", executionDirectory: "/wt/fix-the-parser",
  tmuxSession: "proj", windowIndex: null, cleanedUp: false, ...over,
});

export function roundWorld(over = {}, { jobs: seeded = null, folders: more = [], sessionDirectory = "/wt/fix-the-parser", extra = {} } = {}) {
  const jobs = seeded ?? [failedTask(over)];
  const calls = { create: [], send: [], window: [], addWorktree: [], stamp: [], kill: [] };
  const { sessions, active, inboxes, timelines, windows } = worldMaps({ parent: PARENT, repo: REPO });
  const child = jobs[0]?.childSessionID ?? CHILD;
  sessions.set(child, { id: child, parentID: PARENT, directory: sessionDirectory, agent: "build" });
  const state = { now: T0 };
  const folders = new Set(["/wt/fix-the-parser", ...more]);
  const deps = {
    configGet: async () => ({ defaultModel: DEFAULT_MODEL }),
    getWindowOption: async () => "job", sleep: async () => {}, ...jobStoreFakes({ jobs, state }),
    listProjects: listProjectsFake({ windows, cwd: REPO }),
    newWindow: async (i) => { calls.window.push(i); windows.push({ index: 7, opencodeSessionId: i.existingSessionId, paneCurrentPath: i.cwd }); return { sessionId: i.existingSessionId, windowIndex: 7 }; },
    ...windowFakes({ calls, windows }),
    gitAddWorktree: async ({ name }) => (calls.addWorktree.push(name), { path: `/wt/${name}`, branch: `job/${name}` }),
    gitRemoveWorktree: async () => ({ removed: true }),
    gitRun: async () => ({ stdout: "" }),
    pathExists: async (p) => folders.has(p),
    readSession: async (sid) => { const s = sessions.get(sid); return s ? { state: "found", session: structuredClone(s) } : { state: "missing" }; },
    listActiveIds: async () => [...active],
    listChildSessions: async () => [],
    ...timelineFakes({ timelines, inboxes }),
    createChildSession: async (input) => (calls.create.push(input), { id: input.id }),
    sendChildPrompt: async (input) => { calls.send.push(input); timelines.set(input.sessionId, [{ type: "user", id: input.messageID }]); active.add(input.sessionId); },
    postSynthetic: async () => {}, listMessages: async () => [], clearProgress: async () => {}, openCommandWindows: () => [], abortSession: async () => {}, sessionExists: async () => true, oc: {}, ...extra,
  };
  return { deps, jobs, calls, sessions, folders, job: (id) => jobs.find((j) => j.id === id) };
}


/** The box's handed-over actions (Resume) over this world's real `continueJob`. */
export const handedActionsOf = (w) => createHandedActions({
  jobOf: async (id) => w.job(id) ?? null,
  readSession: async (sid) => { const r = await w.deps.readSession(sid); return { state: r.state, directory: r.session?.directory }; },
  pathExists: (p) => w.folders.has(p),
  samePath: (a, b) => a === b,
  branchOf: async () => "job/fix-the-parser",
  continueJob: (id, input) => continueJob(id, input, w.deps),
  canRedispatch: () => false,
  redispatch: async () => assert.fail("Resume never starts a new run"),
}, { warn: () => {} });

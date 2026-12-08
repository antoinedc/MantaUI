// The work already going in a project, told to the lead at the start of each of its turns (launch visibility, 2026-12-08): the tasks running
// there or whose launch isn't confirmed yet — whichever chat started them — and this chat's launches the box found never started. Fakes for
// opencode, the delegate, the project registry and the request delivery; real folders; nothing live.
import { test } from "node:test";
import assert from "node:assert/strict";
import fsPromises from "node:fs/promises";
import { mkdtemp, mkdir, writeFile, rm, cp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAgentsEngine } from "./agents.mjs";
import { MODES } from "../shared/autonomyShared.mjs";
import { fakeConfigWriter } from "./fixtures/agentConfigFake.mjs";
import { renderRunningWork, RUNNING_WORK_MAX_LINES, startedWords } from "./runningWork.mjs";

const REAL_TEMPLATES = fileURLToPath(new URL("./agentTemplates", import.meta.url));
const AGENT = (name) => `---\nname: ${name}\ndescription: Does ${name} things.\nisolation: worktree\n---\nYou are ${name}.\n`;

const CHAT = "ses_chat";
const OTHER_CHAT = "ses_other_chat";
const MENUS_CHAT = "ses_menus_chat";
const MENUS = "menus-1a2b3c4d5e";
const JOB_SES = "ses_job_child";
const RONDA = "ronda-0f9e8d7c6b";
const NOW = 1_800_000_000_000;

async function fixture() {
  const base = await mkdtemp(join(tmpdir(), "agents-lead-scope-"));
  const home = join(base, "home");
  const root = join(home, ".manta", "agents");
  const templatesDir = join(base, "templates");
  await mkdir(root, { recursive: true });
  await mkdir(join(templatesDir, "dev"), { recursive: true });
  await writeFile(join(templatesDir, "dev", "agent.md"), AGENT("Dev"));
  for (const t of ["manta", "architect"]) await cp(join(REAL_TEMPLATES, t), join(templatesDir, t), { recursive: true });
  await mkdir(join(base, "projects", "ronda"), { recursive: true });
  const rondaDir = await realpath(join(base, "projects", "ronda"));
  await mkdir(join(base, "projects", "menus"), { recursive: true });
  const menusDir = await realpath(join(base, "projects", "menus"));
  const world = {
    messages: {},
    sessions: {
      [CHAT]: { id: CHAT, directory: rondaDir, title: "Ronda work" },
      [OTHER_CHAT]: { id: OTHER_CHAT, directory: rondaDir, title: "Menu sourcing" },
      [MENUS_CHAT]: { id: MENUS_CHAT, directory: menusDir, title: "Menus chat" },
      [JOB_SES]: { id: JOB_SES, directory: rondaDir, parentID: CHAT }, // a job's child is created under the chat that started it
    },
    runs: {},
    jobs: {}, // session id → "live" | "ended" (anything else: none) — what the delegate says
    liveInMemory: new Set(), // sessions the delegate's live index knows
    factsThrow: false,
    jobsThrow: false,
    failNextRead: false,
    records: [],
    seq: 0,
  };
  const calls = { startJob: [], startApproval: [], factsReads: 0, storeReads: 0, sessionReads: 0, fileReads: [] };
  const register = (input) => {
    const job = { id: `job${++world.seq}`, status: "running", launchState: "running", specialist: true, ...Object.fromEntries(["parentSessionID", "parentDirectory", "agent", "project", "startedFrom"].filter((k) => input[k] !== undefined).map((k) => [k, input[k]])) };
    world.records.push(job);
    return { ok: true, job };
  };
  const delegate = {
    startJob: async (i) => (calls.startJob.push(i), register(i)),
    startJobWithApproval: async (i) => (calls.startApproval.push(i), register(i)),
    continueJob: async () => ({ ok: false }),
    loadRecords: async () => world.records.map((j) => structuredClone(j)),
    loadRecordsStrict: async () => world.records.map((j) => structuredClone(j)),
    settleSeat: async () => ({ ok: true }),
  };
  const recordingFs = { ...fsPromises, readFile: async (p, ...a) => (calls.fileReads.push(String(p)), fsPromises.readFile(p, ...a)) };
  const config = { cfg: { agent: {} }, edits: [], reloads: 0 };
  const engine = createAgentsEngine({
    root,
    home,
    templatesDir,
    fs: recordingFs,
    editConfig: fakeConfigWriter(config),
    reload: async () => ({ ok: true, reloaded: true }),
    log: { warn: () => {} },
    retryDelayMs: 0,
    oc: {
      listMessages: async (sid) => world.messages[sid] ?? [],
      readSession: async (sid) => {
        calls.sessionReads++;
        if (world.failNextRead) {
          world.failNextRead = false;
          throw new Error("opencode didn't answer");
        }
        return world.sessions[sid] ? { state: "found", session: world.sessions[sid] } : { state: "missing" };
      },
      sessionExists: async (id) => !!world.sessions[id],
      listQuestions: async () => [],
    },
    routines: {
      runFacts: async (runId) => {
        calls.factsReads++;
        if (world.factsThrow) throw new Error("routines store unreadable");
        return world.runs[runId] ?? null;
      },
    },
    jobSessionState: async (sid, opts) => {
      if (opts?.memoryOnly) return world.liveInMemory.has(sid) ? "live" : null;
      calls.storeReads++;
      if (world.jobsThrow) throw new Error("jobs store unreadable");
      return world.liveInMemory.has(sid) ? "live" : (world.jobs[sid] ?? "none");
    },
    delegate,
    requestDelivery: { settledNeverStarted: async (sid, since) => { if (world.deliveryThrows) throw new Error("tracking is starting"); return (world.neverStarted ?? []).filter((n) => n.sessionID === sid && n.at >= since); } },
    now: () => NOW,
    tmux: { listProjects: async () => [], newWindow: async () => ({ windowIndex: 3 }), newSession: async () => ({ windowIndex: 0 }), restampSessionId: async () => {} },
    registry: {
      identify: async (d) => (d === rondaDir ? { slug: RONDA } : d === menusDir ? { slug: MENUS } : null),
      list: async () => [{ slug: RONDA, displayName: "Ronda", paths: [rondaDir] }],
      get: async (slug) => (slug === RONDA ? { slug: RONDA, displayName: "Ronda", paths: [rondaDir] } : null),
      lookup: async (d) => (d === rondaDir ? { slug: RONDA } : null),
    },
    configGet: async () => ({ chatAutoAllow: true }),
    autonomyPolicy: async () => MODES.balanced,
    listApprovedModels: async () => ["anthropic/claude-sonnet-5-5"],
    syncState: { refreshNow: async () => {} },
  });
  await engine.init();
  return { base, engine, world, calls, rondaDir, menusDir, cleanup: () => rm(base, { recursive: true, force: true }) };
}


const job = (over = {}) => ({ id: `job_${Math.random().toString(16).slice(2, 8)}`, projectKey: RONDA, status: "running", launchState: "running", origin: "delegate", completionOwner: "manta", specialist: true, agentName: "Dev", title: "Fix the thing", parentSessionID: CHAT, startedAt: NOW - 20 * 60_000, ...over });
const textOf = async (f, sid = CHAT) => (await f.engine.runningWork(sid)).text;

test("running work: nothing going → nothing is added to the turn", async () => {
  const f = await fixture();
  try {
    assert.deepEqual(await f.engine.runningWork(CHAT), { status: "ok", text: "" });
  } finally { await f.cleanup(); }
});

test("running work: lists what runs in the project — this chat's task, another chat's unconfirmed launch — and leaves out other projects, finished work and the Architect", async () => {
  const f = await fixture();
  try {
    f.world.records.push(
      job({ title: "Request snapshots: pin commits", launchState: "uncertain", startedAt: NOW - 12 * 60_000 }),
      job({ agentName: "Tech Lead", title: "Improve menu sourcing", parentSessionID: OTHER_CHAT, parentDirectory: f.rondaDir, startedAt: NOW - 4 * 3_600_000 }),
      job({ title: "Another project's work", projectKey: "some-other-project", parentSessionID: "ses_x" }),
      job({ title: "Done long ago", status: "done" }),
      job({ title: "The Architect's round", architect: { mode: "build" } }),
      job({ title: "An opencode-owned subagent", completionOwner: "opencode", origin: "subagent" }),
    );
    const text = await textOf(f);
    const lines = text.split("\n");
    assert.match(lines[0], /^Work already going in this project/);
    assert.match(lines[0], /don't start the same work again/);
    assert.equal(lines.length, 3, text);
    assert.equal(lines[1], '- Dev · "Request snapshots: pin commits" · started less than 15 min ago · from this chat · launch not confirmed yet');
    assert.equal(lines[2], '- Tech Lead · "Improve menu sourcing" · started 3–12 h ago · from the chat "Menu sourcing"');
    assert.doesNotMatch(text, /Another project|Done long ago|Architect|subagent/);
  } finally { await f.cleanup(); }
});

test("running work: a task placed in the project by its record (another folder) counts; the same text twice is byte-identical (the block sits in the prompt cache)", async () => {
  const f = await fixture();
  try {
    f.world.records.push(job({ title: "Placed", projectKey: undefined, parentSessionID: OTHER_CHAT, parentDirectory: "/worktrees/ronda-x", project: { slug: RONDA, name: "Ronda" } }));
    const a = await textOf(f);
    f.world.records[0].startedAt -= 60_000; // a minute later: same step
    assert.match(a, /Placed/);
    assert.equal(await textOf(f), a);
  } finally { await f.cleanup(); }
});

test("running work: a chat the lead does not lead (a live task's own session) gets nothing", async () => {
  const f = await fixture();
  try {
    f.world.records.push(job());
    f.world.jobs[JOB_SES] = "live";
    assert.deepEqual(await f.engine.runningWork(JOB_SES), { status: "ok", text: "" });
  } finally { await f.cleanup(); }
});

test("running work: tasks are scoped by the project they RUN in — a cross-project handoff shows in the target's list only, and never carries the source chat's title across", async () => {
  const f = await fixture();
  try {
    // handed from the Ronda chat into the Menus project, and the other way round
    f.world.records.push(
      job({ title: "Menu job", projectKey: MENUS, parentSessionID: CHAT, parentDirectory: f.menusDir }),
      job({ title: "Ronda job", projectKey: RONDA, parentSessionID: MENUS_CHAT, parentDirectory: f.rondaDir }),
    );
    const inRonda = await textOf(f, CHAT);
    assert.match(inRonda, /Ronda job/);
    assert.doesNotMatch(inRonda, /Menu job/, "the source project's list doesn't show work that runs elsewhere");
    assert.match(inRonda, /Ronda job" · .* · from another chat$/m, "the Menus chat's title stays out of the Ronda context");
    assert.doesNotMatch(inRonda, /Menus chat/);
    const inMenus = await textOf(f, MENUS_CHAT);
    assert.match(inMenus, /Menu job/);
    assert.doesNotMatch(inMenus, /Ronda job/);
    assert.match(inMenus, /Menu job" · .* · from another chat$/m, "and the Ronda chat's title stays out of the Menus context");
    assert.doesNotMatch(inMenus, /Ronda work/);
  } finally { await f.cleanup(); }
});

test("running work: a task whose record names a project is placed by it, even where its folder says otherwise", async () => {
  const f = await fixture();
  try {
    f.world.records.push(job({ title: "Named by its record", projectKey: undefined, project: { slug: RONDA, name: "Ronda" }, parentDirectory: f.menusDir, parentSessionID: OTHER_CHAT }));
    assert.match(await textOf(f, CHAT), /Named by its record/);
    assert.equal(await textOf(f, MENUS_CHAT), "");
  } finally { await f.cleanup(); }
});

test("running work: launches the box found never started are told once, with the id to retry by; a delivery that can't answer doesn't hide the running work", async () => {
  const f = await fixture();
  try {
    f.world.records.push(job());
    f.world.neverStarted = [{ sessionID: CHAT, agent: "dev", title: "Pin commits with git refs", operationId: "op_584fbd94", at: NOW - 1000 }, { sessionID: CHAT, agent: "dev", title: "Too old", operationId: "op_old", at: NOW - 30 * 3_600_000 }, { sessionID: OTHER_CHAT, title: "Not this chat", operationId: "op_other", at: NOW }];
    const lines = (await textOf(f)).split("\n");
    assert.equal(lines.length, 3);
    assert.equal(lines[2], '- NOT STARTED: dev · "Pin commits with git refs" · Manta checked and it never started; retry it with resumeOperationId op_584fbd94');
    f.world.deliveryThrows = true;
    const again = await textOf(f);
    assert.match(again, /Fix the thing/);
    assert.doesNotMatch(again, /NOT STARTED/);
  } finally { await f.cleanup(); }
});

test("running work: an unreadable task list is 'unknown' (the plugin asks again), never 'nothing is running'", async () => {
  const f = await fixture();
  try {
    const original = f.world.records;
    f.world.records = null; // the fake's load then throws
    assert.deepEqual(await f.engine.runningWork(CHAT), { status: "unknown" });
    f.world.records = original;
  } finally { await f.cleanup(); }
});

test("running work, rendered: at most ten lines whatever is going, the rest counted; the steps of 'started' are coarse", () => {
  const running = Array.from({ length: 14 }, (_, i) => ({ agent: "Dev", title: `Task ${i}`, startedAt: NOW - i * 60_000, confirmed: true, fromThisChat: i % 2 === 0, chat: null }));
  const lines = renderRunningWork({ running, notStarted: [], now: NOW }).split("\n");
  assert.equal(lines.length, 1 + RUNNING_WORK_MAX_LINES + 1);
  assert.equal(lines.at(-1), "- …and 4 more");
  assert.equal(renderRunningWork({ running: [], notStarted: [], now: NOW }), "");
  assert.deepEqual([5, 20, 90, 400, 2000].map((m) => startedWords(m * 60_000)), ["started less than 15 min ago", "started 15–60 min ago", "started 1–3 h ago", "started 3–12 h ago", "started over 12 h ago"]);
  const long = renderRunningWork({ running: [{ agent: null, title: "x".repeat(200), startedAt: NOW, confirmed: true, fromThisChat: false, chat: null }], notStarted: [], now: NOW });
  assert.match(long, /- a background task · "x{79}…" · .* · from another chat$/);
});

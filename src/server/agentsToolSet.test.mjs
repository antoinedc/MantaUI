// Which groups of Manta tools a session keeps (docs/specs/token-optimisation.md, step 2). The box answers from facts it already has —
// an Architect round, a chat the lead leads, an agent's own conversation — and the plugin removes the rest from the request. One test per
// kind of conversation, plus the rule that matters most: a fact that can't be read is "unknown" (the plugin then keeps every tool), never a
// smaller set. Fakes for opencode, the delegate and the routines engine; real folders; nothing live.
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

const REAL_TEMPLATES = fileURLToPath(new URL("./agentTemplates", import.meta.url));
const AGENT = (name) => `---\nname: ${name}\ndescription: Does ${name} things.\nisolation: worktree\n---\nYou are ${name}.\n`;

const LED_CHAT = "ses_led_chat";
const OWN_CHAT = "ses_dev_own_chat";
const DEV_TASK = "ses_dev_task";
const ARCHITECT_TASK = "ses_architect_task";
const SUBAGENT = "ses_subagent";
const TRIAL = "ses_trial_case";
const FINISHED_TASK = "ses_finished_task";
const RUN_SES = "ses_routine_run";

const ok = (keep, extra = {}) => ({ status: "ok", keep, ...extra });
const UNKNOWN = { status: "unknown" };

async function fixture({ withLead = true } = {}) {
  const base = await mkdtemp(join(tmpdir(), "agents-tool-set-"));
  const home = join(base, "home");
  const root = join(home, ".manta", "agents");
  const templatesDir = join(base, "templates");
  await mkdir(root, { recursive: true });
  await mkdir(join(templatesDir, "dev"), { recursive: true });
  await writeFile(join(templatesDir, "dev", "agent.md"), AGENT("Dev"));
  for (const t of withLead ? ["manta", "architect"] : ["architect"]) await cp(join(REAL_TEMPLATES, t), join(templatesDir, t), { recursive: true });
  await mkdir(join(base, "projects", "ronda"), { recursive: true });
  const dir = await realpath(join(base, "projects", "ronda"));
  const world = {
    sessions: {
      [LED_CHAT]: { id: LED_CHAT, directory: dir },
      [OWN_CHAT]: { id: OWN_CHAT, directory: dir },
      [DEV_TASK]: { id: DEV_TASK, directory: dir, parentID: "ses_starter" },
      [ARCHITECT_TASK]: { id: ARCHITECT_TASK, directory: dir, parentID: "ses_starter" },
      [SUBAGENT]: { id: SUBAGENT, directory: dir, parentID: LED_CHAT },
      [TRIAL]: { id: TRIAL, directory: dir, metadata: { manta: { internal: true } } },
      [FINISHED_TASK]: { id: FINISHED_TASK, directory: dir, parentID: "ses_starter" },
    },
    records: [
      { id: "job_dev", status: "running", childSessionID: DEV_TASK, specialist: true, agent: "agent-dev" },
      { id: "job_arch", status: "running", childSessionID: ARCHITECT_TASK, specialist: true, agent: "agent-architect", architect: { mode: "unknown" } },
      { id: "job_fin", status: "done", childSessionID: FINISHED_TASK, specialist: true, agent: "agent-dev" },
    ],
    live: new Set([DEV_TASK, ARCHITECT_TASK]), // the delegate's in-memory index
    ended: new Set([FINISHED_TASK]),
    recordsThrow: false,
    jobStateThrows: false, // the delegate can't say whether a session is a job's
    readThrows: new Set(),
    runs: {}, // run id → what the routines engine says
    fileReads: 0, // reads of the agents' chat records
  };
  const recordingFs = { ...fsPromises, readFile: async (p, ...a) => (String(p).endsWith(".chat.json") && world.fileReads++, fsPromises.readFile(p, ...a)) };
  const engine = createAgentsEngine({
    root,
    home,
    templatesDir,
    fs: recordingFs,
    editConfig: fakeConfigWriter({ cfg: { agent: {} }, edits: [], reloads: 0 }),
    reload: async () => ({ ok: true, reloaded: true }),
    log: { warn: () => {} },
    retryDelayMs: 0,
    oc: {
      listMessages: async () => [],
      readSession: async (sid) => {
        if (world.readThrows.has(sid)) throw new Error("opencode didn't answer");
        return world.sessions[sid] ? { state: "found", session: world.sessions[sid] } : { state: "missing" };
      },
      sessionExists: async (id) => !!world.sessions[id],
      listQuestions: async () => [],
    },
    routines: { runFacts: async (runId) => world.runs[runId] ?? null },
    jobSessionState: async (sid, opts) => {
      if (world.live.has(sid)) return "live";
      if (opts?.memoryOnly) return null;
      if (world.jobStateThrows) throw new Error("jobs store unreadable");
      return world.ended.has(sid) ? "ended" : "none";
    },
    delegate: {
      startJob: async () => ({ ok: false }),
      startJobWithApproval: async () => ({ ok: false }),
      continueJob: async () => ({ ok: false }),
      loadRecords: async () => structuredClone(world.records),
      loadRecordsStrict: async () => {
        if (world.recordsThrow) throw new Error("jobs store unreadable");
        return structuredClone(world.records);
      },
      settleSeat: async () => ({ ok: true }),
    },
    tmux: { listProjects: async () => [], newWindow: async () => ({ windowIndex: 3 }), newSession: async () => ({ windowIndex: 0 }), restampSessionId: async () => {} },
    registry: { identify: async () => null, list: async () => [], get: async () => null, lookup: async () => null },
    configGet: async () => ({ chatAutoAllow: true }),
    autonomyPolicy: async () => MODES.balanced,
    listApprovedModels: async () => ["anthropic/claude-sonnet-5-5"],
    syncState: { refreshNow: async () => {} },
  });
  await engine.init();
  await writeFile(join(root, "dev", ".chat.json"), JSON.stringify({ sessionId: OWN_CHAT }));
  return { engine, world, cleanup: () => rm(base, { recursive: true, force: true }) };
}

async function withFixture(opts, body) {
  const f = await fixture(opts);
  try {
    await body(f);
  } finally {
    await f.cleanup();
  }
}

test("a chat the lead leads keeps the lead's tools and nothing else of the three groups", () =>
  withFixture({}, async ({ engine }) => {
    assert.deepEqual(await engine.toolSet(LED_CHAT), ok(["lead"]));
  }));

test("an Architect round keeps the Architect's tools; it is the running job's own session that counts", () =>
  withFixture({}, async ({ engine, world }) => {
    assert.deepEqual(await engine.toolSet(ARCHITECT_TASK), ok(["architect"], { cache: false }), "volatile: the round ends and its session is then an ordinary chat");
    // the same job once it has ended is no Architect round any more
    world.records.find((j) => j.id === "job_arch").status = "done";
    world.live.delete(ARCHITECT_TASK);
    world.ended.add(ARCHITECT_TASK);
    assert.deepEqual((await engine.toolSet(ARCHITECT_TASK)).keep, ["lead"], "an ended job's session is an ordinary chat again, so it is led");
  }));

test("a Dev task keeps none of the groups, and says the answer can change (volatile): the lead leads its session once the task ends", () =>
  withFixture({}, async ({ engine }) => {
    assert.deepEqual(await engine.toolSet(DEV_TASK), ok([], { cache: false }));
  }));

test("an agent's own conversation keeps agent_start_task's group only", () =>
  withFixture({}, async ({ engine }) => {
    assert.deepEqual(await engine.toolSet(OWN_CHAT), ok(["ownChat"]));
  }));

test("a session that is nobody's work (a subagent, a trial case) keeps none of the groups, and that answer is permanent", () =>
  withFixture({}, async ({ engine }) => {
    assert.deepEqual(await engine.toolSet(SUBAGENT), ok([]));
    assert.deepEqual(await engine.toolSet(TRIAL), ok([]));
  }));

test("a finished task's session is an ordinary chat: whoever continues in it has the lead's tools", () =>
  withFixture({}, async ({ engine }) => {
    assert.deepEqual(await engine.toolSet(FINISHED_TASK), ok(["lead"]));
  }));

test("an Architect round's own subagent never keeps the Architect's tools (the tools refuse it anyway)", () =>
  withFixture({}, async ({ engine, world }) => {
    world.sessions.ses_arch_sub = { id: "ses_arch_sub", directory: world.sessions[ARCHITECT_TASK].directory, parentID: ARCHITECT_TASK };
    assert.deepEqual(await engine.toolSet("ses_arch_sub"), ok([]));
  }));

test("a box with no lead package leads nothing: the lead's group is dropped, but the answer is not remembered", () =>
  withFixture({ withLead: false }, async ({ engine }) => {
    assert.deepEqual(await engine.toolSet(LED_CHAT), ok([], { cache: false }));
  }));

test("a routine run's chat keeps none while the run is live (volatile, no folder scans), and is an ordinary led chat once it has ended", () =>
  withFixture({}, async ({ engine, world }) => {
    world.sessions[RUN_SES] = { id: RUN_SES, directory: world.sessions[LED_CHAT].directory, metadata: { manta: { internal: true, routineId: "r1", runId: "run1" } } };
    world.runs.run1 = { status: "running", ended: false, sessionID: RUN_SES };
    world.fileReads = 0;
    assert.deepEqual(await engine.toolSet(RUN_SES), ok([], { cache: false }));
    assert.equal(world.fileReads, 0, "a live run's chat is answered before the agents' chat records are read");
    world.runs.run1 = { status: "done", ended: true, sessionID: RUN_SES };
    assert.deepEqual(await engine.toolSet(RUN_SES), ok(["lead"]));
  }));

test("a fact that can't be read is UNKNOWN, never a smaller tool set: the plugin keeps every tool then", () =>
  withFixture({}, async ({ engine, world }) => {
    world.recordsThrow = true; // the jobs store
    assert.deepEqual(await engine.toolSet(LED_CHAT), UNKNOWN);
    world.recordsThrow = false;
    world.readThrows.add(LED_CHAT); // opencode's session read
    assert.deepEqual(await engine.toolSet(LED_CHAT), UNKNOWN);
    world.readThrows.clear();
    world.jobStateThrows = true; // the lead check itself can't be answered
    assert.deepEqual(await engine.toolSet(LED_CHAT), UNKNOWN);
    world.jobStateThrows = false;
    assert.deepEqual(await engine.toolSet(""), UNKNOWN, "no session id");
    assert.deepEqual(await engine.toolSet(undefined), UNKNOWN);
    assert.deepEqual(await engine.toolSet(LED_CHAT), ok(["lead"]), "and the same session answers again once the reads work");
  }));

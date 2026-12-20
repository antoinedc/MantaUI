// The three heavy agent reads go through one single-flight memo (docs/superpowers/specs/2026-12-19-box-saturation.md §5.5):
// a burst of identical RPCs costs one computation, not one per caller.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, cp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAgentsEngine } from "./agents.mjs";
import { baseEngineDeps } from "./fixtures/agentEngineDeps.mjs";
import { createReadMemos } from "./work/needsMemo.mjs";
import { buildHandlers } from "./rpc.mjs";

const REAL_TEMPLATES = fileURLToPath(new URL("./agentTemplates", import.meta.url));
const tick = () => new Promise((r) => setImmediate(r));
/** Lets the engine's own file reads finish, so the held session lists have all been asked for. */
const settle = () => new Promise((r) => setTimeout(r, 150));

/** The real engine over a stub opencode whose session list answers only when the test says so. */
async function fixture(extra = {}) {
  const base = await mkdtemp(join(tmpdir(), "agent-reads-"));
  const templatesDir = join(base, "templates");
  await mkdir(templatesDir, { recursive: true });
  for (const t of ["dev", "manta", "architect"]) await cp(join(REAL_TEMPLATES, t), join(templatesDir, t), { recursive: true });
  const w = { clock: Date.parse("2026-12-19T09:00:00Z"), level: "auto", pubs: [] };
  const stub = { listSessions: 0, fleetTasks: 0, pending: [], hold: false, httpSessions: [] };
  const engine = createAgentsEngine({
    ...baseEngineDeps({ root: join(base, "agents"), templatesDir, config: { cfg: { agent: {} }, edits: [], reloads: 0 }, w }),
    oc: {
      listMessages: async () => [],
      listSessions: () => {
        stub.listSessions += 1;
        return stub.hold ? new Promise((resolve) => stub.pending.push(() => resolve([]))) : Promise.resolve(stub.httpSessions);
      },
    },
    delegate: { loadRecords: async () => [], loadRecordsStrict: async () => [] },
    tmux: { listProjects: async () => [] },
    registry: { identify: async () => null, list: async () => [] },
    library: { lookup: async () => [] },
    trials: { list: () => [], activeTrialKeys: () => new Set() },
    lsRemote: async () => null,
    loadSecretsStrict: async () => [],
    ...extra,
  });
  await engine.init();
  return { engine, stub, root: join(base, "agents"), cleanup: () => rm(base, { recursive: true, force: true }) };
}
const release = async (stub) => { stub.hold = false; await tick(); for (const r of stub.pending.splice(0)) r(); };

test("5.5 20 concurrent agents:conversations calls ask opencode once per agent home, not 20 times; lines:true is its own key", async () => {
  const f = await fixture();
  try {
    f.stub.hold = true;
    const direct = f.engine.conversations({}); // what ONE computation costs
    await settle();
    const homes = f.stub.listSessions;
    assert.ok(homes >= 2, "the fixture has agents with homes");
    await release(f.stub);
    await direct;
    f.stub.listSessions = 0;

    const handlers = buildHandlers({ agents: f.engine, agentReads: createReadMemos() });
    f.stub.hold = true;
    const plain = Array.from({ length: 20 }, () => handlers["agents:conversations"]({ lines: false }));
    await settle();
    assert.equal(f.stub.listSessions, homes, "one computation for 20 callers");
    const withLines = Array.from({ length: 20 }, () => handlers["agents:conversations"]({ lines: true }));
    await settle();
    assert.equal(f.stub.listSessions, 2 * homes, "lines:true shares among its own callers, apart from lines:false");
    await release(f.stub);
    const answers = await Promise.all([...plain, ...withLines]);
    assert.deepEqual(answers[0], await f.engine.conversations({}));
    assert.ok(answers.slice(0, 20).every((a) => a === answers[0]));
    assert.ok(answers.slice(20).every((a) => a === answers[20]));
  } finally {
    await f.cleanup();
  }
});

test("115 concurrent conversations calls (one busy minute) are ONE computation, plus at most one follow-up after a burst of hints", async () => {
  let runs = 0;
  const gates = [];
  const agents = { conversations: () => { runs += 1; return new Promise((resolve) => gates.push(() => resolve({ conversations: [{ id: `run${runs}` }] }))); } };
  const reads = createReadMemos();
  const handlers = buildHandlers({ agents, agentReads: reads });
  const first = Array.from({ length: 115 }, () => handlers["agents:conversations"]({ lines: false }));
  await tick();
  assert.equal(runs, 1);
  for (let i = 0; i < 30; i++) reads.observe({ kind: "agentFleet" }); // a busy box: the hint every second
  const second = Array.from({ length: 115 }, () => handlers["agents:conversations"]({ lines: false }));
  await tick();
  assert.equal(runs, 1, "the hints start nothing beside the running read");
  gates[0]();
  await Promise.all(first);
  await tick();
  assert.equal(runs, 2, "one follow-up");
  gates[1]();
  const done = await Promise.all(second);
  assert.equal(runs, 2);
  assert.ok(done.every((d) => d.conversations[0].id === "run2"));
});

test("5.5 20 concurrent agents:tasks calls call fleetTasks once; errors are the callers' own and not kept", async () => {
  let calls = 0;
  const gates = [];
  const agents = { fleetTasks: () => { calls += 1; return new Promise((resolve, reject) => gates.push({ resolve, reject })); } };
  const handlers = buildHandlers({ agents, agentReads: createReadMemos() });
  const burst = Array.from({ length: 20 }, () => handlers["agents:tasks"]().catch((e) => e));
  await tick();
  assert.equal(calls, 1);
  gates[0].reject(new Error("boom"));
  const errs = await Promise.all(burst);
  assert.ok(errs.every((e) => e.rpcStatus === 500), "each caller gets the safe answer");
  const next = handlers["agents:tasks"]();
  await tick();
  assert.equal(calls, 2, "the failure was not kept");
  gates[1].resolve({ running: [], ended: [] });
  assert.deepEqual(await next, { running: [], ended: [] });
});

test("needs-you under a burst of agentFleet hints: one read running, one trailing, never more", async () => {
  let calls = 0;
  const gates = [];
  const reads = createReadMemos();
  const handlers = buildHandlers({
    agents: { needsYou: async () => assert.fail("the shared read is used") },
    readNeedsYou: () => reads.get("agents:needs-you", () => new Promise((resolve) => { calls += 1; gates.push(() => resolve({ count: calls })); })),
  });
  const a = handlers["agents:needs-you"]();
  await tick();
  for (let i = 0; i < 10; i++) reads.observe({ kind: "agentFleet" });
  const b = Array.from({ length: 10 }, () => handlers["agents:needs-you"]());
  await tick();
  assert.equal(calls, 1);
  gates[0]();
  assert.deepEqual(await a, { count: 1 });
  await tick();
  assert.equal(calls, 2);
  gates[1]();
  for (const v of await Promise.all(b)) assert.deepEqual(v, { count: 2 });
});

test("a hint is what drops the kept answers: other events don't, and deleting a conversation does", async () => {
  let calls = 0;
  const agents = { conversations: async () => ({ conversations: [{ id: `r${++calls}` }] }), deleteConversation: async () => ({ deleted: ["ses_1"], failed: [], windowsClosed: 0 }) };
  const reads = createReadMemos();
  const handlers = buildHandlers({ agents, agentReads: reads });
  await handlers["agents:conversations"]({});
  reads.observe({ kind: "stream" });
  await handlers["agents:conversations"]({});
  assert.equal(calls, 1);
  await handlers["agents:delete-conversation"]({ slug: "dev", sessionId: "ses_1" });
  assert.deepEqual(await handlers["agents:conversations"]({}), { conversations: [{ id: "r2" }] }, "the list read after a delete never shows the deleted one");
});

// B4: the conversation list is read from opencode's database in one query, the per-agent HTTP listing is the fallback
test("conversations: every agent home is read in ONE database query (top-level sessions only, every spelling of each home); opencode is asked nothing", async () => {
  const asked = [];
  let root;
  const records = () => [
    { id: "ses_dev_new", directory: join(root, "dev", "home"), title: "Fix the upload", time: { created: 100, updated: 900 } },
    { id: "ses_dev_old", directory: join(root, "dev", "home"), title: "Older", time: { created: 10, updated: 50 } },
    { id: "ses_manta", directory: join(root, "manta", "home"), title: "Manta's", time: { created: 20, updated: 500 } },
    { id: "ses_internal", directory: join(root, "dev", "home"), title: "title helper", agent: "title", time: { created: 300, updated: 950 } },
    { id: "ses_child", parentID: "ses_dev_new", directory: join(root, "dev", "home"), title: "subagent", time: { created: 400, updated: 960 } },
    { id: "ses_elsewhere", directory: "/work/envie", title: "a project chat", time: { created: 1, updated: 2 } },
  ];
  const f = await fixture({ readSessionsInDirectories: async (dirs, opts) => (asked.push({ dirs, opts }), records().filter((r) => dirs.includes(r.directory))) });
  root = f.root;
  try {
    const { conversations } = await f.engine.conversations({});
    assert.deepEqual(conversations.map((c) => [c.slug, c.id, c.title]), [["dev", "ses_dev_new", "Fix the upload"], ["manta", "ses_manta", "Manta's"], ["dev", "ses_dev_old", "Older"]], "newest first; no helper session, no child session, no project chat");
    assert.equal(asked.length, 1, "one query for every agent");
    assert.deepEqual(asked[0].opts, { topLevelOnly: true });
    assert.ok(asked[0].dirs.includes(join(root, "dev", "home")) && asked[0].dirs.includes(join(root, "manta", "home")));
    assert.equal(f.stub.listSessions, 0, "opencode was asked for no session list");
  } finally {
    await f.cleanup();
  }
});

test("conversations: the database can't be read → the same list comes from opencode, one listing per agent (the fallback), and the failure is logged", async () => {
  const warned = [];
  let root;
  const f = await fixture({ readSessionsInDirectories: async () => { throw Object.assign(new Error("db busy"), { code: "timeout" }); }, log: { warn: (m) => warned.push(m) } });
  root = f.root;
  try {
    f.stub.httpSessions = [{ id: "ses_dev_new", directory: join(root, "dev", "home"), title: "Fix the upload", time: { created: 100, updated: 900 } }];
    const { conversations } = await f.engine.conversations({});
    assert.deepEqual(conversations.map((c) => [c.slug, c.id, c.title]), [["dev", "ses_dev_new", "Fix the upload"]]);
    assert.ok(f.stub.listSessions >= 2, "each agent home was listed through opencode");
    assert.equal(warned.filter((m) => /couldn't read the agents' conversations from opencode's database/.test(m)).length, 1, "logged once for the whole list, not once per agent");
  } finally {
    await f.cleanup();
  }
});

// The named-models migration (spec 2026-12-29-no-auto-model §6) over a made-up store.

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { createNamedModelsMigration } from "./namedModelsMigration.mjs";

const HAIKU = "anthropic/claude-haiku-5";
const SONNET = "anthropic/claude-sonnet-5";
const OPUS = "anthropic/claude-opus-5";
const FREE = "opencode/free-model";
const obj = (key) => ({ providerID: key.split("/")[0], modelID: key.split("/")[1] });
const row = (key) => ({ providerID: key.split("/")[0], id: key.split("/")[1], status: "active" });
const run = (routineId, endedAt, extra = {}) => ({ id: `${routineId}-${endedAt}`, routineId, status: "done", endedAt, ...extra });

/** A box with routines with and without runs and agents, headless ones, a paused and a chosen one, agents, queued tasks and chats. */
function world() {
  const w = {
    models: [row(HAIKU), row(SONNET), row(OPUS), row(FREE)],
    setUp: ["anthropic"], // OpenCode's free models are listed with nobody signed in
    settlesIn: 0,
    config: { defaultModel: obj(OPUS), modelRouting: { preset: "economy" } },
    routines: [
      { id: "ran" },
      { id: "headless" },
      { id: "never", enabled: false }, // paused
      { id: "chosen", model: obj(SONNET) },
      { id: "agentRan", agent: "dev" },
      { id: "agentNever", agent: "dev" },
      { id: "refresh", kind: "agent-refresh" },
    ],
    runs: [
      run("ran", 10, { model: SONNET }),
      run("ran", 20, { model: HAIKU, modelAuto: true }),
      run("headless", 15, { sessionID: "ses_headless" }),
      run("agentRan", 30, { model: SONNET, via: "job" }),
    ],
    sessions: { ses_headless: { model: obj(SONNET) } },
    agents: { dev: null, scout: null },
    jobs: [
      { id: "old", status: "done", agent: "agent-scout", finishedAt: 5, launch: { model: obj(HAIKU) } },
      { id: "plain", status: "done", finishedAt: 6, launch: { model: obj(HAIKU) } },
      { id: "qRoutine", status: "queued", routine: { routineId: "never" } },
      { id: "qPlain", status: "queued" },
      { id: "qSent", status: "queued", launch: { model: obj(SONNET) } },
      { id: "qNamed", status: "queued", requestedModel: OPUS },
    ],
    chats: ["ses_chat", "ses_saved", "ses_silent"],
    saved: { ses_saved: obj(OPUS) },
    replies: { ses_chat: obj(HAIKU), ses_saved: obj(HAIKU) },
    mark: {},
    writes: [],
    failAgent: null,
    waitingCard: null,
    failSessions: false,
  };
  const write = (what) => w.writes.push(what);
  w.migration = createNamedModelsMigration({
    whenListSettled: async () => {
      w.settlesIn = 0;
      w.onSettled?.();
    },
    settlesInMs: () => w.settlesIn,
    userProviderIds: async () => {
      if (w.setUp instanceof Error) throw w.setUp;
      return w.setUp;
    },
    listModels: async () => w.models,
    configGet: async () => w.config,
    ensureDefault: async () => {},
    storedRouting: () => w.config.modelRouting,
    configUpdate: async (patch) => {
      write("config");
      Object.assign(w.config, patch);
    },
    agents: {
      unnamed: async () => Object.entries(w.agents).filter(([, m]) => !m).map(([slug]) => ({ slug, key: `agent-${slug}` })),
      modelOf: async (key) => w.agents[key.slice("agent-".length)] ?? null,
      set: async (slug, model) => {
        if (w.failAgent === slug) throw new Error("that file can't be edited");
        if (w.waitingCard === slug) return false;
        write(`agent ${slug}`);
        w.agents[slug] = model;
      },
    },
    routines: {
      facts: async () => ({ routines: w.routines, runs: w.runs }),
      setModel: async (id, model) => {
        write(`routine ${id}`);
        w.routines = w.routines.map((r) => (r.id === id ? { ...r, model } : r));
      },
    },
    jobs: {
      list: async () => w.jobs,
      setModels: async (models) => {
        write("jobs");
        w.jobs = w.jobs.map((j) => (models.has(j.id) ? { ...j, requestedModel: models.get(j.id), model: models.get(j.id) } : j));
      },
    },
    sessionModels: async (ids) => {
      if (w.failSessions) throw new Error("history read timed out");
      return Object.fromEntries(ids.filter((id) => w.sessions[id]).map((id) => [id, w.sessions[id]]));
    },
    chats: {
      list: async () => w.chats,
      saved: async () => w.saved,
      lastReply: async (sid) => w.replies[sid] ?? null,
      seed: async ({ sessions }) => {
        write("chat");
        for (const [sid, m] of Object.entries(sessions)) w.saved[sid] ??= m;
      },
    },
    marker: { load: async () => w.mark, save: async (m) => (w.mark = m) },
  });
  w.routineModel = (id) => {
    const m = w.routines.find((r) => r.id === id).model;
    return m ? `${m.providerID}/${m.modelID}` : null;
  };
  w.jobModel = (id) => w.jobs.find((j) => j.id === id).requestedModel ?? null;
  return w;
}

describe("named-models migration", () => {
  test("every item gets what it has been running on, else the default; a chosen model is untouched", async () => {
    const w = world();
    assert.deepEqual(await w.migration.run(), { left: 0 });
    assert.equal(w.routineModel("ran"), HAIKU, "its own newest run");
    assert.equal(w.routineModel("headless"), SONNET, "read off the headless run's session");
    assert.equal(w.routineModel("never"), HAIKU, "what unassigned routines run on, not the default");
    assert.equal(w.routineModel("chosen"), SONNET);
    assert.equal(w.routineModel("agentRan"), SONNET, "an agent routine that ran as a project task keeps that model");
    assert.equal(w.routineModel("agentNever"), null, "it runs on its agent's model");
    assert.equal(w.routineModel("refresh"), null);
    assert.deepEqual(w.agents, { dev: OPUS, scout: HAIKU });
    assert.equal(w.jobModel("qRoutine"), HAIKU, "its routine's, as just filled");
    assert.equal(w.jobModel("qPlain"), HAIKU, "what the last unnamed plain task ran on");
    assert.equal(w.jobModel("qSent"), SONNET);
    assert.equal(w.jobModel("qNamed"), OPUS);
    assert.deepEqual(w.saved, { ses_chat: obj(HAIKU), ses_saved: obj(OPUS) });
    assert.equal(w.config.modelRouting, undefined);
  });

  test("the settings every install was given are cleared too", async () => {
    const w = world();
    w.config.modelRouting = { preset: "balanced" };
    await w.migration.run();
    assert.equal(w.config.modelRouting, undefined);
  });

  test("a second start writes nothing, and a choice cleared meanwhile is not filled again", async () => {
    const w = world();
    await w.migration.run();
    w.writes.length = 0;
    delete w.saved.ses_chat;
    await w.migration.run();
    assert.deepEqual(w.writes, []);
    assert.equal(w.saved.ses_chat, undefined);
  });

  test("nothing is written from an empty list; a later start fills", async () => {
    const w = world();
    const models = w.models;
    w.models = [];
    await assert.rejects(w.migration.run(), /no model is listed/);
    assert.deepEqual(w.writes, []);
    w.models = models;
    await w.migration.run();
    assert.equal(w.routineModel("ran"), HAIKU);
  });

  test("an agent routine created or cleared after the migration is not pinned to its last run", async () => {
    const w = world();
    await w.migration.run();
    w.runs.push(run("agentNever", 99, { model: HAIKU }));
    w.writes.length = 0;
    await w.migration.run();
    assert.deepEqual(w.writes, []);
    assert.equal(await w.migration.forRoutine(w.routines.find((r) => r.id === "agentNever")), null);
  });

  test("a partial list is waited out: the full list is what gets saved", async () => {
    const w = world();
    const full = w.models;
    w.models = [row(OPUS)]; // the other sign-ins haven't loaded
    w.settlesIn = 60_000;
    w.onSettled = () => (w.models = full);
    await w.migration.run();
    assert.equal(w.routineModel("ran"), HAIKU);
    assert.equal(w.agents.scout, HAIKU);
  });

  test("while the list is partial a launch gets its past model, and nothing is saved", async () => {
    const w = world();
    w.models = [row(OPUS)];
    w.settlesIn = 60_000;
    const routine = (id) => w.routines.find((r) => r.id === id);
    assert.equal(await w.migration.forRoutine(routine("ran")), HAIKU);
    assert.equal(await w.migration.forRoutine(routine("headless")), SONNET);
    assert.equal(await w.migration.forRoutine(routine("agentNever")), null);
    assert.equal(await w.migration.forAgent("scout", "agent-scout"), HAIKU);
    assert.equal(await w.migration.forJob(w.jobs.find((j) => j.id === "qPlain")), HAIKU);
    assert.deepEqual(w.writes, []);
  });

  test("a past model that is no longer approved is passed over", async () => {
    const w = world();
    w.config.deactivatedSubagents = [HAIKU];
    await w.migration.run();
    assert.equal(w.routineModel("ran"), SONNET, "its older run");
    assert.equal(w.agents.scout, OPUS);
  });

  test("a history read that times out leaves that routine for later, never on a costlier model", async () => {
    const w = world();
    w.failSessions = true;
    assert.deepEqual(await w.migration.run(), { left: 1 });
    assert.equal(w.routineModel("headless"), null);
    assert.equal(w.routineModel("ran"), HAIKU);
    assert.deepEqual(w.config.modelRouting, { preset: "economy" }, "kept while something is left");
    w.failSessions = false;
    assert.deepEqual(await w.migration.run(), { left: 0 });
    assert.equal(w.routineModel("headless"), SONNET);
  });

  test("an unrun routine follows the same order on a retry after a partial fill", async () => {
    const w = world();
    const never = w.routines.find((r) => r.id === "never");
    w.routines = w.routines.filter((r) => r !== never);
    await w.migration.run();
    w.routines = [...w.routines, never];
    await w.migration.run();
    assert.equal(w.routineModel("never"), HAIKU);
  });

  test("one item that can't be written doesn't stop the rest", async () => {
    const w = world();
    w.failAgent = "dev";
    assert.deepEqual(await w.migration.run(), { left: 1 });
    assert.equal(w.agents.scout, HAIKU);
    assert.equal(w.routineModel("ran"), HAIKU);
    assert.equal(w.jobModel("qPlain"), HAIKU);
  });

  test("with only the free models nobody signed in to, nothing is saved; a sign-in fills", async () => {
    const w = world();
    w.setUp = [];
    w.models = [row(FREE)];
    w.config = { defaultModel: obj(FREE), modelRouting: { preset: "economy" } };
    await assert.rejects(w.migration.run(), /no provider you set up/);
    assert.deepEqual(w.writes, []);
    assert.deepEqual(w.mark, {});
    w.setUp = ["anthropic"];
    w.models = [row(HAIKU), row(SONNET), row(OPUS), row(FREE)];
    w.config.defaultModel = obj(OPUS);
    assert.deepEqual(await w.migration.run(), { left: 0 });
    assert.equal(w.routineModel("ran"), HAIKU);
    assert.equal(w.agents.dev, OPUS);
  });

  test("providers that can't be read write nothing and are read again", async () => {
    const w = world();
    w.setUp = new Error("couldn't read the providers");
    await assert.rejects(w.migration.run(), /couldn't read the providers/);
    assert.deepEqual(w.writes, []);
    assert.deepEqual(w.mark, {});
    w.setUp = ["anthropic"];
    assert.deepEqual(await w.migration.run(), { left: 0 });
  });

  test("a routine keeps the free model it really ran on; one that never ran is not given it", async () => {
    const w = world();
    w.runs = [run("ran", 20, { model: FREE, modelAuto: true })];
    await w.migration.run();
    assert.equal(w.routineModel("ran"), FREE);
    assert.equal(w.routineModel("never"), OPUS, "another routine's free run is not picked for it");
  });

  test("a plain task is stored under OpenCode's own `build` agent: another one's free model is not picked for it either", async () => {
    const w = world();
    w.jobs = [
      { id: "old", status: "done", agent: "build", finishedAt: 6, launch: { model: obj(FREE) } },
      { id: "waiting", status: "queued", agent: "build" },
    ];
    assert.equal(await w.migration.forJob(w.jobs[1]), OPUS);
    await w.migration.run();
    assert.equal(w.jobModel("waiting"), OPUS);
    w.jobs = [{ ...w.jobs[0], launch: { model: obj(SONNET) } }, { id: "next", status: "queued", agent: "build" }];
    assert.equal(await w.migration.forJob(w.jobs[1]), SONNET, "one from a provider they set up is");
  });

  test("a queued task whose model can't be told yet is not answered with none", async () => {
    const w = world();
    const waiting = { id: "waiting", status: "queued", agent: "build" };
    w.jobs = [waiting];
    w.config.defaultModel = null;
    w.settlesIn = 60_000;
    await assert.rejects(w.migration.forJob(waiting), /aren't all loaded/, "the list is still loading");
    w.settlesIn = 0;
    const providers = w.setUp;
    w.setUp = new Error("couldn't read the providers");
    await assert.rejects(w.migration.forJob(waiting), /aren't all loaded/, "it isn't known what the user set up");
    w.setUp = providers;
    assert.equal(await w.migration.forJob(waiting), HAIKU);
    w.setUp = [];
    assert.equal(await w.migration.forJob(waiting), null, "nothing of theirs to run on: the launch says so");
  });

  test("an agent with a change waiting for a click is left for later", async () => {
    const w = world();
    w.waitingCard = "dev";
    assert.deepEqual(await w.migration.run(), { left: 1 });
    assert.equal(w.agents.dev, null);
    assert.equal(w.agents.scout, HAIKU);
    w.waitingCard = null;
    assert.deepEqual(await w.migration.run(), { left: 0 });
    assert.equal(w.agents.dev, OPUS);
  });

  /** A box where nothing has run yet, so only the default (or its stand-in) can fill anything. */
  function unrun(config) {
    const w = world();
    Object.assign(w.config, config);
    w.runs = [];
    w.jobs = [];
    return w;
  }

  test("a default turned off for background work: another model of its provider that is on, for what is saved and what is new", async () => {
    const GPT = "openai/gpt-6-sol";
    const w = unrun({ deactivatedSubagents: [OPUS] });
    w.models = [row(GPT), row(HAIKU), row(OPUS), row(FREE)];
    w.setUp = ["openai", "anthropic"];
    assert.equal(await w.migration.forNew(), HAIKU);
    assert.deepEqual(await w.migration.run(), { left: 0 });
    assert.equal(w.agents.dev, HAIKU);
    assert.equal(w.routineModel("never"), HAIKU);
    assert.deepEqual(w.config.defaultModel, obj(OPUS), "the default itself stays");
    w.config.deactivatedSubagents = [OPUS, HAIKU];
    assert.equal(await w.migration.forNew(), GPT, "with none left there, one of another provider they set up");
  });

  test("no default at all: a model that is on, from a provider the user set up", async () => {
    const w = unrun({ defaultModel: null });
    w.models = [row(FREE), row(HAIKU)];
    assert.deepEqual(await w.migration.run(), { left: 0 });
    assert.equal(w.agents.dev, HAIKU);
    assert.equal(w.routineModel("never"), HAIKU);
  });

  test("a default that isn't listed gets no stand-in: its provider may be back in a minute", async () => {
    const w = unrun({ defaultModel: obj("openai/gpt-6-sol") });
    assert.ok((await w.migration.run()).left > 0);
    assert.deepEqual(w.agents, { dev: null, scout: null });
    assert.equal(w.routineModel("never"), null);
    assert.equal(await w.migration.forNew(), null);
  });

  test("a default from a provider nobody set up is not handed to anything: a model of theirs is", async () => {
    const w = unrun({ defaultModel: obj(FREE) });
    assert.deepEqual(await w.migration.run(), { left: 0 });
    assert.equal(w.routineModel("never"), HAIKU);
    assert.deepEqual(w.agents, { dev: HAIKU, scout: HAIKU });
  });
});

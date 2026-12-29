// The default model is set once one can be used, and a message with no model gets the chat's own
// (spec 2026-12-29-no-auto-model §4).

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { createDefaultModelKeeper, createSessionModelResolver } from "./defaultModel.mjs";
import { seedModelPrefs } from "./modelPrefs.mjs";

const opus = { providerID: "anthropic", id: "claude-opus", status: "active" };
const sonnet = { providerID: "anthropic", id: "claude-sonnet", status: "active" };
const gpt = { providerID: "openai", id: "gpt", status: "active" };
const gptFast = { providerID: "openai", id: "gpt-fast", status: "active" };
const MODELS = [opus, sonnet, gpt, gptFast];
const ref = (m) => ({ providerID: m.providerID, modelID: m.id });

function keeper({ config = {}, models = MODELS, recents = [], sessions = {}, chats = [], replies = {}, own = ref(opus), whenListSettled = async () => {}, setUp = () => ["anthropic", "openai"] } = {}) {
  const writes = [];
  const saved = [];
  const state = { config: { ...config } };
  const k = createDefaultModelKeeper({
    whenListSettled,
    userProviderIds: async () => setUp(),
    listModels: async () => {
      if (models instanceof Error) throw models;
      return typeof models === "function" ? models() : models;
    },
    configGet: async () => state.config,
    configUpdate: async (patch) => {
      writes.push(patch);
      Object.assign(state.config, patch);
      return state.config;
    },
    opencodeDefault: async () => own,
    getModelPrefs: async () => ({ sessions: { ...sessions }, recents }),
    seedModelPrefs: (input) =>
      seedModelPrefs(input, {
        load: () => ({ sessions, recents: [] }),
        save: async (next) => {
          for (const id of Object.keys(input.sessions)) {
            const { providerID, modelID } = next.sessions[id];
            saved.push([id, { providerID, modelID }]);
          }
        },
      }),
    listChatSessions: async () => chats,
    lastReplyModel: async (id) => {
      if (replies[id] instanceof Error) throw replies[id];
      return replies[id] ?? null;
    },
  });
  return { k, writes, saved };
}

describe("the default model is kept set", () => {
  test("the newest recent choice that is still usable wins", async () => {
    const h = keeper({ recents: [{ providerID: "gone", modelID: "x" }, ref(sonnet), ref(gpt)] });
    await h.k.ensure();
    assert.deepEqual(h.writes, [{ defaultModel: ref(sonnet) }]);
  });

  test("a fast recent is saved under its fast id", async () => {
    const h = keeper({ recents: [{ ...ref(gpt), fast: true }] });
    await h.k.ensure();
    assert.deepEqual(h.writes, [{ defaultModel: ref(gptFast) }]);
  });

  test("with no recent, opencode's own default is used", async () => {
    const h = keeper({ own: ref(gpt) });
    await h.k.ensure();
    assert.deepEqual(h.writes, [{ defaultModel: ref(gpt) }]);
  });

  test("opencode's default is skipped when the user unticked it", async () => {
    const h = keeper({ own: ref(opus), config: { deactivatedMainModels: ["anthropic/claude-opus"] } });
    await h.k.ensure();
    assert.deepEqual(h.writes, [{ defaultModel: ref(sonnet) }]);
  });

  test("a default someone chose is never moved, even one that is gone", async () => {
    const h = keeper({ config: { defaultModel: { providerID: "gone", modelID: "x" } } });
    await h.k.ensure();
    assert.deepEqual(h.writes, []);
  });

  test("an unreadable model list rejects and writes nothing", async () => {
    const h = keeper({ models: new Error("model list unavailable"), chats: ["s1"], replies: { s1: ref(gpt) } });
    await assert.rejects(h.k.ensure(), /unavailable/);
    assert.deepEqual(h.writes, []);
    assert.deepEqual(h.saved, []);
  });

  test("OpenCode's free models alone save nothing; once Claude appears, a Claude model is saved", async () => {
    const free = { providerID: "opencode", id: "big-pickle", status: "active" };
    let list = [free];
    let mine = [];
    const h = keeper({ models: () => list, setUp: () => mine, recents: [ref(free)], own: ref(free), chats: ["s1"], replies: { s1: ref(free) } });
    await h.k.ensure();
    assert.deepEqual(h.writes, []);
    assert.deepEqual(h.saved, []);
    list = [free, opus];
    mine = ["anthropic"];
    await h.k.ensure();
    assert.deepEqual(h.writes, [{ defaultModel: ref(opus) }]);
  });

  test("providers that can't be read are not \"nobody signed in\": nothing is saved and it rejects", async () => {
    const h = keeper({
      setUp: () => {
        throw new Error("couldn't read the providers");
      },
    });
    await assert.rejects(h.k.ensure(), /providers/);
    assert.deepEqual(h.writes, []);
  });

  test("an empty list writes nothing and rejects, so the caller asks again", async () => {
    const h = keeper({ models: [] });
    await assert.rejects(h.k.ensure(), /no model is listed/);
    assert.deepEqual(h.writes, []);
  });

  test("nothing is read or written until the list has settled: a partial list never decides", async () => {
    let settle;
    const settled = new Promise((r) => (settle = r));
    let list = [gpt];
    const h = keeper({ models: () => list, recents: [ref(sonnet)], own: ref(gpt), whenListSettled: () => settled });
    const run = h.k.ensure();
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(h.writes, []);
    list = MODELS;
    settle();
    await run;
    assert.deepEqual(h.writes, [{ defaultModel: ref(sonnet) }]);
  });

  test("a model the user picked while the chats were being read is not overwritten", async () => {
    const sessions = {};
    const replies = {
      get s1() {
        sessions.s1 = ref(opus);
        return ref(gpt);
      },
    };
    const h = keeper({ chats: ["s1"], sessions, replies });
    // the pick lands after the keeper read the saved choices
    await h.k.ensure();
    assert.deepEqual(sessions.s1, ref(opus));
    assert.deepEqual(h.saved, []);
  });

  test("open chats keep the model they run on before the default appears; chosen ones are untouched", async () => {
    const h = keeper({
      chats: ["replied", "chosen", "empty", "unreadable"],
      sessions: { chosen: ref(opus) },
      replies: { replied: ref(gpt), chosen: ref(gpt), unreadable: new Error("boom") },
    });
    await h.k.ensure();
    assert.deepEqual(h.saved, [["replied", ref(gpt)]]);
    assert.equal(h.writes.length, 1);
  });
});

function resolver({ record, session = {}, state = "found", last = null, agentModel = null, def = ref(opus), models = MODELS } = {}) {
  return createSessionModelResolver({
    listModels: async () => {
      if (models instanceof Error) throw models;
      return models;
    },
    configGet: async () => ({ defaultModel: def }),
    getModelPrefs: async () => ({ sessions: record ? { s: record } : {} }),
    lastReplyModel: async () => {
      if (last instanceof Error) throw last;
      return last;
    },
    readSession: async () => ({ state, session: { directory: "/d", ...session } }),
    agentModel: async () => agentModel,
  });
}

describe("the model of a message that names none", () => {
  test("the chat's saved choice comes first and is not saved again", async () => {
    const r = resolver({ record: { ...ref(sonnet), variant: "high", updatedAt: 1 }, last: ref(gpt) });
    assert.deepEqual(await r.resolve("s"), { model: { ...ref(sonnet), variant: "high" }, save: false });
  });

  test("then the last reply, before the default, so a chat never jumps", async () => {
    assert.deepEqual(await resolver({ last: ref(gpt) }).resolve("s"), { model: ref(gpt), save: true });
  });

  test("the last reply keeps the session's effort level while it is on the same model", async () => {
    const r = resolver({ last: ref(gpt), session: { model: { providerID: "openai", id: "gpt", variant: "high" } } });
    assert.deepEqual((await r.resolve("s")).model, { ...ref(gpt), variant: "high" });
  });

  test("a new chat with a model already set on it keeps that one", async () => {
    const r = resolver({ session: { model: { providerID: "anthropic", id: "claude-sonnet" } } });
    assert.deepEqual((await r.resolve("s")).model, ref(sonnet));
  });

  test("a new agent chat gets the agent's model; a new plain chat the default", async () => {
    assert.deepEqual((await resolver({ session: { agent: "writer" }, agentModel: ref(gpt) }).resolve("s")).model, ref(gpt));
    assert.deepEqual((await resolver({ session: { agent: "build" }, agentModel: ref(gpt) }).resolve("s")).model, ref(opus));
  });

  test("nothing is filled or saved when something can't be read or the model is gone", async () => {
    assert.equal(await resolver({ models: new Error("unavailable") }).resolve("s"), null);
    assert.equal(await resolver({ last: new Error("history") }).resolve("s"), null);
    assert.equal(await resolver({ state: "unknown" }).resolve("s"), null);
    assert.equal(await resolver({ last: { providerID: "gone", modelID: "x" } }).resolve("s"), null);
    assert.equal(await resolver({ def: null }).resolve("s"), null);
  });
});

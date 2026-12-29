// `opencode:prompt` / `opencode:run-command` with no model are filled and the result saved; the default can't be cleared
// (spec 2026-12-29-no-auto-model §4).

import { test } from "node:test";
import assert from "node:assert/strict";
import { buildHandlers } from "./rpc.mjs";
import { getModelPrefs } from "./modelPrefs.mjs";
import { stubRpcDeps } from "./fixtures/rpcStubDeps.mjs";

const gpt = { providerID: "openai", modelID: "gpt" };

function world({ config = {} } = {}) {
  const sent = [];
  const commands = [];
  const updates = [];
  const oc = {
    listModels: async () => [{ providerID: "openai", id: "gpt" }],
    lastUsedModelStrict: async () => gpt,
    readSession: async () => ({ state: "found", session: { directory: "/d" } }),
    getAgentModel: async () => null,
    sendPrompt: async (input) => void sent.push(input),
    runCommand: async (input) => void commands.push(input),
    listCommands: async () => [],
    listSkills: async () => [],
  };
  const handlers = buildHandlers(
    stubRpcDeps({
      oc,
      bus: { publish: () => {} },
      local: {
        configGet: async () => ({ projects: [], ...config }),
        configUpdate: async (patch) => {
          updates.push(patch);
          return { ...config, ...patch };
        },
      },
    }),
  );
  return { handlers, oc, sent, commands, updates };
}

test("a prompt with no model is sent on the last reply's model, which is saved", async () => {
  const w = world();
  await w.handlers["opencode:prompt"]({ sessionId: "ses_fill_prompt", text: "hi" });
  assert.deepEqual(w.sent[0].model, gpt);
  const saved = (await getModelPrefs()).sessions.ses_fill_prompt;
  assert.equal(saved.modelID, "gpt");
});

test("a model the user picked while the message was being sent is not overwritten", async () => {
  const w = world();
  const pick = { providerID: "anthropic", modelID: "picked" };
  w.oc.sendPrompt = async () => void (await w.handlers["model-prefs:set"]({ sessionId: "ses_race", selection: pick }));
  await w.handlers["opencode:prompt"]({ sessionId: "ses_race", text: "hi" });
  assert.equal((await getModelPrefs()).sessions.ses_race.modelID, "picked");
});

test("a named model and a steered message are left alone", async () => {
  const w = world();
  await w.handlers["opencode:prompt"]({ sessionId: "ses_named", text: "hi", model: { providerID: "a", modelID: "b" } });
  await w.handlers["opencode:prompt"]({ sessionId: "ses_steer", text: "hi", delivery: "steer" });
  assert.deepEqual(w.sent[0].model, { providerID: "a", modelID: "b" });
  assert.equal(w.sent[1].model, undefined);
  const { sessions } = await getModelPrefs();
  assert.equal(sessions.ses_named, undefined);
  assert.equal(sessions.ses_steer, undefined);
});

test("a command with no model is filled the same way", async () => {
  const w = world();
  await w.handlers["opencode:run-command"]({ sessionId: "ses_fill_cmd", command: "x", arguments: "" });
  assert.deepEqual(w.commands[0].model, gpt);
  assert.equal((await getModelPrefs()).sessions.ses_fill_cmd.modelID, "gpt");
});

test("an older client clearing the default keeps it, and the rest of its save goes through", async () => {
  const w = world({ config: { defaultModel: gpt } });
  const out = await w.handlers["config:update"]({ defaultModel: null, chatAutoAllow: true });
  assert.deepEqual(w.updates, [{ chatAutoAllow: true }]);
  assert.deepEqual(out.defaultModel, gpt);
});

test("delegate:start with no model picked passes the chat's model", async () => {
  const started = [];
  const handlers = buildHandlers(
    stubRpcDeps({
      oc: world().oc,
      bus: { publish: () => {} },
      local: { configGet: async () => ({ projects: [] }) },
      delegate: { startJob: async (input) => (started.push(input), { ok: true }) },
    }),
  );
  await handlers["delegate:start"]({ prompt: "do it", sessionID: "ses_1", directory: "/d" });
  assert.deepEqual([started[0].model, started[0].chatModel], [gpt, true]);
  await handlers["delegate:start"]({ prompt: "do it", sessionID: "ses_1", directory: "/d", model: gpt });
  assert.deepEqual([started[1].model, started[1].chatModel], [gpt, undefined], "one picked for the task is a choice for background work");
});

test("a chat whose saved model is gone is refused by name and nothing is sent", async () => {
  const w = world();
  const handlers = buildHandlers(
    stubRpcDeps({ oc: w.oc, bus: { publish: () => {} }, local: { configGet: async () => ({ projects: [] }) }, modelUnavailable: async () => "GPT" }),
  );
  await assert.rejects(handlers["opencode:prompt"]({ sessionId: "ses_gone", text: "hi" }), {
    message: "GPT isn't available any more. Pick another model for this chat.",
  });
  assert.equal(w.sent.length, 0);
});

test("an agent's own chat may run on a model ticked only for background work; another chat may not", async () => {
  const w = world();
  const session = { directory: "/d", agent: "agent-dev" };
  w.oc.readSession = async () => ({ state: "found", session });
  const handlers = buildHandlers(
    stubRpcDeps({
      oc: w.oc,
      bus: { publish: () => {} },
      local: { configGet: async () => ({ projects: [] }) },
      modelUnavailable: async (_model, surface) => (surface === "sub" ? null : "GPT"),
    }),
  );
  await handlers["opencode:prompt"]({ sessionId: "ses_agent", text: "hi", model: gpt });
  await handlers["opencode:run-command"]({ sessionId: "ses_agent", command: "x", arguments: "", model: gpt });
  assert.deepEqual([w.sent.length, w.commands.length], [1, 1]);
  session.agent = "build";
  await assert.rejects(handlers["opencode:prompt"]({ sessionId: "ses_plain", text: "hi", model: gpt }), /GPT isn't available any more/);
  assert.equal(w.sent.length, 1);
});

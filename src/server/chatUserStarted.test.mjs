// What counts as the user's own message for Ask (chatCommandRules.mjs `createUserStarted`), over the real send paths: oc.runCommand /
// oc.sendPrompt, the command correlator and the origin store. Only opencode's HTTP and the window timer are faked.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as oc from "./opencode.mjs";
import { CARD_DISMISSED_REF, createChatCommandRules, createUserStarted } from "./chatCommandRules.mjs";
import { createCommandCorrelator, createOriginStore } from "./commandOrigins.mjs";
import { createPromptOrigins } from "./promptOrigins.mjs";
import { MODES } from "./autonomy.mjs";

let sqliteOk = true;
try {
  await import("node:sqlite");
} catch {
  sqliteOk = false;
}

const DELETE = "gh release delete v1 --yes";
const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

async function world(fn) {
  const dir = mkdtempSync(join(tmpdir(), "manta-user-started-"));
  const store = createPromptOrigins({ path: join(dir, "state.sqlite"), warn: () => {} });
  const timers = [];
  let saved = {};
  const correlator = createCommandCorrelator({ origins: createOriginStore({ save: (o) => (saved = o) }), setTimer: (f) => timers.push(f) });
  const before = oc.getCommandCorrelator();
  oc.setPromptOrigins(store);
  oc.setCommandCorrelator(correlator);
  const posted = [];
  const prev = oc._setOcTransport(async (url, init) => {
    const path = new URL(url).pathname;
    if (path.endsWith("/api/skill")) return json({ data: [{ id: "release", name: "release" }] });
    if (path.endsWith("/command")) correlator.observeEnqueued("ses_a", "msg_cmd", "user");
    if (path.endsWith("/prompt")) posted.push(JSON.parse(init.body));
    return json({});
  });
  const userStarted = createUserStarted({ promptOrigins: store, correlator });
  // may a delete run in the turn made of this one message?
  const allowed = async (messageID, sessionID = "ses_a") => {
    const rules = createChatCommandRules({
      reach: async () => ({ kind: "manta" }),
      policy: async () => ({ ...MODES.balanced }),
      projectPatterns: async () => [],
      timeline: async () => [{ type: "user", id: messageID }, { type: "assistant" }],
      userStarted,
    });
    return (await rules.refusal(sessionID, "shell", DELETE)) === null;
  };
  try {
    await fn({ store, correlator, posted, allowed, closeWindows: () => timers.splice(0).forEach((f) => f()), saved: () => saved });
  } finally {
    oc._setOcTransport(prev);
    oc.setPromptOrigins(null);
    oc.setCommandCorrelator(before);
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("AC-2: a slash command the user types counts as their message, at once and after it is recorded", { skip: !sqliteOk }, async () => {
  await world(async ({ allowed, closeWindows, saved }) => {
    await oc.runCommand({ sessionId: "ses_a", command: "init", arguments: "", delivery: "steer", userTyped: true });
    assert.equal(await allowed("msg_cmd"), true, "the reply starts before the correlation window closes");
    closeWindows();
    await new Promise((r) => setImmediate(r));
    assert.equal(await allowed("msg_cmd"), true);
    assert.equal(await allowed("msg_cmd", "ses_other"), false);
    const reloaded = createOriginStore({ load: () => saved() });
    assert.equal(reloaded.isUserTyped("msg_cmd", "ses_a"), true, "kept over a restart");
  });
});

test("a command the box runs itself is not the user's message", { skip: !sqliteOk }, async () => {
  await world(async ({ allowed, closeWindows }) => {
    await oc.runCommand({ sessionId: "ses_a", command: "init", arguments: "", delivery: "steer" });
    assert.equal(await allowed("msg_cmd"), false);
    closeWindows();
    assert.equal(await allowed("msg_cmd"), false);
  });
});

test("AC-2: a skill the user types as a slash command counts; one the box sends does not", { skip: !sqliteOk }, async () => {
  await world(async ({ allowed, posted, store }) => {
    await oc.runCommand({ sessionId: "ses_a", command: "release", arguments: "", delivery: "steer", userTyped: true });
    assert.equal(await allowed(posted[0].id), true);
    assert.equal(store.isUserAuthored(posted[0].id), false, "a skill's expanded text is not evidence of the user's words");
    await oc.runCommand({ sessionId: "ses_a", command: "release", arguments: "", delivery: "steer" });
    assert.equal(await allowed(posted[1].id), false);
  });
});

test("a typed message and a card answer count; a dismissed card, another sender and another chat's message do not", { skip: !sqliteOk }, async () => {
  await world(async ({ allowed, posted }) => {
    await oc.sendPrompt({ sessionId: "ses_a", text: "go", origin: "user" });
    await oc.sendPrompt({ sessionId: "ses_a", text: "no card", origin: "user", sourceRef: CARD_DISMISSED_REF });
    await oc.sendPrompt({ sessionId: "ses_a", text: "tick", origin: "schedule" });
    assert.equal(await allowed(posted[0].id), true);
    assert.equal(await allowed(posted[0].id, "ses_other"), false);
    assert.equal(await allowed(posted[1].id), false);
    assert.equal(await allowed(posted[2].id), false);
    assert.equal(await allowed("msg_never_recorded"), false);
  });
});

// Consolidated work, phase 3c — the box half of Manta's topic tools in agents.mjs:
//   - `bindTopicCall`: a topic tool is bound to the lead's own LIVE call in a chat Manta leads that is a project's chat. A forged session or
//     message id, a changed argument, a replayed call, a chat that is not a project's, or a box with no topics all refuse, with the one sentence.
//   - the lead brief: the topic rules appear for a project chat only, hold the founder's overrides (no keep-as-chat, no hand-made topic, no
//     confirmation step) and are byte-stable.
// Fakes for opencode, the delegate and the registry; real folders; nothing live.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm, cp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAgentsEngine, TOPIC_RULES } from "./agents.mjs";
import { MODES } from "../shared/autonomyShared.mjs";
import { fakeConfigWriter } from "./fixtures/agentConfigFake.mjs";

const REAL_TEMPLATES = fileURLToPath(new URL("./agentTemplates", import.meta.url));
const AGENT = (name) => `---\nname: ${name}\ndescription: Does ${name} things.\nisolation: worktree\n---\nYou are ${name}.\n`;
const CHAT = "ses_project_chat";
const OTHER_CHAT = "ses_plain_chat";
const JOB_SES = "ses_job_child";
const ONLY = "Topics exist only in a project's chat with Manta.";

async function fixture({ topicsLead = "project" } = {}) {
  const base = await mkdtemp(join(tmpdir(), "agents-topics-"));
  const home = join(base, "home");
  const root = join(home, ".manta", "agents");
  const templatesDir = join(base, "templates");
  await mkdir(root, { recursive: true });
  await mkdir(join(templatesDir, "dev"), { recursive: true });
  await writeFile(join(templatesDir, "dev", "agent.md"), AGENT("Dev"));
  for (const t of ["manta", "architect"]) await cp(join(REAL_TEMPLATES, t), join(templatesDir, t), { recursive: true });
  await mkdir(join(base, "projects", "envie"), { recursive: true });
  const dir = await realpath(join(base, "projects", "envie"));
  const world = {
    messages: {},
    sessions: {
      [CHAT]: { id: CHAT, directory: dir },
      [OTHER_CHAT]: { id: OTHER_CHAT, directory: dir },
      [JOB_SES]: { id: JOB_SES, directory: dir, parentID: CHAT },
    },
    liveJobs: new Set([JOB_SES]),
    chatLookup: topicsLead,
  };
  const topicsLeadDep = topicsLead === "none" ? null : {
    projectChatOf: async (sid) => {
      if (world.chatLookup === "throws") throw new Error("topics store unreadable");
      return sid === CHAT ? { slug: "envie-1", liveSessionId: CHAT } : null;
    },
  };
  const engine = createAgentsEngine({
    root,
    home,
    templatesDir,
    editConfig: fakeConfigWriter({ cfg: { agent: {} }, edits: [], reloads: 0 }),
    reload: async () => ({ ok: true, reloaded: true }),
    log: { warn: () => {} },
    retryDelayMs: 0,
    oc: {
      listMessages: async (sid) => world.messages[sid] ?? [],
      readSession: async (sid) => (world.sessions[sid] ? { state: "found", session: world.sessions[sid] } : { state: "missing" }),
      sessionExists: async (id) => !!world.sessions[id],
      listQuestions: async () => [],
    },
    jobSessionState: async (sid, opts) => (world.liveJobs.has(sid) ? "live" : opts?.memoryOnly ? null : "none"),
    delegate: { startJob: async () => ({ ok: false }), startJobWithApproval: async () => ({ ok: false }), loadRecords: async () => [], loadRecordsStrict: async () => [], settleSeat: async () => ({ ok: true }) },
    tmux: { listProjects: async () => [], newWindow: async () => ({ windowIndex: 3 }), newSession: async () => ({ windowIndex: 0 }), restampSessionId: async () => {} },
    registry: { identify: async () => null, list: async () => [], get: async () => null, lookup: async () => null },
    configGet: async () => ({ chatAutoAllow: true }),
    autonomyPolicy: async () => MODES.balanced,
    listApprovedModels: async () => [],
    syncState: { refreshNow: async () => {} },
    ...(topicsLeadDep ? { topicsLead: topicsLeadDep } : {}),
  });
  await engine.init();
  return { engine, world, cleanup: () => rm(base, { recursive: true, force: true }) };
}

let seq = 0;
/** The lead's live call of `tool` with `input` in `session`: the assistant message holding the running tool part. Returns the body the tool posts. */
function liveCall(f, session, tool, input, { parentID = "msg_user_answered" } = {}) {
  const n = ++seq;
  const body = { sessionID: session, messageID: `msg_a${n}`, callID: `call_${n}`, ...input };
  (f.world.messages[session] ??= []).push({ info: { id: body.messageID, role: "assistant", agent: "build", parentID }, parts: [{ type: "tool", tool, callID: body.callID, state: { status: "running", input } }] });
  return body;
}

test("a topic tool bound to the lead's live call in a project chat gets the call's own session, the message it answers and its reply", async () => {
  const f = await fixture();
  try {
    const body = liveCall(f, CHAT, "topic_start", { title: "Fix cut-off addresses", earlierMessages: 2 }, { parentID: "msg_user_7" });
    assert.deepEqual(await f.engine.bindTopicCall(body, "topic_start"), { sessionId: CHAT, turnMessageId: "msg_user_7", assistantMessageId: body.messageID });
    // an optional argument the model left out is compared as absent, not as a value
    const plain = liveCall(f, CHAT, "topic_suggest", { topicId: "t_1" }, { parentID: "msg_user_8" });
    assert.equal((await f.engine.bindTopicCall(plain, "topic_suggest")).turnMessageId, "msg_user_8");
  } finally {
    await f.cleanup();
  }
});

test("a call is used once: replaying the same live call is refused", async () => {
  const f = await fixture();
  try {
    const body = liveCall(f, CHAT, "topic_title", { topicId: "t_1", title: "Menu reader" });
    assert.ok(!(await f.engine.bindTopicCall(body, "topic_title")).error);
    assert.equal((await f.engine.bindTopicCall(body, "topic_title")).error, ONLY);
  } finally {
    await f.cleanup();
  }
});

test("forged ids have no effect: a session, message or call id that names no live topic call is refused", async () => {
  const f = await fixture();
  try {
    const real = liveCall(f, CHAT, "topic_done", { topicId: "t_1", conclusion: "Shipped.", kind: "done" });
    const couldnt = "Couldn't verify this call; try again";
    // another session than the one holding the call
    assert.equal((await f.engine.bindTopicCall({ ...real, sessionID: OTHER_CHAT }, "topic_done")).error, couldnt);
    // a message id the session has no such call in
    assert.equal((await f.engine.bindTopicCall({ ...real, messageID: "msg_made_up" }, "topic_done")).error, couldnt);
    assert.equal((await f.engine.bindTopicCall({ ...real, callID: "call_made_up" }, "topic_done")).error, couldnt);
    // no call identity at all
    assert.equal((await f.engine.bindTopicCall({ sessionID: CHAT, topicId: "t_1" }, "topic_done")).error, ONLY);
    // arguments that differ from the live call's own input: a different topic, conclusion or kind
    for (const change of [{ topicId: "t_2" }, { conclusion: "Something else." }, { kind: "stopped" }]) {
      assert.equal((await f.engine.bindTopicCall({ ...real, ...change }, "topic_done")).error, ONLY, JSON.stringify(change));
    }
    // a topic tool name the live call is not
    assert.equal((await f.engine.bindTopicCall(real, "topic_start")).error, couldnt);
    // the genuine call still binds after all that (a refusal doesn't use it up)
    assert.deepEqual(await f.engine.bindTopicCall(real, "topic_done"), { sessionId: CHAT, turnMessageId: "msg_user_answered", assistantMessageId: real.messageID });
    assert.match((await f.engine.bindTopicCall(real, "topic_unknown")).error, /Unknown topic tool/);
  } finally {
    await f.cleanup();
  }
});

test("only a project's chat: a plain chat, a background job's session and a box without topics refuse with the one sentence", async () => {
  const f = await fixture();
  try {
    assert.equal((await f.engine.bindTopicCall(liveCall(f, OTHER_CHAT, "topic_suggest", { topicId: "t_1" }), "topic_suggest")).error, ONLY, "a chat that is not a project's");
    assert.equal((await f.engine.bindTopicCall(liveCall(f, JOB_SES, "topic_suggest", { topicId: "t_1" }), "topic_suggest")).error, ONLY, "a live background job's session");
    f.world.chatLookup = "throws";
    assert.equal((await f.engine.bindTopicCall(liveCall(f, CHAT, "topic_suggest", { topicId: "t_1" }), "topic_suggest")).error, "Couldn't check this conversation; try again", "an unreadable topics store is try-again, never a guess");
  } finally {
    await f.cleanup();
  }
  const bare = await fixture({ topicsLead: "none" });
  try {
    assert.equal((await bare.engine.bindTopicCall(liveCall(bare, CHAT, "topic_suggest", { topicId: "t_1" }), "topic_suggest")).error, ONLY);
  } finally {
    await bare.cleanup();
  }
});

test("the lead brief carries the topic rules in a project chat only, and the same bytes every time", async () => {
  const f = await fixture();
  try {
    const inProject = await f.engine.leadBrief(CHAT);
    assert.equal(inProject.status, "ok");
    assert.ok(inProject.text.includes(TOPIC_RULES), "the rules are in a project chat's brief");
    assert.equal((await f.engine.leadBrief(CHAT)).text, inProject.text, "byte-stable");
    const plain = await f.engine.leadBrief(OTHER_CHAT);
    assert.equal(plain.status, "ok");
    assert.ok(plain.text.length > 0 && !plain.text.includes("## Topics in this chat"), "a chat that is not a project's has the brief without them");
    assert.equal(inProject.text.replace(TOPIC_RULES, "").trim().length > 0, true);
    f.world.chatLookup = "throws";
    assert.equal((await f.engine.leadBrief(CHAT)).status, "unknown", "a failed look is try-again: the plugin keeps one brief per chat, so a guess would stick");
  } finally {
    await f.cleanup();
  }
  const bare = await fixture({ topicsLead: "none" });
  try {
    assert.ok(!(await bare.engine.leadBrief(CHAT)).text.includes("## Topics in this chat"), "a box with no topics doesn't tell Manta to use tools that refuse");
  } finally {
    await bare.cleanup();
  }
});

test("the topic rules say what rules.md says and nothing the founder removed", () => {
  const t = TOPIC_RULES;
  for (const must of ["topic_start", "topic_suggest", "topic_done", "topic_title", "earlierMessages: 2", "third round", "latest earlier messages that are in no topic", "When in doubt, start one", "Never ask the founder to confirm first", "question tool", "Never tell the founder a topic's id", "stopped"]) {
    assert.ok(t.includes(must), `holds: ${must}`);
  }
  for (const banned of [/keep as chat/i, /make this a topic/i, /handled quietly/i, /personal thread/i, /undo the sorting/i, /mark done/i]) assert.ok(!banned.test(t), `does not hold ${banned}`);
  assert.ok(t.length < 3500, "short enough to ride every reply of a project chat");
});

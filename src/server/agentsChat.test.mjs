// An agent's conversations, server side (docs/superpowers/specs/2026-11-28-agent-profile-redesign.md §2.2–2.4 and
// docs/screens/agents/conversations-combined-v2-decisions.md): New conversation starts a NEW session (with the agent's own key, in its
// home) and points the stored chat record at it, refusing nothing; `conversations` lists every session in an agent's home (a handoff
// chain as one entry, each with the projects of the tasks it started); `openChat` opens any one of them; `chats` says which session is
// the recorded one; the profile carries the instructions and the refresh day. Fakes for opencode and tmux.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm, cp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAgentsEngine, refreshDay, ARCHITECT_CHAT_REFUSAL } from "./agents.mjs";
import { fakeConfigWriter } from "./fixtures/agentConfigFake.mjs";

const REAL_TEMPLATES = fileURLToPath(new URL("./agentTemplates", import.meta.url));
const AGENT = (name, extra = "") => `---\nname: ${name}\ndescription: Does ${name} things.\nisolation: worktree\n${extra}---\nYou are ${name}.\n\n## How you work\n\nCarefully.\n`;

async function fixture() {
  const base = await mkdtemp(join(tmpdir(), "agents-chat-"));
  const root = join(base, "agents");
  const templatesDir = join(base, "templates");
  await mkdir(join(templatesDir, "dev"), { recursive: true });
  await writeFile(join(templatesDir, "dev", "agent.md"), AGENT("Dev"));
  for (const t of ["manta", "architect"]) await cp(join(REAL_TEMPLATES, t), join(templatesDir, t), { recursive: true });
  const calls = { createSession: [], restamp: [], refresh: 0, newWindow: [], newSession: [] };
  const world = { projects: [], sessions: new Set(), routines: new Map(), records: new Map(), jobs: [], jobsError: false, successors: {}, lines: {} };
  const config = { cfg: { agent: {} }, edits: [], reloads: 0 };
  const engine = createAgentsEngine({
    root,
    templatesDir,
    isGitRepo: async () => true,
    editConfig: fakeConfigWriter(config),
    reload: async () => ({ ok: true, reloaded: true }),
    log: { warn: () => {} },
    oc: {
      listMessages: async () => [],
      createSession: async (i) => (calls.createSession.push(i), { id: `ses_new${calls.createSession.length}` }),
      sessionExists: async (id) => world.sessions.has(id),
      readSession: async (id) => (world.records.has(id) ? { state: "found", session: world.records.get(id) } : { state: "missing" }),
      listSessions: async (dir) => [...world.records.values()].filter((r) => r.directory === dir),
    },
    successorOf: (id) => world.successors[id] ?? null,
    sessionLines: { read: async (targets) => Object.fromEntries(targets.map((t) => [t.sessionId, world.lines[t.sessionId] ?? ""])) },
    delegate: {
      startJob: async () => ({ ok: true, job: { id: "j" } }),
      loadRecords: async () => world.jobs,
      loadRecordsStrict: async () => {
        if (world.jobsError) throw new Error("the task store is unreadable");
        return world.jobs;
      },
    },
    tmux: {
      listProjects: async () => world.projects,
      newWindow: async (i) => (calls.newWindow.push(i), { windowIndex: 3 }),
      newSession: async (i) => (calls.newSession.push(i), { windowIndex: 0 }),
      restampSessionId: async (...a) => void calls.restamp.push(a),
    },
    registry: { identify: async () => null, list: async () => [] },
    syncState: { refreshNow: async () => calls.refresh++ },
    routines: {
      createInternal: async (i) => {
        const id = `rt${world.routines.size + 1}`;
        world.routines.set(id, { id, enabled: true, ...i });
        return world.routines.get(id);
      },
      update: async () => ({}),
      remove: async () => ({ deleted: true }),
      get: async (id) => ({ routine: world.routines.get(id) }),
    },
  });
  return { base, root, engine, calls, world, cleanup: () => rm(base, { recursive: true, force: true }) };
}

const chatFile = (f, slug) => join(f.root, slug, ".chat.json");

const homeOf = (f, slug) => join(f.root, slug, "home");
/** A session of an agent's home folder as OpenCode lists it. */
const conv = (f, slug, id, title, created, updated, extra = {}) => {
  const rec = { id, title, directory: homeOf(f, slug), time: { created, updated }, ...extra };
  f.world.records.set(id, rec);
  f.world.sessions.add(id);
  return rec;
};

test("clearChat (New conversation): a new untitled session with the agent's own key in its home, the chat record points at it, the window that carried the conversation is restamped, the old session is kept", async () => {
  const f = await fixture();
  try {
    await f.engine.init();
    await writeFile(chatFile(f, "dev"), JSON.stringify({ sessionId: "ses_old" }));
    f.world.projects = [{ tmuxSession: "manta-agents", windows: [{ index: 4, opencodeSessionId: "ses_old" }, { index: 5, opencodeSessionId: "ses_other" }] }];
    const out = await f.engine.clearChat({ slug: "dev" });
    assert.deepEqual(out, { sessionId: "ses_new1", windowIndex: 4 });
    assert.deepEqual(f.calls.createSession, [{ directory: homeOf(f, "dev"), agent: "agent-dev" }], "no title: OpenCode names it after the first turn");
    assert.deepEqual(JSON.parse(await readFile(chatFile(f, "dev"), "utf-8")), { sessionId: "ses_new1" });
    assert.deepEqual(f.calls.restamp, [["manta-agents", 4, "ses_new1"]], "only the agent's own window");
    assert.equal(f.calls.refresh, 1);
    // a following openChat reuses the new conversation (a window that carries it), it doesn't start another
    f.world.projects = [{ tmuxSession: "manta-agents", windows: [{ index: 4, opencodeSessionId: "ses_new1" }] }];
    assert.deepEqual(await f.engine.openChat({ slug: "dev" }), { tmuxSession: "manta-agents", windowIndex: 4 });
    assert.equal(f.calls.createSession.length, 1);
  } finally {
    await f.cleanup();
  }
});

test("clearChat: from the conversation the user is in (fromSessionId) it restamps THAT window, even when the recorded one is another", async () => {
  const f = await fixture();
  try {
    await f.engine.init();
    await writeFile(chatFile(f, "dev"), JSON.stringify({ sessionId: "ses_recorded" }));
    f.world.projects = [{ tmuxSession: "manta-agents", windows: [{ index: 4, opencodeSessionId: "ses_recorded" }, { index: 6, opencodeSessionId: "ses_in" }] }];
    const out = await f.engine.clearChat({ slug: "dev", fromSessionId: "ses_in" });
    assert.deepEqual(out, { sessionId: "ses_new1", windowIndex: 6 });
    assert.deepEqual(f.calls.restamp, [["manta-agents", 6, "ses_new1"]]);
  } finally {
    await f.cleanup();
  }
});

test("clearChat: with no window carrying the conversation a window is opened for the new one; the lead's conversation has no agent key; the Architect has none", async () => {
  const f = await fixture();
  try {
    await f.engine.init();
    const out = await f.engine.clearChat({ slug: "dev" });
    assert.deepEqual(out, { sessionId: "ses_new1", windowIndex: 0 }, "no agents tmux session yet: one is made with the window");
    assert.equal(f.calls.newSession.length, 1);
    assert.equal(f.calls.newSession[0].existingSessionId, "ses_new1");
    assert.deepEqual(f.calls.restamp, []);
    assert.deepEqual(JSON.parse(await readFile(chatFile(f, "dev"), "utf-8")), { sessionId: "ses_new1" });
    f.world.projects = [{ tmuxSession: "manta-agents", windows: [] }];
    assert.equal((await f.engine.clearChat({ slug: "dev" })).windowIndex, 3, "a window added to the agents' session");
    await assert.rejects(f.engine.clearChat({ slug: "architect" }), new RegExp(ARCHITECT_CHAT_REFUSAL));
    await assert.rejects(f.engine.clearChat({ slug: "ghost" }), /No agent named @ghost/);
    await f.engine.clearChat({ slug: "manta" });
    assert.equal("agent" in f.calls.createSession.at(-1), false, "the lead's chat runs on the default agent");
  } finally {
    await f.cleanup();
  }
});

test("clearChat refuses nothing: tasks still running from the conversation do not stop a new one, and they still report to the old conversation", async () => {
  const f = await fixture();
  try {
    await f.engine.init();
    await writeFile(chatFile(f, "dev"), JSON.stringify({ sessionId: "ses_old" }));
    conv(f, "dev", "ses_old", "Fix the flaky upload test", 1, 2);
    f.world.jobs = [{ id: "j1", status: "running", startedFrom: "agent-chat", parentSessionID: "ses_old", project: { slug: "ronda", name: "Ronda" }, createdAt: 5 }];
    const out = await f.engine.clearChat({ slug: "dev" });
    assert.equal(out.sessionId, "ses_new1");
    const list = (await f.engine.conversations()).conversations;
    assert.deepEqual(list.map((c) => c.id), ["ses_old"], "the old conversation is still listed (the new one is not listed until OpenCode has it)");
    assert.deepEqual(list[0].projects, [{ slug: "ronda", name: "Ronda" }]);
  } finally {
    await f.cleanup();
  }
});

test("conversations: every session in an agent's home, newest first across agents; a handoff chain is one entry; project labels come from the tasks started", async () => {
  const f = await fixture();
  try {
    await f.engine.init();
    conv(f, "dev", "d1", "Fix the flaky upload test", 100, 900);
    conv(f, "dev", "d2", "Explain the session graph", 50, 300);
    conv(f, "manta", "m_old", "LLM orchestration layer", 10, 400);
    conv(f, "manta", "m_new", "LLM orchestration layer", 400, 800);
    f.world.successors = { m_old: "m_new" };
    f.world.jobs = [
      { id: "j1", parentSessionID: "d1", project: { slug: "ronda", name: "Ronda" }, createdAt: 700 },
      { id: "j2", parentSessionID: "m_old", project: { slug: "manta", name: "MantaUI" }, createdAt: 450, startedFrom: "lead-handoff" },
      { id: "j3", parentSessionID: "m_new", project: { slug: "ronda", name: "Ronda" }, createdAt: 600 },
    ];
    const { conversations } = await f.engine.conversations();
    assert.deepEqual(conversations.map((c) => [c.slug, c.id]), [["dev", "d1"], ["manta", "m_new"], ["dev", "d2"]]);
    const chain = conversations.find((c) => c.id === "m_new");
    assert.equal(chain.parts, 2);
    assert.deepEqual(chain.earlierIds, ["m_old"]);
    assert.deepEqual(chain.projects, [{ slug: "ronda", name: "Ronda" }, { slug: "manta", name: "MantaUI" }], "the newest task's project first, the earlier part's tasks included");
    assert.deepEqual(conversations.find((c) => c.id === "d2").projects, [], "it only talked");
    assert.equal("line" in conversations[0], false, "lines only when asked");
  } finally {
    await f.cleanup();
  }
});

test("conversations: another folder's sessions, subagent children, internal sessions and the Architect's folder are not conversations; lines are added when asked", async () => {
  const f = await fixture();
  try {
    await f.engine.init();
    conv(f, "dev", "d1", "Real one", 1, 2);
    conv(f, "dev", "child", "A subagent", 1, 5, { parentID: "d1" });
    conv(f, "dev", "hidden", "oneshot", 1, 6, { metadata: { manta: { internal: true } } });
    f.world.records.set("elsewhere", { id: "elsewhere", title: "Project chat", directory: "/projects/ronda", time: { created: 1, updated: 9 } });
    conv(f, "architect", "a1", "Not a conversation", 1, 7);
    f.world.lines = { d1: "Added an index; search is 6× faster." };
    const out = await f.engine.conversations({ lines: true });
    assert.deepEqual(out.conversations.map((c) => c.id), ["d1"]);
    assert.equal(out.conversations[0].line, "Added an index; search is 6× faster.");
  } finally {
    await f.cleanup();
  }
});

test("conversations: when the tasks can't be read the project is unknown (null), never 'no project'; the list itself still comes", async () => {
  const f = await fixture();
  try {
    await f.engine.init();
    conv(f, "dev", "d1", "Real one", 1, 2);
    f.world.jobsError = true;
    const { conversations } = await f.engine.conversations();
    assert.deepEqual(conversations.map((c) => [c.id, c.projects]), [["d1", null]]);
  } finally {
    await f.cleanup();
  }
});

test("openChat with a sessionId opens THAT conversation (its window, or a new one) and records it; another agent's or unknown session is refused; an earlier part opens the live end", async () => {
  const f = await fixture();
  try {
    await f.engine.init();
    await writeFile(chatFile(f, "dev"), JSON.stringify({ sessionId: "d_new" }));
    conv(f, "dev", "d_old", "Older", 1, 2);
    conv(f, "dev", "d_new", "Newer", 3, 4);
    conv(f, "manta", "m1", "Manta's", 1, 2);
    f.world.projects = [{ tmuxSession: "manta-agents", windows: [{ index: 2, opencodeSessionId: "d_new" }] }];
    // an older conversation with no window: a window is made for it and it becomes the recorded one
    const out = await f.engine.openChat({ slug: "dev", sessionId: "d_old" });
    assert.deepEqual(out, { tmuxSession: "manta-agents", windowIndex: 3 });
    assert.equal(f.calls.newWindow.at(-1).existingSessionId, "d_old");
    assert.equal(f.calls.createSession.length, 0, "nothing new is started");
    assert.deepEqual(JSON.parse(await readFile(chatFile(f, "dev"), "utf-8")), { sessionId: "d_old" });
    // one that has a window just selects it
    f.world.projects = [{ tmuxSession: "manta-agents", windows: [{ index: 2, opencodeSessionId: "d_new" }] }];
    assert.deepEqual(await f.engine.openChat({ slug: "dev", sessionId: "d_new" }), { tmuxSession: "manta-agents", windowIndex: 2 });
    // not Dev's
    await assert.rejects(f.engine.openChat({ slug: "dev", sessionId: "m1" }), /That isn't one of Dev's conversations/);
    await assert.rejects(f.engine.openChat({ slug: "dev", sessionId: "nope" }), /That isn't one of Dev's conversations/);
    // an earlier part of a continued conversation opens its live end
    conv(f, "dev", "d_cont", "Continued", 5, 6);
    f.world.successors = { d_new: "d_cont" };
    f.world.projects = [{ tmuxSession: "manta-agents", windows: [{ index: 7, opencodeSessionId: "d_cont" }] }];
    assert.deepEqual(await f.engine.openChat({ slug: "dev", sessionId: "d_new" }), { tmuxSession: "manta-agents", windowIndex: 7 });
  } finally {
    await f.cleanup();
  }
});

test("conversationReplaced: after a handoff the agent's chat record follows the successor; a session that isn't an agent's conversation changes nothing", async () => {
  const f = await fixture();
  try {
    await f.engine.init();
    await writeFile(chatFile(f, "dev"), JSON.stringify({ sessionId: "d_old" }));
    conv(f, "dev", "d_old", "T", 1, 2);
    conv(f, "dev", "d_succ", "T", 3, 4);
    f.world.records.set("p_succ", { id: "p_succ", title: "project chat", directory: "/projects/ronda", time: { created: 1, updated: 2 } });
    assert.equal(await f.engine.conversationReplaced("p_old", "p_succ"), false);
    assert.deepEqual(JSON.parse(await readFile(chatFile(f, "dev"), "utf-8")), { sessionId: "d_old" });
    assert.equal(await f.engine.conversationReplaced("d_old", "d_succ"), true);
    assert.deepEqual(JSON.parse(await readFile(chatFile(f, "dev"), "utf-8")), { sessionId: "d_succ" });
    assert.deepEqual(await f.engine.chats(), { dev: "d_succ" });
  } finally {
    await f.cleanup();
  }
});

test("clearChat leaves what the agent learned and the project notes alone", async () => {
  const f = await fixture();
  try {
    await f.engine.init();
    await mkdir(join(f.root, ".learned", "dev"), { recursive: true });
    await writeFile(join(f.root, ".learned", "dev", "_all.md"), "## lr_aaaaaaaa\n\"keep me\"\n");
    await mkdir(join(f.root, "dev", "seats"), { recursive: true });
    await writeFile(join(f.root, "dev", "seats", "site.md"), "A seat brief.\n");
    await f.engine.clearChat({ slug: "dev" });
    assert.equal(await readFile(join(f.root, ".learned", "dev", "_all.md"), "utf-8"), "## lr_aaaaaaaa\n\"keep me\"\n");
    assert.equal(await readFile(join(f.root, "dev", "seats", "site.md"), "utf-8"), "A seat brief.\n");
  } finally {
    await f.cleanup();
  }
});

test("chats: each non-Architect agent's stored conversation, by slug; an agent that never chatted is left out", async () => {
  const f = await fixture();
  try {
    await f.engine.init();
    assert.deepEqual(await f.engine.chats(), {});
    await writeFile(chatFile(f, "dev"), JSON.stringify({ sessionId: "ses_dev" }));
    await writeFile(chatFile(f, "architect"), JSON.stringify({ sessionId: "ses_arch" })); // never read: the Architect has no conversation
    await writeFile(chatFile(f, "manta"), "not json");
    assert.deepEqual(await f.engine.chats(), { dev: "ses_dev" });
  } finally {
    await f.cleanup();
  }
});

test("profile: the instructions (the agent file's body) and the refresh day (read-only) are sent", async () => {
  const f = await fixture();
  try {
    await f.engine.init();
    const p = await f.engine.profile("dev");
    assert.match(p.instructions, /^You are Dev\./);
    assert.match(p.instructions, /## How you work/);
    assert.doesNotMatch(p.instructions, /^---/);
    assert.equal(p.refresh.day, refreshDay("dev"));
    const m = await f.engine.profile("manta");
    assert.equal(typeof m.instructions, "string");
    assert.equal(m.refresh.day ?? null, null, "the lead has no refresh");
  } finally {
    await f.cleanup();
  }
});

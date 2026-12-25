// An agent's conversations, server side (docs/superpowers/specs/2026-11-28-agent-profile-redesign.md §2.2–2.4 and
// docs/screens/agents/conversations-combined-v2-decisions.md): New conversation (the lead's only: a specialist gets none, consolidated work
// phase 1) starts a NEW session in the lead's home and points the stored chat record at it, refusing nothing; `conversations` lists every session in an agent's home (a handoff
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
import { assertOpenChatRefusedCreatingNothing } from "./fixtures/agentOpenChatAssertions.mjs";

const REAL_TEMPLATES = fileURLToPath(new URL("./agentTemplates", import.meta.url));
const AGENT = (name, extra = "") => `---\nname: ${name}\ndescription: Does ${name} things.\nisolation: worktree\n${extra}---\nYou are ${name}.\n\n## How you work\n\nCarefully.\n`;

async function fixture() {
  const base = await mkdtemp(join(tmpdir(), "agents-chat-"));
  const root = join(base, "agents");
  const templatesDir = join(base, "templates");
  await mkdir(join(templatesDir, "dev"), { recursive: true });
  await writeFile(join(templatesDir, "dev", "agent.md"), AGENT("Dev"));
  for (const t of ["manta", "architect"]) await cp(join(REAL_TEMPLATES, t), join(templatesDir, t), { recursive: true });
  const calls = { createSession: [], restamp: [], refresh: 0, newWindow: [], newSession: [], listSessions: 0, deleted: [], killed: [] };
  const world = { projects: [], sessions: new Set(), routines: new Map(), records: new Map(), jobs: [], jobsError: false, successors: {}, lines: {}, deleteFails: new Set(), killFails: new Set() };
  const config = { cfg: { agent: {} }, edits: [], reloads: 0 };
  const engine = createAgentsEngine({
    root,
    templatesDir,
    editConfig: fakeConfigWriter(config),
    reload: async () => ({ ok: true, reloaded: true }),
    log: { warn: () => {} },
    oc: {
      listMessages: async () => [],
      createSession: async (i) => (calls.createSession.push(i), { id: `ses_new${calls.createSession.length}` }),
      sessionExists: async (id) => world.sessions.has(id),
      readSession: async (id) => (world.records.has(id) ? { state: "found", session: world.records.get(id) } : { state: "missing" }),
      deleteSessionRaw: async (id) => {
        if (world.deleteFails.has(id)) throw Object.assign(new Error("boom"), { status: 500 });
        calls.deleted.push(id);
        world.records.delete(id);
        world.sessions.delete(id);
      },
      listSessions: async (dir) => (calls.listSessions++, [...world.records.values()].filter((r) => r.directory === dir)),
    },
    successorOf: (id) => world.successors[id] ?? null,
    chainOf: (id) => {
      const out = [id];
      for (let at = id; ; ) {
        const prev = Object.keys(world.successors).find((k) => world.successors[k] === at);
        if (!prev || out.includes(prev)) break;
        out.push(prev);
        at = prev;
      }
      return out;
    },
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
      killWindow: async (a) => {
        if (world.killFails.has(a.windowIndex)) throw new Error("tmux says no");
        calls.killed.push(a);
      },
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

test("clearChat (New conversation, the lead's): a new untitled session in its home, on the default agent, the chat record points at it, the window that carried the conversation is restamped, the old session is kept", async () => {
  const f = await fixture();
  try {
    await f.engine.init();
    await writeFile(chatFile(f, "manta"), JSON.stringify({ sessionId: "ses_old" }));
    f.world.projects = [{ tmuxSession: "manta-agents", windows: [{ index: 4, opencodeSessionId: "ses_old" }, { index: 5, opencodeSessionId: "ses_other" }] }];
    const out = await f.engine.clearChat({ slug: "manta" });
    assert.deepEqual(out, { sessionId: "ses_new1", windowIndex: 4 });
    assert.deepEqual(f.calls.createSession, [{ directory: homeOf(f, "manta") }], "no title: OpenCode names it after the first turn");
    assert.deepEqual(JSON.parse(await readFile(chatFile(f, "manta"), "utf-8")), { sessionId: "ses_new1" });
    assert.deepEqual(f.calls.restamp, [["manta-agents", 4, "ses_new1"]], "only the agent's own window");
    assert.equal(f.calls.refresh, 1);
    // a following openChat reuses the new conversation (a window that carries it), it doesn't start another
    f.world.projects = [{ tmuxSession: "manta-agents", windows: [{ index: 4, opencodeSessionId: "ses_new1" }] }];
    assert.deepEqual(await f.engine.openChat({ slug: "manta" }), { tmuxSession: "manta-agents", windowIndex: 4 });
    assert.equal(f.calls.createSession.length, 1);
  } finally {
    await f.cleanup();
  }
});

test("clearChat: from the conversation the user is in (fromSessionId) it restamps THAT window, even when the recorded one is another", async () => {
  const f = await fixture();
  try {
    await f.engine.init();
    await writeFile(chatFile(f, "manta"), JSON.stringify({ sessionId: "ses_recorded" }));
    f.world.projects = [{ tmuxSession: "manta-agents", windows: [{ index: 4, opencodeSessionId: "ses_recorded" }, { index: 6, opencodeSessionId: "ses_in" }] }];
    const out = await f.engine.clearChat({ slug: "manta", fromSessionId: "ses_in" });
    assert.deepEqual(out, { sessionId: "ses_new1", windowIndex: 6 });
    assert.deepEqual(f.calls.restamp, [["manta-agents", 6, "ses_new1"]]);
  } finally {
    await f.cleanup();
  }
});

test("clearChat: with no window carrying the conversation a window is opened for the new one; the lead's conversation has no agent key; the Architect and every specialist get none", async () => {
  const f = await fixture();
  try {
    await f.engine.init();
    const out = await f.engine.clearChat({ slug: "manta" });
    assert.deepEqual(out, { sessionId: "ses_new1", windowIndex: 0 }, "no agents tmux session yet: one is made with the window");
    assert.equal(f.calls.newSession.length, 1);
    assert.equal(f.calls.newSession[0].existingSessionId, "ses_new1");
    assert.deepEqual(f.calls.restamp, []);
    assert.deepEqual(JSON.parse(await readFile(chatFile(f, "manta"), "utf-8")), { sessionId: "ses_new1" });
    f.world.projects = [{ tmuxSession: "manta-agents", windows: [] }];
    assert.equal((await f.engine.clearChat({ slug: "manta" })).windowIndex, 3, "a window added to the agents' session");
    await assert.rejects(f.engine.clearChat({ slug: "architect" }), new RegExp(ARCHITECT_CHAT_REFUSAL));
    await assert.rejects(f.engine.clearChat({ slug: "ghost" }), /No agent named @ghost/);
    await f.engine.clearChat({ slug: "manta" });
    assert.equal("agent" in f.calls.createSession.at(-1), false, "the lead's chat runs on the default agent");
  } finally {
    await f.cleanup();
  }
});

test("clearChat refuses a specialist with a plain sentence: nothing is created, restamped or recorded (every client obeys, not only this desktop)", async () => {
  const f = await fixture();
  try {
    await f.engine.init();
    await writeFile(chatFile(f, "dev"), JSON.stringify({ sessionId: "ses_old" }));
    f.world.projects = [{ tmuxSession: "manta-agents", windows: [{ index: 4, opencodeSessionId: "ses_old" }] }];
    await assert.rejects(f.engine.clearChat({ slug: "dev" }), /Dev has no new conversations: ask Manta in a project chat/);
    await assert.rejects(f.engine.clearChat({ slug: "dev", fromSessionId: "ses_old" }), /Dev has no new conversations/);
    assert.deepEqual(f.calls.createSession, []);
    assert.deepEqual(f.calls.restamp, []);
    assert.deepEqual(f.calls.newWindow.concat(f.calls.newSession), []);
    assert.deepEqual(JSON.parse(await readFile(chatFile(f, "dev"), "utf-8")), { sessionId: "ses_old" }, "the record is untouched");
  } finally {
    await f.cleanup();
  }
});

test("clearChat refuses nothing: tasks still running from the conversation do not stop a new one, and they still report to the old conversation", async () => {
  const f = await fixture();
  try {
    await f.engine.init();
    await writeFile(chatFile(f, "manta"), JSON.stringify({ sessionId: "ses_old" }));
    conv(f, "manta", "ses_old", "Fix the flaky upload test", 1, 2);
    f.world.jobs = [{ id: "j1", status: "running", startedFrom: "agent-chat", parentSessionID: "ses_old", project: { slug: "ronda", name: "Ronda" }, createdAt: 5 }];
    const out = await f.engine.clearChat({ slug: "manta" });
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

test("conversationReplaced: only the RECORDED conversation's handoff moves the record — the user starts B, then older A hands off: B stays the recorded one", async () => {
  const f = await fixture();
  try {
    await f.engine.init();
    await writeFile(chatFile(f, "manta"), JSON.stringify({ sessionId: "conv_a" }));
    conv(f, "manta", "conv_a", "Older conversation A", 1, 2);
    // the user starts conversation B: the record now names it
    const { sessionId: b } = await f.engine.clearChat({ slug: "manta" });
    assert.deepEqual(JSON.parse(await readFile(chatFile(f, "manta"), "utf-8")), { sessionId: b });
    // A fills up and hands off to its successor, which runs in the same home
    conv(f, "manta", "conv_a2", "Older conversation A", 3, 4);
    assert.equal(await f.engine.conversationReplaced("conv_a", "conv_a2"), false, "not the recorded conversation: nothing to move");
    assert.deepEqual(JSON.parse(await readFile(chatFile(f, "manta"), "utf-8")), { sessionId: b }, "B is not overwritten");
    // the recorded conversation's own handoff still moves it
    conv(f, "manta", "conv_b2", "B continued", 5, 6);
    assert.equal(await f.engine.conversationReplaced(b, "conv_b2"), true);
    assert.deepEqual(JSON.parse(await readFile(chatFile(f, "manta"), "utf-8")), { sessionId: "conv_b2" });
  } finally {
    await f.cleanup();
  }
});

test("conversationDeleted: when the RECORDED conversation is deleted the record moves to the newest one left (the deleted one may still be listed); other conversations' records stay", async () => {
  const f = await fixture();
  try {
    await f.engine.init();
    conv(f, "dev", "d_old", "Oldest", 1, 100);
    conv(f, "dev", "d_mid", "Middle", 2, 500);
    conv(f, "dev", "d_rec", "Recorded", 3, 900); // the newest: still listed at the moment of the event
    await writeFile(chatFile(f, "dev"), JSON.stringify({ sessionId: "d_rec" }));
    await writeFile(chatFile(f, "manta"), JSON.stringify({ sessionId: "m1" }));
    // OpenCode may still list the session at the moment of the event: it must not be chosen
    assert.equal(await f.engine.conversationDeleted("d_rec"), true);
    assert.deepEqual(JSON.parse(await readFile(chatFile(f, "dev"), "utf-8")), { sessionId: "d_mid" }, "the newest REMAINING one");
    assert.deepEqual(JSON.parse(await readFile(chatFile(f, "manta"), "utf-8")), { sessionId: "m1" });
    assert.deepEqual(await f.engine.chats(), { dev: "d_mid", manta: "m1" });
    // deleting one that is not recorded changes nothing
    assert.equal(await f.engine.conversationDeleted("d_old"), false);
    assert.deepEqual(JSON.parse(await readFile(chatFile(f, "dev"), "utf-8")), { sessionId: "d_mid" });
  } finally {
    await f.cleanup();
  }
});

test("conversationDeleted: with no conversation left the record is removed — the agent then has none; the lead's row opens a new one, a specialist has nothing to open", async () => {
  const f = await fixture();
  try {
    await f.engine.init();
    const only = conv(f, "dev", "d_only", "Only one", 1, 2);
    await writeFile(chatFile(f, "dev"), JSON.stringify({ sessionId: "d_only" }));
    f.world.records.delete(only.id); // OpenCode has deleted it
    f.world.sessions.delete(only.id);
    assert.equal(await f.engine.conversationDeleted("d_only"), true);
    await assert.rejects(readFile(chatFile(f, "dev"), "utf-8"), { code: "ENOENT" });
    assert.deepEqual(await f.engine.chats(), {});
    assert.deepEqual((await f.engine.conversations()).conversations, [], "it left the list too");
    // a specialist with no conversation has nothing to open, and none is made
    await assert.rejects(f.engine.openChat({ slug: "dev" }), /Dev has no conversation to open; ask Manta in a project chat/);
    assert.equal(f.calls.createSession.length, 0);
    await assert.rejects(readFile(chatFile(f, "dev"), "utf-8"), { code: "ENOENT" });
    // the lead's row still opens a new one
    const opened = await f.engine.openChat({ slug: "manta" });
    assert.equal(f.calls.createSession.length, 1);
    assert.equal(opened.tmuxSession, "manta-agents");
    assert.deepEqual(JSON.parse(await readFile(chatFile(f, "manta"), "utf-8")), { sessionId: "ses_new1" });
  } finally {
    await f.cleanup();
  }
});

test("conversationDeleted: a deleted session that is nobody's record costs no OpenCode read at all (it runs for every deleted session, hidden one-shots included)", async () => {
  const f = await fixture();
  try {
    await f.engine.init();
    await writeFile(chatFile(f, "dev"), JSON.stringify({ sessionId: "d_rec" }));
    assert.equal(await f.engine.conversationDeleted("some_hidden_oneshot"), false);
    assert.equal(await f.engine.conversationDeleted(""), false);
    assert.equal(f.calls.listSessions, 0);
  } finally {
    await f.cleanup();
  }
});

/** A conversation handed off twice: p1 → p2 → live, all in Dev's home. */
function continued(f) {
  conv(f, "dev", "p1", "Orchestration", 1, 10);
  conv(f, "dev", "p2", "Orchestration", 11, 20);
  conv(f, "dev", "live", "Orchestration", 21, 30);
  f.world.successors = { p1: "p2", p2: "live" };
}

test("deleteConversation deletes EVERY part of the handoff chain, closes any open window of a part, and none reappears in the list", async () => {
  const f = await fixture();
  try {
    await f.engine.init();
    continued(f);
    conv(f, "dev", "other", "Another conversation", 40, 50);
    f.world.projects = [{ tmuxSession: "manta-agents", windows: [{ index: 2, opencodeSessionId: "p1" }, { index: 3, opencodeSessionId: "live" }, { index: 9, opencodeSessionId: "other" }] }];
    const out = await f.engine.deleteConversation({ slug: "dev", sessionId: "live", earlierParts: 2 });
    assert.deepEqual(out, { deleted: ["p1", "p2", "live"], failed: [], windowsClosed: 2 });
    assert.deepEqual(f.calls.deleted, ["p1", "p2", "live"], "oldest first, the live part last");
    assert.deepEqual(f.calls.killed.map((k) => k.windowIndex), [2, 3], "only the parts' windows");
    assert.deepEqual((await f.engine.conversations()).conversations.map((c) => c.id), ["other"], "no part comes back as its own entry");
  } finally {
    await f.cleanup();
  }
});

test("deleteConversation on a conversation with no earlier parts deletes just it", async () => {
  const f = await fixture();
  try {
    await f.engine.init();
    conv(f, "dev", "solo", "Solo", 1, 2);
    const out = await f.engine.deleteConversation({ slug: "dev", sessionId: "solo", earlierParts: 0 });
    assert.deepEqual(out, { deleted: ["solo"], failed: [], windowsClosed: 0 });
  } finally {
    await f.cleanup();
  }
});

test("deleteConversation: if any deleted part was the recorded conversation the record moves to the newest remaining one, or goes when none remain", async () => {
  const f = await fixture();
  try {
    await f.engine.init();
    continued(f);
    conv(f, "dev", "other", "Another", 40, 50);
    await writeFile(chatFile(f, "dev"), JSON.stringify({ sessionId: "live" }));
    await f.engine.deleteConversation({ slug: "dev", sessionId: "live", earlierParts: 2 });
    assert.deepEqual(JSON.parse(await readFile(chatFile(f, "dev"), "utf-8")), { sessionId: "other" });
    // an EARLIER part recorded (stale record): still moved off the deleted chain
    const g = await fixture();
    try {
      await g.engine.init();
      continued(g);
      await writeFile(chatFile(g, "dev"), JSON.stringify({ sessionId: "p1" }));
      await g.engine.deleteConversation({ slug: "dev", sessionId: "live", earlierParts: 2 });
      await assert.rejects(readFile(chatFile(g, "dev"), "utf-8"), { code: "ENOENT" });
      assert.deepEqual(await g.engine.chats(), {});
    } finally {
      await g.cleanup();
    }
    // another conversation's record is left alone
    const h = await fixture();
    try {
      await h.engine.init();
      continued(h);
      conv(h, "dev", "keep", "Keep", 60, 70);
      await writeFile(chatFile(h, "dev"), JSON.stringify({ sessionId: "keep" }));
      await h.engine.deleteConversation({ slug: "dev", sessionId: "live", earlierParts: 2 });
      assert.deepEqual(JSON.parse(await readFile(chatFile(h, "dev"), "utf-8")), { sessionId: "keep" });
    } finally {
      await h.cleanup();
    }
  } finally {
    await f.cleanup();
  }
});

test("deleteConversation: a part that can't be deleted is REPORTED by name, stays listed, and the others still go", async () => {
  const f = await fixture();
  try {
    await f.engine.init();
    continued(f);
    f.world.deleteFails.add("p2");
    const out = await f.engine.deleteConversation({ slug: "dev", sessionId: "live", earlierParts: 2 });
    assert.deepEqual(out.deleted, ["p1", "live"]);
    assert.deepEqual(out.failed, [{ id: "p2", title: "Orchestration", live: false, error: "OpenCode wouldn't delete it" }]);
    const left = (await f.engine.conversations()).conversations;
    assert.deepEqual(left.map((c) => c.id), ["p2"], "the part that remains is listed (on its own: the live end is gone)");
    // a window that can't be closed keeps its part, and says so
    const g = await fixture();
    try {
      await g.engine.init();
      continued(g);
      g.world.projects = [{ tmuxSession: "manta-agents", windows: [{ index: 3, opencodeSessionId: "live" }] }];
      g.world.killFails.add(3);
      const res = await g.engine.deleteConversation({ slug: "dev", sessionId: "live", earlierParts: 2 });
      assert.deepEqual(res.deleted, ["p1", "p2"]);
      assert.deepEqual(res.failed, [{ id: "live", title: "Orchestration", live: true, error: "its window couldn't be closed" }]);
      assert.deepEqual(g.calls.deleted, ["p1", "p2"], "a session whose window is still open is not deleted under it");
    } finally {
      await g.cleanup();
    }
  } finally {
    await f.cleanup();
  }
});

test("deleteConversation takes the number of earlier parts the user CONFIRMED: a different number or none is refused and nothing is deleted; the matching number deletes", async () => {
  const f = await fixture();
  try {
    await f.engine.init();
    continued(f);
    f.world.projects = [{ tmuxSession: "manta-agents", windows: [{ index: 3, opencodeSessionId: "live" }] }];
    const changed = /This conversation changed — check the parts and try again/;
    // the chain has 2 earlier parts: confirmed 0, 1 and 3 all differ
    for (const n of [0, 1, 3]) await assert.rejects(f.engine.deleteConversation({ slug: "dev", sessionId: "live", earlierParts: n }), changed);
    // missing, non-numeric, negative, fractional: refused (never read as 0)
    for (const bad of [undefined, null, "2", -1, 1.5]) await assert.rejects(f.engine.deleteConversation({ slug: "dev", sessionId: "live", earlierParts: bad }), /Couldn't confirm how many earlier parts this deletes/);
    await assert.rejects(f.engine.deleteConversation({ slug: "dev", sessionId: "live" }), /Couldn't confirm how many earlier parts/);
    assert.deepEqual(f.calls.deleted, [], "nothing deleted by any refusal");
    assert.deepEqual(f.calls.killed, [], "no window closed either");
    // a conversation that GREW a part since the user looked (they confirmed 2, there are now 3) is refused
    conv(f, "dev", "p0", "Orchestration", 0, 1);
    f.world.successors = { p0: "p1", p1: "p2", p2: "live" };
    await assert.rejects(f.engine.deleteConversation({ slug: "dev", sessionId: "live", earlierParts: 2 }), changed);
    assert.deepEqual(f.calls.deleted, []);
    // the matching number deletes
    const out = await f.engine.deleteConversation({ slug: "dev", sessionId: "live", earlierParts: 3 });
    assert.deepEqual(out.deleted, ["p0", "p1", "p2", "live"]);
  } finally {
    await f.cleanup();
  }
});

test("deleteConversation refuses what it must: another agent's session, the Architect, an unknown agent, a session that has continued since; and an already-gone earlier part is simply done", async () => {
  const f = await fixture();
  try {
    await f.engine.init();
    continued(f);
    conv(f, "manta", "m1", "Manta's", 1, 2);
    await assert.rejects(f.engine.deleteConversation({ slug: "dev", sessionId: "m1", earlierParts: 0 }), /That isn't one of Dev's conversations/);
    await assert.rejects(f.engine.deleteConversation({ slug: "architect", sessionId: "live", earlierParts: 2 }), new RegExp(ARCHITECT_CHAT_REFUSAL));
    await assert.rejects(f.engine.deleteConversation({ slug: "ghost", sessionId: "live", earlierParts: 2 }), /No agent named @ghost/);
    await assert.rejects(f.engine.deleteConversation({ slug: "dev", sessionId: "p2", earlierParts: 1 }), /continued in a newer session/);
    assert.deepEqual(f.calls.deleted, [], "nothing was deleted by any refusal");
    f.world.records.delete("p1"); // an earlier part that is gone already: not part of what gets deleted
    const out = await f.engine.deleteConversation({ slug: "dev", sessionId: "live", earlierParts: 1 });
    assert.deepEqual(out.deleted, ["p2", "live"]);
    assert.deepEqual(out.failed, []);
  } finally {
    await f.cleanup();
  }
});

test("openChat for a specialist with no recorded conversation opens its newest existing one; with none it refuses and creates nothing", async () => {
  const f = await fixture();
  try {
    await f.engine.init();
    await assertOpenChatRefusedCreatingNothing(f);
    conv(f, "dev", "d_old", "Older", 1, 2);
    conv(f, "dev", "d_new", "Newer", 3, 9);
    // the record names a conversation that is gone: the newest remaining one is opened (and recorded), never a new one
    await writeFile(chatFile(f, "dev"), JSON.stringify({ sessionId: "ses_gone" }));
    const out = await f.engine.openChat({ slug: "dev" });
    assert.deepEqual(out, { tmuxSession: "manta-agents", windowIndex: 0 });
    assert.equal(f.calls.newSession[0].existingSessionId, "d_new");
    assert.equal(f.calls.createSession.length, 0);
    assert.deepEqual(JSON.parse(await readFile(chatFile(f, "dev"), "utf-8")), { sessionId: "d_new" });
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

test("clearChat leaves what the lead learned and the project notes alone", async () => {
  const f = await fixture();
  try {
    await f.engine.init();
    await mkdir(join(f.root, ".learned", "manta"), { recursive: true });
    await writeFile(join(f.root, ".learned", "manta", "_all.md"), "## lr_aaaaaaaa\n\"keep me\"\n");
    await mkdir(join(f.root, "manta", "seats"), { recursive: true });
    await writeFile(join(f.root, "manta", "seats", "site.md"), "A seat brief.\n");
    await f.engine.clearChat({ slug: "manta" });
    assert.equal(await readFile(join(f.root, ".learned", "manta", "_all.md"), "utf-8"), "## lr_aaaaaaaa\n\"keep me\"\n");
    assert.equal(await readFile(join(f.root, "manta", "seats", "site.md"), "utf-8"), "A seat brief.\n");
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

test("leadConversation (Manta's one sidebar row): the recorded conversation's live end and its whole handoff chain; else the lead's newest conversation; none yet; never another agent's", async () => {
  const f = await fixture();
  try {
    await f.engine.init();
    assert.deepEqual(await f.engine.leadConversation(), { sessionId: null, lineage: [] }, "the lead has no conversation yet");
    conv(f, "manta", "m_old", "Old", 10, 400);
    conv(f, "manta", "m_new", "New", 400, 800);
    conv(f, "dev", "d1", "Dev's", 900, 990);
    f.world.successors = { m_old: "m_new" };
    // no record: the lead's newest conversation (the live end of its chain), never the agent's newer one
    const newest = await f.engine.leadConversation();
    assert.equal(newest.sessionId, "m_new");
    assert.deepEqual([...newest.lineage].sort(), ["m_new", "m_old"]);
    // a record that names an earlier part follows the chain to the live end
    await writeFile(chatFile(f, "manta"), JSON.stringify({ sessionId: "m_old" }));
    assert.equal((await f.engine.leadConversation()).sessionId, "m_new");
    // the recorded conversation wins over a newer one
    conv(f, "manta", "m_other", "Other", 1000, 1200);
    await writeFile(chatFile(f, "manta"), JSON.stringify({ sessionId: "m_other" }));
    assert.deepEqual(await f.engine.leadConversation(), { sessionId: "m_other", lineage: ["m_other"] });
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

test("isAgentConversation: a chat of any agent's home, the Architect's too; not a project chat, a subagent or a gone session", async () => {
  const f = await fixture();
  try {
    await f.engine.init();
    conv(f, "dev", "mine", "Dev chat", 1, 2);
    conv(f, "architect", "arch", "Architect chat", 1, 2);
    conv(f, "dev", "sub", "Subagent", 1, 2, { parentID: "mine" });
    f.world.records.set("proj", { id: "proj", directory: "/repo", title: "Project chat" });
    for (const [id, want] of [["mine", true], ["arch", true], ["sub", false], ["proj", false], ["gone", false]]) {
      assert.equal(await f.engine.isAgentConversation(id), want, id);
    }
  } finally {
    await f.cleanup();
  }
});

// Clearing a PROJECT chat: the workspace's one sidebar entry follows to the new session, the old session is kept (the way an agent's "new conversation" does).
// Bug: /clear restamped the window and nothing else, so the entry kept naming the old session — a window-less one — and opened it again in a new window,
// while the cleared window's new session was a second chat the one-row rule hides.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildHandlers } from "./rpc.mjs";
import { makeLive } from "./topics/liveKit.mjs";

const run = async (fn) => {
  const w = makeLive({}); // project "envie", whose chat is ses_chat
  try {
    await fn(w);
  } finally {
    w.close();
  }
};

/** buildHandlers over one tmux workspace "envie" with the given windows; records what the clear did, in order. */
function world(w, windows) {
  const calls = [];
  const deps = {
    tmux: {
      listProjects: async () => [{ tmuxSession: "envie", defaultCwd: "/home/dev/projects/envie", windows }],
      restampSessionId: async (...a) => calls.push(["restamp", ...a]),
      stampOwner: async (...a) => calls.push(["stampOwner", ...a]),
    },
    oc: { createSession: async () => ({ id: "ses_new" }) },
    syncState: { refreshNow: async () => calls.push(["refresh"]), snapshot: () => ({ projects: [] }) },
    local: { configGet: async () => ({ projects: [{ tmuxSession: "envie", defaultCwd: "/home/dev/projects/envie" }] }) },
    topics: { live: w.engine },
    sessionStatus: { refreshRoleFacts: async () => calls.push(["facts", w.live.threadByKey("ses_chat").liveSessionId]) },
  };
  return { calls, clear: (windowIndex) => buildHandlers(deps)["opencode:clear-session"]({ sessionName: "envie", windowIndex, cwd: "", title: "" }) };
}

test("clearing the window of a project chat makes the new session the project chat's live one; the old stays in its lineage", async () => {
  await run(async (w) => {
    const { clear } = world(w, [{ index: 2, opencodeSessionId: "ses_chat", owner: "user" }]);
    const out = await clear(2);
    assert.equal(out.newSessionId, "ses_new");
    assert.deepEqual(w.engine.projectChatOf("ses_new"), { slug: "envie", liveSessionId: "ses_new" });
    assert.equal(w.live.threadByKey("ses_chat").liveSessionId, "ses_new", "the entry the sidebar draws names the new session");
    assert.equal((await w.engine.thread({ sessionId: "ses_chat" })).isProjectChat, true, "the old session is kept as part of the chat, not dropped");
    assert.equal((await w.engine.thread({ sessionId: "ses_chat" })).liveSessionId, "ses_new");
  });
});

test("the entry keeps naming the new session after a leave and come back (a restart of the box reads the same store)", async () => {
  await run(async (w) => {
    await world(w, [{ index: 2, opencodeSessionId: "ses_chat", owner: "user" }]).clear(2);
    const again = w.restart();
    assert.deepEqual(again.projectChatOf("ses_chat"), { slug: "envie", liveSessionId: "ses_new" });
  });
});

test("clearing a window that carries some other chat leaves the project chat alone", async () => {
  await run(async (w) => {
    await world(w, [{ index: 2, opencodeSessionId: "ses_chat", owner: "user" }, { index: 3, opencodeSessionId: "ses_other", owner: "user" }]).clear(3);
    assert.equal(w.live.threadByKey("ses_chat").liveSessionId, "ses_chat");
  });
});

test("a window opened only to look at the session is the person's own once they clear it (the box would close it with its work done)", async () => {
  await run(async (w) => {
    const { calls, clear } = world(w, [{ index: 3, opencodeSessionId: "ses_chat", owner: "view" }]);
    await clear(3);
    assert.deepEqual(calls.find((c) => c[0] === "stampOwner"), ["stampOwner", "envie", 3, "user"]);
    const own = world(w, [{ index: 4, opencodeSessionId: "ses_x", owner: "user" }]);
    await own.clear(4);
    assert.equal(own.calls.some((c) => c[0] === "stampOwner"), false, "an own window is not restamped");
  });
});

test("the sidebar's facts are re-read after the thread changes and before the list is refreshed", async () => {
  await run(async (w) => {
    const { calls, clear } = world(w, [{ index: 2, opencodeSessionId: "ses_chat", owner: "user" }]);
    await clear(2);
    assert.deepEqual(calls.filter((c) => c[0] === "facts" || c[0] === "refresh"), [["facts", "ses_new"], ["refresh"]]);
  });
});

/** A clear with the box's record of where chats started; `old` is what opencode says of the cleared session. */
function inheritWorld(old) {
  const calls = [];
  const handlers = buildHandlers({
    tmux: { listProjects: async () => [{ tmuxSession: "envie", windows: [{ index: 2, opencodeSessionId: "ses_old", owner: "user" }] }], restampSessionId: async () => calls.push(["restamp"]), stampOwner: async () => {} },
    oc: { readSession: async () => old, createSession: async () => (calls.push(["create"]), { id: "ses_new" }), forkSession: async () => ({ id: "ses_fork" }) },
    knowledge: { inheritChatOrigin: async (...a) => calls.push(["inherit", ...a]) },
    syncState: { refreshNow: async () => {}, snapshot: () => ({ projects: [] }) },
    local: { configGet: async () => ({ projects: [] }) },
  });
  return { calls, clear: () => handlers["opencode:clear-session"]({ sessionName: "envie", windowIndex: 2, cwd: "/moved/to", title: "" }) };
}

test("the chat that replaces a cleared one inherits the project the cleared one started in, before the window shows it", async () => {
  const { calls, clear } = inheritWorld({ state: "found", session: { directory: "/moved/to" } });
  await clear();
  assert.deepEqual(calls, [["create"], ["inherit", "ses_old", "ses_new", "/moved/to"], ["restamp"]]);
});

test("a clear whose old chat can't be read fails and changes nothing; a deleted old chat clears", async () => {
  const unknown = inheritWorld({ state: "unknown" });
  await assert.rejects(unknown.clear(), /Couldn't read this chat, so it wasn't cleared/);
  assert.deepEqual(unknown.calls, []);
  const gone = inheritWorld({ state: "missing" });
  assert.equal((await gone.clear()).newSessionId, "ses_new");
});

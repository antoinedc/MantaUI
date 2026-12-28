import { test } from "node:test";
import assert from "node:assert/strict";
import { makeLive } from "./liveKit.mjs";
import { askStores } from "../fixtures/askStores.mjs";
import { createThreadResolver } from "../handoff/thread.mjs";
import { createAskStore } from "../asks/store.mjs";
import { noteCleared, sideChatOf } from "../asks/work.mjs";
import { buildHandlers } from "../rpc.mjs";

/**
 * A project whose main chat is `ses_main`, with one line opened from it. The line's conversation is `ses_side`.
 * `lineOf` and the note a clear makes are the box's own: the ask record read through the conversation's handoff chain.
 */
async function world(t, spec, fn) {
  const { store: requests } = askStores(t, "side-main-");
  const asks = createAskStore({ handle: requests.trackerHandle() });
  const state = { records: {}, links: {} };
  const thread = (sid) => createThreadResolver(state)(sid);
  const successors = {};
  /** The conversation continues in `succ` (a handoff, or /clear). */
  const handOff = (pred, succ) => {
    successors[pred] = succ;
    state.links[pred] = { ...state.links[pred], replacedBy: succ };
    state.links[succ] = { ...state.links[succ], replaces: pred };
  };
  const line = (side, home, title = "A line") => {
    const a = asks.create({ project: "envie", title, session: home });
    asks.mark(a.id, { work_session: side });
    return a;
  };
  const world = makeLive({
    thread: false,
    successors,
    projects: { ses_main: "envie", ses_main2: "envie", ses_side: "envie", ses_side2: "envie", ses_other_chat: "envie", ses_cleared: "envie", ses_cleared_again: "envie", ses_handed: "envie" },
    lineOf: (sid) => sideChatOf(asks, thread, sid),
    projectOfMain: async (sid) => (sid.startsWith("ses_main") ? "envie" : sid === "ses_manta" ? null : "envie"),
    ...spec,
  });
  const send = (sessionId, messageId) => world.engine.beforeSend({ sessionId, messageId, origin: "user" });
  const main = () => world.engine.liveChatOf("envie");
  /** `/clear` in a window showing `sid`, through the box's own handler: the new chat `succ` has no link to the old one. */
  const clear = (sid, succ) =>
    buildHandlers({
      tmux: {
        listProjects: async () => [{ tmuxSession: "envie", windows: [{ index: 2, opencodeSessionId: sid }] }],
        restampSessionId: async () => {},
      },
      oc: { createSession: async () => ({ id: succ }) },
      local: { configGet: async () => ({ projects: [{ tmuxSession: "envie", defaultCwd: "/home/dev/projects/envie" }] }) },
      syncState: { refreshNow: async () => {}, snapshot: () => ({ projects: [] }) },
      topics: { live: world.engine },
      noteCleared: (from, to) => noteCleared(asks, thread, from, to),
    })["opencode:clear-session"]({ sessionName: "envie", windowIndex: 2, cwd: "", title: "" });
  try {
    await fn({ ...world, world, asks, handOff, line, send, main, clear });
  } finally {
    world.close();
  }
}

test("writing in a side chat never moves the main chat there, also after it hands off and the box restarts", async (t) => {
  await world(t, {}, async ({ world: w, handOff, line, send }) => {
    const main = () => w.engine.liveChatOf("envie");
    await send("ses_main", "m1");
    line("ses_side", "ses_main");
    await send("ses_side", "m2");
    assert.equal(main(), "ses_main");
    handOff("ses_side", "ses_side2");
    w.engine.onConversationReplaced("ses_side", "ses_side2");
    await send("ses_side2", "m3");
    w.restart();
    await send("ses_side2", "m4");
    assert.equal(main(), "ses_main");
    await send("ses_main", "m5");
    assert.equal(main(), "ses_main");
  });
});

test("the chat of a line that has ended is still a side chat", async (t) => {
  await world(t, {}, async ({ asks, line, send, main }) => {
    await send("ses_main", "m1");
    const a = line("ses_side", "ses_main");
    asks.update(a.id, { state: "done", result: "done", ended_at: 1 });
    await send("ses_side", "m2");
    assert.equal(main(), "ses_main");
  });
});

test("a first message written in a side chat makes no project chat", async (t) => {
  await world(t, {}, async ({ live, line, send, main }) => {
    line("ses_side", "ses_main");
    await send("ses_side", "m1");
    assert.equal(main(), null);
    assert.deepEqual(live.threads(), []);
    await send("ses_main", "m2");
    assert.equal(main(), "ses_main");
  });
});

test("writing in another ordinary chat of the project still moves the main chat there", async (t) => {
  await world(t, {}, async ({ line, send, main }) => {
    await send("ses_main", "m1");
    line("ses_side", "ses_main");
    await send("ses_other_chat", "m2");
    assert.equal(main(), "ses_other_chat");
  });
});

test("when it can't be told whether a chat is a side chat, the main chat stays and the message is still sent", async (t) => {
  let broken = false;
  await world(t, { lineOf: () => { if (broken) throw new Error("store locked"); return null; } }, async ({ rec, live, send }) => {
    await send("ses_main", "m1");
    broken = true;
    await send("ses_other_chat", "m2"); // resolves: nothing refuses the send
    assert.equal(live.threads()[0].liveSessionId, "ses_main");
    assert.match(rec.logs.join("\n"), /side chat/);
  });
});

/** A box that already points at a side chat, as #2414 left it. */
const pointAt = (live, sessionId) => {
  live.createThread({ project: "envie", key: "ses_main", liveSessionId: "ses_main", createdBy: "first-send" });
  live.switchMain("ses_main", sessionId);
};

test("a box pointing at a side chat goes back to the main chat the line was opened from, once", async (t) => {
  await world(t, {}, async ({ world: w, live, line }) => {
    line("ses_side", "ses_main");
    pointAt(live, "ses_side");
    assert.equal(w.engine.liveChatOf("envie"), null, "a side chat is never returned as the main chat");
    await w.engine.repairMainChats();
    assert.equal(w.engine.liveChatOf("envie"), "ses_main");
    const revision = live.revisionOf("ses_main");
    await w.engine.repairMainChats();
    assert.equal(live.revisionOf("ses_main"), revision, "a second run writes nothing");
  });
});

test("the repair follows the line's home through handoffs, and through a home that is itself a side chat", async (t) => {
  await world(t, {}, async ({ world: w, live, line, handOff }) => {
    line("ses_side", "ses_main", "First");
    line("ses_side2", "ses_side", "Opened from a side chat");
    handOff("ses_main", "ses_main2");
    pointAt(live, "ses_side2");
    await w.engine.repairMainChats();
    assert.equal(w.engine.liveChatOf("envie"), "ses_main2");
  });
});

test("the repair never touches a project whose main chat is an ordinary chat", async (t) => {
  await world(t, {}, async ({ world: w, live, line }) => {
    line("ses_side", "ses_main");
    pointAt(live, "ses_other_chat");
    const revision = live.revisionOf("ses_main");
    await w.engine.repairMainChats();
    assert.equal(w.engine.liveChatOf("envie"), "ses_other_chat");
    assert.equal(live.revisionOf("ses_main"), revision);
  });
});

test("with no real main chat to go back to, the repair leaves the row and says so", async (t) => {
  await world(t, {}, async ({ world: w, live, rec, line }) => {
    line("ses_side", "ses_manta"); // opened from Manta's own conversation: not a project's chat
    pointAt(live, "ses_side");
    await w.engine.repairMainChats();
    await w.engine.repairMainChats();
    assert.equal(live.threads()[0].liveSessionId, "ses_side");
    assert.equal(rec.logs.filter((l) => /main chat of envie/.test(l)).length, 1);
    assert.equal(w.engine.liveChatOf("envie"), null);
    assert.equal(w.engine.projectChatOf("ses_side"), null);
    assert.deepEqual(w.engine.roleFacts().threads, []);
  });
});

test("clearing a side chat makes another side chat: writing there never moves the main chat, also after a second clear, a handoff and a restart", async (t) => {
  await world(t, {}, async ({ world: w, line, send, clear, handOff }) => {
    const main = () => w.engine.liveChatOf("envie");
    await send("ses_main", "m1");
    line("ses_side", "ses_main");
    await clear("ses_side", "ses_cleared");
    await send("ses_cleared", "m2");
    assert.equal(main(), "ses_main");
    await clear("ses_cleared", "ses_cleared_again");
    await send("ses_cleared_again", "m3");
    assert.equal(main(), "ses_main");
    handOff("ses_cleared_again", "ses_handed");
    w.engine.onConversationReplaced("ses_cleared_again", "ses_handed");
    w.restart();
    await send("ses_handed", "m4");
    assert.equal(main(), "ses_main");
    assert.equal(w.engine.projectChatOf("ses_handed"), null);
  });
});

test("clearing the side chat a box is stuck on never makes the new chat the main chat; the repair still goes back", async (t) => {
  await world(t, {}, async ({ world: w, live, line, clear }) => {
    line("ses_side", "ses_main");
    pointAt(live, "ses_side");
    await clear("ses_side", "ses_cleared");
    assert.equal(live.threads()[0].liveSessionId, "ses_side", "the clear doesn't make the new chat the main chat");
    assert.equal(w.engine.liveChatOf("envie"), null);
    assert.equal(w.engine.projectChatOf("ses_cleared"), null);
    w.restart();
    assert.equal(w.engine.liveChatOf("envie"), null);
    await w.engine.repairMainChats();
    assert.equal(w.engine.liveChatOf("envie"), "ses_main");
  });
});

test("clearing the main chat is still followed, and the new chat is an ordinary one", async (t) => {
  await world(t, {}, async ({ world: w, line, send, clear }) => {
    await send("ses_main", "m1");
    line("ses_side", "ses_main");
    await clear("ses_main", "ses_main2");
    assert.equal(w.engine.liveChatOf("envie"), "ses_main2");
    await send("ses_main2", "m2");
    w.restart();
    assert.equal(w.engine.liveChatOf("envie"), "ses_main2");
  });
});

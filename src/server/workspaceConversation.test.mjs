import test from "node:test";
import assert from "node:assert/strict";
import { AGENTS_TMUX_SESSION } from "./agents.mjs";
import { MANTA_WORKSPACE, decideWorkspaceConversation as decide, strongestDot, threadDot } from "./workspaceConversation.mjs";

const win = (index, sessionId) => ({ index, sessionId });
const thread = (project, liveSessionId, extra = {}) => ({ project, liveSessionId, lineage: [liveSessionId], waiting: false, inProgress: false, ...extra });

test("the workspace name for Manta's conversation is the one the agents engine uses", () => {
  assert.equal(MANTA_WORKSPACE, AGENTS_TMUX_SESSION);
});

test("project: the project's chat, in its window of this workspace", () => {
  const got = decide({ windows: [win(0, "other"), win(1, "chat")], threads: [thread("manta", "chat")], folderProject: "manta" });
  assert.deepEqual(got, { sessionId: "chat", windowIndex: 1, kind: "project", slug: "manta", dot: "idle" });
});

test("project: the chat lives in another workspace → the row is still the project's, with no window here", () => {
  const got = decide({ windows: [win(0, "other")], threads: [thread("manta", "chat")], folderProject: "manta" });
  assert.deepEqual(got, { sessionId: "chat", windowIndex: null, kind: "project", slug: "manta", dot: "idle" });
});

test("project: a handoff — the window holds an earlier part, the live end has none → the live end, the earlier part's window", () => {
  const t = thread("envie", "live", { lineage: ["old", "mid", "live"] });
  const got = decide({ windows: [win(0, "x"), win(2, "old")], threads: [t], folderProject: "envie" });
  assert.deepEqual(got, { sessionId: "live", windowIndex: 2, kind: "project", slug: "envie", dot: "idle" });
});

test("project: a live session with no window anywhere → its id with windowIndex null (the press opens it)", () => {
  const got = decide({ windows: [win(0, "x")], threads: [thread("ronda", "live", { lineage: ["live", "older"] })], folderProject: "ronda" });
  assert.deepEqual(got, { sessionId: "live", windowIndex: null, kind: "project", slug: "ronda", dot: "idle" });
});

test("project: the live session's own window wins over an older part of the chat in a lower window (a cleared chat: the old window 1, the fresh window 2)", () => {
  const t = thread("misc", "fresh", { lineage: ["old", "fresh"] });
  assert.equal(decide({ windows: [win(1, "old"), win(2, "fresh")], threads: [t], folderProject: "misc" }).windowIndex, 2);
  assert.equal(decide({ windows: [win(4, "live"), win(2, "a")], threads: [thread("p", "live", { lineage: ["a", "live"] })], folderProject: "p" }).windowIndex, 4);
  const noFolder = decide({ windows: [win(1, "old"), win(2, "fresh")], threads: [t], folderProject: null });
  assert.equal(noFolder.windowIndex, 2, "the same when the window, not the folder, places the project");
});

test("project: with no window of its own the live session falls back to the lowest window holding another part of the chat", () => {
  const t = thread("p", "live", { lineage: ["b", "a", "live"] });
  assert.equal(decide({ windows: [win(4, "b"), win(2, "a")], threads: [t], folderProject: "p" }).windowIndex, 2);
});

test("project: the workspace's own folder project wins over another project's chat that has a window here", () => {
  const got = decide({
    windows: [win(1, "mine"), win(3, "theirs")],
    threads: [thread("neighbour", "theirs"), thread("own", "mine")],
    folderProject: "own",
  });
  assert.equal(got.sessionId, "mine");
  assert.equal(got.windowIndex, 1);
});

test("project: no folder project → the project whose chat window sits here (the Capo case)", () => {
  const threads = [thread("airtranscript", "air"), thread("ronda", "ron")];
  const got = decide({ windows: [win(0, "x"), win(5, "air")], threads, folderProject: null });
  assert.deepEqual(got, { sessionId: "air", windowIndex: 5, kind: "project", slug: "airtranscript", dot: "idle" });
});

test("project: the window is the stronger fact — a folder project with no chat of its own does not hide the project chat window here", () => {
  const got = decide({ windows: [win(5, "air")], threads: [thread("airtranscript", "air")], folderProject: "capo-with-no-thread" });
  assert.equal(got.sessionId, "air");
  assert.equal(got.kind, "project");
});

test("project: never two rows — when two projects' chats have windows here and none is the folder's, the lowest window", () => {
  const got = decide({ windows: [win(7, "b"), win(3, "a")], threads: [thread("pb", "b"), thread("pa", "a")], folderProject: null });
  assert.equal(got.sessionId, "a");
  assert.equal(got.windowIndex, 3);
});

test("workspace: no project chat → the newest chat (live first, then latest activity, then the later window)", () => {
  const chats = [
    { sessionId: "old", windowIndex: 0, activity: 10 },
    { sessionId: "new", windowIndex: 1, activity: 50 },
    { sessionId: "mid", windowIndex: 2, activity: 30 },
  ];
  const base = { windows: [], threads: [], folderProject: null, chatsReady: true };
  assert.deepEqual(decide({ ...base, chats }), { sessionId: "new", windowIndex: 1, kind: "workspace", dot: "idle" });
  assert.equal(decide({ ...base, chats: [...chats, { sessionId: "busy", windowIndex: 3, activity: 1, live: true }] }).sessionId, "busy");
  assert.equal(decide({ ...base, chats: [{ sessionId: "a", windowIndex: 1, activity: 5 }, { sessionId: "b", windowIndex: 2, activity: 5 }] }).sessionId, "b");
});

test("workspace: a side chat is never the workspace's conversation, however recent", () => {
  const base = { windows: [], threads: [], folderProject: null, chatsReady: true, isSideChat: (sid) => sid.startsWith("side") };
  const chats = [{ sessionId: "side", windowIndex: 2, live: true, activity: 9 }, { sessionId: "main", windowIndex: 1, activity: 1 }];
  assert.equal(decide({ ...base, chats }).sessionId, "main");
  assert.equal(decide({ ...base, chats: [chats[0]] }), null);
});

test("workspace: a project with no thread yet is a workspace conversation too; a window-less chat has windowIndex null", () => {
  const got = decide({ windows: [], threads: [thread("other", "x")], folderProject: "noThread", chatsReady: true, chats: [{ sessionId: "v", windowIndex: null, activity: 1 }] });
  assert.deepEqual(got, { sessionId: "v", windowIndex: null, kind: "workspace", dot: "idle" });
});

test("workspace: an empty chat is not the conversation; an empty workspace has none", () => {
  const base = { windows: [], threads: [], folderProject: null, chatsReady: true };
  assert.equal(decide({ ...base, chats: [{ sessionId: "e", windowIndex: 0, empty: true }, { sessionId: "n", windowIndex: 1, activity: 1 }] }).sessionId, "n");
  assert.equal(decide({ ...base, chats: [{ sessionId: "e", windowIndex: 0, empty: true }] }), null);
  assert.equal(decide({ ...base, chats: [] }), null);
});

test("manta: the agents workspace carries Manta's one conversation; its window is whichever holds any part of the chain", () => {
  const manta = { sessionId: "live", lineage: ["first", "live"] };
  assert.deepEqual(decide({ isManta: true, windows: [win(0, "agent"), win(3, "first")], manta }), { sessionId: "live", windowIndex: 3, kind: "manta", dot: "idle" });
  assert.deepEqual(decide({ isManta: true, windows: [win(0, "agent")], manta }), { sessionId: "live", windowIndex: null, kind: "manta", dot: "idle" });
  assert.equal(decide({ isManta: true, windows: [], manta: { sessionId: null } }), null, "the lead has no conversation yet");
});

test("facts not loaded yet → no conversation (never a guess)", () => {
  const full = { windows: [win(1, "chat")], threads: [thread("p", "chat")], folderProject: "p", chatsReady: true, chats: [{ sessionId: "chat", windowIndex: 1 }] };
  assert.ok(decide(full));
  assert.equal(decide({ ...full, threads: null }), null, "topics threads not loaded");
  assert.equal(decide({ ...full, threads: undefined }), null);
  assert.equal(decide({ ...full, folderProject: undefined }), null, "folder lookup not done");
  assert.equal(decide({ isManta: true, windows: [], manta: null }), null, "Manta's conversation not loaded");
  assert.equal(decide({ isManta: true, windows: [], manta: undefined }), null);
  // a workspace that falls to "newest chat" needs the role facts the chat rows are decided from
  const noProject = { windows: [], threads: [], folderProject: null, chats: [{ sessionId: "c", windowIndex: 0 }] };
  assert.equal(decide({ ...noProject, chatsReady: false }), null);
  assert.ok(decide({ ...noProject, chatsReady: true }));
});

test("dot: the row's own status, plus a waiting / in-progress topic of the project's thread", () => {
  const dots = { chat: "idle", busy: "running", ask: "waiting" };
  const rowDot = (sid) => dots[sid] ?? "idle";
  const w = [win(0, "chat")];
  assert.equal(decide({ windows: w, threads: [thread("p", "chat")], folderProject: "p", rowDot }).dot, "idle");
  assert.equal(decide({ windows: w, threads: [thread("p", "chat", { inProgress: true })], folderProject: "p", rowDot }).dot, "running", "a topic with work in progress");
  assert.equal(decide({ windows: w, threads: [thread("p", "chat", { waiting: true })], folderProject: "p", rowDot }).dot, "waiting", "a waiting topic");
  assert.equal(decide({ windows: w, threads: [thread("p", "chat", { waiting: true, inProgress: true })], folderProject: "p", rowDot }).dot, "waiting", "waiting beats running");
  assert.equal(decide({ windows: [win(0, "busy")], threads: [thread("p", "busy")], folderProject: "p", rowDot }).dot, "running", "the row's own turn");
  assert.equal(decide({ windows: [win(0, "ask")], threads: [thread("p", "ask", { inProgress: true })], folderProject: "p", rowDot }).dot, "waiting", "the row asks, a topic works");
  assert.equal(decide({ windows: w, threads: [thread("p", "chat", { waiting: null, inProgress: null })], folderProject: "p", rowDot }).dot, "idle", "unknown topic status adds nothing");
  // a workspace conversation / Manta: only the row's own status
  assert.equal(decide({ windows: [], threads: [], folderProject: null, chatsReady: true, chats: [{ sessionId: "busy", windowIndex: 1 }], rowDot }).dot, "running");
  assert.equal(decide({ isManta: true, windows: [], manta: { sessionId: "ask", lineage: [] }, rowDot }).dot, "waiting");
});

test("strongestDot / threadDot", () => {
  assert.equal(strongestDot(), "idle");
  assert.equal(strongestDot("idle", "running"), "running");
  assert.equal(strongestDot("running", "waiting", "idle"), "waiting");
  assert.equal(threadDot(null), "idle");
  assert.equal(threadDot({ waiting: false, inProgress: true }), "running");
});

test("dot: a chat of the workspace that has no row (hidden by the one-row rule) that asks makes the dot waiting; one that runs makes it running", () => {
  const dots = { ask: "waiting", busy: "running" };
  const rowDot = (sid) => dots[sid] ?? "idle";
  const chat = (sessionId, windowIndex) => ({ sessionId, windowIndex });
  const base = { windows: [win(0, "chat"), win(1, "ask")], threads: [thread("p", "chat")], folderProject: "p", chatsReady: true, rowDot };
  assert.equal(decide({ ...base, chats: [chat("chat", 0), chat("ask", 1)] }).dot, "waiting", "project chat: a sibling asks");
  assert.equal(decide({ ...base, chats: [chat("chat", 0), chat("busy", 1)] }).dot, "running", "a sibling runs");
  assert.equal(decide({ ...base, chats: [chat("chat", 0), chat("quiet", 1)] }).dot, "idle", "a quiet sibling adds nothing");
  assert.equal(decide({ ...base, chats: [chat("chat", 0), chat("busy", 1), chat("ask", 2)] }).dot, "waiting", "waiting beats running");
  // an earlier part of the shown chat's own handoff chain is the same conversation, not a hidden sibling
  const t = thread("p", "live", { lineage: ["old", "live"] });
  assert.equal(decide({ ...base, windows: [win(0, "old")], threads: [t], chats: [chat("old", 0)], rowDot: (s) => (s === "old" ? "waiting" : "idle") }).dot, "idle");
  // workspace conversation (no project chat): the other chats are hidden, the picked one is the row
  const ws = { windows: [], threads: [], folderProject: null, chatsReady: true, rowDot };
  assert.equal(decide({ ...ws, chats: [{ sessionId: "chat", windowIndex: 3, live: true }, chat("ask", 1)] }).dot, "waiting");
  // Manta's workspace: the other conversations of that workspace are hidden too
  assert.equal(decide({ isManta: true, windows: [], manta: { sessionId: "m", lineage: [] }, chatsReady: true, chats: [chat("m", 0), chat("ask", 1)], rowDot }).dot, "waiting");
  // role facts not loaded: the chat list may still contain sessions that are not chats; they add nothing yet
  assert.equal(decide({ ...base, chatsReady: false, chats: [chat("chat", 0), chat("ask", 1)] }).dot, "idle");
});

test("the slug is sent for a project conversation only: the app reads that project's artifacts by it", () => {
  const project = decide({ windows: [win(0, "chat")], threads: [thread("atlas", "chat")], folderProject: "atlas" });
  assert.equal(project.slug, "atlas");
  const newest = decide({ windows: [win(0, "a")], threads: [], folderProject: null, chatsReady: true, chats: [{ sessionId: "a", windowIndex: 0 }] });
  assert.equal(newest.kind, "workspace");
  assert.ok(!("slug" in newest));
  const manta = decide({ isManta: true, manta: { sessionId: "m", lineage: ["m"] }, windows: [win(0, "m")] });
  assert.equal(manta.kind, "manta");
  assert.ok(!("slug" in manta));
});

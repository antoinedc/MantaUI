import { describe, it, expect } from "vitest";
import {
  LOOSE_WORK_KEY,
  buildRailGroups,
  buildWorkspaceRows,
  conversationWindowIndex,
  flattenDescendants,
  isConversationOpen,
  projectTreeRoots,
  virtualRowStatus,
  windowRowStatus,
  windowsInRailOrder,
  workspaceConversation,
} from "./sessionTree";
import { flatSessions } from "./store";
import type { Project, SessionTreeNode, TmuxWindow } from "../shared/types";

const win = (index: number, name: string, sid: string | null = null, extra: Partial<TmuxWindow> = {}): TmuxWindow => ({
  index,
  name,
  active: false,
  paneCurrentPath: "/x",
  opencodeSessionId: sid,
  ...extra,
});

const node = (over: Partial<SessionTreeNode> & { key: string }): SessionTreeNode => ({
  sessionId: null,
  kind: "window",
  windowIndex: null,
  title: over.key,
  job: null,
  outside: false,
  children: [],
  ...over,
});
const wn = (index: number, children: SessionTreeNode[] = []) => node({ key: `w${index}`, windowIndex: index, children });
const vn = (key: string, children: SessionTreeNode[] = []) => node({ key, kind: "virtual", sessionId: key, children });

const project = (windows: TmuxWindow[], tree?: SessionTreeNode[], name = "proj"): Project => ({
  tmuxSession: name,
  defaultCwd: "~",
  attached: false,
  windows,
  tree,
});

describe("flattenDescendants", () => {
  it("is depth-first pre-order, root excluded", () => {
    const root = wn(0, [vn("a", [vn("a1", [vn("a1x")]), vn("a2")]), vn("b")]);
    expect(flattenDescendants(root).map((n) => n.key)).toEqual(["a", "a1", "a1x", "a2", "b"]);
  });
});

describe("buildRailGroups", () => {
  const none = () => false;

  it("falls back to windows + job.parentWindowIndex when there is no tree (older box)", () => {
    const p = project([
      win(0, "parent"),
      win(2, "late", null, { job: { id: "j2", status: "running", parentWindowIndex: 0 } }),
      win(1, "early", null, { job: { id: "j1", status: "running", parentWindowIndex: 0 } }),
      win(3, "other"),
    ]);
    const g = buildRailGroups(p, none);
    expect(g.map((x) => x.root?.windowIndex)).toEqual([0, 3]);
    expect(g[0].kids.map((k) => k.windowIndex)).toEqual([1, 2]);
    expect(g[1].kids).toEqual([]);
  });

  it("an empty tree beside windows is treated as no tree", () => {
    const p = project([win(0, "a"), win(1, "b")], []);
    expect(projectTreeRoots(p)).toBeNull();
    expect(buildRailGroups(p, none).map((x) => x.root?.windowIndex)).toEqual([0, 1]);
  });

  it("without a tree a pinned root leaves with everything beneath it (as before)", () => {
    const p = project([win(0, "parent"), win(1, "kid", null, { job: { id: "j", status: "running", parentWindowIndex: 0 } })]);
    expect(buildRailGroups(p, (i) => i === 0)).toEqual([]);
  });

  it("with a tree: roots in the box's order, descendants flattened under each", () => {
    const p = project([win(0, "a"), win(1, "b"), win(2, "c")], [wn(2), wn(0, [vn("v", [wn(1)])])]);
    const g = buildRailGroups(p, none);
    expect(g.map((x) => x.root?.key)).toEqual(["w2", "w0"]);
    expect(g[1].kids.map((k) => k.key)).toEqual(["v", "w1"]);
  });

  it("with a tree: a pinned root's descendants stay; a pinned root with none disappears", () => {
    const p = project([win(0, "a"), win(1, "b"), win(2, "c")], [wn(0, [vn("v", [wn(1)])]), wn(2)]);
    const g = buildRailGroups(p, (i) => i === 0 || i === 2);
    expect(g).toHaveLength(1);
    expect(g[0].root).toBeNull();
    expect(g[0].kids.map((k) => k.key)).toEqual(["v", "w1"]);
  });

  it("with a tree: a window it does not mention is appended as a root", () => {
    const p = project([win(0, "a"), win(1, "b")], [wn(0)]);
    expect(buildRailGroups(p, none).map((x) => x.root?.windowIndex)).toEqual([0, 1]);
  });
});

describe("windowsInRailOrder / flatSessions (⌘1..9, ⌥⌘↑/↓)", () => {
  it("without a tree: the windows, as before", () => {
    const p = project([win(2, "c"), win(0, "a")]);
    expect(windowsInRailOrder(p).map((w) => w.index)).toEqual([2, 0]);
    expect(flatSessions([p]).map((f) => f.window.index)).toEqual([2, 0]);
  });

  it("with a tree: window rows only, in tree order; virtual rows are skipped", () => {
    const p = project(
      [win(0, "a"), win(1, "b"), win(2, "c"), win(3, "d")],
      [vn("outside", [wn(3)]), wn(2, [vn("sub", [wn(0)])]), wn(1)],
    );
    expect(windowsInRailOrder(p).map((w) => w.index)).toEqual([3, 2, 0, 1]);
    expect(flatSessions([p]).map((f) => f.window.index)).toEqual([3, 2, 0, 1]);
  });

  it("spans projects in project order; a window missing from the tree still gets a slot at the end", () => {
    const a = project([win(0, "a"), win(1, "b")], [wn(1)], "pa");
    const b = project([win(0, "c")], [wn(0)], "pb");
    expect(flatSessions([a, b]).map((f) => `${f.project.tmuxSession}/${f.window.index}`)).toEqual(["pa/1", "pa/0", "pb/0"]);
  });

  it("a duplicate window is listed once", () => {
    const p = project([win(0, "a")], [wn(0, [wn(0)])]);
    expect(windowsInRailOrder(p).map((w) => w.index)).toEqual([0]);
  });
});

describe("virtualRowStatus", () => {
  const payload = { running: false, busy: false, startedAt: null, attention: null, subagents: 0, stopped: false } as const;

  it("is undefined without a payload", () => {
    expect(virtualRowStatus(undefined)).toBeUndefined();
  });
  it("own turn or busy beneath reads as running; the subagent count and attention carry over", () => {
    expect(virtualRowStatus({ ...payload, busy: true, subagents: 2 })).toMatchObject({ running: true, subagents: 2, attention: false });
    expect(virtualRowStatus({ ...payload, running: true })?.running).toBe(true);
    expect(virtualRowStatus({ ...payload, attention: "permission" })).toMatchObject({ attention: true, attentionKind: "permission" });
    expect(virtualRowStatus(payload)).toMatchObject({ running: false, attention: false, attentionKind: undefined });
  });
  it("waits on you when its own ask OR one beneath it does (attention ?? attentionBelow)", () => {
    expect(virtualRowStatus({ ...payload, attentionBelow: "question" })).toMatchObject({ attention: true, attentionKind: "question" });
    expect(virtualRowStatus({ ...payload, attention: "permission", attentionBelow: "question" })).toMatchObject({ attentionKind: "permission" });
    expect(virtualRowStatus({ ...payload, attentionBelow: null })).toMatchObject({ attention: false });
  });
});

describe("windowRowStatus", () => {
  const rollup = { running: false, busy: false, startedAt: null, attention: null, attentionBelow: null, subagents: 0, stopped: false } as const;
  const own = { running: false, subagents: 0, attention: false } as const;

  it("is the window's own status without a rollup", () => {
    expect(windowRowStatus(own, undefined)).toBe(own);
    expect(windowRowStatus(undefined, undefined)).toBeUndefined();
  });
  it("busy beneath reads as running and carries the subagent count", () => {
    expect(windowRowStatus(own, { ...rollup, busy: true, subagents: 2 })).toMatchObject({ running: true, subagents: 2, progressLabel: "background work" });
  });
  it("an ask below shows the row as waiting with the same badge, even with no own status and an idle rollup otherwise", () => {
    expect(windowRowStatus(own, { ...rollup, attentionBelow: "permission" })).toMatchObject({ attention: true, attentionKind: "permission" });
    expect(windowRowStatus(undefined, { ...rollup, attentionBelow: "question" })).toMatchObject({ attention: true, attentionKind: "question" });
  });
  it("a blocking ask outranks the soft done latch, but never replaces the row's own blocking kind", () => {
    const done = { ...own, attention: true, attentionKind: "idle" } as const;
    expect(windowRowStatus(done, { ...rollup, attentionBelow: "question" })).toMatchObject({ attentionKind: "question" });
    const own2 = { ...own, attention: true, attentionKind: "permission" } as const;
    expect(windowRowStatus(own2, { ...rollup, attentionBelow: "question" })).toMatchObject({ attentionKind: "permission" });
  });
  it("nothing to show: quiet rollup and no own status stays undefined", () => {
    expect(windowRowStatus(undefined, rollup)).toBeUndefined();
  });
});

describe("buildRailGroups — roles (consolidated work, phase 1)", () => {
  const none = () => false;
  const NOW = 10 * 3_600_000;
  const role = (n: SessionTreeNode, r: NonNullable<SessionTreeNode["role"]>, extra: Partial<SessionTreeNode> = {}): SessionTreeNode => ({ ...n, role: r, live: false, ...extra });
  const wins = (n: number) => Array.from({ length: n }, (_, i) => win(i, `w${i}`, `s${i}`));

  it("only a chat or terminal is a root; jobs, subagents, routine runs and agents' conversations are never rows", () => {
    const tree = [
      role(wn(0), "chat"),
      role(wn(1), "job"),
      role(wn(2), "subagent"),
      role(wn(3), "routineRun"),
      role(wn(4), "agentConversation"),
      role(node({ key: "t", windowIndex: 5 }), "terminal"),
    ];
    const g = buildRailGroups(project(wins(6), tree), none, { now: NOW });
    expect(g.map((x) => x.root?.windowIndex)).toEqual([0, 5]);
  });

  it("a node of an older box carries no role and is drawn as before", () => {
    const g = buildRailGroups(project(wins(2), [wn(0, [wn(1)])]), none, { now: NOW });
    expect(g.map((x) => x.root?.windowIndex)).toEqual([0]);
    expect(g[0].kids.map((k) => k.windowIndex)).toEqual([1]);
    expect(g[0].agentWork).toEqual([]);
  });

  it("a chat's live jobs and subagents are counted as its Agent work, not drawn as rows; ended ones are not listed", () => {
    const tree = [
      role(wn(0, [role(wn(1), "job", { live: true }), role(vn("sub", [role(vn("grand"), "subagent", { live: true })]), "subagent", { live: true }), role(wn(2), "job", { live: false })]), "chat"),
    ];
    const [g] = buildRailGroups(project(wins(3), tree), none, { now: NOW });
    expect(g.root?.windowIndex).toBe(0);
    expect(g.kids).toEqual([]);
    expect(g.agentWork.map((n) => n.key)).toEqual(["w1", "sub", "grand"]);
  });

  it("no live work → no Agent work", () => {
    const tree = [role(wn(0, [role(wn(1), "job"), role(wn(2), "routineRun")]), "chat")];
    const [g] = buildRailGroups(project(wins(3), tree), none, { now: NOW });
    expect(g.agentWork).toEqual([]);
  });

  it("the window open in the main pane keeps its row nested where it sat, whatever its role; it leaves once the founder moves away", () => {
    const tree = [role(wn(0, [role(wn(1), "job", { live: false }), role(wn(2), "job", { live: false })]), "chat")];
    const p = project(wins(3), tree);
    const open = buildRailGroups(p, none, { openWindowIndex: 1, now: NOW });
    expect(open[0].kids.map((k) => k.windowIndex)).toEqual([1]);
    const away = buildRailGroups(p, none, { openWindowIndex: 0, now: NOW });
    expect(away[0].kids).toEqual([]);
  });

  it("an open running job is both its row and part of the Agent work count", () => {
    const tree = [role(wn(0, [role(wn(1), "job", { live: true })]), "chat")];
    const [g] = buildRailGroups(project(wins(2), tree), none, { openWindowIndex: 1, now: NOW });
    expect(g.kids.map((k) => k.windowIndex)).toEqual([1]);
    expect(g.agentWork.map((n) => n.windowIndex)).toEqual([1]);
  });

  it("an open non-chat root (a routine run opened from the Routines page) is a row while open, and has none afterwards", () => {
    const p = project(wins(2), [role(wn(0), "chat"), role(wn(1), "routineRun")]);
    expect(buildRailGroups(p, none, { openWindowIndex: 1, now: NOW }).map((x) => x.root?.windowIndex)).toEqual([0, 1]);
    expect(buildRailGroups(p, none, { openWindowIndex: 0, now: NOW }).map((x) => x.root?.windowIndex)).toEqual([0]);
  });

  it("live work whose root is not a chat is never lost: it shows as Agent work in a group with no root row", () => {
    const p = project(wins(3), [role(wn(0), "chat"), role(wn(1, [role(wn(2), "subagent", { live: true })]), "job", { live: true })]);
    const g = buildRailGroups(p, none, { now: NOW });
    expect(g.map((x) => x.root?.windowIndex ?? null)).toEqual([0, null]);
    expect(g[1].agentWork.map((n) => n.windowIndex)).toEqual([1, 2]);
  });

  it("all of a workspace's root-less live work is ONE Agent work line, never one per item; ended ones are not counted", () => {
    const p = project(wins(6), [
      role(wn(0), "chat"),
      role(wn(1), "job", { live: true }),
      role(wn(2, [role(wn(3), "subagent", { live: true })]), "job", { live: true }),
      role(wn(4), "job", { live: false }),
      role(wn(5), "routineRun", { live: true }),
    ]);
    const g = buildRailGroups(p, none, { now: NOW });
    expect(g.map((x) => [x.key, x.root?.windowIndex ?? null])).toEqual([["w0", 0], [LOOSE_WORK_KEY, null]]);
    expect(g[1].agentWork.map((n) => n.windowIndex)).toEqual([1, 2, 3, 5]);
    expect(g[1].kids).toEqual([]);
  });

  it("work the box nested under the project's chat stays that chat's line, and a workspace with such a chat and loose work has both", () => {
    const p = project(wins(4), [role(wn(0, [role(wn(1), "job", { live: true })]), "chat"), role(wn(2), "job", { live: true }), role(wn(3), "job", { live: true })]);
    const g = buildRailGroups(p, none, { now: NOW });
    expect(g.map((x) => [x.root?.windowIndex ?? null, x.agentWork.map((n) => n.windowIndex)])).toEqual([[0, [1]], [null, [2, 3]]]);
  });

  it("empty chat: a brand-new one shows; one older than an hour that is not open does not; the open one always does", () => {
    const fresh = role(wn(0), "chat", { empty: true, createdAt: NOW - 59 * 60_000 });
    const stale = role(wn(1), "chat", { empty: true, createdAt: NOW - 61 * 60_000 });
    const staleOpen = role(wn(2), "chat", { empty: true, createdAt: NOW - 5 * 3_600_000 });
    const unknownAge = role(wn(3), "chat", { empty: true });
    const full = role(wn(4), "chat", { createdAt: NOW - 9 * 3_600_000 });
    const p = project(wins(5), [fresh, stale, staleOpen, unknownAge, full]);
    expect(buildRailGroups(p, none, { now: NOW, openWindowIndex: 2 }).map((x) => x.root?.windowIndex)).toEqual([0, 2, 3, 4]);
    expect(buildRailGroups(p, none, { now: NOW }).map((x) => x.root?.windowIndex)).toEqual([0, 3, 4]);
  });

  it("an old empty chat with live work beneath it keeps the work visible (a root-less group)", () => {
    const stale = role(wn(0, [role(wn(1), "job", { live: true })]), "chat", { empty: true, createdAt: 0 });
    const [g] = buildRailGroups(project(wins(2), [stale]), none, { now: NOW });
    expect(g.root).toBeNull();
    expect(g.agentWork.map((n) => n.windowIndex)).toEqual([1]);
  });

  it("a pinned chat keeps its Agent work in the group", () => {
    const p = project(wins(2), [role(wn(0, [role(wn(1), "job", { live: true })]), "chat")]);
    const [g] = buildRailGroups(p, (i) => i === 0, { now: NOW });
    expect(g.root).toBeNull();
    expect(g.agentWork).toHaveLength(1);
  });
});

describe("windowsInRailOrder / flatSessions with the open window (⌘1..9 and ⌥⌘↑/↓ match what is drawn)", () => {
  const NOW = 10 * 3_600_000;
  const role = (n: SessionTreeNode, r: NonNullable<SessionTreeNode["role"]>): SessionTreeNode => ({ ...n, role: r, live: false });
  const wins = (n: number) => Array.from({ length: n }, (_, i) => win(i, `w${i}`, `s${i}`));

  it("lists drawn rows only, in drawn order; the open job stays, nested after its chat", () => {
    const tree = [role(wn(0, [role(wn(1), "job"), role(wn(2), "job")]), "chat"), role(wn(3), "routineRun"), role(wn(4), "chat")];
    const p = project(wins(5), tree);
    expect(flatSessions([p]).map((f) => f.window.index)).toEqual([0, 1, 2, 3, 4]); // unfiltered without ctx (the palette)
    expect(flatSessions([p], { project: null, windowIndex: undefined, now: NOW }).map((f) => f.window.index)).toEqual([0, 4]);
    expect(flatSessions([p], { project: "proj", windowIndex: 2, now: NOW }).map((f) => f.window.index)).toEqual([0, 2, 4]);
  });

  it("another project's open window does not keep a row here", () => {
    const a = project(wins(2), [role(wn(0, [role(wn(1), "job")]), "chat")], "pa");
    const b = project(wins(1), [role(wn(0), "chat")], "pb");
    expect(flatSessions([a, b], { project: "pb", windowIndex: 1, now: NOW }).map((f) => `${f.project.tmuxSession}/${f.window.index}`)).toEqual(["pa/0", "pb/0"]);
  });
});

describe("buildRailGroups — topics (consolidated work, phase 3)", () => {
  const none = () => false;
  const NOW = 10 * 3_600_000;
  const as = (n: SessionTreeNode, r: NonNullable<SessionTreeNode["role"]>, extra: Partial<SessionTreeNode> = {}): SessionTreeNode => Object.assign({}, n, { role: r, live: false }, extra);
  const windowsOf = (count: number) => [...Array(count).keys()].map((i) => win(i, `w${i}`, `s${i}`));

  it("live work under a topicSource root joins the project chat's Agent work, not the loose group", () => {
    const tree = [
      as(wn(0), "chat", { projectChat: true }),
      as(wn(1, [as(wn(2), "job", { live: true }), as(vn("sub"), "subagent", { live: true })]), "topicSource"),
      as(wn(3), "topicSource", { live: true }),
    ];
    const g = buildRailGroups(project(windowsOf(4), tree), none, { now: NOW });
    expect(g.map((x) => x.root?.windowIndex ?? null)).toEqual([0]);
    expect(g[0].agentWork.map((n) => n.key)).toEqual(["w2", "sub", "w3"]);
    expect(g.some((x) => x.key === LOOSE_WORK_KEY)).toBe(false);
  });

  it("the project chat's own live work stays in the line, and a node is never counted twice", () => {
    const tree = [
      as(wn(0, [as(wn(1), "job", { live: true })]), "chat", { projectChat: true }),
      as(wn(2, [as(wn(3), "job", { live: true })]), "topicSource"),
    ];
    const [g] = buildRailGroups(project(windowsOf(4), tree), none, { now: NOW });
    expect(g.agentWork.map((n) => n.windowIndex)).toEqual([1, 3]);
  });

  it("ended work under a topicSource root is not counted", () => {
    const tree = [as(wn(0), "chat", { projectChat: true }), as(wn(1, [as(wn(2), "job", { live: false })]), "topicSource")];
    const g = buildRailGroups(project(windowsOf(3), tree), none, { now: NOW });
    expect(g.map((x) => x.agentWork.length)).toEqual([0]);
  });

  it("the topicSource the founder has open keeps its row (and its work is still in the project chat's line)", () => {
    const tree = [as(wn(0), "chat", { projectChat: true }), as(wn(1, [as(wn(2), "job", { live: true })]), "topicSource")];
    const g = buildRailGroups(project(windowsOf(3), tree), none, { now: NOW, openWindowIndex: 1 });
    expect(g.map((x) => x.root?.windowIndex)).toEqual([0, 1]);
    expect(g[0].agentWork.map((n) => n.windowIndex)).toEqual([2]);
  });

  it("a workspace with no project chat (or a box without the fields) is phase 1 exactly: the work shows as the one loose line", () => {
    const tree = [as(wn(0), "chat"), as(wn(1, [as(wn(2), "job", { live: true })]), "topicSource", { live: true })];
    const g = buildRailGroups(project(windowsOf(3), tree), none, { now: NOW });
    expect(g.map((x) => [x.root?.windowIndex ?? null, x.agentWork.map((n) => n.windowIndex)])).toEqual([[0, []], [null, [1, 2]]]);
    // and a topicSource carries no row of its own
    expect(g.some((x) => x.root?.windowIndex === 1)).toBe(false);
  });

  it("a pinned project chat keeps the joined work in its group", () => {
    const tree = [as(wn(0), "chat", { projectChat: true }), as(wn(1), "topicSource", { live: true })];
    const [g] = buildRailGroups(project(windowsOf(2), tree), (i) => i === 0, { now: NOW });
    expect(g.root).toBeNull();
    expect(g.agentWork.map((n) => n.windowIndex)).toEqual([1]);
  });
});

describe("workspace conversation (live feedback, phase 3)", () => {
  const none = () => false;
  const conv = (over: Partial<NonNullable<Project["conversation"]>> = {}): NonNullable<Project["conversation"]> => ({ sessionId: "ses_c", windowIndex: 0, kind: "project", dot: "idle", ...over });
  // 0: the conversation (chat), 1: an old chat that became a topic's history, 2: a terminal, 3: another plain chat; a job and a subagent beneath the conversation
  const ws = (c: Project["conversation"] | null = conv()): Project => {
    const tree = [
      node({ key: "ses_c", sessionId: "ses_c", windowIndex: 0, role: "chat", projectChat: true, children: [vn("ses_job", [node({ key: "ses_sub", sessionId: "ses_sub", kind: "virtual", role: "subagent", live: true })])] }),
      node({ key: "ses_old", sessionId: "ses_old", windowIndex: 1, role: "topicSource" }),
      node({ key: "window:proj:2", windowIndex: 2, role: "terminal" }),
      node({ key: "ses_x", sessionId: "ses_x", windowIndex: 3, role: "chat" }),
    ];
    tree[0].children[0] = { ...tree[0].children[0], role: "job", live: true };
    return { ...project([win(0, "c", "ses_c"), win(1, "old", "ses_old"), win(2, "shell"), win(3, "x", "ses_x")], tree), ...(c ? { conversation: c } : {}) };
  };

  it("reads the field only when it is whole: a session id, a known dot and kind; anything else is none", () => {
    expect(workspaceConversation(ws())).toEqual(conv());
    expect(workspaceConversation(ws(null))).toBeNull();
    expect(workspaceConversation(ws(conv({ sessionId: "" })))).toBeNull();
    expect(workspaceConversation(ws(conv({ dot: "sparkly" as never })))).toBeNull();
    expect(workspaceConversation(ws(conv({ kind: "other" as never })))).toBeNull();
  });

  it("the conversation's window is used only while the list still has it", () => {
    expect(conversationWindowIndex(ws(), conv())).toBe(0);
    expect(conversationWindowIndex(ws(), conv({ windowIndex: 9 }))).toBeNull();
    expect(conversationWindowIndex(ws(), conv({ windowIndex: null }))).toBeNull();
  });

  it("is open when the window on screen is its window, or holds its session", () => {
    expect(isConversationOpen(ws(), conv(), 0)).toBe(true);
    expect(isConversationOpen(ws(), conv(), 1)).toBe(false);
    expect(isConversationOpen(ws(), conv({ windowIndex: null }), 0)).toBe(true); // the window holds the conversation's session
    expect(isConversationOpen(ws(), conv(), null)).toBe(false);
  });

  it("a workspace's rows are its terminals and nothing else: no topic history, no plain chat, no job or subagent, whatever is live beneath", () => {
    const rows = buildWorkspaceRows(ws(), conv(), none, { openWindowIndex: null, now: 1 });
    expect(rows.terminals.map((n) => n.windowIndex)).toEqual([2]);
    expect(rows.transient).toBeNull();
  });

  it("the chat on screen, when it is not the conversation, is the one transient row; it is gone once another window is on screen", () => {
    expect(buildWorkspaceRows(ws(), conv(), none, { openWindowIndex: 1, now: 1 }).transient?.windowIndex).toBe(1);
    expect(buildWorkspaceRows(ws(), conv(), none, { openWindowIndex: 3, now: 1 }).transient?.windowIndex).toBe(3);
    expect(buildWorkspaceRows(ws(), conv(), none, { openWindowIndex: 0, now: 1 }).transient).toBeNull();
    expect(buildWorkspaceRows(ws(), conv(), none, { openWindowIndex: 2, now: 1 }).transient).toBeNull(); // a terminal is its own row
  });

  it("an older tree (agent work beneath the chat) still gives the legacy rail its Agent work line: only the new rows leave it out", () => {
    const g = buildRailGroups(ws(), none, { openWindowIndex: null, now: 1 });
    expect(g.some((x) => x.agentWork.length > 0)).toBe(true);
  });

  it("⌘1..9 and ⌥⌘↑/↓ walk the rows that are drawn: the conversation, the terminals, the transient row", () => {
    const p = ws();
    expect(windowsInRailOrder(p, { openWindowIndex: null, now: 1 }).map((w) => w.index)).toEqual([0, 2]);
    expect(windowsInRailOrder(p, { openWindowIndex: 3, now: 1 }).map((w) => w.index)).toEqual([0, 2, 3]);
    // without a context every window is still listed, as before
    expect(windowsInRailOrder(p).map((w) => w.index)).toEqual([0, 1, 2, 3]);
    // no conversation: exactly the old order
    expect(windowsInRailOrder(ws(null), { openWindowIndex: null, now: 1 }).map((w) => w.index)).toEqual(windowsInRailOrder({ ...ws(null) }, { openWindowIndex: null, now: 1 }).map((w) => w.index));
  });
});

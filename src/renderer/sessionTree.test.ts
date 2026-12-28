import { describe, it, expect } from "vitest";
import {
  conversationWindowIndex,
  flattenDescendants,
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

describe("windowsInRailOrder / flatSessions (⌘1..9, ⌥⌘↑/↓)", () => {
  const chat = (index: number, name: string) => win(index, name, `ses_${name}${index}`);
  it("without a tree: the windows, as before", () => {
    const p = project([chat(2, "c"), chat(0, "a")]);
    expect(windowsInRailOrder(p).map((w) => w.index)).toEqual([2, 0]);
    expect(flatSessions([p]).map((f) => f.window.index)).toEqual([2, 0]);
  });

  it("with a tree: window rows only, in tree order; virtual rows are skipped", () => {
    const p = project(
      [chat(0, "a"), chat(1, "b"), chat(2, "c"), chat(3, "d")],
      [vn("outside", [wn(3)]), wn(2, [vn("sub", [wn(0)])]), wn(1)],
    );
    expect(windowsInRailOrder(p).map((w) => w.index)).toEqual([3, 2, 0, 1]);
    expect(flatSessions([p]).map((f) => f.window.index)).toEqual([3, 2, 0, 1]);
  });

  it("spans projects in project order; a window missing from the tree still gets a slot at the end", () => {
    const a = project([chat(0, "a"), chat(1, "b")], [wn(1)], "pa");
    const b = project([chat(0, "c")], [wn(0)], "pb");
    expect(flatSessions([a, b]).map((f) => `${f.project.tmuxSession}/${f.window.index}`)).toEqual(["pa/1", "pa/0", "pb/0"]);
  });

  it("a duplicate window is listed once", () => {
    const p = project([chat(0, "a")], [wn(0, [wn(0)])]);
    expect(windowsInRailOrder(p).map((w) => w.index)).toEqual([0]);
  });

  it("skips a window with no conversation: ⌘K, ⌘1..9 and ⌥⌘↑/↓ walk the chats only", () => {
    const p = project([chat(0, "a"), win(1, "zsh"), chat(2, "c")], [wn(0), wn(1), wn(2)]);
    expect(flatSessions([p]).map((f) => f.window.index)).toEqual([0, 2]);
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

describe("workspace conversation (live feedback, phase 3)", () => {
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

});

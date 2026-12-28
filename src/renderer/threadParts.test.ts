import { describe, expect, it } from "vitest";
import type { OpencodeMessage, Project } from "../shared/types";
import { conversationKeys, isGoneSessionError, joinTail, prependedCount, threadMarks, type ConversationMemory } from "./threadParts";

const msg = (id: string, handoff = false): OpencodeMessage =>
  ({ info: { id, role: "user", sessionID: "s" }, parts: [], ...(handoff ? { view: { handoff: true } } : {}) }) as unknown as OpencodeMessage;
const projects = (...windows: Array<{ sid: string; threadId?: string }>): Project[] => [
  {
    tmuxSession: "p",
    windows: windows.map((w, i) => ({ index: i, opencodeSessionId: w.sid, ...(w.threadId ? { threadId: w.threadId } : {}) })),
  } as unknown as Project,
];
const NONE = new Map<string, string>();

describe("conversationKeys", () => {
  it("keeps one key while a window moves to the next session of its thread", () => {
    const memory: ConversationMemory = new Map();
    expect(conversationKeys(projects({ sid: "a", threadId: "a" }), NONE, memory).get("a")).toBe("a");
    expect(conversationKeys(projects({ sid: "b", threadId: "a" }), NONE, memory).get("b")).toBe("a");
  });

  it("gives /clear (another thread) its own key", () => {
    const memory: ConversationMemory = new Map();
    conversationKeys(projects({ sid: "a", threadId: "a" }), NONE, memory);
    expect(conversationKeys(projects({ sid: "c", threadId: "c" }), NONE, memory).get("c")).toBe("c");
  });

  it("on an older box follows the pair the handoff event named, over several hops", () => {
    const memory: ConversationMemory = new Map();
    conversationKeys(projects({ sid: "a" }), NONE, memory);
    expect(conversationKeys(projects({ sid: "b" }), new Map([["b", "a"]]), memory).get("b")).toBe("a");
    expect(conversationKeys(projects({ sid: "c" }), new Map([["b", "a"], ["c", "b"]]), memory).get("c")).toBe("a");
  });

  it("never changes a session's key when a later list adds or drops the thread id", () => {
    const memory: ConversationMemory = new Map();
    conversationKeys(projects({ sid: "b" }), NONE, memory);
    expect(conversationKeys(projects({ sid: "b", threadId: "a" }), NONE, memory).get("b")).toBe("b");
  });

  it("gives an earlier part opened in another window its own panel", () => {
    const memory: ConversationMemory = new Map();
    conversationKeys(projects({ sid: "b", threadId: "a" }), NONE, memory);
    const keys = conversationKeys(projects({ sid: "b", threadId: "a" }, { sid: "a", threadId: "a" }), NONE, memory);
    expect(keys.get("b")).toBe("a");
    expect(keys.get("a")).toBe("part:a");
  });
});

describe("joinTail", () => {
  const ids = (l: OpencodeMessage[] | null) => l?.map((m) => m.info.id) ?? null;
  it("keeps the head when a full tail slid forward, and gives up when they don't overlap", () => {
    const prev = [msg("1"), msg("2"), msg("3")];
    expect(ids(joinTail(prev, [msg("3"), msg("4")], 2))).toEqual(["1", "2", "3", "4"]);
    expect(joinTail(prev, [msg("8"), msg("9")], 2)).toBeNull();
    expect(ids(joinTail(prev, [msg("9")], 2))).toEqual(["9"]); // a short answer is the whole part
  });
});

describe("threadMarks", () => {
  it("draws nothing extra before a marked part and a plain row before an unmarked one", () => {
    const marks = threadMarks([{ messages: [msg("a1")] }, { messages: [msg("b1", true)] }, { messages: [msg("c1")] }]);
    expect([...marks.before]).toEqual([["c1", ["handoff"]]]);
  });

  it("leaves the deleted line where the deleted part was", () => {
    const marks = threadMarks([{ messages: [msg("a1")] }, { messages: [], gone: true }, { messages: [msg("c1", true)] }]);
    expect([...marks.before]).toEqual([["c1", ["gone"]]]);
    expect(threadMarks([{ messages: [], gone: true }, { messages: [] }]).tail).toEqual(["gone"]);
  });
});

describe("prependedCount", () => {
  it("counts from a row that was already there, not from the lengths", () => {
    expect(prependedCount(["c", "d"], ["a", "b", "c", "d"])).toBe(2);
    expect(prependedCount(["c", "d"], ["a", "b", "d"])).toBe(1); // c was absorbed into an older run
    expect(prependedCount(["a", "b"], ["a", "b", "c"])).toBe(0);
    expect(prependedCount(["a", "b"], ["b", "c"])).toBe(0);
  });
});

it("tells a deleted session from any other failed read", () => {
  expect(isGoneSessionError(new Error('opencode listMessages 404: {"_tag":"SessionNotFoundError"}'))).toBe(true);
  expect(isGoneSessionError(new Error("opencode listMessages 500: boom"))).toBe(false);
  expect(isGoneSessionError(new TypeError("Failed to fetch"))).toBe(false);
});

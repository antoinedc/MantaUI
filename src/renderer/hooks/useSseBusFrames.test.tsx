// @vitest-environment jsdom
//
// OpenCode V2 slice A2: useSseBus consumes ONLY interpreted `stream` frames.
// These tests drive the hook directly (a probe component with stubbed
// collaborators) so each row of the raw-event → frame mapping table in
// docs/superpowers/specs/2026-10-16-opencode-v2-slices-a2-b2.md is asserted at
// the seam: which collaborator is called, with what.
//
// Frames are delivered two ways, on purpose:
//   - `bus.emitStream(frame)`  pins a frame shape directly;
//   - `bus.emit(rawV1Event)`   replays a raw V1 opencode event through the REAL
//     box interpreter (testHarness), so the end-to-end mapping — including the
//     messageID-path trap and the step-finish → stepEnded derivation — is
//     exercised with no hand-written frame to drift from it.

import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { act } from "react";
import { useSseBus, type SseBus } from "./useSseBus";
import { installMockApi, resetStore, mount } from "../testHarness";
import { resetRetiredInboxEpochs } from "../inboxState";
import type { StreamEnvelope } from "../../shared/types";

const SID = "ses_test";
const CHILD = "ses_child";

type Fn = Mock<(...args: unknown[]) => unknown>;
type Stubs = {
  setMessages: Fn;
  setRefreshing: Fn;
  scheduleRefetch: Fn;
  spliceMessage: Fn;
  scheduleChildRefetch: Fn;
  applyStreamFlush: Fn;
  setPlanOn: Fn;
  childSessionIds: { current: Set<string> };
  expandedTasksRef: { current: Set<string> };
};

let bus!: SseBus;
let stubs!: Stubs;
const panelActive = { current: true };

function Probe() {
  bus = useSseBus({
    sessionId: SID,
    cwd: "/x",
    setMessages: stubs.setMessages as never,
    setRefreshing: stubs.setRefreshing as never,
    scheduleRefetch: stubs.scheduleRefetch as never,
    fetchOpts: () => ({ view: true as const }),
    spliceMessage: stubs.spliceMessage as never,
    scheduleChildRefetch: stubs.scheduleChildRefetch as never,
    childSessionIds: stubs.childSessionIds as never,
    childMessagesRef: { current: new Map() },
    expandedTasksRef: stubs.expandedTasksRef as never,
    childRefetchTimers: { current: new Map() },
    isActiveRef: panelActive,
    refetchOwedWhileInactive: { current: false },
    applyStreamFlush: stubs.applyStreamFlush as never,
    setPlanOn: stubs.setPlanOn as never,
  });
  return null;
}

describe("useSseBus — interpreted frames (slice A2)", () => {
  let mockBus: ReturnType<typeof installMockApi>["bus"];
  let api: ReturnType<typeof installMockApi>["api"];
  let h: ReturnType<typeof mount> | null = null;

  const frame = (sub: string, payload: unknown, sessionId = SID): StreamEnvelope =>
    ({ sub, sessionId, payload }) as StreamEnvelope;
  const emit = async (ev: StreamEnvelope) => {
    act(() => mockBus.emitStream(ev));
    await h!.flush();
  };
  const emitRaw = async (ev: Parameters<typeof mockBus.emit>[0]) => {
    act(() => mockBus.emit(ev));
    await h!.flush();
  };

  async function mountProbe(overrides: Record<string, unknown> = {}) {
    ({ bus: mockBus, api } = installMockApi(overrides));
    resetStore();
    h = mount(<Probe />);
    await h.flush();
  }

  beforeEach(() => {
    resetRetiredInboxEpochs();
    panelActive.current = true;
    stubs = {
      setMessages: vi.fn(),
      setRefreshing: vi.fn(),
      scheduleRefetch: vi.fn(),
      spliceMessage: vi.fn(),
      scheduleChildRefetch: vi.fn(),
      applyStreamFlush: vi.fn(() => 0),
      setPlanOn: vi.fn(),
      childSessionIds: { current: new Set() },
      expandedTasksRef: { current: new Set() },
    };
  });

  afterEach(() => {
    h?.unmount();
    h = null;
    vi.useRealTimers();
  });

  it("subscribes to frames only — never to raw opencode events", async () => {
    await mountProbe();
    expect(mockBus.streamListenerCount()).toBe(1);
    expect(mockBus.listenerCount()).toBe(0);
    h!.unmount();
    h = null;
    expect(mockBus.streamListenerCount()).toBe(0);
  });

  it("ignores frames for a session that is neither this one nor a known child", async () => {
    await mountProbe();
    await emit(frame("running", { running: true }, "ses_other"));
    await emit(frame("messageChanged", { messageID: "m" }, "ses_other"));
    expect(bus.running).toBe(false);
    expect(stubs.spliceMessage).not.toHaveBeenCalled();
    expect(stubs.scheduleChildRefetch).not.toHaveBeenCalled();
  });

  describe("messageChanged → targeted splice (keeps the per-message max-wait guard in spliceMessage)", () => {
    it("a frame splices exactly that message", async () => {
      await mountProbe();
      await emit(frame("messageChanged", { messageID: "msg_1" }));
      expect(stubs.spliceMessage).toHaveBeenCalledWith("msg_1");
    });

    it("a raw message.part.updated carrying the id ONLY on part.messageID still splices that message (the starvation trap)", async () => {
      await mountProbe();
      await emitRaw({
        type: "message.part.updated",
        properties: { sessionID: SID, part: { id: "prt_1", type: "text", messageID: "msg_part_path", sessionID: SID } },
      });
      expect(stubs.spliceMessage).toHaveBeenCalledWith("msg_part_path");
      expect(stubs.scheduleRefetch).not.toHaveBeenCalled(); // not the full-refetch fallback
    });

    it("message.updated (info.id), message.part.removed and message.removed all resolve their id", async () => {
      await mountProbe();
      await emitRaw({ type: "message.updated", properties: { sessionID: SID, info: { id: "msg_info", role: "user" } } });
      await emitRaw({ type: "message.part.removed", properties: { sessionID: SID, messageID: "msg_rm_part", partID: "p" } });
      await emitRaw({ type: "message.removed", properties: { sessionID: SID, messageID: "msg_rm" } });
      expect(stubs.spliceMessage.mock.calls.map((c) => c[0])).toEqual(["msg_info", "msg_rm_part", "msg_rm"]);
    });
  });

  describe("subagent child sessions", () => {
    it("childSession (published under the parent) admits the child's frames", async () => {
      await mountProbe();
      await emit(frame("childSession", { childSessionId: CHILD, parentSessionId: SID }));
      expect(stubs.childSessionIds.current.has(CHILD)).toBe(true);
    });

    it("raw session.created with info.parentID reaches the panel as a childSession frame", async () => {
      await mountProbe();
      await emitRaw({ type: "session.created", properties: { sessionID: CHILD, info: { id: CHILD, parentID: SID } } });
      expect(stubs.childSessionIds.current.has(CHILD)).toBe(true);
    });

    it("child messageChanged / flush refetch the child transcript ONLY while its card is expanded", async () => {
      await mountProbe();
      stubs.childSessionIds.current.add(CHILD);
      await emit(frame("messageChanged", { messageID: "c1" }, CHILD));
      await emit(frame("flush", { messageID: "c1", partID: "p1", field: "text", text: "hi" }, CHILD));
      expect(stubs.scheduleChildRefetch).not.toHaveBeenCalled();

      stubs.expandedTasksRef.current.add(CHILD);
      await emit(frame("messageChanged", { messageID: "c1" }, CHILD));
      await emit(frame("flush", { messageID: "c1", partID: "p1", field: "text", text: "hi" }, CHILD));
      expect(stubs.scheduleChildRefetch.mock.calls).toEqual([[CHILD], [CHILD]]);
      // a child's text is never spliced into / flushed onto the PARENT transcript
      expect(stubs.spliceMessage).not.toHaveBeenCalled();
      expect(stubs.applyStreamFlush).not.toHaveBeenCalled();
    });

    it("child running frames drive the live badge; going idle refetches the parent", async () => {
      await mountProbe();
      stubs.childSessionIds.current.add(CHILD);
      await emit(frame("running", { running: true, type: "busy" }, CHILD));
      expect(bus.liveChildStatus.get(CHILD)).toBe("running");
      expect(bus.running).toBe(false); // the child never flips the PARENT's running state
      expect(stubs.scheduleRefetch).not.toHaveBeenCalled();
      await emit(frame("running", { running: false, type: "idle" }, CHILD));
      expect(bus.liveChildStatus.get(CHILD)).toBe("idle");
      expect(stubs.scheduleRefetch).toHaveBeenCalledTimes(1);
    });

    it("a child's turnComplete (mid-turn flicker) does not move the badge", async () => {
      await mountProbe();
      stubs.childSessionIds.current.add(CHILD);
      await emit(frame("running", { running: true }, CHILD));
      await emit(frame("turnComplete", { complete: true, running: false }, CHILD));
      expect(bus.liveChildStatus.get(CHILD)).toBe("running");
    });
  });

  describe("retry banner", () => {
    it("retry frame shows it; null clears it", async () => {
      await mountProbe();
      await emit(frame("retry", { attempt: 2, message: "rate limited", next: 123, action: { title: "T", message: "M", label: "L", link: "https://x" } }));
      expect(bus.retryInfo).toEqual({
        attempt: 2,
        message: "rate limited",
        next: 123,
        action: { title: "T", message: "M", label: "L", link: "https://x" },
      });
      await emit(frame("retry", null));
      expect(bus.retryInfo).toBeNull();
    });

    it("raw session.status retry then busy: banner on, then off (via the box's retry null)", async () => {
      await mountProbe();
      await emitRaw({ type: "session.status", properties: { sessionID: SID, status: { type: "retry", attempt: 1, message: "overloaded", next: 5 } } });
      expect(bus.retryInfo?.message).toBe("overloaded");
      expect(bus.running).toBe(true); // retry is a live turn
      await emitRaw({ type: "session.status", properties: { sessionID: SID, status: { type: "busy" } } });
      expect(bus.retryInfo).toBeNull();
    });
  });

  describe("sessionError", () => {
    it("shows the box's display text + stops the turn", async () => {
      await mountProbe();
      await emit(frame("running", { running: true }));
      await emit(frame("sessionError", { name: "ContextOverflowError", message: "too big", display: { text: "BOX: context full — too big", reconnect: null } }));
      expect(bus.sendError).toBe("BOX: context full — too big");
      expect(bus.running).toBe(false);
      expect(bus.authReconnect).toBeNull();
    });

    it("a credential failure: the box's text and reconnect label become the banner", async () => {
      await mountProbe();
      await emit(frame("sessionError", { name: "ProviderAuthError", message: "x", display: { text: "BOX: Claude needs a new sign-in.", reconnect: { providerID: "anthropic", label: "Claude", accountsId: "claude" } } }));
      expect(bus.sendError).toBe("BOX: Claude needs a new sign-in.");
      expect(bus.authReconnect).toBe("Claude");
    });

    it("an older box (no display) shows the raw message and no reconnect — never a client-side reclassification", async () => {
      await mountProbe();
      await emit(frame("sessionError", { name: "ProviderAuthError", message: "raw provider words" }));
      expect(bus.sendError).toBe("raw provider words");
      expect(bus.authReconnect).toBeNull();
    });

    describe("Reconnect (opens Settings → Accounts)", () => {
      // The box classifies the failure and sends the reconnect target in `display`.
      const AUTH_PROVIDERS = {
        anthropic: { label: "Claude", accountsId: "claude" },
        openai: { label: "Codex", accountsId: "codex" },
        "kimi-code-plan-cn": { label: "Kimi", accountsId: "kimi" },
        "kimi-code-plan-global": { label: "Kimi", accountsId: "kimi" },
        "opencode-go": { label: "OpenCode Go", accountsId: "opencode-go" },
      } as const;
      const authErr = (prov: keyof typeof AUTH_PROVIDERS = "anthropic") =>
        frame("sessionError", {
          name: "ProviderAuthError",
          message: "x",
          display: {
            text: `${AUTH_PROVIDERS[prov].label} needs to be reconnected.`,
            reconnect: { providerID: prov, ...AUTH_PROVIDERS[prov] },
          },
        });
      const opened = () => {
        const seen: CustomEvent[] = [];
        const fn = (e: Event) => seen.push(e as CustomEvent);
        window.addEventListener("manta-open-settings", fn);
        return { seen, off: () => window.removeEventListener("manta-open-settings", fn) };
      };
      const press = () => act(() => bus.openAuthReconnect());

      it.each([
        ["anthropic", "Claude", "claude"],
        ["openai", "Codex", "codex"],
        ["kimi-code-plan-cn", "Kimi", undefined],
        ["kimi-code-plan-global", "Kimi", undefined],
        ["opencode-go", "OpenCode Go", undefined],
      ] as const)("%s → Accounts focused on %s, and the banner stays", async (prov, label, seatId) => {
        const o = opened();
        try {
          await mountProbe();
          await emit(authErr(prov));
          await press();
          expect(o.seen).toHaveLength(1);
          expect(o.seen[0].detail).toEqual({ section: "accounts", provider: seatId });
          expect(bus.sendError).toBe(`${label} needs to be reconnected.`);
          expect(bus.authReconnect).toBe(label);
          await press(); // repeatable
          expect(o.seen).toHaveLength(2);
          expect(bus.authReconnect).toBe(label);
        } finally {
          o.off();
        }
      });

      it("dismiss after pressing removes the Reconnect button", async () => {
        await mountProbe();
        await emit(authErr());
        await press();
        act(() => bus.setSendError(null));
        expect(bus.sendError).toBeNull();
        expect(bus.authReconnect).toBeNull();
      });

      it("a later unrelated failure does not inherit the old Reconnect", async () => {
        await mountProbe();
        await emit(authErr());
        await press();
        act(() => bus.setSendError("Couldn't send the message: network down"));
        expect(bus.sendError).toBe("Couldn't send the message: network down");
        expect(bus.authReconnect).toBeNull();
      });

      it("an unclassified session error clears it; a classified one for another provider replaces the target", async () => {
        const o = opened();
        try {
          await mountProbe();
          await emit(authErr());
          await emit(frame("sessionError", { name: "ContextOverflowError", message: "too big" }));
          expect(bus.authReconnect).toBeNull();
          await emit(authErr());
          expect(bus.authReconnect).toBe("Claude");
          // Same hook instance: a classified error for another provider replaces the target.
          await emit(authErr("openai"));
          expect(bus.authReconnect).toBe("Codex");
          await press();
          expect(o.seen.at(-1)!.detail).toEqual({ section: "accounts", provider: "codex" });
        } finally {
          o.off();
        }
      });

      it("no press: an unrelated failure right after an auth error drops the Reconnect (red on main)", async () => {
        await mountProbe();
        await emit(authErr());
        expect(bus.authReconnect).toBe("Claude");
        act(() => bus.setSendError("Couldn't send the message: network down"));
        expect(bus.authReconnect).toBeNull();
      });

      it("pressing with no auth banner does nothing", async () => {
        const o = opened();
        try {
          await mountProbe();
          await press();
          expect(o.seen).toHaveLength(0);
        } finally {
          o.off();
        }
      });
    });

    it("an aborted frame after a sign-in error replaces it and drops the Reconnect", async () => {
      await mountProbe();
      await emit(frame("sessionError", { name: "ProviderAuthError", message: "x", display: { text: "Claude needs to be reconnected.", reconnect: { providerID: "anthropic", label: "Claude", accountsId: "claude" } } }));
      expect(bus.authReconnect).toBe("Claude");
      await emit(frame("aborted", {}));
      expect(bus.sendError).toBe("Aborted");
      expect(bus.authReconnect).toBeNull();
    });

    it("a user Stop (aborted frame) shows the Aborted banner and ends the turn", async () => {
      await mountProbe();
      await emit(frame("running", { running: true }));
      await emit(frame("aborted", {}));
      expect(bus.sendError).toBe("Aborted");
      expect(bus.running).toBe(false);
      expect(bus.authReconnect).toBeNull();
    });
  });

  describe("pending-message inbox (K3)", () => {
    const snap = (epoch: string, rev: number, ids: string[]) => ({
      epoch,
      rev,
      items: ids.map((id) => ({ id, text: `t-${id}`, delivery: "steer", createdAt: 1, attachmentCount: 0 })),
    });

    it("seeds from opencode:inbox on open", async () => {
      await mountProbe({ opencodeInbox: () => Promise.resolve(snap("e1", 3, ["msg_a"])) });
      expect(api.calls.opencodeInbox).toEqual([[SID]]);
      expect(bus.inboxItems.map((i) => i.id)).toEqual(["msg_a"]);
    });

    it("an inbox frame replaces the list; a lower or equal rev in the same epoch is dropped", async () => {
      await mountProbe();
      await emit(frame("inbox", snap("e1", 2, ["msg_a", "msg_b"])));
      expect(bus.inboxItems.map((i) => i.id)).toEqual(["msg_a", "msg_b"]);
      await emit(frame("inbox", snap("e1", 2, ["msg_x"])));
      await emit(frame("inbox", snap("e1", 1, [])));
      expect(bus.inboxItems.map((i) => i.id)).toEqual(["msg_a", "msg_b"]);
      await emit(frame("inbox", snap("e1", 3, ["msg_b"])));
      expect(bus.inboxItems.map((i) => i.id)).toEqual(["msg_b"]);
    });

    it("an empty full list clears the card", async () => {
      await mountProbe();
      await emit(frame("inbox", snap("e1", 1, ["msg_a"])));
      await emit(frame("inbox", snap("e1", 2, [])));
      expect(bus.inboxItems).toEqual([]);
    });

    it("a new epoch (restarted server) replaces even at a lower rev, and the old epoch is retired", async () => {
      await mountProbe();
      await emit(frame("inbox", snap("old", 9, ["msg_a"])));
      await emit(frame("inbox", snap("new", 1, ["msg_b"])));
      expect(bus.inboxItems.map((i) => i.id)).toEqual(["msg_b"]);
      await emit(frame("inbox", snap("old", 99, ["msg_zombie"])));
      expect(bus.inboxItems.map((i) => i.id)).toEqual(["msg_b"]);
    });

    it("frames for another session never touch this panel's inbox", async () => {
      await mountProbe();
      await emit(frame("inbox", snap("e1", 1, ["msg_other"]), "ses_other"));
      expect(bus.inboxItems).toEqual([]);
    });

    it("a resync re-seeds from opencode:inbox", async () => {
      let n = 0;
      await mountProbe({ opencodeInbox: () => Promise.resolve(n++ === 0 ? snap("e1", 1, ["msg_a"]) : snap("e2", 1, ["msg_b"])) });
      expect(bus.inboxItems.map((i) => i.id)).toEqual(["msg_a"]);
      await emit(frame("resync", {}, ""));
      expect(api.calls.opencodeInbox).toHaveLength(2);
      expect(bus.inboxItems.map((i) => i.id)).toEqual(["msg_b"]);
    });

    it("an answer requested before a resync is dropped (a late reply from a dead server)", async () => {
      const pending: Array<(v: unknown) => void> = [];
      await mountProbe({ opencodeInbox: () => new Promise((res) => pending.push(res)) });
      expect(pending).toHaveLength(1);
      await emit(frame("resync", {}, ""));
      expect(pending).toHaveLength(2);
      // The NEW answer lands first, the OLD (pre-resync) one after it.
      await act(async () => pending[1](snap("new", 1, ["msg_new"])));
      await act(async () => pending[0](snap("dead", 50, ["msg_dead"])));
      expect(bus.inboxItems.map((i) => i.id)).toEqual(["msg_new"]);
    });

    it("an answer that lands after the panel left the session is dropped", async () => {
      let resolve!: (v: unknown) => void;
      await mountProbe({ opencodeInbox: () => new Promise((res) => (resolve = res)) });
      h!.unmount();
      h = null;
      await act(async () => resolve(snap("e1", 1, ["msg_late"])));
      expect(bus.inboxItems).toEqual([]);
    });

    it("a failed seed read leaves the inbox empty and the panel working (the next frame re-seeds)", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      await mountProbe({ opencodeInbox: () => Promise.reject(new Error("boom")) });
      expect(bus.inboxItems).toEqual([]);
      await emit(frame("inbox", snap("e1", 1, ["msg_a"])));
      expect(bus.inboxItems.map((i) => i.id)).toEqual(["msg_a"]);
      warn.mockRestore();
    });
  });

  describe("rejectPendingQuestions", () => {
    const q = (id: string, sessionID = SID) => ({ id, sessionID, requestId: `que_${id}`, questions: [] });
    async function withQuestions(overrides: Record<string, unknown>, list: unknown[]) {
      await mountProbe(overrides);
      await emit(frame("questions", { questions: list }));
    }

    it("awaits every rejection and removes the cards once they succeeded", async () => {
      await withQuestions({}, [q("a"), q("b")]);
      let r!: { ok: boolean; error?: string };
      await act(async () => {
        r = await bus.rejectPendingQuestions();
      });
      expect(r).toEqual({ ok: true });
      expect(api.calls.opencodeQuestionReject).toEqual([["que_a", SID], ["que_b", SID]]);
      expect(bus.questions).toEqual([]);
    });

    it("scopes to this session only", async () => {
      await withQuestions({}, [q("a"), q("x", "ses_other")]);
      await act(async () => {
        await bus.rejectPendingQuestions();
      });
      expect(api.calls.opencodeQuestionReject).toEqual([["que_a", SID]]);
      expect(bus.questions.map((x) => x.id)).toEqual(["x"]);
    });

    it("a failed rejection keeps ITS card and reports the error; the others are removed", async () => {
      await withQuestions(
        { opencodeQuestionReject: (id: string) => (id === "que_b" ? Promise.reject(new Error("nope")) : Promise.resolve()) },
        [q("a"), q("b")],
      );
      let r!: { ok: boolean; error?: string };
      await act(async () => {
        r = await bus.rejectPendingQuestions();
      });
      expect(r.ok).toBe(false);
      expect(r.error).toContain("nope");
      expect(bus.questions.map((x) => x.id)).toEqual(["b"]);
    });

    it("nothing pending → ok, no calls", async () => {
      await mountProbe();
      let r!: { ok: boolean };
      await act(async () => {
        r = await bus.rejectPendingQuestions();
      });
      expect(r.ok).toBe(true);
      expect(api.calls.opencodeQuestionReject ?? []).toEqual([]);
    });
  });

  describe("stepEnded → live token snapshot", () => {
    it("sets stepTokens", async () => {
      await mountProbe();
      await emit(frame("stepEnded", { messageID: "m", tokens: { input: 3, output: 12, reasoning: 1, cache: { read: 70, write: 4 } }, cost: 0.5 }));
      expect(bus.stepTokens).toEqual({ input: 3, output: 12, reasoning: 1, cache: { read: 70, write: 4 }, cost: 0.5 });
    });

    it("an all-zero frame leaves the previous snapshot alone", async () => {
      await mountProbe();
      await emit(frame("stepEnded", { messageID: "m", tokens: { input: 3, output: 12, reasoning: 0, cache: { read: 0, write: 0 } } }));
      await emit(frame("stepEnded", { messageID: "m2", tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } }));
      expect(bus.stepTokens?.input).toBe(3);
    });

    it("the deployed V1 build's step-finish PART reaches the panel as a stepEnded snapshot", async () => {
      await mountProbe();
      await emitRaw({
        type: "message.part.updated",
        properties: {
          sessionID: SID,
          part: { id: "prt_sf", type: "step-finish", messageID: "msg_a", sessionID: SID, reason: "stop", cost: 0.25, tokens: { input: 5, output: 7, reasoning: 0, cache: { read: 69819, write: 177 } } },
        },
      });
      expect(bus.stepTokens).toEqual({ input: 5, output: 7, reasoning: 0, cache: { read: 69819, write: 177 }, cost: 0.25 });
    });
  });

  it("planMode frame mirrors opencode's local agent switch into the composer chip", async () => {
    await mountProbe();
    await emit(frame("planMode", { on: true }));
    await emit(frame("planMode", { on: false }));
    expect(stubs.setPlanOn.mock.calls).toEqual([[true], [false]]);
  });

  it("raw completed plan_enter / plan_exit tool parts reach the chip once each", async () => {
    await mountProbe();
    const part = (tool: string, id: string, status = "completed") => ({
      type: "message.part.updated",
      properties: { sessionID: SID, part: { id, type: "tool", messageID: "m", callID: `call_${id}`, tool, state: { status } } },
    });
    await emitRaw(part("plan_enter", "p1"));
    await emitRaw(part("plan_enter", "p1")); // re-emitted while streaming
    await emitRaw(part("plan_exit", "p2", "error")); // "Keep planning" rejects the exit: asserts nothing
    await emitRaw(part("plan_exit", "p3"));
    expect(stubs.setPlanOn.mock.calls).toEqual([[true], [false]]);
  });

  describe("compaction", () => {
    it("started → delta → ended shows the card, then clears it after 3s", async () => {
      await mountProbe();
      await emit(frame("compaction", { phase: "started", text: "Summ", reason: "overflow" }));
      expect(bus.compactionState).toEqual({ reason: "overflow", text: "Summ", phase: "running" });
      await emit(frame("compaction", { phase: "delta", text: "arising" }));
      expect(bus.compactionState?.text).toBe("Summarising");
      vi.useFakeTimers();
      act(() => mockBus.emitStream(frame("compaction", { phase: "ended" })));
      expect(bus.compactionState?.phase).toBe("done");
      act(() => {
        vi.advanceTimersByTime(3000);
      });
      expect(bus.compactionState).toBeNull();
    });

    it("a started frame with no reason defaults to 'context'", async () => {
      await mountProbe();
      await emit(frame("compaction", { phase: "started" }));
      expect(bus.compactionState?.reason).toBe("context");
    });

    it("transcriptStale (session.compacted) clears the card and refetches the transcript", async () => {
      await mountProbe();
      await emit(frame("compaction", { phase: "started", text: "x" }));
      await emit(frame("transcriptStale", {}));
      expect(bus.compactionState).toBeNull();
      expect(stubs.scheduleRefetch).toHaveBeenCalledTimes(1);
    });
  });

  it("commandExecuted tags the message with its slash command", async () => {
    await mountProbe();
    await emit(frame("commandExecuted", { messageID: "msg_cmd", name: "init", arguments: "--fast" }));
    expect(bus.commandByMessageId.get("msg_cmd")).toEqual({ name: "init", arguments: "--fast" });
  });

  describe("running", () => {
    it("a running:true frame clears a stale 'Aborted' banner", async () => {
      await mountProbe();
      await emit(frame("aborted", {}));
      expect(bus.sendError).toBe("Aborted");
      await emit(frame("running", { running: true, type: "busy" }));
      expect(bus.sendError).toBeNull();
    });

    it("…but never clears a non-abort error", async () => {
      await mountProbe();
      await emit(frame("sessionError", { name: "ApiError", message: "Invalid token" }));
      await emit(frame("running", { running: true }));
      expect(bus.sendError).toContain("Invalid token");
    });
  });

  describe("permissions frame is used directly (no refetch)", () => {
    const ask = { id: "perm_1", sessionID: SID, permission: "bash", patterns: ["ls"] };

    it("applies the list and clears it on the reply", async () => {
      await mountProbe();
      await emit(frame("permissions", { permissions: [ask] }));
      expect(bus.permissions).toEqual([ask]);
      await emit(frame("permissions", { permissions: [] }));
      expect(bus.permissions).toEqual([]);
      expect(api.calls.opencodePermissions ?? []).toHaveLength(0);
    });
  });

  it("resync (events socket reconnected) refetches the transcript, permissions and questions", async () => {
    await mountProbe({
      opencodePermissions: () => Promise.resolve([{ id: "perm_9", sessionID: SID, permission: "bash" }]),
      opencodeQuestions: () => Promise.resolve([]),
    });
    stubs.scheduleRefetch.mockClear();
    await emit(frame("resync", {}, ""));
    expect(stubs.scheduleRefetch).toHaveBeenCalledTimes(1);
    expect(api.calls.opencodePermissions?.at(-1)).toEqual([SID]);
    expect(api.calls.opencodeQuestions?.at(-1)).toEqual([SID]);
    expect(bus.permissions.map((p) => p.id)).toEqual(["perm_9"]);
  });

  it("a hidden panel owes its permissions and questions to the moment it is shown again: a resync reads neither (F2)", async () => {
    await mountProbe();
    api.calls.opencodePermissions = [];
    api.calls.opencodeQuestions = [];
    panelActive.current = false;
    await emit(frame("resync", {}, ""));
    expect(api.calls.opencodePermissions ?? []).toHaveLength(0);
    expect(api.calls.opencodeQuestions ?? []).toHaveLength(0);
  });

  it("a burst of refreshes while a permissions/questions read is in flight gives that read plus one trailing read (F2)", async () => {
    const perms: Array<(v: unknown[]) => void> = [];
    const qs: Array<(v: unknown[]) => void> = [];
    await mountProbe({
      opencodePermissions: () => new Promise((r) => perms.push(r)),
      opencodeQuestions: () => new Promise((r) => qs.push(r)),
    });
    for (let i = 0; i < 10; i++) {
      await emit(frame("resync", {}, ""));
      void bus.refreshPermissions();
      void bus.refreshQuestions();
    }
    expect(perms).toHaveLength(1);
    expect(qs).toHaveLength(1);
    await act(async () => {
      perms[0]([]);
      qs[0]([]);
    });
    expect(perms).toHaveLength(2);
    expect(qs).toHaveLength(2);
    await act(async () => {
      perms[1]([]);
      qs[1]([]);
    });
    expect(perms).toHaveLength(2);
    expect(qs).toHaveLength(2);
  });

  it("raw server.connected becomes a resync frame (as httpApi synthesises it)", async () => {
    await mountProbe();
    stubs.scheduleRefetch.mockClear();
    await emitRaw({ type: "server.connected", properties: {} });
    expect(stubs.scheduleRefetch).toHaveBeenCalledTimes(1);
  });

  it("vcs.branch.updated has no frame: the branch stays on the 5s poll", async () => {
    await mountProbe();
    await emitRaw({ type: "vcs.branch.updated", properties: { branch: "feature/x" } });
    expect(bus.branch).toBeNull();
  });
});

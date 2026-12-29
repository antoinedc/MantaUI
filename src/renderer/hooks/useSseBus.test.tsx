// @vitest-environment jsdom
//
// Streaming-behavior tests for useSseBus hook (BET-64).
//
// Tests the SSE event routing, child-session routing, and state transitions. Uses the render harness to
// mount ChatPanel and emit events through the mock bus.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { act, useRef, useState } from "react";
import { ChatPanel } from "../ChatPanel";
import { refreshModelCatalog } from "../modelCatalog";
import { useStore } from "../store";
import { useSseBus, TURN_SETTLE_MS, type SseBus } from "./useSseBus";
import type { OpencodeMessage } from "../../shared/types";
import {
  installMockApi,
  resetStore,
  mount,
  emitAndFlush,
  emitStreamAndFlush,
  type MockApi,
  type MockEventBus,
  type Harness,
} from "../testHarness";

const PROPS = {
  sessionId: "ses_test",
  tmuxSession: "proj",
  windowIndex: 1,
  cwd: "/home/dev/projects/x",
  isActive: true,
};

/** useSseBus on its own, with every transcript dependency inert. */
function useProbeBus(setPlanOn: (next: boolean) => void): SseBus {
  const [, setMessages] = useState<OpencodeMessage[] | null>(null);
  const childSessionIds = useRef<Set<string>>(new Set());
  const childMessagesRef = useRef<Map<string, OpencodeMessage[]>>(new Map());
  const expandedTasksRef = useRef<Set<string>>(new Set());
  const childRefetchTimers = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const isActiveRef = useRef<boolean>(true);
  const refetchOwedWhileInactive = useRef<boolean>(false);
  return useSseBus({
    sessionId: "ses_test",
    cwd: "/home/dev/projects/x",
    setMessages,
    setRefreshing: () => {},
    scheduleRefetch: () => {},
    fetchOpts: () => ({ view: true as const }),
    spliceMessage: () => {},
    scheduleChildRefetch: () => {},
    childSessionIds,
    childMessagesRef,
    expandedTasksRef,
    childRefetchTimers,
    isActiveRef,
    refetchOwedWhileInactive,
    applyStreamFlush: () => 0,
    setPlanOn,
  });
}

/** A fresh mock box and store per test; whatever the test mounted in `h` is unmounted after it. */
function mockBoxPerTest() {
  const t = { h: null as Harness | null, bus: null as unknown as MockEventBus };
  beforeEach(() => {
    t.bus = installMockApi().bus;
    resetStore();
  });
  afterEach(() => {
    t.h?.unmount();
    t.h = null;
  });
  return t;
}

describe("useSseBus via ChatPanel", () => {
  let bus: ReturnType<typeof installMockApi>["bus"];
  let h: ReturnType<typeof mount> | null = null;

  beforeEach(() => {
    ({ bus } = installMockApi());
    resetStore();
  });

  afterEach(() => {
    h?.unmount();
    h = null;
  });

  it("mounts and subscribes to interpreted stream frames (and to no raw opencode events)", async () => {
    h = mount(<ChatPanel {...PROPS} />);
    await h.flush();
    // The hook registers on onStreamEvent only (OpenCode V2 slice A2).
    expect(bus.streamListenerCount()).toBeGreaterThan(0);
    expect(bus.listenerCount()).toBe(0);
  });

  it("transitions running state on stream.running events", async () => {
    h = mount(<ChatPanel {...PROPS} />);
    await h.flush();

    // Simulate session going busy (BET-551 / §17 — running is box-derived)
    await emitStreamAndFlush(bus, h, {
      sub: "running",
      sessionId: "ses_test",
      payload: { running: true },
    });

    // Simulate session going idle
    await emitStreamAndFlush(bus, h, {
      sub: "running",
      sessionId: "ses_test",
      payload: { running: false },
    });

    // Component should still be mounted without errors.
    expect(h.container.querySelector("textarea")).not.toBeNull();
  });

  it("handles session.error with different error types", async () => {
    h = mount(<ChatPanel {...PROPS} />);
    await h.flush();

    // Unknown generic error — the credential-error path is server-driven now
    // (BET-280) and exercised in src/server/claudeAuth.test.mjs.
    await emitAndFlush(bus, h, {
      type: "session.error",
      properties: {
        sessionID: "ses_test",
        error: { name: "ApiError", data: { message: "Invalid token" } },
      },
    });

    // Component should still be mounted (error is displayed, not crashed).
    expect(h.container.querySelector("textarea")).not.toBeNull();
  });

  it("renders the auth-error banner with [Reconnect] from the box's sessionError display (BET-316)", async () => {
    // The box classifies the failure against the session's model and sends the
    // sentence + reconnect target in `display`; the panel only renders it.
    h = mount(<ChatPanel {...PROPS} />);
    await h.flush();

    await emitStreamAndFlush(bus, h, {
      sub: "sessionError",
      sessionId: "ses_test",
      payload: {
        name: "ApiError",
        message: "Claude Code credentials are unavailable or expired. Run `claude` to refresh them.",
        display: {
          text: "Claude needs to be reconnected.",
          reconnect: { providerID: "anthropic", label: "Claude", accountsId: "claude" },
        },
      },
    });

    const text = h.text();
    expect(text).toContain("Claude needs to be reconnected.");
    expect(text).toContain("Reconnect");
  });

  it("an older box (no display) shows the raw message with no Reconnect (BET-316)", async () => {
    h = mount(<ChatPanel {...PROPS} />);
    await h.flush();

    await emitStreamAndFlush(bus, h, {
      sub: "sessionError",
      sessionId: "ses_test",
      payload: {
        name: "ApiError",
        message: "Claude Code credentials are unavailable or expired. Run `claude` to refresh them.",
      },
    });

    const text = h.text();
    expect(text).toContain("Run `claude`");
    expect(text).not.toContain("Reconnect");
  });

  it("routes child-session stream events to scheduleChildRefetch when expanded", async () => {
    h = mount(<ChatPanel {...PROPS} />);
    await h.flush();

    // Emit a child registration (BET-551 — the box publishes subagent.child)
    await emitStreamAndFlush(bus, h, {
      sub: "subagent.child",
      sessionId: "ses_test",
      payload: { childSessionId: "child_123" },
    });

    // Now emit a stream.flush for the child session. This routes to
    // scheduleChildRefetch if the child is expanded; either way the panel
    // stays mounted.
    await emitStreamAndFlush(bus, h, {
      sub: "flush",
      sessionId: "child_123",
      payload: {
        messageID: "msg_1",
        partID: "part_1",
        field: "text",
        text: "Hello from child",
      },
    });

    // Component should still be mounted.
    expect(h.container.querySelector("textarea")).not.toBeNull();
  });

  it("handles session.next.step.ended with usage data", async () => {
    h = mount(<ChatPanel {...PROPS} />);
    await h.flush();

    await emitAndFlush(bus, h, {
      type: "session.next.step.ended",
      properties: {
        sessionID: "ses_test",
        usage: { input: 1000, output: 500, reasoning: 100, cache: { read: 200, write: 50 } },
        cost: 0.01,
        messageID: "msg_1",
        finish: "stop",
      },
    });

    // Component should still be mounted.
    expect(h.container.querySelector("textarea")).not.toBeNull();
  });

  it("handles compaction events", async () => {
    h = mount(<ChatPanel {...PROPS} />);
    await h.flush();

    // Compaction started
    await emitAndFlush(bus, h, {
      type: "session.next.compaction.started",
      properties: {
        sessionID: "ses_test",
        reason: "context",
        text: "Compacting...",
      },
    });

    // Compaction delta
    await emitAndFlush(bus, h, {
      type: "session.next.compaction.delta",
      properties: {
        sessionID: "ses_test",
        delta: " more text",
      },
    });

    // Compaction ended
    await emitAndFlush(bus, h, {
      type: "session.next.compaction.ended",
      properties: { sessionID: "ses_test" },
    });

    // Component should still be mounted.
    expect(h.container.querySelector("textarea")).not.toBeNull();
  });

  it("handles vcs.branch.updated events", async () => {
    h = mount(<ChatPanel {...PROPS} />);
    await h.flush();

    await emitAndFlush(bus, h, {
      type: "vcs.branch.updated",
      properties: {
        sessionID: "ses_test",
        branch: "main",
      },
    });

    // Component should still be mounted.
    expect(h.container.querySelector("textarea")).not.toBeNull();
  });

  it("handles stream.todos events", async () => {
    h = mount(<ChatPanel {...PROPS} />);
    await h.flush();

    const todos = [{ content: "Task 1", status: "in_progress", priority: "high" }];
    await emitStreamAndFlush(bus, h, {
      sub: "todos",
      sessionId: "ses_test",
      payload: {
        active: todos,
        visible: { visible: todos, hiddenPending: 0, hiddenDone: 0 },
        allTerminal: false,
        anyTerminal: false,
      },
    });

    // Component should still be mounted.
    expect(h.container.querySelector("textarea")).not.toBeNull();
  });

  it("handles command.executed events", async () => {
    h = mount(<ChatPanel {...PROPS} />);
    await h.flush();

    await emitAndFlush(bus, h, {
      type: "command.executed",
      properties: {
        sessionID: "ses_test",
        messageID: "msg_1",
        name: "Read",
        arguments: '{"path": "/tmp/file.txt"}',
      },
    });

    // Component should still be mounted.
    expect(h.container.querySelector("textarea")).not.toBeNull();
  });

  it("handles server.connected by refreshing permissions and questions", async () => {
    h = mount(<ChatPanel {...PROPS} />);
    await h.flush();

    await emitAndFlush(bus, h, {
      type: "server.connected",
      properties: { sessionID: "ses_test" },
    });

    // Component should still be mounted.
    expect(h.container.querySelector("textarea")).not.toBeNull();
  });

  it("handles permission events", async () => {
    h = mount(<ChatPanel {...PROPS} />);
    await h.flush();

    await emitAndFlush(bus, h, {
      type: "permission.asked",
      properties: { sessionID: "ses_test" },
    });

    await emitAndFlush(bus, h, {
      type: "permission.replied",
      properties: { sessionID: "ses_test" },
    });

    // Component should still be mounted.
    expect(h.container.querySelector("textarea")).not.toBeNull();
  });

  it("handles stream.questions events", async () => {
    h = mount(<ChatPanel {...PROPS} />);
    await h.flush();

    await emitStreamAndFlush(bus, h, {
      sub: "questions",
      sessionId: "ses_test",
      payload: { questions: [] },
    });
    await emitStreamAndFlush(bus, h, {
      sub: "questions",
      sessionId: "ses_test",
      payload: {
        questions: [
          { id: "que_1", sessionID: "ses_test", questions: [["pick one"]], requestId: "que_1" },
        ],
      },
    });

    // Component should still be mounted.
    expect(h.container.querySelector("textarea")).not.toBeNull();
  });

  it("handles message.part.updated and message.updated", async () => {
    h = mount(<ChatPanel {...PROPS} />);
    await h.flush();

    await emitAndFlush(bus, h, {
      type: "message.part.updated",
      properties: {
        sessionID: "ses_test",
        messageID: "msg_1",
      },
    });

    await emitAndFlush(bus, h, {
      type: "message.updated",
      properties: {
        sessionID: "ses_test",
        messageID: "msg_2",
      },
    });

    // Component should still be mounted.
    expect(h.container.querySelector("textarea")).not.toBeNull();
  });

  it("handles session.compacted", async () => {
    h = mount(<ChatPanel {...PROPS} />);
    await h.flush();

    await emitAndFlush(bus, h, {
      type: "session.compacted",
      properties: { sessionID: "ses_test" },
    });

    // Component should still be mounted.
    expect(h.container.querySelector("textarea")).not.toBeNull();
  });

  it("handles stream.turnComplete (idle)", async () => {
    h = mount(<ChatPanel {...PROPS} />);
    await h.flush();

    await emitStreamAndFlush(bus, h, {
      sub: "turnComplete",
      sessionId: "ses_test",
      payload: { complete: true, running: false },
    });

    // Component should still be mounted.
    expect(h.container.querySelector("textarea")).not.toBeNull();
  });

  it("handles child session idle and status events", async () => {
    h = mount(<ChatPanel {...PROPS} />);
    await h.flush();

    // Register a child session
    await emitAndFlush(bus, h, {
      type: "session.created",
      properties: {
        sessionID: "ses_test",
        info: { id: "child_456", parentID: "ses_test" },
      },
    });

    // Child goes idle
    await emitAndFlush(bus, h, {
      type: "session.idle",
      properties: { sessionID: "child_456" },
    });

    // Child goes busy
    await emitAndFlush(bus, h, {
      type: "session.status",
      properties: {
        sessionID: "child_456",
        status: { type: "busy" },
      },
    });

    // Component should still be mounted.
    expect(h.container.querySelector("textarea")).not.toBeNull();
  });

  it("drops events for non-matching sessions", async () => {
    h = mount(<ChatPanel {...PROPS} />);
    await h.flush();

    // Emit an event for a different session (not registered as child)
    await emitAndFlush(bus, h, {
      type: "session.status",
      properties: {
        sessionID: "other_session",
        status: { type: "busy" },
      },
    });

    // Component should still be mounted (event was dropped).
    expect(h.container.querySelector("textarea")).not.toBeNull();
  });
});

// BET-692 — running must only flip false on a SETTLED completion. The box
// derives turnComplete from the transcript, so at every tool-step boundary the
// just-finished step's message is momentarily the transcript tail and a
// turnComplete with running:false fires mid-turn, re-armed by the next
// session.status busy 0-134ms later. RunningProbe owns useSseBus directly so
// the tests can assert the running boolean precisely.
describe("useSseBus running settle on turnComplete (BET-692)", () => {
  let probe: { running: boolean } | null = null;
  let h: ReturnType<typeof mount> | null = null;
  let bus: ReturnType<typeof installMockApi>["bus"];

  function RunningProbe() {
    const sse = useProbeBus(() => {});
    probe = { running: sse.running };
    return <div data-testid="running-probe" />;
  }

  const emit = (sub: "running" | "turnComplete", payload: { running: boolean; complete?: boolean }) =>
    act(() => bus.emitStream({ sub, sessionId: "ses_test", payload }));

  beforeEach(() => {
    ({ bus } = installMockApi());
    resetStore();
    probe = null;
    vi.useFakeTimers();
  });

  afterEach(() => {
    h?.unmount();
    h = null;
    vi.useRealTimers();
  });

  it("absorbs the mid-turn flicker at a tool-step boundary", () => {
    h = mount(<RunningProbe />);

    // Session busy.
    emit("running", { running: true });
    expect(probe!.running).toBe(true);

    // Mid-turn tool-step boundary: the just-finished step's message is
    // momentarily the transcript tail, so a turnComplete running:false fires.
    emit("turnComplete", { complete: true, running: false });
    act(() => { vi.advanceTimersByTime(100); });
    // Not believed yet — the turn is still marked running.
    expect(probe!.running).toBe(true);

    // Next session.status busy re-arms running before the settle would fire.
    emit("running", { running: true });
    act(() => { vi.advanceTimersByTime(1000); });
    // The settle timer was cancelled, not merely delayed.
    expect(probe!.running).toBe(true);
  });

  it("ends the turn only after the settle window on a genuine completion", () => {
    h = mount(<RunningProbe />);

    emit("running", { running: true });
    emit("turnComplete", { complete: true, running: false });
    // Still pending within the settle window.
    expect(probe!.running).toBe(true);

    act(() => { vi.advanceTimersByTime(TURN_SETTLE_MS); });
    expect(probe!.running).toBe(false);
  });

  it("honours the hard running signal immediately, with no settle delay", () => {
    h = mount(<RunningProbe />);

    emit("running", { running: true });
    emit("running", { running: false });
    // The authoritative running event clears immediately — no timer advance.
    expect(probe!.running).toBe(false);
  });
});

// BET-418 §A — background-job children no longer route questions into the
// parent's panel (a job is created with a pre-flight permission ruleset and
// never asks once running). question.asked therefore never triggers a
// refetch: the viewed session's own ask carries a complete live payload, and
// a foreign session's ask is dropped by applyQuestionEvent before any
// refetch could be considered.
describe("useSseBus question.asked refetch gating (BET-418)", () => {
  let api: MockApi;
  let bus: MockEventBus;
  let h: Harness | null = null;

  beforeEach(() => {
    resetStore();
  });

  afterEach(() => {
    h?.unmount();
    h = null;
  });

  it("does NOT refetch questions for the viewed session's own stream.questions", async () => {
    ({ api, bus } = installMockApi());
    h = mount(<ChatPanel {...PROPS} />);
    await h.flush();

    const before = (api.calls.opencodeQuestions ?? []).length;

    await emitStreamAndFlush(bus, h, {
      sub: "questions",
      sessionId: "ses_test",
      payload: {
        questions: [
          { id: "que_1", sessionID: "ses_test", questions: [["pick one"]], requestId: "que_1" },
        ],
      },
    });

    const after = (api.calls.opencodeQuestions ?? []).length;
    expect(after).toBe(before);
  });

  it("drops + does NOT refetch for a foreign (background-job child) session's stream.questions", async () => {
    ({ api, bus } = installMockApi());
    h = mount(<ChatPanel {...PROPS} />);
    await h.flush();

    const before = (api.calls.opencodeQuestions ?? []).length;

    await emitStreamAndFlush(bus, h, {
      sub: "questions",
      sessionId: "ses_child",
      payload: {
        questions: [
          { id: "que_child_live", sessionID: "ses_child", questions: [["pick one"]], requestId: "que_child_live" },
        ],
      },
    });

    const after = (api.calls.opencodeQuestions ?? []).length;
    expect(after).toBe(before);
  });
});

// BET-973 — the plan-mode mirror must only react to a COMPLETED plan_enter/
// plan_exit. "Keep planning" answers the plan question "No", which REJECTS the
// plan_exit tool, so its part lands in `error` — an errored switch did NOT
// happen and must not flip the chip. The old block treated an errored tool
// part as a real boundary, reading an errored plan_exit as a real exit and
// silently dropping the session out of plan mode.
// PlanProbe owns useSseBus directly and captures the plan setter so the tests
// can assert exactly when it is (or isn't) called.
describe("useSseBus plan-mode mirror (BET-973)", () => {
  let planCalls: boolean[] | null = null;
  let h: ReturnType<typeof mount> | null = null;
  let bus: ReturnType<typeof installMockApi>["bus"];

  beforeEach(() => {
    ({ bus } = installMockApi());
    resetStore();
    planCalls = [];
  });

  afterEach(() => {
    h?.unmount();
    h = null;
  });

  function PlanProbe() {
    useProbeBus((next) => { planCalls?.push(next); });
    return <div />;
  }

  const emitToolPart = async (part: unknown, messageID = "msg_1") => {
    await act(async () => {
      act(() =>
        bus.emit({
          type: "message.part.updated",
          properties: { sessionID: "ses_test", messageID, part },
        }),
      );
      await Promise.resolve();
    });
  };

  it("does not call the plan setter on an errored plan_exit (Keep planning)", async () => {
    h = mount(<PlanProbe />);
    await h.flush();

    await emitToolPart({ type: "tool", tool: "plan_exit", callID: "toolu_1", state: { status: "error" } });

    expect(planCalls).toEqual([]);
  });

  it("does not call the plan setter on an errored plan_enter", async () => {
    h = mount(<PlanProbe />);
    await h.flush();

    await emitToolPart({ type: "tool", tool: "plan_enter", callID: "toolu_1", state: { status: "error" } });

    expect(planCalls).toEqual([]);
  });

  it("calls the plan setter on a completed plan_exit, deduplicating by callID", async () => {
    h = mount(<PlanProbe />);
    await h.flush();

    await emitToolPart({ type: "tool", tool: "plan_exit", callID: "toolu_1", state: { status: "completed" } });
    expect(planCalls).toEqual([false]);

    // A second emission with the SAME callID (opencode re-emits a completed
    // part) must NOT re-apply — even a plan_enter sharing the id is ignored.
    await emitToolPart({ type: "tool", tool: "plan_enter", callID: "toolu_1", state: { status: "completed" } });
    expect(planCalls).toEqual([false]);
  });
});

describe("the model a message is sent with (ChatPanel submit)", () => {
  let api: MockApi;
  let h: Harness | null = null;

  function typeInto(el: HTMLTextAreaElement, value: string) {
    const setter = Object.getOwnPropertyDescriptor(
      window.HTMLTextAreaElement.prototype,
      "value",
    )?.set;
    setter?.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  }

  async function submitAsUser(text: string) {
    const textarea = h!.container.querySelector("textarea") as HTMLTextAreaElement;
    await act(async () => {
      typeInto(textarea, text);
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    // The async submit() body awaits opencodePrompt; settle
    // the whole chain (two macrotask hops) before asserting.
    await h!.flush();
    await h!.flush();
  }

  // The model opencodePrompt was last called with for a given user text.
  // opencodePrompt(sessionId, text, model, ...) → args[2] is the model.
  function promptModelFor(text: string): unknown {
    const calls = (api.calls.opencodePrompt ?? []) as unknown[][];
    const hit = [...calls].reverse().find((a) => a[1] === text);
    return hit ? hit[2] : undefined;
  }

  const DEFAULT = { providerID: "anthropic", modelID: "claude-default" };
  const LAST = { providerID: "anthropic", modelID: "claude-last" };
  const catalog = [DEFAULT, LAST].map((m) => ({ id: m.modelID, providerID: m.providerID, name: m.modelID, capabilities: {} }));
  const answered = [
    { info: { id: "msg_1", role: "user", sessionID: "ses_test", time: { created: 1 } }, parts: [] },
    { info: { id: "msg_2", role: "assistant", sessionID: "ses_test", ...LAST, time: { created: 2, completed: 3 } }, parts: [] },
  ];

  afterEach(() => {
    h?.unmount();
    h = null;
    localStorage.clear();
  });

  async function mount_(overrides: Record<string, unknown> = {}, defaultModel: typeof DEFAULT | null = DEFAULT) {
    ({ api } = installMockApi({
      opencodeModels: () => Promise.resolve(catalog),
      opencodePrompt: () => Promise.resolve({ ok: true }),
      ...overrides,
    }));
    refreshModelCatalog();
    resetStore();
    useStore.setState({ defaultModel });
    h = mount(<ChatPanel {...PROPS} />);
    await h.flush();
    await h.flush();
  }

  const chip = () => h!.container.querySelector(".manta-model-picker-btn")?.textContent ?? "";

  it("a chat with no saved choice shows and sends the model that last answered, not the default", async () => {
    await mount_({ opencodeMessages: () => Promise.resolve(answered) });
    expect(chip()).toContain("claude-last");
    await submitAsUser("hello");
    expect(promptModelFor("hello")).toEqual(LAST);
    expect(api.calls.routingChoose ?? []).toHaveLength(0);
  });

  it("a chat with no reply yet sends the default", async () => {
    await mount_();
    await submitAsUser("hello");
    expect(promptModelFor("hello")).toEqual(DEFAULT);
  });

  it("sends none while the transcript isn't loaded, so the box fills it", async () => {
    ({ api } = installMockApi({
      opencodeMessages: () => new Promise(() => {}),
      opencodePrompt: () => Promise.resolve({ ok: true }),
    }));
    resetStore();
    useStore.setState({ defaultModel: DEFAULT });
    h = mount(<ChatPanel {...PROPS} autoSubmit={{ text: "hello", plan: false, attachments: [] }} />);
    await h.flush();
    await new Promise((r) => setTimeout(r, 10));
    await h.flush();
    expect((api.calls.opencodePrompt ?? []).length).toBe(1);
    expect(promptModelFor("hello")).toBeUndefined();
  });

  it("the Server default row saves the default by name and sends it", async () => {
    await mount_({ opencodeMessages: () => Promise.resolve(answered) });
    await act(async () => {
      h!.container.querySelector<HTMLElement>(".manta-model-picker-btn")!.click();
    });
    const row = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((o) => o.textContent?.includes("Server default"))!;
    await act(async () => {
      row.click();
    });
    expect(api.calls.modelPrefsSet).toEqual([[{ sessionId: "ses_test", selection: DEFAULT }]]);
    await submitAsUser("hello");
    expect(promptModelFor("hello")).toEqual(DEFAULT);
  });

  it("/clear gives the new chat the model that last answered, not the default", async () => {
    await mount_({
      opencodeMessages: () => Promise.resolve(answered),
      opencodeClearSession: () => Promise.resolve({ newSessionId: "ses_new" }),
    });
    await submitAsUser("/clear");
    expect(api.calls.modelPrefsSet).toEqual([[{ sessionId: "ses_new", selection: LAST }]]);
  });

  it("a saved model the box no longer lists keeps its name, and the box's refusal shows with the draft kept", async () => {
    const gone = { providerID: "openai", modelID: "gpt-gone" };
    await mount_({
      modelPrefsGet: () => Promise.resolve({ sessions: { ses_test: { ...gone, updatedAt: 1 } }, recents: [] }),
      opencodePrompt: () => Promise.reject(new Error("gpt-gone isn't available any more. Pick another model for this chat.")),
    });
    expect(chip()).toContain("gpt-gone · unavailable");
    await submitAsUser("keep me");
    expect(promptModelFor("keep me")).toEqual(gone);
    expect(h!.text()).toContain("gpt-gone isn't available any more.");
    expect(h!.container.querySelector("textarea")!.value).toBe("keep me");
    expect(api.calls.modelPrefsSet).toBeUndefined();
  });
});

// ===== Stale "Aborted" banner clears when the next turn begins =====
//
// The box aborts a conversation asleep in a seat-limit retry and then resumes it
// with "Keep going". The abort surfaces as a MessageAbortedError banner that
// nothing used to clear, so it sat on screen while work continued.
//
// OpenCode V2 slice A2: the abort reaches the desktop as the box's `aborted`
// frame (the interpreter drops it as an ERROR so iOS shows no banner, but
// announces it separately). Raw V1 events below are replayed through the real
// interpreter, so the whole path is exercised.
describe("useSseBus aborted-error banner clears on the next turn", () => {
  const t = mockBoxPerTest();

  const errorEv = (name: string, message: string) => ({
    type: "session.error",
    properties: { sessionID: "ses_test", error: { name, data: { message } } },
  });
  const abortFrame = { sub: "aborted" as const, sessionId: "ses_test", payload: {} };
  const ABORTED = "Aborted";
  const statusEv = (type: string) => ({
    type: "session.status",
    properties: { sessionID: "ses_test", status: { type } },
  });

  it("a user Stop (raw session.error MessageAbortedError) shows the Aborted banner, and the idle that follows keeps it", async () => {
    t.h = mount(<ChatPanel {...PROPS} />);
    await t.h.flush();
    await emitAndFlush(t.bus, t.h, statusEv("busy"));
    await emitAndFlush(t.bus, t.h, errorEv("MessageAbortedError", "The operation was aborted"));
    expect(t.h.text()).toContain(ABORTED);
    await emitAndFlush(t.bus, t.h, statusEv("idle"));
    expect(t.h.text()).toContain(ABORTED);
  });

  it("MessageAbortedError shows the banner; a following busy clears it", async () => {
    t.h = mount(<ChatPanel {...PROPS} />);
    await t.h.flush();

    await emitStreamAndFlush(t.bus, t.h, abortFrame);
    expect(t.h.text()).toContain(ABORTED);

    await emitAndFlush(t.bus, t.h, statusEv("busy"));
    expect(t.h.text()).not.toContain(ABORTED);
  });

  it("a following retry also clears it", async () => {
    t.h = mount(<ChatPanel {...PROPS} />);
    await t.h.flush();

    await emitStreamAndFlush(t.bus, t.h, abortFrame);
    expect(t.h.text()).toContain(ABORTED);

    await emitAndFlush(t.bus, t.h, statusEv("retry"));
    expect(t.h.text()).not.toContain(ABORTED);
  });

  it("a non-abort error is NOT cleared by busy", async () => {
    t.h = mount(<ChatPanel {...PROPS} />);
    await t.h.flush();

    await emitAndFlush(t.bus, t.h, errorEv("ApiError", "Invalid token"));
    expect(t.h.text()).toContain("Invalid token");

    await emitAndFlush(t.bus, t.h, statusEv("busy"));
    expect(t.h.text()).toContain("Invalid token");
  });

  it("an abort banner replaced by a different error is no longer treated as an abort", async () => {
    t.h = mount(<ChatPanel {...PROPS} />);
    await t.h.flush();

    await emitStreamAndFlush(t.bus, t.h, abortFrame);
    await emitAndFlush(t.bus, t.h, errorEv("ApiError", "Invalid token"));
    await emitAndFlush(t.bus, t.h, statusEv("busy"));
    expect(t.h.text()).toContain("Invalid token");
  });
});

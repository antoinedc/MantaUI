// @vitest-environment jsdom
//
// Auto-handoff inside the real <ChatPanel> (spec 2026-10-26-auto-handoff.md):
// the pinned card, `/handoff`, the mode control, the §6.4 pane switch, composer
// + prefs carry-over, draft consumption, the successor chrome and Previous
// sessions. Each test drives the mocked box (rpc channels + the `handoff` bus)
// and asserts on the rendered DOM / the rpc calls — no component internals.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import type { HandoffEventPayload, HandoffRecord, HandoffSessionInfo } from "../shared/api";
import { ChatPanel } from "./ChatPanel";
import { readPlanSaved, writePlanSaved } from "./chatShared";
import { resetPackageAgentsForTest } from "./packageAgents";
import { resetHandoffStore } from "./handoffStore";
import { useStore } from "./store";
import { installMockApi, mount, resetStore, type Harness, type MockApi } from "./testHarness";

const SID = "ses_old";
const PROPS = { sessionId: SID, tmuxSession: "proj", windowIndex: 1, cwd: "/x", isActive: true, projectName: "proj", winName: "chat-1", mode: "chat" as const };

const rec = (over: Partial<HandoffRecord> = {}): HandoffRecord => ({
  id: "hof_a",
  fromSessionId: SID,
  kind: "suggest",
  trigger: "user",
  state: "ready",
  text: "## Goal\nship it",
  createdAt: 10,
  updatedAt: 10,
  ...over,
});

const EMPTY: HandoffSessionInfo = { records: [], links: null, continuation: null };

/** A handoff bus the test can write to. */
function makeBus() {
  const subs = new Set<(p: HandoffEventPayload) => void>();
  return {
    on: (cb: (p: HandoffEventPayload) => void) => {
      subs.add(cb);
      return () => subs.delete(cb);
    },
    count: () => subs.size,
    async emit(ev: HandoffEventPayload) {
      await act(async () => {
        for (const cb of Array.from(subs)) cb(ev);
      });
    },
  };
}

const assistantMsg = (id: string, input: number) => ({
  info: { id, sessionID: SID, role: "assistant", time: { created: 1, completed: 2 }, tokens: { input, output: 10, cache: { read: 0, write: 0 } } },
  parts: [{ id: `${id}-t`, messageID: id, type: "text", text: "hello" }],
});

// The box measures the context (WS11 D2); the panel renders the payload as given.
const BOX_CONTEXT = {
  freshInput: 5000, cacheRead: 0, cacheWrite: 0, totalInput: 5000, pct: 3, hasLimit: true,
  segments: [{ kind: "fresh" as const, pct: 3 }], limit: 200000,
  model: { providerID: "anthropic", modelID: "claude-sonnet-4-6" }, basis: "selected" as const,
};

describe("ChatPanel — auto-handoff", () => {
  let h: Harness | null = null;
  let api: MockApi;
  let bus: ReturnType<typeof makeBus>;
  let refresh: ReturnType<typeof vi.fn>;
  const lists: Record<string, HandoffSessionInfo> = {};

  beforeEach(() => {
    localStorage.clear();
    resetHandoffStore();
    for (const k of Object.keys(lists)) delete lists[k];
    bus = makeBus();
    // `refresh` is what moves the pane: it re-reads the window list, where the box
    // has restamped the window to the successor by the time the commit is announced.
    refresh = vi.fn(async () => {
      useStore.setState({
        projects: [{ tmuxSession: "proj", defaultCwd: "/x", windows: [{ index: 1, name: "chat-1", opencodeSessionId: "ses_new" }] }] as never,
      });
    });
  });
  afterEach(() => {
    h?.unmount();
    h = null;
  });

  async function open(overrides: Record<string, unknown> = {}, props: Partial<typeof PROPS> = {}) {
    ({ api } = installMockApi({
      onHandoff: bus.on,
      handoffList: ({ sessionId }: { sessionId: string }) => Promise.resolve(lists[sessionId] ?? EMPTY),
      configUpdate: (patch: Record<string, unknown>) => Promise.resolve({ ...patch }),
      ...overrides,
    }));
    resetStore({ refresh, projects: [{ tmuxSession: "proj", defaultCwd: "/x", windows: [{ index: 1, name: "chat-1", opencodeSessionId: SID }] }] } as never);
    h = mount(<ChatPanel {...PROPS} {...props} />);
    await h.flush();
    await h.flush();
    return h;
  }
  const textarea = () => h!.container.querySelector("textarea") as HTMLTextAreaElement;
  async function type(value: string) {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set;
    await act(async () => {
      setter?.call(textarea(), value);
      textarea().dispatchEvent(new Event("input", { bubbles: true }));
    });
  }
  async function enter() {
    await act(async () => {
      textarea().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    await h!.flush();
  }
  const sendErrorText = () =>
    [...h!.container.querySelectorAll("span.flex-1")].map((e) => e.textContent ?? "").find((t) => t.startsWith("⚠ ")) ?? "";
  const byText = (text: string, root: ParentNode = document.body) =>
    [...root.querySelectorAll("button")].find((b) => (b.textContent ?? "").trim() === text) as HTMLButtonElement | undefined;
  async function click(el: Element | undefined | null) {
    expect(el, "expected the control").toBeTruthy();
    await act(async () => {
      (el as HTMLElement).click();
    });
    await h!.flush();
  }

  describe("/handoff", () => {
    it("is intercepted: asks for a handoff via handoff:create and sends nothing to the model", async () => {
      await open();
      await type("/handoff focus on the auth bug");
      await enter();
      expect(api.calls.handoffCreate).toEqual([[{ sessionId: SID, trigger: "user", action: "suggest", goal: "focus on the auth bug" }]]);
      expect(api.calls.opencodePrompt).toBeUndefined();
      expect(textarea().value).toBe("");
      // no optimistic user row for a local command
      expect(h!.text()).not.toContain("focus on the auth bug");
    });

    it("works without a goal", async () => {
      await open();
      await type("/handoff");
      await enter();
      expect(api.calls.handoffCreate).toEqual([[{ sessionId: SID, trigger: "user", action: "suggest" }]]);
    });

    it("reports a failure", async () => {
      await open({ handoffCreate: () => Promise.reject(new Error("busy")) });
      await type("/handoff");
      await enter();
      expect(sendErrorText()).toMatch(/Couldn't hand off: .*busy/);
    });

    it("is offered in the slash palette", async () => {
      await open();
      await type("/hand");
      expect(document.body.textContent).toContain("Write a handoff prompt");
    });
  });

  describe("Hand off button (context popover)", () => {
    it("asks for a handoff with trigger button", async () => {
      await open({ opencodeMessages: () => Promise.resolve([assistantMsg("m1", 5000)]), opencodeContext: () => Promise.resolve(BOX_CONTEXT) });
      await click(h!.container.querySelector(".manta-ctx-pill"));
      await click(byText("Hand off"));
      expect(api.calls.handoffCreate).toEqual([[{ sessionId: SID, trigger: "button", action: "suggest" }]]);
    });

    it("a refusal is reported in the panel", async () => {
      await open({ opencodeMessages: () => Promise.resolve([assistantMsg("m1", 5000)]), opencodeContext: () => Promise.resolve(BOX_CONTEXT), handoffCreate: () => Promise.reject(new Error("busy")) });
      await click(h!.container.querySelector(".manta-ctx-pill"));
      await click(byText("Hand off"));
      expect(sendErrorText()).toMatch(/Couldn't hand off/);
    });
  });

  describe("mode control", () => {
    it("sits beside the trust toggle and cycles + persists for THIS session only", async () => {
      lists[SID] = { ...EMPTY, mode: "auto", modeIsDefault: true };
      await open({ handoffSetMode: ({ mode }: { mode: string }) => Promise.resolve({ mode }) });
      const btn = () => h!.container.querySelector('[data-testid="handoff-mode"]') as HTMLButtonElement;
      expect(btn()).not.toBeNull();
      expect(btn().textContent).toContain("Handoff: auto");
      await click(btn());
      expect(btn().textContent).toContain("Handoff: suggest");
      expect(api.calls.handoffSetMode).toEqual([[{ sessionId: SID, mode: "suggest" }]]);
      expect(api.calls.configUpdate).toBeUndefined();
    });

    it("another session's panel keeps its own mode", async () => {
      lists[SID] = { ...EMPTY, mode: "auto" };
      lists.ses_other = { ...EMPTY, mode: "off" };
      await open({}, { sessionId: "ses_other" });
      expect(h!.container.querySelector('[data-testid="handoff-mode"]')!.textContent).toContain("Handoff: off");
    });

    it("reports a save that fails", async () => {
      lists[SID] = { ...EMPTY, mode: "auto" };
      await open({ handoffSetMode: () => Promise.reject(new Error("nope")) });
      await click(h!.container.querySelector('[data-testid="handoff-mode"]') as HTMLElement);
      expect(h!.container.querySelector('[data-testid="handoff-mode"]')!.textContent).toContain("Handoff: auto");
      expect(h!.text()).toContain("Couldn't save handoff mode: nope");
    });
  });

  describe("§6.4 pane switch on a committed replacement", () => {
    const commit: HandoffEventPayload = { id: "hof_r", fromSessionId: SID, successorId: "ses_new", state: "committed", how: "clear" };

    it("switches a pane that shows the predecessor", async () => {
      await open();
      await bus.emit(commit);
      expect(refresh).toHaveBeenCalledTimes(1);
    });

    it("does not switch a pane showing some other session", async () => {
      await open({}, { sessionId: "ses_other" });
      await bus.emit(commit);
      expect(refresh).not.toHaveBeenCalled();
    });

    it("never switches for a branch (only the initiating client does)", async () => {
      await open();
      await bus.emit({ ...commit, how: "new-session" });
      expect(refresh).not.toHaveBeenCalled();
    });

    it("waits for the commit", async () => {
      await open();
      await bus.emit({ ...commit, state: "starting" });
      expect(refresh).not.toHaveBeenCalled();
    });

    it("acts once however many times the commit is announced", async () => {
      await open();
      await bus.emit(commit);
      await bus.emit(commit);
      expect(refresh).toHaveBeenCalledTimes(1);
    });

    it("also switches on load when the box says this session was replaced", async () => {
      lists[SID] = { records: [], links: { replacedBy: "ses_new" }, continuation: null };
      await open();
      expect(refresh).toHaveBeenCalledTimes(1);
    });

    it("copies Auto/model prefs and the plan toggle; unsent text stays in the composer, which the switch keeps", async () => {
      writePlanSaved(SID, true);
      await open();
      await type("half-typed thought");
      await bus.emit({ ...commit, id: "hof_carry" });
      expect(readPlanSaved("ses_new")).toBe(true);
      expect(textarea().value).toBe("half-typed thought");
    });

    it("says so and keeps the text when the switch fails", async () => {
      refresh.mockRejectedValueOnce(new Error("offline"));
      await open();
      await type("keep this");
      await bus.emit({ ...commit, id: "hof_fail" });
      expect(sendErrorText()).toContain("the switch failed");
      expect(textarea().value).toBe("keep this");
    });
  });

  describe("successor chrome", () => {
    const creating = rec({ id: "hof_c", fromSessionId: "ses_prev", successorId: SID, state: "committed", how: "clear", createdAt: 5, updatedAt: 5 });
    const sessions = (id: string) =>
      id === SID ? Promise.resolve([]) : Promise.resolve([assistantMsg("pm1", 182_000)].map((m) => ({ ...m, info: { ...m.info, sessionID: "ses_prev" } })));

    it("lists Previous sessions in the menu; opening one is read-only with a Back to current bar", async () => {
      lists[SID] = { records: [creating], links: { replaces: "ses_prev" }, continuation: null };
      await open({
        opencodeMessages: sessions,
        opencodeListSessions: () => Promise.resolve([{ id: "ses_prev", title: "Fix login" }]),
      });
      await click(h!.container.querySelector('button[aria-label="Session actions"]'));
      expect(document.body.textContent).toContain("Previous sessions");
      await click(byText("Fix login"));
      const bar = h!.container.querySelector('[data-testid="handoff-previous-bar"]');
      expect(bar?.textContent).toContain("Viewing a previous session — Fix login (read-only)");
      expect(h!.container.querySelector("textarea")).toBeNull(); // no way to send
      await click(byText("Back to current", h!.container));
      expect(h!.container.querySelector('[data-testid="handoff-previous-bar"]')).toBeNull();
      expect(h!.container.querySelector("textarea")).not.toBeNull();
    });

    it("on a box without the thread read, a continued agent chat opens its earlier part and returns", async () => {
      resetPackageAgentsForTest();
      lists[SID] = { records: [creating], links: { replaces: "ses_prev" }, continuation: null };
      const dev = { slug: "dev", name: "Dev", description: "Writes code.", isolation: "worktree", model: null, color: null, builtIn: true, role: "specialist", useWhen: null, notFor: null, notice: null };
      await open(
        { opencodeMessages: () => Promise.resolve([assistantMsg("m1", 1000)]), agentsList: () => Promise.resolve([dev]) },
        { tmuxSession: "manta-agents", cwd: "/m/.manta/agents/dev/home" },
      );
      await h!.flush();
      await click(byText("Open earlier part", h!.container));
      expect(h!.container.querySelector('[data-testid="handoff-previous-bar"]')).not.toBeNull();
      await click(byText("Back to current", h!.container));
      expect(h!.container.querySelector('[data-testid="handoff-previous-bar"]')).toBeNull();
      expect(h!.container.querySelector("textarea")).not.toBeNull();
    });

    it("on a box with the thread read, opening a ten-part chat asks only for this session's handoffs", async () => {
      // ses_prev1 … ses_prev9, then this one: each link names the part before it
      const chain = [...Array.from({ length: 9 }, (_, i) => `ses_prev${i + 1}`), SID];
      chain.forEach((id, i) => (lists[id] = { records: [], links: i === 0 ? null : { replaces: chain[i - 1] }, continuation: null }));
      await open({
        opencodeMessages: sessions,
        getServerVersion: () => Promise.resolve({ version: "0.0.0", minClient: "0.0.0", opencodeVersion: "0.0.0", capabilities: ["chat-cards-1", "handoff-thread-1"] }),
        threadGet: () => Promise.resolve({ threadId: chain[0], liveSessionId: SID, parts: chain.map((sessionId) => ({ sessionId })), handoff: null }),
      });
      for (let i = 0; i < 6; i++) await h!.flush();
      expect([...new Set((api.calls.handoffList ?? []).map((c) => (c[0] as { sessionId: string }).sessionId))]).toEqual([SID]);
      expect(api.calls.opencodeListSessions).toBeUndefined();
    });

    it("names previous sessions from the box's chain lookup when the directory listing misses them", async () => {
      lists[SID] = {
        records: [creating],
        links: { replaces: "ses_prev" },
        continuation: null,
        chain: { predecessors: [{ id: "ses_prev", title: "Fix login" }] },
      };
      await open({ opencodeMessages: sessions, opencodeListSessions: () => Promise.resolve([]) });
      await click(h!.container.querySelector('button[aria-label="Session actions"]'));
      expect(document.body.textContent).toContain("Fix login");
      expect(document.body.textContent).not.toContain("Untitled session");
    });

    it("opening a deleted previous session says it was deleted", async () => {
      lists[SID] = { records: [creating], links: { replaces: "ses_prev" }, continuation: null };
      await open({
        opencodeMessages: (id: string) => (id === SID ? Promise.resolve([]) : Promise.reject(new Error("404"))),
        opencodeListSessions: () => Promise.resolve([]),
      });
      expect(h!.container.querySelector('[data-testid="handoff-continuation"]')).toBeNull(); // no pinned "Continued from" header
      await click(h!.container.querySelector('button[aria-label="Session actions"]'));
      await click(byText("Untitled session"));
      expect(h!.container.querySelector('[data-testid="handoff-deleted"]')?.textContent).toBe("This session was deleted.");
      expect(h!.container.querySelector('[data-testid="handoff-previous-bar"]')?.textContent).toContain("This session was deleted.");
      await click(byText("Back to current", h!.container));
      expect(h!.container.querySelector("textarea")).not.toBeNull();
    });

    it("no previous sessions → no menu group", async () => {
      await open();
      await click(h!.container.querySelector('button[aria-label="Session actions"]'));
      expect(document.body.textContent).not.toContain("Previous sessions");
    });
  });
});

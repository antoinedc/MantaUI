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
import { writeCarry } from "./handoffCarry";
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

  describe("handoff card (server path)", () => {
    it("shows a ready server-path record above the composer, and its actions call the box", async () => {
      lists[SID] = { records: [rec()], links: null, continuation: null };
      await open({
        handoffStart: () => Promise.resolve({ handoff: rec({ state: "committed", how: "clear", successorId: "ses_new", updatedAt: 11 }) }),
      });
      const card = h!.container.querySelector('[data-testid="handoff-card"]');
      expect(card).not.toBeNull();
      expect(card!.textContent).toContain("ship it");
      // above the composer in document order
      expect(card!.compareDocumentPosition(textarea()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      await click(byText("Clear & start", h!.container));
      expect(api.calls.handoffStart).toEqual([[{ id: "hof_a", how: "clear", disposition: "send" }]]);
    });

    it("sits in the transcript tail right after the todo checklist — not in the pinned card stack", async () => {
      lists[SID] = { records: [rec()], links: null, continuation: null };
      const todoMsg = {
        info: { id: "m_todo", sessionID: SID, role: "assistant", time: { created: 1, completed: 2 } },
        parts: [
          {
            id: "p_todo",
            messageID: "m_todo",
            type: "tool",
            tool: "todowrite",
            state: { status: "completed", input: { todos: [{ content: "TODO_ITEM_X", status: "pending", priority: "high" }] }, output: "" },
          },
        ],
      };
      await open({ opencodeMessages: () => Promise.resolve([assistantMsg("m1", 5000), todoMsg]) });
      const card = h!.container.querySelector('[data-testid="handoff-card"]')!;
      const todo = [...h!.container.querySelectorAll("span")].find((d) => d.textContent === "Todo")!;
      expect(card).not.toBeNull();
      expect(h!.text()).toContain("TODO_ITEM_X");
      // todo checklist → handoff card → composer, in document order
      expect(todo.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(card.compareDocumentPosition(textarea()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      // the tail is the transcript's: the card shares its container with the todo checklist
      const todoCard = todo.closest(".rounded-sm")!;
      expect(card.parentElement!.parentElement).toBe(todoCard.parentElement);
    });

    it("dismissing hides the card, calls the box, and a refusal keeps it with the error", async () => {
      lists[SID] = { records: [rec()], links: null, continuation: null };
      await open({
        handoffDismiss: () => {
          lists[SID] = { records: [rec({ state: "dismissed", updatedAt: 11 })], links: null, continuation: null, dismissed: true };
          return Promise.resolve({ handoff: rec({ state: "dismissed", updatedAt: 11 }) });
        },
      });
      await click(h!.container.querySelector('button[aria-label="Dismiss handoff"]'));
      expect(api.calls.handoffDismiss).toEqual([[{ id: "hof_a" }]]);
      expect(h!.container.querySelector('[data-testid="handoff-card"]')).toBeNull();
    });

    it("a dismiss the box refuses leaves the card and says why", async () => {
      lists[SID] = { records: [rec()], links: null, continuation: null };
      await open({ handoffDismiss: () => Promise.reject(new Error("offline")) });
      await click(h!.container.querySelector('button[aria-label="Dismiss handoff"]'));
      expect(h!.container.querySelector('[data-testid="handoff-card"]')).not.toBeNull();
      expect(h!.container.querySelector('[data-testid="handoff-notice"]')?.textContent).toBe("offline");
    });

    it("does not show agent-path records here (they are the tool part)", async () => {
      lists[SID] = { records: [rec({ trigger: "agent" })], links: null, continuation: null };
      await open();
      expect(h!.container.querySelector('[data-testid="handoff-card"]')).toBeNull();
    });

    it("follows the record when the box announces it started", async () => {
      lists[SID] = { records: [rec()], links: null, continuation: null };
      await open();
      expect(h!.container.querySelector('[data-testid="handoff-badge"]')?.textContent).toBe("ready");
      lists[SID] = { records: [rec({ state: "starting", updatedAt: 11 })], links: null, continuation: null };
      await bus.emit({ id: "hof_a", fromSessionId: SID, state: "starting" });
      await h!.flush();
      expect(h!.container.querySelector('[data-testid="handoff-badge"]')?.textContent).toBe("starting");
      expect(byText("Clear & start", h!.container)!.disabled).toBe(true);
    });
  });

  describe("inline card (agent path)", () => {
    const toolMsg = {
      info: { id: "m_h", sessionID: SID, role: "assistant", time: { created: 1, completed: 2 } },
      parts: [
        { id: "p_bash", messageID: "m_h", type: "tool", tool: "bash", state: { status: "completed", input: { command: "ls" }, output: "a" } },
        {
          id: "p_hand",
          messageID: "m_h",
          type: "tool",
          tool: "handoff",
          state: { status: "completed", input: { action: "suggest", body: "x" }, output: "Handoff prompt ready below.\n<!-- manta-handoff:hof_inl -->" },
        },
      ],
    };

    it("renders the `handoff` tool part as the card — standing alone, not folded into a tool group", async () => {
      await open({
        opencodeMessages: () => Promise.resolve([toolMsg]),
        handoffGet: () => Promise.resolve({ handoff: rec({ id: "hof_inl", trigger: "agent" }) }),
      });
      const card = h!.container.querySelector('[data-testid="handoff-card"]');
      expect(card).not.toBeNull();
      expect(api.calls.handoffGet).toEqual([[{ id: "hof_inl" }]]);
      expect(h!.text()).not.toContain("manta-handoff");
      // the preceding bash call is still an ordinary tool row; the card is not inside any collapsed group
      expect(card!.closest("[aria-expanded='false']")).toBeNull();
    });
  });

  describe("/handoff", () => {
    it("is intercepted: creates a ready card via handoff:create and sends nothing to the model", async () => {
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
    it("creates a ready card with trigger button", async () => {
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
      expect(localStorage.getItem("manta:handoff:carry:ses_new")).toBeNull();
      expect(textarea().value).toBe("half-typed thought");
    });

    it("says so and carries nothing when the switch fails", async () => {
      refresh.mockRejectedValueOnce(new Error("offline"));
      await open();
      await type("keep this");
      await bus.emit({ ...commit, id: "hof_fail" });
      expect(sendErrorText()).toContain("the switch failed");
      expect(localStorage.getItem("manta:handoff:carry:ses_new")).toBeNull();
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

  describe("composer carry-over + draft consumption into the successor", () => {
    const editRec = rec({ id: "hof_d", fromSessionId: "ses_prev", successorId: SID, state: "committed", how: "clear", disposition: "draft", createdAt: 5, updatedAt: 5 });

    it("loads the carried composer text", async () => {
      writeCarry(SID, { text: "typed before the switch", attachments: [] });
      await open();
      expect(textarea().value).toBe("typed before the switch");
      expect(localStorage.getItem(`manta:handoff:carry:${SID}`)).toBeNull();
    });

    it("persists the draft locally BEFORE telling the box, then loads it above carried text", async () => {
      lists[SID] = { records: [editRec], links: { replaces: "ses_prev" }, continuation: { draft: "EDITED HANDOFF", draftRevision: 1 } };
      writeCarry(SID, { text: "my unsent note", attachments: [] });
      let localCopyWhenConsumed: string | null = null;
      await open({
        handoffDraftConsumed: () => {
          localCopyWhenConsumed = localStorage.getItem(`manta:handoff:carry:${SID}`);
          return Promise.resolve();
        },
      });
      expect(api.calls.handoffDraftConsumed).toEqual([[{ id: "hof_d", draftRevision: 1 }]]);
      expect(localCopyWhenConsumed).toContain("EDITED HANDOFF");
      expect(textarea().value).toBe("EDITED HANDOFF\n\nmy unsent note");
    });

    it("loads a revision once, however often the session is refetched", async () => {
      lists[SID] = { records: [editRec], links: { replaces: "ses_prev" }, continuation: { draft: "EDITED", draftRevision: 1 } };
      await open();
      await bus.emit({ id: "hof_d", fromSessionId: "ses_prev", successorId: SID, state: "committed", how: "clear", disposition: "draft" });
      await h!.flush();
      expect(api.calls.handoffDraftConsumed).toHaveLength(1);
      expect(textarea().value).toBe("EDITED");
    });

    it("skips a draft the box already reports as consumed", async () => {
      lists[SID] = { records: [editRec], links: { replaces: "ses_prev" }, continuation: { draft: "EDITED", draftRevision: 1, draftConsumed: true } };
      await open();
      expect(api.calls.handoffDraftConsumed).toBeUndefined();
      expect(textarea().value).toBe("");
    });

    it("still loads the draft if the box can't be told, and says so", async () => {
      lists[SID] = { records: [editRec], links: { replaces: "ses_prev" }, continuation: { draft: "EDITED", draftRevision: 2 } };
      await open({ handoffDraftConsumed: () => Promise.reject(new Error("offline")) });
      expect(textarea().value).toBe("EDITED");
      expect(sendErrorText()).toMatch(/couldn't mark it as used/);
    });
  });
});

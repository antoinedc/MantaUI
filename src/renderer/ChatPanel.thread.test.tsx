// @vitest-environment jsdom
//
// One conversation across a handoff, inside the real <ChatPanel>
// (docs/superpowers/specs/2026-12-25-handoff-one-conversation.md §2, §3). A handoff moves the panel to a new session id
// (App keys panels by conversation, so here that is a rerender of the same instance).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, forwardRef, Fragment, useImperativeHandle } from "react";
import { ChatPanel } from "./ChatPanel";
import { readPlanSaved, writePlanSaved } from "./chatShared";
import { resetHandoffStore } from "./handoffStore";
import { resetGroupExpansion } from "./toolGroupExpansion";
import { requestShowWhere } from "./work/showWhere";
import { installMockApi, mount, resetStore, type Harness, type MockApi, type MockEventBus } from "./testHarness";

// jsdom has no layout, so Virtuoso draws no row added above the ones it first drew. This one draws them all and says
// what index each row has: a reader's place is kept when a row's index survives rows being added above it.
const virtuoso = vi.hoisted(() => ({ index: new Map<string, number>(), scrolledTo: [] as number[] }));
vi.mock("react-virtuoso", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  Virtuoso: forwardRef(function AllRows(p: any, ref) {
    useImperativeHandle(ref, () => ({ scrollToIndex: (o: { index: number }) => virtuoso.scrolledTo.push(o.index) }));
    const { Header, Footer } = p.components ?? {};
    return (
      <div>
        {Header && <Header context={p.context} />}
        {p.data.map((item: { info: { id: string } }, i: number) => {
          virtuoso.index.set(item.info.id, p.firstItemIndex + i);
          return <Fragment key={item.info.id}>{p.itemContent(p.firstItemIndex + i, item, p.context)}</Fragment>;
        })}
        {Footer && <Footer context={p.context} />}
      </div>
    );
  }),
}));

const props = (sessionId: string) => ({ sessionId, tmuxSession: "proj", windowIndex: 1, cwd: "/x", isActive: true, projectName: "proj", winName: "chat-1" });

const user = (sid: string, id: string, text: string, handoff = false) => ({
  info: { id, sessionID: sid, role: "user", time: { created: 1 } },
  parts: [{ id: `${id}-t`, messageID: id, type: "text", text }],
  ...(handoff ? { view: { handoff: true } } : {}),
});

const CAPS = ["chat-cards-1", "transcript-runs-1", "handoff-thread-1", "sessions-close-1"];

describe("ChatPanel — one conversation across a handoff", () => {
  let h: Harness | null = null;
  let api: MockApi;
  let bus: MockEventBus;
  let transcripts: Record<string, unknown[] | Error>;
  let chain: string[];

  beforeEach(() => {
    virtuoso.index.clear();
    virtuoso.scrolledTo.length = 0;
    localStorage.clear();
    resetHandoffStore();
    resetGroupExpansion();
    chain = ["ses_a", "ses_b"];
    transcripts = {
      ses_a: [user("ses_a", "a1", "first request"), user("ses_a", "a2", "second request")],
      ses_b: [user("ses_b", "b1", "## Goal\nhandoff body", true), user("ses_b", "b2", "after the handoff")],
    };
  });
  afterEach(() => {
    h?.unmount();
    h = null;
  });

  async function settle() {
    for (let i = 0; i < 4; i++) await h!.flush();
  }

  async function open(sid: string, { caps = CAPS, overrides = {} }: { caps?: string[]; overrides?: Record<string, unknown> } = {}) {
    ({ api, bus } = installMockApi({
      getServerVersion: () => Promise.resolve({ version: "0.0.0", minClient: "0.0.0", opencodeVersion: "0.0.0", capabilities: caps }),
      opencodeMessages: (id: string) => {
        const t = transcripts[id] ?? [];
        return t instanceof Error ? Promise.reject(t) : Promise.resolve(t);
      },
      threadGet: (id: string) =>
        Promise.resolve({ threadId: chain[0], liveSessionId: chain[chain.length - 1], parts: chain.map((s) => ({ sessionId: s })), handoff: null, id }),
      ...overrides,
    }));
    resetStore({ projects: [{ tmuxSession: "proj", defaultCwd: "/x", windows: [{ index: 1, name: "chat-1", opencodeSessionId: sid }] }] } as never);
    h = mount(<ChatPanel {...props(sid)} />);
    await settle();
  }
  async function switchTo(sid: string) {
    await act(async () => h!.rerender(<ChatPanel {...props(sid)} />));
    await settle();
  }

  const textarea = () => h!.container.querySelector("textarea") as HTMLTextAreaElement;
  async function type(value: string) {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set;
    await act(async () => {
      setter?.call(textarea(), value);
      textarea().dispatchEvent(new Event("input", { bubbles: true }));
    });
  }
  const loadButton = () => [...h!.container.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Load earlier messages");
  async function click(el: Element | undefined | null) {
    expect(el, "expected the control").toBeTruthy();
    await act(async () => (el as HTMLElement).click());
    await settle();
  }
  const text = () => h!.text();
  const inOrder = (...parts: string[]) => {
    const at = parts.map((p) => text().indexOf(p));
    expect(at.every((i) => i >= 0), `missing one of ${parts.join(" | ")} (${at.join()})`).toBe(true);
    expect([...at].sort((x, y) => x - y)).toEqual(at);
  };
  const reads = (sid: string) => (api.calls.opencodeMessages ?? []).filter((c) => c[0] === sid).length;

  it("keeps the composer (text, cursor, a running upload) and the history when the session changes under it", async () => {
    chain = ["ses_a"];
    await open("ses_a", { overrides: { uploadBuffer: () => new Promise(() => {}), uploadFiles: () => new Promise(() => {}) } });
    await type("half a thought");
    textarea().setSelectionRange(4, 4);
    await act(async () => {
      const drop = new Event("drop", { bubbles: true, cancelable: true });
      Object.defineProperty(drop, "dataTransfer", { value: { types: ["Files"], files: [new File(["x"], "shot.png", { type: "image/png" })] } });
      h!.container.querySelector(".manta-chat-panel")!.dispatchEvent(drop);
    });
    await settle();
    expect(text()).toContain("shot.png");
    const box = textarea();

    // the window list shows the new session first: no handoff event was seen (also the reconnect that missed it)
    chain = ["ses_a", "ses_b"];
    await switchTo("ses_b");

    expect(textarea()).toBe(box);
    expect(box.value).toBe("half a thought");
    expect(box.selectionStart).toBe(4);
    expect(text()).toContain("shot.png");
    inOrder("first request", "second request", "Handoff · Show message", "after the handoff");
  });

  it("shows the handoff message as a thin row that opens in place", async () => {
    await open("ses_b");
    const row = () => h!.container.querySelector("details[data-testid='handoff-row']") as HTMLDetailsElement;
    expect(row().open).toBe(false);
    expect(row().querySelector("summary")!.textContent).toContain("Handoff · Show message");
    // pressing the line stops following the tail, so the message opens where it is
    const jumpToLatest = () => h!.container.querySelector(".manta-jump-latest")!.getAttribute("data-shown");
    expect(jumpToLatest()).toBe("false");
    await click(row().querySelector("summary"));
    expect(jumpToLatest()).toBe("true");
    await act(async () => {
      row().open = false;
    });
    await act(async () => {
      row().open = true;
      row().dispatchEvent(new Event("toggle"));
    });
    expect(row().querySelector("summary")!.textContent).toContain("Hide message");
    expect(row().querySelector("[data-testid='handoff-message']")!.textContent).toContain("handoff body");
    // the end of the part before is above it, read once
    inOrder("first request", "handoff body", "after the handoff");
    expect(reads("ses_a")).toBe(1);
  });

  it("takes the plan toggle along when the switch is learned from the window list alone", async () => {
    chain = ["ses_a"];
    await open("ses_a");
    writePlanSaved("ses_a", true);
    chain = ["ses_a", "ses_b"];
    await switchTo("ses_b");
    expect(readPlanSaved("ses_b")).toBe(true);
  });

  it("does not show the old session's context in the new one", async () => {
    chain = ["ses_a"];
    const context = {
      freshInput: 150000, cacheRead: 0, cacheWrite: 0, totalInput: 150000, pct: 75, hasLimit: true,
      segments: [{ kind: "fresh", pct: 75 }], limit: 200000,
      model: { providerID: "anthropic", modelID: "m" }, basis: "selected",
    };
    await open("ses_a", { overrides: { opencodeContext: (id: string) => Promise.resolve(id === "ses_a" ? context : null) } });
    expect(h!.container.querySelector(".manta-ctx-pill")).not.toBeNull();
    chain = ["ses_a", "ses_b"];
    await switchTo("ses_b");
    expect(h!.container.querySelector(".manta-ctx-pill")).toBeNull();
  });

  it("loads earlier parts one press at a time, one read each", async () => {
    chain = ["ses_a", "ses_b", "ses_c"];
    transcripts.ses_c = [user("ses_c", "c1", "## third handoff", true), user("ses_c", "c2", "newest words")];
    await open("ses_c");
    expect(reads("ses_b")).toBe(1);
    expect(reads("ses_a")).toBe(0);
    const before = virtuoso.index.get("c2");
    await click(loadButton());
    // rows were added above; what the reader was looking at keeps its index, so the scroll doesn't move
    expect(virtuoso.index.get("c2")).toBe(before);
    expect(virtuoso.index.get("a1")).toBeLessThan(virtuoso.index.get("b1")!);
    expect(reads("ses_a")).toBe(1);
    expect(reads("ses_b")).toBe(1);
    inOrder("first request", "after the handoff", "newest words");
    expect(loadButton()).toBeUndefined();
  });

  it("keeps an old part above the others when the box's list no longer reaches it", async () => {
    transcripts.ses_c = [user("ses_c", "c1", "third part")];
    const list = vi.fn((ids: string[]) => ({ threadId: "ses_a", liveSessionId: ids[ids.length - 1], parts: ids.map((s) => ({ sessionId: s })), handoff: null }));
    let ids = ["ses_a", "ses_b"];
    await open("ses_b", { overrides: { threadGet: () => Promise.resolve(list(ids)) } });
    ids = ["ses_b", "ses_c"];
    await switchTo("ses_c");
    if (loadButton()) await click(loadButton());
    inOrder("first request", "second request", "after the handoff", "third part");
  });

  it("says where a deleted part was and keeps loading past it", async () => {
    chain = ["ses_a", "ses_b", "ses_c"];
    transcripts.ses_b = new Error("opencode listMessages 404: SessionNotFoundError");
    transcripts.ses_c = [user("ses_c", "c1", "newest words")];
    await open("ses_c");
    expect(text()).toContain("This session was deleted.");
    await click(loadButton());
    inOrder("first request", "This session was deleted.", "newest words");
  });

  it("says when an earlier part can't be read, and a second press reads it", async () => {
    chain = ["ses_a", "ses_b", "ses_c"];
    transcripts.ses_c = [user("ses_c", "c1", "newest words")];
    await open("ses_c");
    transcripts.ses_a = new Error("opencode listMessages 500: boom");
    await click(loadButton());
    expect(text()).toContain("Couldn't load earlier messages.");
    transcripts.ses_a = [user("ses_a", "a1", "first request")];
    await click(loadButton());
    expect(text()).toContain("first request");
    expect(text()).not.toContain("Couldn't load earlier messages.");
  });

  it("a handoff made before messages were marked: a plain Handoff row, and the whole text stays visible", async () => {
    transcripts.ses_b = [user("ses_b", "b1", "Goal: ship it. And my own words after it.")];
    await open("ses_b");
    inOrder("second request", "Handoff", "Goal: ship it. And my own words after it.");
    expect(h!.container.querySelector("details[data-testid='handoff-row']")).toBeNull();
    expect(text()).not.toContain("Show message");
  });

  it("jumps to a message of an earlier part that isn't loaded yet", async () => {
    chain = ["ses_a", "ses_b", "ses_c"];
    transcripts.ses_c = [user("ses_c", "c1", "newest words")];
    await open("ses_c");
    expect(text()).not.toContain("first request");
    await act(async () => {
      window.dispatchEvent(new CustomEvent("manta-scroll-to-message", { detail: { sessionId: "ses_c", messageId: "a1" } }));
    });
    await settle();
    await settle();
    expect(text()).toContain("first request");
  });

  it("lands a search hit of an earlier part that was picked before the panel existed", async () => {
    chain = ["ses_a", "ses_b", "ses_c"];
    transcripts.ses_c = [user("ses_c", "c1", "newest words")];
    (window as unknown as Record<string, unknown>).__mantaPendingMessageScroll = { sessionId: "ses_a", liveSessionId: "ses_c", messageId: "a1" };
    await open("ses_c");
    await settle();
    expect(text()).toContain("first request");
  });

  it("shows where a task started when that is in an earlier part, though the panel is on the live one", async () => {
    chain = ["ses_a", "ses_b", "ses_c"];
    transcripts.ses_c = [user("ses_c", "c1", "newest words")];
    await open("ses_c");
    expect(text()).not.toContain("first request");
    await act(async () => requestShowWhere({ sessionId: "ses_a", messageId: "a1" }));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 600));
    });
    await settle();
    expect(text()).toContain("first request");
    expect(api.calls.opencodeMessages!.filter((c) => c[0] === "ses_a")).toHaveLength(1);
  });

  it("ignores replies still on their way for the session before: no old question, permission or Plan mode", async () => {
    chain = ["ses_a"];
    const late: Array<() => void> = [];
    const slow = <T,>(value: T) => new Promise<T>((resolve) => late.push(() => resolve(value)));
    await open("ses_a", {
      overrides: {
        opencodeQuestions: (id: string) =>
          id === "ses_a"
            ? slow([{ id: "que_1", sessionID: "ses_a", questions: [{ header: "Old", question: "Which old file?", options: [{ label: "this one", description: "" }] }] }])
            : Promise.resolve([]),
        opencodePermissions: (id: string) =>
          id === "ses_a" ? slow([{ id: "per_1", sessionID: "ses_a", action: "shell", permission: "shell", patterns: ["rm old-thing"], resources: ["rm old-thing"], metadata: { command: "rm old-thing" } }]) : Promise.resolve([]),
        opencodeSessionAgent: (id: string) => (id === "ses_a" ? slow("plan") : Promise.resolve("build")),
        opencodePrompt: () => Promise.resolve({}),
      },
    });
    chain = ["ses_a", "ses_b"];
    await switchTo("ses_b");
    await act(async () => late.forEach((resolve) => resolve()));
    await settle();
    expect(late.length).toBeGreaterThanOrEqual(3);
    expect(text()).not.toContain("Which old file?");
    expect(text()).not.toContain("rm old-thing");
    expect(text()).not.toContain("Plan mode");
    await type("carry on");
    await act(async () => {
      textarea().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    await settle();
    const sent = api.calls.opencodePrompt![0];
    expect(sent[0]).toBe("ses_b");
    expect(sent[5]).toBeUndefined(); // no plan agent
  });

  it("ignores the old session's transcript load failing after the switch", async () => {
    chain = ["ses_a"];
    transcripts.ses_a = new Error("box unreachable");
    await open("ses_a");
    chain = ["ses_a", "ses_b"];
    await switchTo("ses_b");
    // the old read's one retry, 2 s later, fails too
    await act(async () => {
      await new Promise((r) => setTimeout(r, 2300));
    });
    await settle();
    expect(text()).toContain("after the handoff");
    expect(text()).not.toContain("Couldn't load the transcript");
  });

  it.each([
    ["a word of the message", "handoff body"],
    ["a word the line itself also says", "message"],
  ])("a search jump to %s inside the closed handoff row opens it", async (_, query) => {
    chain = ["ses_a", "ses_b"];
    transcripts.ses_b = [user("ses_b", "b1", "## Goal\nhandoff body, last message", true), user("ses_b", "b2", "after the handoff")];
    await open("ses_b");
    const row = () => h!.container.querySelector('[data-testid="handoff-row"]') as HTMLDetailsElement;
    expect(row().open).toBe(false);
    await act(async () => {
      window.dispatchEvent(new CustomEvent("manta-scroll-to-message", { detail: { sessionId: "ses_b", messageId: "b1", query } }));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 100));
    });
    await settle();
    expect(row().open).toBe(true);
    expect(row().querySelector("summary")!.textContent).toContain("Hide message");
  });

  it("keeps Load earlier focusable while it reads, so a keyboard reader can press it again", async () => {
    chain = ["ses_a", "ses_b", "ses_c"];
    transcripts.ses_c = [user("ses_c", "c1", "newest words")];
    let release!: () => void;
    const slow = new Promise((resolve) => (release = () => resolve(transcripts.ses_a)));
    let readsOfA = 0;
    await open("ses_c", {
      overrides: {
        opencodeMessages: (id: string) => (id === "ses_a" ? (readsOfA++, slow) : Promise.resolve(transcripts[id])),
      },
    });
    loadButton()!.focus();
    await click(loadButton());
    const busy = [...h!.container.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Loading…")!;
    // a `disabled` button loses the focus in a browser
    expect(busy.disabled).toBe(false);
    expect(busy.getAttribute("aria-disabled")).toBe("true");
    expect(document.activeElement).toBe(busy);
    await click(busy);
    expect(readsOfA).toBe(1);
    await act(async () => release());
    await settle();
    expect(text()).toContain("first request");
  });

  it("an older box is never asked for parts: the old messages go once the new session has its own", async () => {
    chain = ["ses_a"];
    await open("ses_a", { caps: ["chat-cards-1"] });
    transcripts.ses_b = [];
    await switchTo("ses_b");
    expect(text()).toContain("first request");
    transcripts.ses_b = [user("ses_b", "b9", "the successor's own message")];
    await act(async () => bus.emitStream({ sub: "resync", sessionId: "", payload: {} }));
    await act(async () => bus.emitStream({ sub: "messageChanged", sessionId: "ses_b", payload: { messageId: "b9" } } as never));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 450));
    });
    await settle();
    expect(text()).toContain("the successor's own message");
    expect(text()).not.toContain("first request");
    expect(api.calls.threadGet).toBeUndefined();
  });

  describe("deleting", () => {
    const close = vi.fn((_input: unknown) => Promise.resolve({ ok: true, warnings: [] }));
    async function pressDelete(caps: string[]) {
      close.mockClear();
      await open("ses_b", { caps, overrides: { sessionsClose: close } });
      await click(h!.container.querySelector('button[aria-label="Session actions"]'));
      const item = () => [...document.body.querySelectorAll("button, [role='menuitem']")].find((b) => /^Delete/.test(b.textContent?.trim() ?? ""));
      await click(item());
      if (close.mock.calls.length === 0) await click(item());
    }

    it("asks for this session only, as before, also on a box that could delete the whole conversation", async () => {
      await pressDelete([...CAPS, "handoff-delete-1"]);
      expect(close.mock.calls[0][0]).toMatchObject({ deleteConversation: true });
      expect(close.mock.calls[0][0]).not.toHaveProperty("wholeThread");
    });
  });
});

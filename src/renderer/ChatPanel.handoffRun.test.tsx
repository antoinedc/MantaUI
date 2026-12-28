// @vitest-environment jsdom
//
// The handoff rows and the paused composer inside the real <ChatPanel>
// (docs/superpowers/specs/2026-12-25-handoff-one-conversation.md §4, §8). Every state comes from the box: `thread:get` (re-read on
// open, reconnect and each `handoff` event) on a box with `handoff-run-1`, the session's handoff records on an older one.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, useState } from "react";
import type { HandoffEventPayload, HandoffRecord, HandoffSessionInfo, SessionThread } from "../shared/api";
import { ChatPanel } from "./ChatPanel";
import { resetHandoffStore } from "./handoffStore";
import { installMockApi, mount, resetStore, typeInto, type Harness, type MockApi, type MockEventBus } from "./testHarness";

// The microphone is the one thing jsdom can't do: a take is started and ended, and hands back a clip.
vi.mock("./voice", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useVoiceRecorder: ({ onComplete }: { onComplete: (a: unknown) => void }) => {
    const [phase, setPhase] = useState("idle");
    return {
      phase,
      elapsedMs: 0,
      nearLimit: false,
      lastError: null,
      liveWindowRef: { current: new Float32Array() },
      start: () => setPhase("recording"),
      pause: () => {},
      resume: () => {},
      stop: () => {
        setPhase("idle");
        onComplete({ blob: { arrayBuffer: () => Promise.resolve(new ArrayBuffer(1)) }, mime: "audio/webm", durationMs: 1000, peaks: new Uint8Array(1) });
      },
      cancel: () => setPhase("idle"),
    };
  },
}));
vi.stubGlobal("MediaRecorder", class {});
Object.defineProperty(navigator, "mediaDevices", { value: { getUserMedia: () => {} }, configurable: true });

const SID = "ses_a";
const NEW_BOX = ["chat-cards-1", "handoff-thread-1", "handoff-run-1"];
const OLD_BOX = ["chat-cards-1", "handoff-thread-1"];
const QUEUE_BOX = [...NEW_BOX, "handoff-queue-1"];
const KEPT = "Your draft is kept. You can write again in a moment.";
const EMPTY_WHY = "You can write again in a moment.";
const props = (sessionId: string) => ({ sessionId, tmuxSession: "proj", windowIndex: 1, cwd: "/x", isActive: true, projectName: "proj", winName: "chat-1" });

type Row = SessionThread["handoff"];
const row = (state: NonNullable<Row>["state"], extra: Partial<NonNullable<Row>> = {}): Row => ({ id: "hof_a", state, paused: false, ...extra });
const running = () => row("running", { paused: true });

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

function makeHandoffBus() {
  const subs = new Set<(p: HandoffEventPayload) => void>();
  return {
    on: (cb: (p: HandoffEventPayload) => void) => {
      subs.add(cb);
      return () => subs.delete(cb);
    },
    async emit(state: HandoffEventPayload["state"] = "requested", extra: Partial<HandoffEventPayload> = {}) {
      await act(async () => {
        for (const cb of Array.from(subs)) cb({ id: "hof_a", fromSessionId: SID, state, ...extra });
      });
    },
  };
}

describe("ChatPanel — handoff rows and the paused composer", () => {
  let h: Harness | null = null;
  let api: MockApi;
  let stream: MockEventBus;
  let handoffs: ReturnType<typeof makeHandoffBus>;
  let boxRow: Row;
  let records: HandoffRecord[];

  beforeEach(() => {
    localStorage.clear();
    resetHandoffStore();
    handoffs = makeHandoffBus();
    boxRow = null;
    records = [];
  });
  afterEach(() => {
    h?.unmount();
    h = null;
  });

  async function settle() {
    for (let i = 0; i < 4; i++) await h!.flush();
  }

  async function open({ caps = NEW_BOX, overrides = {}, store = {} }: { caps?: string[]; overrides?: Record<string, unknown>; store?: Record<string, unknown> } = {}) {
    ({ api, bus: stream } = installMockApi({
      getServerVersion: () => Promise.resolve({ version: "0.0.0", minClient: "0.0.0", opencodeVersion: "0.0.0", capabilities: caps }),
      onHandoff: handoffs.on,
      threadGet: (id: string) => Promise.resolve({ threadId: id, liveSessionId: id, parts: [{ sessionId: id }], handoff: boxRow }),
      handoffList: (): Promise<HandoffSessionInfo> => Promise.resolve({ records, links: null, continuation: null }),
      opencodeMessages: () => Promise.resolve([{ info: { id: "m1", sessionID: SID, role: "user", time: { created: 1 } }, parts: [{ id: "m1-t", messageID: "m1", type: "text", text: "earlier" }] }]),
      opencodePrompt: () => Promise.resolve({}),
      handoffCreate: () => Promise.resolve({ handoff: rec({ state: "requested" }) }),
      handoffStart: () => Promise.resolve({ handoff: rec({ state: "starting", how: "clear" }) }),
      handoffDismiss: () => Promise.resolve({ handoff: rec({ state: "dismissed", updatedAt: 11 }) }),
      ...overrides,
    }));
    resetStore({ projects: [{ tmuxSession: "proj", defaultCwd: "/x", windows: [{ index: 1, name: "chat-1", opencodeSessionId: SID }] }], ...store } as never);
    h = mount(<ChatPanel {...props(SID)} />);
    await settle();
  }

  async function boxSays(next: Row) {
    boxRow = next;
    await handoffs.emit();
    await settle();
  }

  const textarea = () => h!.container.querySelector("textarea") as HTMLTextAreaElement;
  const stateRow = () => h!.container.querySelector('[data-testid="handoff-state-row"]') as HTMLElement | null;
  const why = () => h!.container.querySelector('[data-testid="handoff-paused-why"]')?.textContent ?? null;
  const announced = () => h!.container.querySelector('[data-testid="handoff-announcer"]')!.textContent;
  const type = (value: string) => typeInto(textarea(), value);
  async function press(key: string, target: EventTarget = textarea(), mods: KeyboardEventInit = {}) {
    await act(async () => {
      target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...mods }));
    });
    await settle();
  }
  const enter = () => press("Enter");
  const button = (label: string) => [...h!.container.querySelectorAll("button")].find((b) => b.textContent?.trim() === label);
  async function click(el: Element | undefined | null) {
    expect(el, "expected the control").toBeTruthy();
    await act(async () => (el as HTMLElement).click());
    await settle();
  }
  const sent = () => api.calls.opencodePrompt ?? [];
  const file = () => new File(["x"], "shot.png", { type: "image/png" });
  async function drop() {
    await act(async () => {
      const e = new Event("drop", { bubbles: true, cancelable: true });
      Object.defineProperty(e, "dataTransfer", { value: { types: ["Files"], files: [file()] } });
      h!.container.querySelector(".manta-chat-panel")!.dispatchEvent(e);
    });
    await settle();
  }
  async function pasteImage() {
    await act(async () => {
      const e = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(e, "clipboardData", { value: { items: [{ type: "image/png", getAsFile: file }], types: [], getData: () => "" } });
      textarea().dispatchEvent(e);
    });
    await settle();
  }

  /** A panel whose next take is transcribed only when the test says so. */
  async function openHeldTake() {
    const held = { release: () => {} };
    const note = { id: "vn1", sessionId: SID, transcript: "Recorded words", mime: "audio/webm", durationMs: 1000, peaks: new Uint8Array(1), createdAt: 1, expiresAt: null, audioAvailable: true };
    const voiceUploadNote = () => new Promise((resolve) => (held.release = () => resolve({ ok: true, note })));
    await open({ store: { groqApiKey: "k" }, overrides: { voiceUploadNote } });
    return held;
  }

  describe("each row", () => {
    it("nothing to show: no row, the composer works", async () => {
      await open();
      expect(stateRow()).toBeNull();
      expect(textarea().readOnly).toBe(false);
    });

    it("suggested: the words and Hand off, which starts the written handoff; the composer works", async () => {
      boxRow = row("suggested");
      await open();
      expect(stateRow()!.textContent).toContain("This conversation is getting long");
      expect(textarea().readOnly).toBe(false);
      textarea().blur();
      await click(button("Hand off"));
      expect(api.calls.handoffStart).toEqual([[{ id: "hof_a", how: "clear", disposition: "send" }]]);
      expect(api.calls.handoffCreate).toBeUndefined();
      expect(document.activeElement).toBe(textarea());
    });

    it("a Hand off that the box refuses is said", async () => {
      boxRow = row("suggested");
      await open({ overrides: { handoffStart: () => Promise.reject(new Error("The session is busy")) } });
      await click(button("Hand off"));
      expect(h!.text()).toContain("Couldn't hand off:");
      expect(button("Hand off")!.disabled).toBe(false);
    });

    it("waiting: the running row with its words, no pause and no new button", async () => {
      boxRow = row("waiting");
      await open();
      expect(stateRow()!.textContent).toBe("Handing off when this turn ends…");
      expect(stateRow()!.querySelector(".wm-logo[data-state='run']")).not.toBeNull();
      expect(stateRow()!.querySelector("button")).toBeNull();
      expect(textarea().readOnly).toBe(false);
      expect(why()).toBeNull();
    });

    it("running: the breathing logo, a read-only composer and why", async () => {
      await open();
      await type("half a thought");
      await boxSays(running());
      expect(stateRow()!.textContent).toBe("Handing off…");
      expect(stateRow()!.querySelector(".wm-logo[data-state='run']")).not.toBeNull();
      expect(textarea().readOnly).toBe(true);
      expect(textarea().disabled).toBe(false);
      expect(textarea().value).toBe("half a thought");
      expect(why()).toBe(KEPT);
      expect(textarea().getAttribute("aria-describedby")).toBe(h!.container.querySelector('[data-testid="handoff-paused-why"]')!.id);
    });

    it("running with an empty box says only that writing comes back", async () => {
      boxRow = running();
      await open();
      expect(textarea().readOnly).toBe(true);
      expect(why()).toBe(EMPTY_WHY);
    });

    it("failed: the reason, and the composer works", async () => {
      boxRow = row("failed", { reason: "the model didn't answer." });
      await open();
      expect(stateRow()!.textContent).toBe("Couldn’t hand off: the model didn't answer. You can keep writing.");
      expect(textarea().readOnly).toBe(false);
    });
  });

  describe("the pause comes from the box only", () => {
    it("is there on open (a reload), ends when the box returns to waiting, and when its deadline passes", async () => {
      boxRow = running();
      await open();
      expect(textarea().readOnly).toBe(true);
      await boxSays(row("waiting"));
      expect(textarea().readOnly).toBe(false);
      await boxSays(running());
      expect(textarea().readOnly).toBe(true);
      // the deadline: the start goes on, only the pause ends
      await boxSays(row("running", { paused: false }));
      expect(stateRow()!.textContent).toBe("Handing off…");
      expect(textarea().readOnly).toBe(false);
    });

    it("is read again after a reconnect", async () => {
      await open();
      boxRow = running();
      await act(async () => stream.emitStream({ sub: "resync", sessionId: "", payload: {} }));
      await settle();
      expect(textarea().readOnly).toBe(true);
    });

    it("a state that can't be read never keeps the composer paused", async () => {
      boxRow = running();
      let fail = false;
      await open({
        overrides: {
          threadGet: (id: string) => (fail ? Promise.reject(new Error("offline")) : Promise.resolve({ threadId: id, liveSessionId: id, parts: [{ sessionId: id }], handoff: boxRow })),
        },
      });
      fail = true;
      await handoffs.emit();
      await settle();
      expect(textarea().readOnly).toBe(false);
    });

    it("an older read that lands after a newer one is ignored", async () => {
      let release!: () => void;
      let hold = false;
      await open({
        overrides: {
          threadGet: (id: string) => {
            const answer = { threadId: id, liveSessionId: id, parts: [{ sessionId: id }], handoff: boxRow };
            if (!hold) return Promise.resolve(answer);
            hold = false;
            return new Promise((resolve) => (release = () => resolve(answer)));
          },
        },
      });
      boxRow = running();
      hold = true;
      await handoffs.emit();
      boxRow = null;
      await handoffs.emit("committed");
      await settle();
      await act(async () => release());
      await settle();
      expect(textarea().readOnly).toBe(false);
      expect(stateRow()).toBeNull();
    });
  });

  describe("while paused", () => {
    it("Compact context in the header menu is disabled, with the reason, until the box unpauses", async () => {
      boxRow = running();
      await open({ overrides: { opencodeCompactSession: () => Promise.resolve() } });
      const compact = () => [...document.querySelectorAll('[role="menuitem"]')].find((el) => el.textContent?.trim() === "Compact context") as HTMLElement;
      await click(h!.container.querySelector('[aria-label="Session actions"]'));
      expect(compact().getAttribute("aria-disabled")).toBe("true");
      expect(compact().title).toBe(EMPTY_WHY);
      await click(compact());
      expect(api.calls.opencodeCompactSession).toBeUndefined();

      await boxSays(null);
      expect(compact().getAttribute("aria-disabled")).toBeNull();
      expect(compact().title).toBe("");
      await click(compact());
      expect(api.calls.opencodeCompactSession).toEqual([[SID]]);
    });

    it("nothing is sent, attached, pasted, recorded or pulled from history", async () => {
      await open({ store: { groqApiKey: "k" }, overrides: { uploadBuffer: () => Promise.resolve("/r/shot.png"), uploadFiles: () => Promise.resolve(["/r/shot.png"]) } });
      await type("an earlier prompt");
      await enter();
      await type("half a thought");
      await boxSays(running());

      await enter();
      await press("ArrowUp");
      await drop();
      await pasteImage();
      await press("m", window, { ctrlKey: true, shiftKey: true });
      expect(sent()).toHaveLength(1);
      expect(api.calls.uploadBuffer).toBeUndefined();
      expect(api.calls.uploadFiles).toBeUndefined();
      expect(textarea()?.value).toBe("half a thought");
      expect(h!.container.querySelector('button[aria-label="Discard recording"]')).toBeNull();
      expect(h!.text()).not.toContain("shot.png");
    });

    it("the send button is out of reach, and comes back", async () => {
      await open();
      await type("half a thought");
      const send = () => h!.container.querySelector('button[aria-label="Send message"]')!;
      await boxSays(running());
      expect(send().className).toContain("invisible");
      await boxSays(null);
      expect(send().className).not.toContain("invisible");
      expect(textarea().value).toBe("half a thought");
    });

    it("the mobile clear key still clears, without touching the draft", async () => {
      await open({ overrides: { opencodeClearSession: () => Promise.resolve({ newSessionId: "ses_z" }) } });
      await type("half a thought");
      await boxSays(running());
      await act(async () => window.dispatchEvent(new CustomEvent("manta-run-clear", { detail: { sessionId: SID } })));
      await act(async () => new Promise((r) => setTimeout(r, 10)));
      await settle();
      expect(api.calls.opencodeClearSession).toHaveLength(1);
      expect(textarea().value).toBe("half a thought");
    });

    it("a Send that raced the pause follows its normal outcome once and is never sent again", async () => {
      let release!: () => void;
      await open({ overrides: { opencodePrompt: () => new Promise((resolve) => (release = () => resolve({}))) } });
      await type("sent just as it starts");
      await enter();
      await boxSays(running());
      await act(async () => release());
      await boxSays(null);
      await act(async () => h!.rerender(<ChatPanel {...props("ses_b")} />));
      await settle();
      expect(sent()).toHaveLength(1);
      expect(sent()[0][0]).toBe(SID);
    });

    it("a recording that ends while paused goes to the draft, and stays there after a failure", async () => {
      const transcribed = await openHeldTake();
      await press("m", window, { ctrlKey: true, shiftKey: true });
      await boxSays(running());
      await press("Enter", window);
      await boxSays(row("failed", { reason: "no answer" }));
      await act(async () => transcribed.release());
      await settle();
      expect(sent()).toHaveLength(0);
      expect(textarea().value).toBe("Recorded words");
    });

    it("a retried take is not sent while paused: its words wait under the draft", async () => {
      await open({
        store: { groqApiKey: "k" },
        overrides: {
          voiceUploadNote: () => Promise.resolve({ ok: false, status: 409, id: "vn1", error: "no transcription" }),
          voiceRetryNote: () => Promise.resolve({ ok: true, transcript: "Retried words" }),
        },
      });
      await type("typed");
      await press("m", window, { ctrlKey: true, shiftKey: true });
      await press("Enter", window);
      await boxSays(running());
      await click(button("Retry"));
      expect(sent()).toHaveLength(0);
      expect(textarea().value).toBe("typed\n\nRetried words");
    });

    it("a take transcribed after the pause began is not sent either", async () => {
      const transcribed = await openHeldTake();
      await type("typed");
      await press("m", window, { ctrlKey: true, shiftKey: true });
      await press("Enter", window);
      await boxSays(running());
      await act(async () => transcribed.release());
      await settle();
      expect(sent()).toHaveLength(0);
      expect(textarea().value).toContain("Recorded words");
      expect(textarea().value).toContain("typed");
    });
  });

  describe("sending a message", () => {
    it("removes a suggestion through the existing call", async () => {
      boxRow = row("suggested");
      await open();
      await type("carry on");
      await enter();
      expect(api.calls.handoffDismiss).toEqual([[{ id: "hof_a" }]]);
      expect(sent()).toHaveLength(1);
    });

    it("removes a failed row without turning suggestions off", async () => {
      boxRow = row("failed", { reason: "no" });
      await open();
      await type("carry on");
      await enter();
      expect(api.calls.handoffDismiss).toEqual([[{ id: "hof_a", silence: false }]]);
    });

    it("leaves a waiting row alone, and a command of the app's is not a message", async () => {
      boxRow = row("waiting");
      await open();
      await type("carry on");
      await enter();
      expect(api.calls.handoffDismiss).toBeUndefined();
      await boxSays(row("suggested"));
      await type("/help");
      await enter();
      expect(api.calls.handoffDismiss).toBeUndefined();
    });

    it("a dismissal the box refuses is said, and the row stays", async () => {
      boxRow = row("suggested");
      await open({ overrides: { handoffDismiss: () => Promise.reject(new Error("offline")) } });
      await type("carry on");
      await enter();
      expect(h!.text()).toContain("Couldn't remove the handoff suggestion");
      expect(stateRow()).not.toBeNull();
    });
  });

  describe("/handoff and Hand off", () => {
    it("start at once on a box that runs the handoff", async () => {
      await open();
      await type("/handoff finish the tests");
      await enter();
      expect(api.calls.handoffCreate).toEqual([[{ sessionId: SID, trigger: "user", action: "suggest", goal: "finish the tests", start: true }]]);
    });

    it("/handoff while the agent works asks for it too, and the box answers with waiting", async () => {
      await open();
      await act(async () => stream.emitStream({ sub: "running", sessionId: SID, payload: { running: true } }));
      await settle();
      expect(h!.container.querySelector('button[aria-label="Stop the running turn"]')).not.toBeNull();
      await type("/handoff");
      await enter();
      expect(api.calls.handoffCreate).toEqual([[{ sessionId: SID, trigger: "user", action: "suggest", start: true }]]);
      expect(textarea().value).toBe("");
    });
  });

  describe("an older box", () => {
    it("gets no start, offers the suggestion from its records and hands off with the existing call", async () => {
      records = [rec({ trigger: "agent" })];
      await open({ caps: OLD_BOX });
      expect(stateRow()!.textContent).toContain("This conversation is getting long");
      await click(button("Hand off"));
      expect(api.calls.handoffStart).toEqual([[{ id: "hof_a", how: "clear", disposition: "send" }]]);
      await type("/handoff");
      await enter();
      expect(api.calls.handoffCreate).toEqual([[{ sessionId: SID, trigger: "user", action: "suggest" }]]);
    });

    it("never pauses, also while the start is under way", async () => {
      boxRow = running(); // an older box sends no such state; even if it did, it is not read
      records = [rec({ state: "starting", how: "clear" })];
      await open({ caps: OLD_BOX });
      expect(stateRow()!.textContent).toBe("Handing off…");
      expect(textarea().readOnly).toBe(false);
    });

    it("shows nothing while the text is being written, and a failure with its reason", async () => {
      records = [rec({ state: "generating" })];
      await open({ caps: OLD_BOX });
      expect(stateRow()).toBeNull();
      records = [rec({ state: "failed", reason: "no answer", updatedAt: 12 })];
      await handoffs.emit("failed");
      await settle();
      expect(stateRow()!.textContent).toBe("Couldn’t hand off: no answer. You can keep writing.");
    });
  });

  describe("a box that keeps messages (handoff-queue-1) never pauses", () => {
    const item = (id: string, delivery: "steer" | "queue" = "steer") => ({ id, text: "for later", delivery, createdAt: 1, attachmentCount: 0 });
    const card = () => h!.container.querySelector('[data-testid="inbox-card"]');
    const footer = () => h!.container.querySelector('[data-testid="inbox-footer"]');
    let inbox: { epoch: string; rev: number; items: ReturnType<typeof item>[] };
    let held: boolean;
    const openQueue = async (overrides: Record<string, unknown> = {}) => {
      inbox = { epoch: "e", rev: 1, items: [] };
      held = true;
      await open({
        caps: QUEUE_BOX,
        overrides: {
          opencodeInbox: () => Promise.resolve(inbox),
          opencodePrompt: (...args: unknown[]) => {
            const { messageID } = args[6] as { messageID: string };
            if (held) inbox = { epoch: "e", rev: inbox.rev + 1, items: [item(messageID)] };
            return Promise.resolve(held ? { held: true, messageId: messageID, deliveredTo: SID } : {});
          },
          ...overrides,
        },
      });
    };

    it("the composer works while the text is written; a send waits in the pending card", async () => {
      boxRow = running();
      await openQueue();
      expect(textarea().readOnly).toBe(false);
      expect(why()).toBeNull();
      await type("for later");
      await enter();
      expect(sent()).toHaveLength(1);
      expect(sent()[0][6]).toMatchObject({ delivery: "steer" });
      expect(textarea().value).toBe("");
      expect(card()!.textContent).toContain("for later");
      expect(card()!.textContent).toContain("runs next");
      expect(h!.container.querySelectorAll(".manta-user-msg, [data-role='user']").length).toBeLessThanOrEqual(1);
    });

    it("a waiting row that reads After this turn is not called stopped during the handoff", async () => {
      boxRow = running();
      await openQueue();
      inbox = { epoch: "e", rev: 2, items: [item("msg_q", "queue")] };
      await act(async () => stream.emitStream({ sub: "inbox", sessionId: SID, payload: inbox }));
      await settle();
      expect(card()).not.toBeNull();
      expect(footer()).toBeNull();
      await boxSays(null);
      expect(footer()).not.toBeNull();
    });

    it("the waiting row is still there when the chat moves to the new session", async () => {
      boxRow = running();
      await openQueue();
      await type("for later");
      await enter();
      boxRow = null;
      await act(async () => h!.rerender(<ChatPanel {...props("ses_b")} />));
      await settle();
      expect(api.calls.opencodeInbox!.at(-1)).toEqual(["ses_b"]);
      expect(card()!.textContent).toContain("for later");
      expect(textarea().readOnly).toBe(false);
    });

    it("an idle send answered held becomes a waiting row, not a turn", async () => {
      await openQueue();
      await type("for later");
      await enter();
      expect(sent()[0][6]).not.toHaveProperty("delivery");
      expect(card()!.textContent).toContain("for later");
      expect(h!.container.querySelector('[data-testid="inbox-row"]')).not.toBeNull();
      expect([...h!.container.querySelectorAll("button")].some((b) => b.getAttribute("aria-label") === "Stop")).toBe(false);
      expect(h!.text().split("for later").length - 1).toBe(1);
    });

    it("/compact is kept back with the reason, and the menu row is disabled", async () => {
      boxRow = running();
      await openQueue();
      await type("/compact");
      await enter();
      expect(api.calls.opencodeCompactSession).toBeUndefined();
      expect(textarea().value).toBe("/compact");
      expect(h!.text()).toContain("A handoff is starting — try again in a moment.");
    });

    it("says nothing about writing again when the handoff is done", async () => {
      await openQueue();
      await boxSays(running());
      expect(announced()).toBe("Handing off.");
      await boxSays(null);
      expect(announced()).toBe("Handoff done.");
    });
  });

  it("announces start, done and failure once each", async () => {
    await open();
    expect(announced()).toBe("");
    await type("half");
    await boxSays(running());
    expect(announced()).toBe(`Handing off. ${KEPT}`);
    await type("half");
    expect(announced()).toBe(`Handing off. ${KEPT}`);
    await boxSays(null);
    expect(announced()).toBe("Handoff done. You can write again.");
    await boxSays(row("failed", { reason: "no answer" }));
    expect(announced()).toBe("Couldn’t hand off: no answer. You can keep writing.");
    expect(h!.container.querySelectorAll('[data-testid="handoff-announcer"][role="status"]')).toHaveLength(1);
  });

  it("an agent's handoff call draws nothing by itself; one that errored stays a tool line", async () => {
    const call = (id: string, state: Record<string, unknown>) => ({
      info: { id, sessionID: SID, role: "assistant", time: { created: 1, completed: 2 } },
      parts: [{ id: `${id}-p`, messageID: id, type: "tool", tool: "handoff", callID: id, state }],
    });
    await open({ overrides: { opencodeMessages: () => Promise.resolve([call("m1", { status: "completed", input: {}, output: "ok\n<!-- manta-handoff:hof_a -->" })]) } });
    expect(h!.container.querySelector(".manta-tool-card, [data-testid='handoff-card'], [data-testid='handoff-state-row']")).toBeNull();
    expect(h!.text()).not.toContain("manta-handoff");
    h!.unmount();
    h = null;
    resetHandoffStore();
    await open({ overrides: { opencodeMessages: () => Promise.resolve([call("m2", { status: "error", input: {}, error: "handoff refused" })]) } });
    expect(h!.text().toLowerCase()).toContain("handoff");
  });
});

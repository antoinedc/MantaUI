// @vitest-environment jsdom
//
// A recording whose transcript comes back late, inside the real <ChatPanel>: it is sent once and never overwrites or
// clears text typed meanwhile, including when a handoff moved the panel to a new session in between.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, useState } from "react";
import { ChatPanel } from "./ChatPanel";
import { resetHandoffStore } from "./handoffStore";
import { emitStreamAndFlush, installMockApi, mount, resetStore, type Harness, type MockApi, type MockEventBus } from "./testHarness";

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

const props = (sessionId: string) => ({ sessionId, tmuxSession: "proj", windowIndex: 1, cwd: "/x", isActive: true, projectName: "proj", winName: "chat-1" });
const note = { id: "vn1", sessionId: "ses_a", transcript: "Recorded words", mime: "audio/webm", durationMs: 1000, peaks: new Uint8Array(1), createdAt: 1, expiresAt: null, audioAvailable: true };

describe("ChatPanel — a recording transcribed late", () => {
  let h: Harness | null = null;
  let api: MockApi;
  let bus: MockEventBus;
  let transcribed: () => void;

  beforeEach(() => {
    localStorage.clear();
    resetHandoffStore();
  });
  afterEach(() => {
    h?.unmount();
    h = null;
  });

  async function settle() {
    for (let i = 0; i < 4; i++) await h!.flush();
  }
  async function open(overrides: Record<string, unknown> = {}) {
    const reply = new Promise((resolve) => (transcribed = () => resolve({ ok: true, note })));
    ({ api, bus } = installMockApi({ voiceUploadNote: () => reply, opencodeMessages: () => Promise.resolve([{ info: { id: "a1", sessionID: "ses_a", role: "user", time: { created: 1 } }, parts: [{ id: "a1-t", messageID: "a1", type: "text", text: "earlier" }] }]), ...overrides }));
    resetStore({ groqApiKey: "k", projects: [{ tmuxSession: "proj", defaultCwd: "/x", windows: [{ index: 1, name: "chat-1", opencodeSessionId: "ses_a" }] }] } as never);
    h = mount(<ChatPanel {...props("ses_a")} />);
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
  async function key(k: string, mods: KeyboardEventInit = {}) {
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...mods }));
    });
    await settle();
  }
  const record = () => key("m", { ctrlKey: true, shiftKey: true });
  const sendTake = () => key("Enter");
  const stopTake = () => key("m", { ctrlKey: true, shiftKey: true });
  const switchToB = async () => {
    await act(async () => h!.rerender(<ChatPanel {...props("ses_b")} />));
    await settle();
  };
  async function arrive() {
    await act(async () => transcribed());
    await settle();
  }
  const prompts = () => (api.calls.opencodePrompt ?? []).map((c) => [c[0], c[1]]);

  it("sent before the switch: the words go once to the new session, and what was typed meanwhile stays", async () => {
    await open();
    await record();
    await sendTake();
    await switchToB();
    await type("typed while transcribing");
    await arrive();
    expect(prompts()).toEqual([["ses_b", "Recorded words"]]);
    expect(textarea().value).toBe("typed while transcribing");
    expect(h!.container.textContent).toContain("Recorded words"); // the voice note keeps its audio row
  });

  it("sent after the switch: the same", async () => {
    await open();
    await record();
    await switchToB();
    await sendTake();
    await type("typed while transcribing");
    await arrive();
    expect(prompts()).toEqual([["ses_b", "Recorded words"]]);
    expect(textarea().value).toBe("typed while transcribing");
  });

  it("with nothing typed meanwhile, the draft and the words are still sent as one message", async () => {
    await open();
    await type("see this:");
    await record();
    await sendTake();
    await switchToB();
    await arrive();
    expect(prompts()).toHaveLength(1);
    expect(prompts()[0][1]).toContain("see this:");
    expect(prompts()[0][1]).toContain("Recorded words");
    expect(textarea().value).toBe("");
  });

  it("dictation (no send) adds the words to the newer text", async () => {
    await open();
    await record();
    await stopTake();
    await switchToB();
    await type("newer text");
    await arrive();
    expect(textarea().value).toBe("newer text Recorded words");
    expect(prompts()).toEqual([]);
  });

  it.each([
    ["typed before pressing it, after a handoff", true, false],
    ["typed before pressing it, in the same session", false, false],
    ["typed before and after pressing it", true, true],
  ])("Retry of a failed transcription sends only the recorded words and leaves the composer alone: %s", async (_, handoff, typesAfter) => {
      let retried!: () => void;
      await open({
        voiceUploadNote: () => Promise.resolve({ ok: false, status: 409, id: "vn1", error: "no transcript" }),
        voiceRetryNote: () => new Promise((resolve) => (retried = () => resolve({ ok: true, transcript: "Recorded words" }))),
      });
      await record();
      await sendTake();
      if (handoff) await switchToB();
      await type("typed before retry");
      const retry = [...h!.container.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Retry");
      await act(async () => retry!.click());
      const draft = typesAfter ? "typed before retry, and after" : "typed before retry";
      await type(draft);
      await act(async () => retried());
      await settle();
      expect(prompts()).toEqual([[handoff ? "ses_b" : "ses_a", "Recorded words"]]);
      expect(textarea().value).toBe(draft);
  });

  it.each([["the chat is idle", false], ["the agent is working", true]])("a take of its own that can't be sent goes under the newer text: %s", async (_, busy) => {
    await open({ opencodePrompt: () => Promise.reject(new Error("refused")) });
    await record();
    await sendTake();
    if (busy) await emitStreamAndFlush(bus, h!, { sub: "running", sessionId: "ses_a", payload: { running: true } } as never);
    await type("typed while transcribing");
    await arrive();
    expect(textarea().value).toBe("typed while transcribing\n\nRecorded words");
  });

  it("a take of its own that reads as a command isn't run: it waits under the newer text", async () => {
    await open({ voiceUploadNote: () => new Promise((resolve) => (transcribed = () => resolve({ ok: true, note: { ...note, transcript: "/clear" } }))) });
    await record();
    await sendTake();
    await type("typed while transcribing");
    await arrive();
    expect(prompts()).toEqual([]);
    expect(textarea().value).toBe("typed while transcribing\n\n/clear");
  });
});

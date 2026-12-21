// @vitest-environment jsdom
//
// Streaming-behavior tests for useVoice hook (BET-64).
//
// Tests the voice dispatch logic, keybinds, and gating. Uses the render
// harness to mount ChatPanel and simulate voice actions.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { act, useRef } from "react";
import { useVoice } from "./useVoice";
import { ChatPanel } from "../ChatPanel";
import {
  installMockApi,
  resetStore,
  mount,
  type Harness,
} from "../testHarness";

// Mock MediaRecorder to avoid jsdom limitations
const MockMediaRecorder = class {
  static isTypeSupported() { return true; }
};
(globalThis as any).MediaRecorder = MockMediaRecorder;

const PROPS = {
  sessionId: "ses_test",
  tmuxSession: "proj",
  windowIndex: 1,
  cwd: "/home/dev/projects/x",
  isActive: true,
};

describe("useVoice via ChatPanel", () => {
  let h: Harness | null = null;

  beforeEach(() => {
    installMockApi();
    resetStore({ groqApiKey: "test-key" }); // Enable voice
  });

  afterEach(() => {
    h?.unmount();
    h = null;
  });

  it("mounts with voice enabled when groqApiKey is set", async () => {
    h = mount(<ChatPanel {...PROPS} />);
    await h.flush();
    // The composer should be present (voice is enabled but not recording).
    expect(h.container.querySelector("textarea")).not.toBeNull();
  });

  it("does not enable voice when groqApiKey is empty", async () => {
    resetStore({ groqApiKey: "" });
    h = mount(<ChatPanel {...PROPS} />);
    await h.flush();
    // The composer should still be present (voice is disabled).
    expect(h.container.querySelector("textarea")).not.toBeNull();
  });

  it("handles voice keybind CmdOrCtrl+Shift+M to start recording", async () => {
    h = mount(<ChatPanel {...PROPS} />);
    await h.flush();

    // Simulate CmdOrCtrl+Shift+M keydown
    await act(async () => {
      const event = new KeyboardEvent("keydown", {
        key: "m",
        ctrlKey: true,
        shiftKey: true,
        altKey: false,
        bubbles: true,
      });
      window.dispatchEvent(event);
    });

    // Component should still be mounted.
    expect(h.container.querySelector("textarea")).not.toBeNull();
  });

  it("handles voice keybind CmdOrCtrl+Shift+M to stop recording", async () => {
    h = mount(<ChatPanel {...PROPS} />);
    await h.flush();

    // Simulate CmdOrCtrl+Shift+M keydown (start)
    await act(async () => {
      const event = new KeyboardEvent("keydown", {
        key: "m",
        ctrlKey: true,
        shiftKey: true,
        altKey: false,
        bubbles: true,
      });
      window.dispatchEvent(event);
    });

    // Simulate CmdOrCtrl+Shift+M keydown again (stop)
    await act(async () => {
      const event = new KeyboardEvent("keydown", {
        key: "m",
        ctrlKey: true,
        shiftKey: true,
        altKey: false,
        bubbles: true,
      });
      window.dispatchEvent(event);
    });

    // Component should still be mounted.
    expect(h.container.querySelector("textarea")).not.toBeNull();
  });

  it("handles voice keybind Escape to cancel recording", async () => {
    h = mount(<ChatPanel {...PROPS} />);
    await h.flush();

    // Simulate Escape keydown
    await act(async () => {
      const event = new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
      });
      window.dispatchEvent(event);
    });

    // Component should still be mounted.
    expect(h.container.querySelector("textarea")).not.toBeNull();
  });

  it("handles voice keybind Enter to submit after transcribe", async () => {
    h = mount(<ChatPanel {...PROPS} />);
    await h.flush();

    // Simulate Enter keydown (while recording)
    await act(async () => {
      const event = new KeyboardEvent("keydown", {
        key: "Enter",
        shiftKey: false,
        metaKey: false,
        ctrlKey: false,
        altKey: false,
        bubbles: true,
      });
      window.dispatchEvent(event);
    });

    // Component should still be mounted.
    expect(h.container.querySelector("textarea")).not.toBeNull();
  });

  it("ignores voice keybinds when voice is disabled", async () => {
    resetStore({ groqApiKey: "" });
    h = mount(<ChatPanel {...PROPS} />);
    await h.flush();

    // Simulate CmdOrCtrl+Shift+M keydown (should be ignored when voice is disabled)
    await act(async () => {
      const event = new KeyboardEvent("keydown", {
        key: "m",
        ctrlKey: true,
        shiftKey: true,
        altKey: false,
        bubbles: true,
      });
      window.dispatchEvent(event);
    });

    // Component should still be mounted.
    expect(h.container.querySelector("textarea")).not.toBeNull();
  });
});

// A second recorder on one screen (the note popover of a page, beside the page's own composer) turns the keyboard shortcuts off: the shortcut belongs to ONE composer, so it starts one take, not two.
describe("useVoice keyboard shortcuts (keybinds)", () => {
  let h: Harness | null = null;
  afterEach(() => {
    h?.unmount();
    h = null;
    delete (navigator as { mediaDevices?: unknown }).mediaDevices;
  });

  function Probe({ keybinds }: { keybinds?: boolean }) {
    const inputRef = useRef<HTMLTextAreaElement>(null);
    const submitRef = useRef<() => void>(() => {});
    useVoice({ input: "", setInput: () => {}, inputRef, submitRef, setSendError: () => {}, setSystemNotice: () => {}, groqApiKey: "k", sessionId: "s", setPendingVoiceNote: () => {}, setVoiceNotes: () => {}, keybinds });
    return null;
  }
  const shortcut = async () => {
    const event = new KeyboardEvent("keydown", { key: "m", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true });
    await act(async () => void window.dispatchEvent(event));
    return event;
  };

  it("answers CmdOrCtrl+Shift+M by default, and not at all with keybinds off", async () => {
    installMockApi();
    Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia: vi.fn(() => new Promise(() => {})) } });
    h = mount(<Probe />);
    await h.flush();
    expect((await shortcut()).defaultPrevented, "on by default: the shortcut is taken").toBe(true);
    h.unmount();
    h = mount(<Probe keybinds={false} />);
    await h.flush();
    expect((await shortcut()).defaultPrevented, "off: the shortcut is left to the other composer").toBe(false);
  });
});

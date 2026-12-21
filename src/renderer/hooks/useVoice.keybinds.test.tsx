// @vitest-environment jsdom
//
// A second recorder on one screen (the note popover of a page, beside the page's own composer) turns the keyboard shortcuts off (`keybinds: false`): the shortcut belongs to ONE composer, so it starts one
// take, not two. (Its own file: `useVoice.test.tsx` keeps its older tests and is not touched.)

import { afterEach, describe, expect, it, vi } from "vitest";
import { act, useRef } from "react";
import { installMockApi, mount, type Harness } from "../testHarness";
import { useVoice } from "./useVoice";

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
    (globalThis as unknown as { MediaRecorder: unknown }).MediaRecorder = class {};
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

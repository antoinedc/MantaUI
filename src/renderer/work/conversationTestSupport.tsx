// Test support for the work-modes conversation (P6): the switch, and a mounted transcript. Not shipped (only tests import it).

import { act, createRef } from "react";
import type { VirtuosoHandle } from "react-virtuoso";
import type { OpencodeMessage } from "../../shared/types";
import { refreshBoxCapabilities } from "../hooks/useBoxCapabilities";
import { installMockApi } from "../testHarness";
import type { EntryMotionState } from "../chatUtils";
import type { TranscriptProps } from "../Transcript";
import { WORK_READS_CAPABILITY } from "./workModes";

/** What a current box advertises, with or without the work-modes reads. */
const CAPABILITIES = ["chat-cards-1", "accounts-copy-1", "forge-pr-view-1", "forge-diff-view-1", "forge-inbox-view-1", "forge-messages-1", "transcript-runs-1"];

/** Install the mock api with the work-modes switch on (`?ui=wm` and the box offers `work-reads-1`) or off, and let the capability read land. */
export async function installWithSwitch(on: boolean, overrides: Record<string, unknown> = {}, absent: string[] = []) {
  window.history.replaceState({}, "", on ? "/?ui=wm" : "/");
  const mock = installMockApi({
    getServerVersion: () =>
      Promise.resolve({ version: "0.0.0", minClient: "0.0.0", opencodeVersion: "0.0.0", capabilities: on ? [...CAPABILITIES, WORK_READS_CAPABILITY] : CAPABILITIES }),
    ...overrides,
  }, { absent });
  await act(async () => {
    await refreshBoxCapabilities();
  });
  return mock;
}

export const clearSwitch = (): void => window.history.replaceState({}, "", "/");

// One entry-motion gate per mounted transcript, as ChatPanel keeps (a fresh one per render would reset it); `resetTranscriptMotion` before each mount.
const motionStateRef: { current: EntryMotionState | null } = { current: null };
export const resetTranscriptMotion = (): void => {
  motionStateRef.current = null;
};

/** Props for a bare `<Transcript>` over `messages`, which the caller has had annotated as the box would (`viewed`, in the test file: only tests may import the stamper). */
export function transcriptProps(messages: OpencodeMessage[], running = false): TranscriptProps {
  return {
    messages,
    virtuosoRef: createRef<VirtuosoHandle>(),
    sessionId: "s1",
    setMessages: () => {},
    loadedAllRef: { current: false },
    scrollerElRef: { current: null },
    followingRef: { current: true },
    onFollowingChange: () => {},
    taskContextValue: { childMessages: new Map(), liveChildStatus: new Map(), expandedTasks: new Set(), toggleTask: () => {} } as unknown as TranscriptProps["taskContextValue"],
    showThinking: false,
    running,
    liveTurn: null,
    progress: null,
    isActive: true,
    activeTodos: null,
    questions: [],
    turnInfo: new Map(),
    finishByMessageId: new Map(),
    userCommandInfo: new Map(),
    voiceNoteByMessageId: new Map(),
    mediaByMessageId: new Map(),
    widgetsByMessageId: new Map(),
    pendingVoiceNote: null,
    onRetryVoiceNote: () => {},
    onReplyQuestion: () => {},
    onRejectQuestion: () => {},
    motionStateRef,
    rowLocatorRef: { current: null },
  };
}

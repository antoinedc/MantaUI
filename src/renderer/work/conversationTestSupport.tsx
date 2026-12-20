// Test support for the work-modes conversation (P6): a box with the work reads, and a mounted transcript. Not shipped (only tests import it).

import { act, createRef } from "react";
import type { VirtuosoHandle } from "react-virtuoso";
import type { OpencodeMessage } from "../../shared/types";
import { refreshBoxCapabilities } from "../hooks/useBoxCapabilities";
import { installMockApi, resetStore, type Harness } from "../testHarness";
import type { EntryMotionState } from "../chatUtils";
import type { TranscriptProps } from "../Transcript";
import { openProject } from "../shell/openProject";
import { useStore } from "../store";
import { WORK_READS_CAPABILITY } from "./workModes";

/** What a current box advertises. */
const CAPABILITIES = ["chat-cards-1", "accounts-copy-1", "forge-pr-view-1", "forge-diff-view-1", "forge-inbox-view-1", "forge-messages-1", "transcript-runs-1", WORK_READS_CAPABILITY];

/** Install the mock api for a box that offers the work reads, and let the capability read land. */
export async function installWork(overrides: Record<string, unknown> = {}, absent: string[] = []) {
  const mock = installMockApi({
    getServerVersion: () => Promise.resolve({ version: "0.0.0", minClient: "0.0.0", opencodeVersion: "0.0.0", capabilities: CAPABILITIES }),
    ...overrides,
  }, { absent });
  await act(async () => {
    await refreshBoxCapabilities();
  });
  return mock;
}

// One entry-motion gate per mounted transcript, as ChatPanel keeps (a fresh one per render would reset it); `resetTranscriptMotion` before each mount.
const motionStateRef: { current: EntryMotionState | null } = { current: null };
export const resetTranscriptMotion = (): void => {
  motionStateRef.current = null;
};

/** Props for a bare `<Transcript>` over `messages`, which the caller has had annotated as the box would (`viewed`, in the test file: only tests may import the stamper). */
export function transcriptProps(messages: OpencodeMessage[], running = false, over: Partial<TranscriptProps> = {}): TranscriptProps {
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
    ...over,
  };
}

/** The api override that names `slug`'s conversation window (index 0), for `installWithSwitch(true, { ...projectApi("envie"), ... })`. */
export const projectApi = (slug: string): Record<string, unknown> => ({ agentsOpenProjectChat: () => Promise.resolve({ tmuxSession: slug, windowIndex: 0 }) });

/**
 * Make `sessionId` ("s1" for a bare transcript) the conversation the `slug` project's page opened, as App does when you choose the Conversation tab: the store holds its window, and `openProject`
 * records it as the project's. Call after `installWithSwitch(true, projectApi(slug))`.
 */
export async function openAsProject(slug: string, sessionId = "s1"): Promise<void> {
  resetStore({
    projects: [{ tmuxSession: slug, defaultCwd: "~", windows: [{ index: 0, name: "Manta", opencodeSessionId: sessionId }], attached: false }] as never,
    activeProjectName: slug,
    activeWindowByProject: { [slug]: 0 },
    refresh: (() => Promise.resolve()) as never,
    activateWindow: (() => Promise.resolve()) as never,
  });
  await act(async () => {
    await openProject(slug);
  });
}

/** `querySelector`, `querySelectorAll` and a click inside `act`, over the harness the test currently holds (it changes with each mount). */
export function domOf(current: () => Harness | null) {
  return {
    q: (sel: string) => current()!.container.querySelector(sel) as HTMLElement | null,
    qa: (sel: string) => [...current()!.container.querySelectorAll(sel)] as HTMLElement[],
    press: (el: Element | null) => act(() => (el as HTMLElement).click()),
  };
}

/** The first button under `scope` named `name`: a string is the whole trimmed text, a regexp a match on it. */
export function buttonNamed(scope: ParentNode, name: RegExp | string): HTMLElement | undefined {
  return [...scope.querySelectorAll<HTMLElement>("button")].find((b) => (typeof name === "string" ? b.textContent?.trim() === name : name.test(b.textContent ?? "")));
}

/** What the app's toasts say, oldest first. */
export const toastMessages = (): string[] => useStore.getState().appToasts.map((t) => String(t.message));

// Opening a project's conversation and Manta's own (UI build plan rows 1–3). A project's Conversation tab (P2) asks the box for the project's conversation (`agents:open-project-chat`) and
// selects its window; the store's navigation counter closes whatever full-pane view was over it, unless the project's page asks to stay (`projectWindowIsActive`). Both outcomes are the caller's:
// a window opens, or the sentence that says why not is thrown.
//
// The project whose window was last opened from the new shell is remembered here (the box maps a project to its window; the store only knows windows). It is set BEFORE the window is
// selected, so the navigation that selecting causes can tell it was the project's own.

import { useSyncExternalStore } from "react";
import { openConversation } from "../agents/conversationActions";
import { openChatWindow } from "../agents/useOpenTask";
import { errText } from "../agents/agentsView";
import { useStore } from "../store";
import { findConversationOwner } from "../threadOwner";

export type OpenedProject = { slug: string; tmuxSession: string; windowIndex: number } | null;

let opened: OpenedProject = null;
const listeners = new Set<() => void>();

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};
const notify = () => {
  for (const l of listeners) l();
};

/** Is the window on screen the one this project's page opened last? (The navigation that selecting it caused must not close the project's page.) */
export function projectWindowIsActive(slug: string): boolean {
  if (opened?.slug !== slug) return false;
  const s = useStore.getState();
  return s.activeProjectName === opened.tmuxSession && s.activeWindowByProject[opened.tmuxSession] === opened.windowIndex;
}

/** The project whose conversation was last opened from the new shell. */
export const useOpenedProject = (): OpenedProject => useSyncExternalStore(subscribe, () => opened, () => null);

/**
 * Open the project's conversation window. `isCurrent` says whether the request is still the person's latest: it is asked when the box has answered and again just before the window is selected, and a
 * request that is no longer current selects nothing, remembers nothing and answers false (so a slow answer can't pull the person back from where they went since). True: the window is selected.
 */
export async function openProject(slug: string, isCurrent: () => boolean = () => true): Promise<boolean> {
  const r = await window.api.agentsOpenProjectChat({ project: slug });
  if (!isCurrent()) return false;
  const before = opened;
  const mine: OpenedProject = { slug, tmuxSession: r.tmuxSession, windowIndex: r.windowIndex };
  opened = mine;
  let selected: boolean;
  try {
    selected = await openChatWindow(r.tmuxSession, r.windowIndex, isCurrent);
  } catch (e) {
    if (opened === mine) opened = before;
    throw e;
  }
  if (!selected) {
    if (opened === mine) opened = before;
    return false;
  }
  notify();
  return true;
}

/**
 * The window of the conversation `sessionId` (a message of it started a task), selected. Returns whether it is the project's own conversation (the one the box names for it): only then is it
 * remembered as the project's, so the project's page stays over it; another conversation closes the page like any window selected from outside. Throws when the conversation is not open any
 * more, or when the box can't name the project's own.
 */
export async function openSessionWindow(slug: string, sessionId: string): Promise<{ own: boolean }> {
  await useStore.getState().refresh();
  // The message may be in a session the conversation was since handed off from.
  const owner = await findConversationOwner(sessionId);
  if (!owner) throw new Error("that conversation isn’t open any more");
  const mine = await window.api.agentsOpenProjectChat({ project: slug });
  const own = mine.tmuxSession === owner.tmuxSession && mine.windowIndex === owner.windowIndex;
  const before = opened;
  if (own) opened = { slug, tmuxSession: owner.tmuxSession, windowIndex: owner.windowIndex };
  try {
    await useStore.getState().activateWindow(owner.tmuxSession, owner.windowIndex);
  } catch (e) {
    opened = before;
    throw e;
  }
  if (own) notify();
  return { own };
}

/** Manta's own conversation: its newest, or a first one (the lead's row of today's Agents section does the same). Answers the window it opened. */
export async function openManta(leadSlug: string): Promise<{ tmuxSession: string; windowIndex: number }> {
  const w = await openConversation(leadSlug, null);
  opened = null;
  notify();
  return w;
}

/** The sentence for a failed open, after "Couldn’t open X:". */
export const openFailure = (name: string, e: unknown): string => `Couldn’t open ${name}: ${errText(e).replace(/[.\s]+$/, "")}.`;
